// The money step, after the shopper picks one of the options: PayPal holds the real total on the
// saved account, then enforcement (plain code) decides to charge, release, or ask the shopper first.
// The options come back from the browser inside a sealed choice, so the products, their checks and
// the approval can't be swapped; the shopper only says which one.

import { createHash } from "node:crypto";
import { openApproval, seal } from "./approval.ts";
import { MEMORY_ID } from "./memory.ts";
import { levelName } from "./guesses.ts";
import type { CatalogProduct } from "./catalog.ts";
import { approvedQuantity, decide, type CheckResult, type Decision, type Proposal } from "./enforce.ts";
import { placeHold, readOrder, releaseHold } from "./hold.ts";
import { ANSWER_MINUTES, trackPending } from "./pending.ts";
import { PayPalError } from "./paypal.ts";
import { totalLine } from "./pick-core.ts";
import type { Returns } from "./check-core.ts";
import type { Mandate } from "./mandate.ts";
import type { Policy } from "./policy.ts";
import { buildProof, sealProof, type PayPalRecord, type ProofEvent } from "./proof.ts";
import { isNamedItem, type FunnelStep } from "./shortlist.ts";
import { approvalKey, chargeReserved, ChargeUnknown, HoldReleased, receiptFor, reserve, saveReceipt, spentOn } from "./spent.ts";

export type Candidate = { product: CatalogProduct; checks: CheckResult[]; policy: Policy | null; final_sale: boolean; returns: Returns };
// One item of a cart: the options checked for it and the one recommended.
export type CartGroup = {
  line: number; // index into the mandate's line items
  funnel: FunnelStep[];
  shortlist: { id: string; title: string; price: number; store: string }[];
  candidates: Candidate[];
  recommended: { id: string; reason: string; by: "ai" | "code" } | null; // null = nothing found for this item
};
export type Choice = {
  approval: string; // the sealed approval this run was made under
  search_source: string;
  funnel: FunnelStep[];
  shortlist: { id: string; title: string; price: number; store: string }[];
  candidates: Candidate[];
  recommended: { id: string; reason: string; by: "ai" | "code" };
  groups?: CartGroup[]; // a cart of several items: one group per line item (then candidates is empty)
};

const round = (n: number) => Math.round(n * 100) / 100;

// What the choose screen shows for one option: the product, its checks and its total, in code.
export function optionView(c: Candidate, quantity: number, wont_pass: string[] = [], can_choose_anyway = false) {
  return { wont_pass, can_choose_anyway, product: c.product, checks: c.checks, policy: c.policy, returns: c.returns, total: round(c.product.price * quantity), total_line: totalLine(c.product.price, quantity) };
}

// The same rule check enforcement runs after the hold, run first with no money held. An option that
// would be released anyway is shown as "won't pass" and can't be chosen, so PayPal never holds money
// for a purchase the rules already rule out. Returns the reasons it fails; empty means it can go ahead.
// In a cart, `line` is the item it was shopped for and `cartTotal` everything bought together.
export function wontPass(m: Mandate, c: Candidate, quantity: number, now = new Date(), line?: number, cartTotal?: number): string[] {
  const total = round(c.product.price * quantity);
  const proposal: Proposal = { product: c.product, quantity, total, checks: c.checks, is_substitute: !isNamedItem(m, c.product, line), final_sale: c.final_sale, returns: c.returns.evidence, line_item: line };
  const d = decide(m, proposal, { now, held: total, cart_total: cartTotal });
  return d.action === "void" ? d.reasons.map((r) => r.message) : [];
}

// Can the shopper still choose an option that won't pass? Only when what fails is their own
// must-haves (not confirmed, or not matching). Hard limits (amount, stores, gift cards, expiry)
// can never be chosen past.
export function canChooseAnyway(m: Mandate, c: Candidate, quantity: number, now = new Date(), line?: number, cartTotal?: number): boolean {
  const total = round(c.product.price * quantity);
  const proposal: Proposal = { product: c.product, quantity, total, checks: c.checks, is_substitute: !isNamedItem(m, c.product, line), final_sale: c.final_sale, returns: c.returns.evidence, chosen_anyway: true, line_item: line };
  return decide(m, proposal, { now, held: total, cart_total: cartTotal }).action !== "void";
}

const ALREADY_PAID = "You already paid for this item, so it wasn't charged again. To buy another, start a new request.";
const RECEIPT_AGAIN = "You already paid for this item, so it wasn't charged again. This is its receipt.";

export async function purchase(choice: Choice, productId: string, anyway = false): Promise<{ status: number; body: object }> {
  const approved = openApproval(choice.approval);
  const m = approved.mandate;
  const max = m.payment.amount_range.max;
  const vaultId = m.payment.vault_id;
  if (max === null || !vaultId) return { status: 400, body: { error: "This approval has no spending limit or PayPal account." } };
  const c = choice.candidates.find((x) => x.product.id === productId);
  if (!c) return { status: 400, body: { error: "That option isn't one it checked. Please choose again." } };
  // How many: the quantity on this product's own line item in the approved rules, never another's.
  const quantity = approvedQuantity(m, c.product);
  const spending = approvalKey(choice.approval);
  if ((await spentOn(spending)).lines.includes(0)) {
    const receipt = receiptFor(spending, 0);
    return receipt ? { status: 200, body: { ...receipt, message: RECEIPT_AGAIN } } : { status: 400, body: { error: ALREADY_PAID } };
  }
  const fails = wontPass(m, c, quantity);
  const overriding = fails.length > 0 && anyway && canChooseAnyway(m, c, quantity);
  if (fails.length && !overriding) return { status: 400, body: { error: `This one can't pass your rules, so nothing was held. ${fails.join(" ")}` } };
  return buyOne({ approval: choice.approval, approved, max, vaultId, from: choice, c, quantity, overriding, fails });
}

// A cart: one option per item, bought together. Nothing is held unless the whole cart fits the limit
// and every chosen option can pass its item's rules (or was chosen anyway). Then PayPal holds each
// item on its own and enforcement decides each one, with the cart total, so one item's release or
// question never blocks the others.
export async function purchaseCart(choice: Choice, picks: { line: number; productId: string; anyway?: boolean }[]): Promise<{ status: number; body: object }> {
  const approved = openApproval(choice.approval);
  const m = approved.mandate;
  const max = m.payment.amount_range.max;
  const vaultId = m.payment.vault_id;
  if (max === null || !vaultId) return { status: 400, body: { error: "This approval has no spending limit or PayPal account." } };
  if (!choice.groups?.length) return { status: 400, body: { error: "These options aren't a cart. Please shop again." } };
  const lines = new Set<number>();
  const chosen = [];
  for (const p of picks) {
    const group = choice.groups.find((g) => g.line === p.line);
    const c = group?.candidates.find((x) => x.product.id === p.productId);
    if (!group || !c || lines.has(p.line)) return { status: 400, body: { error: "That isn't one option per item it checked. Please choose again." } };
    lines.add(p.line);
    chosen.push({ group, c, quantity: approvedQuantity(m, c.product, p.line), anyway: p.anyway === true });
  }
  if (chosen.length === 0) return { status: 400, body: { error: "Choose at least one option." } };
  // An earlier try may have bought part of this cart: those items are done, and what they cost counts.
  // Its answer may have been lost, so they come back with their receipts.
  const spending = approvalKey(choice.approval);
  const spent = await spentOn(spending);
  const itemOf = (line: number) => m.checkout.line_items[line]?.description;
  const items: { line: number }[] = [];
  const toBuy = [];
  for (const x of chosen) {
    const receipt = spent.lines.includes(x.group.line) ? receiptFor(spending, x.group.line) : undefined;
    if (receipt) items.push({ line: x.group.line, item: itemOf(x.group.line), status: 200, ...receipt, message: RECEIPT_AGAIN } as { line: number });
    else toBuy.push(x);
  }
  const paid = toBuy.find((x) => spent.lines.includes(x.group.line));
  if (paid) return { status: 400, body: { error: `You already paid for "${itemOf(paid.group.line)}", so nothing was held. Choose only the items you still need.` } };
  const now = round(toBuy.reduce((sum, x) => sum + round(x.c.product.price * x.quantity), 0));
  const cartTotal = round(spent.total + now);
  if (Math.round(cartTotal * 100) > Math.round(max * 100)) {
    if (spent.total > 0) return { status: 400, body: { error: `You already paid $${spent.total.toFixed(2)}, and these cost $${now.toFixed(2)} more. That passes your $${max} limit, so nothing was held. Choose cheaper options or fewer items.` } };
    return { status: 400, body: { error: `Together these cost $${cartTotal.toFixed(2)}, more than your $${max} limit, so nothing was held. Choose cheaper options or fewer items.` } };
  }
  const checked = toBuy.map((x) => {
    const fails = wontPass(m, x.c, x.quantity, undefined, x.group.line, cartTotal);
    const overriding = fails.length > 0 && x.anyway && canChooseAnyway(m, x.c, x.quantity, undefined, x.group.line, cartTotal);
    return { ...x, fails, overriding };
  });
  const blocked = checked.find((x) => x.fails.length && !x.overriding);
  if (blocked) return { status: 400, body: { error: `"${blocked.c.product.title}" can't pass your rules, so nothing was held. ${blocked.fails.join(" ")}` } };

  for (const x of checked) {
    const from = { ...x.group, search_source: choice.search_source };
    const r = await buyOne({ approval: choice.approval, approved, max, vaultId, from, c: x.c, quantity: x.quantity, overriding: x.overriding, fails: x.fails, line: x.group.line, cartTotal });
    items.push({ line: x.group.line, item: itemOf(x.group.line), status: r.status, ...r.body } as { line: number });
  }
  items.sort((a, b) => a.line - b.line);
  return { status: 200, body: { outcome: "cart", cart_total: cartTotal, items } };
}

type Options = { search_source: string; funnel: FunnelStep[]; shortlist: Choice["shortlist"]; candidates: Candidate[]; recommended: Choice["recommended"] | null };

// One item: PayPal holds it, enforcement decides, then PayPal takes or releases the money, or the hold
// waits for the shopper's answer. Every step goes into the item's own proof record.
async function buyOne(a: {
  approval: string; approved: ReturnType<typeof openApproval>; max: number; vaultId: string; from: Options; c: Candidate;
  quantity: number; overriding: boolean; fails: string[]; line?: number; cartTotal?: number;
}): Promise<{ status: number; body: object }> {
  const { approved, max, vaultId, c, quantity, overriding, fails, line, cartTotal } = a;
  const m = approved.mandate;
  const spending = approvalKey(a.approval);
  const { funnel, shortlist } = a.from;
  const rec = a.from.recommended;
  const recommended = rec?.id === c.product.id;
  const reason = overriding ? "You chose this one knowing not every must-have was confirmed." : recommended && rec ? rec.reason : "You chose this one instead of its recommendation.";
  const by = overriding ? "shopper" : recommended && rec ? rec.by : "shopper";
  const proposal: Proposal = {
    product: c.product,
    quantity,
    total: round(c.product.price * quantity),
    checks: c.checks,
    is_substitute: !isNamedItem(m, c.product, line),
    final_sale: c.final_sale,
    returns: c.returns.evidence,
    chosen_anyway: overriding,
    line_item: line,
  };
  const shown = {
    funnel,
    search_source: a.from.search_source,
    pick: { product: c.product, reason, by, quantity, total: proposal.total, total_line: totalLine(c.product.price, quantity) },
    checks: c.checks,
    policy: c.policy,
    shortlist,
  };

  // A cart can hold the same product for two of its items, so each item's key names its line.
  const at = line === undefined ? "" : `|line ${line}`;
  const keyFor = (after: string) => createHash("sha256").update(`${a.approval}|${c.product.id}${at}${after}`).digest("hex").slice(0, 32);
  let key = keyFor("");
  // The proof record's id, also put on the PayPal order (custom_id) so the two can be matched.
  let proofId = `sa_${key}`;
  const unconfirmed = c.checks.filter((x) => x.verdict !== "checked").map((x) => x.attr);
  const note = [c.returns.label, unconfirmed.length ? `Not confirmed: ${unconfirmed.join(", ")}` : ""].filter(Boolean).join(" · ");
  const events: ProofEvent[] = [
    { at: approved.approved_at, what: `You approved these instructions with PayPal (${levelName(approved.level ?? "allow")}).` },
    { at: new Date().toISOString(), what: `You chose "${c.product.title}" from ${a.from.candidates.length} checked options.` },
    ...(overriding ? [{ at: new Date().toISOString(), what: `You chose it although it didn't pass: ${fails.join(" ")}` }] : []),
  ];
  const log = (what: string) => events.push({ at: new Date().toISOString(), what });
  const record = (decision: Decision, paypal: PayPalRecord) =>
    buildProof({
      id: proofId, mandate: m, approved_at: approved.approved_at, level: approved.level, search: { source: a.from.search_source, funnel, shortlist },
      product: c.product, quantity, total: proposal.total, reason, by, checks: c.checks, policy: c.policy,
      decision, paypal, events,
    });

  let held: Awaited<ReturnType<typeof placeHold>> | null = null; // still to be charged, released or asked about
  try {
    let hold = await placeHold(vaultId, c.product.title, proposal.total, key, { proofId, note });
    // Released earlier (the shopper said don't buy, then chose it again): that hold is gone, so place a
    // new one. Its key comes from the released hold, so a retry of this try still can't hold twice.
    // Only VOIDED: a hold that was already charged must never lead to a second one.
    while (hold.status === "VOIDED") {
      key = keyFor(`|after ${hold.authorizationId}`);
      proofId = `sa_${key}`;
      hold = await placeHold(vaultId, c.product.title, proposal.total, key, { proofId, note });
    }
    if (hold.status === "CAPTURED") return { status: 400, body: { ...shown, error: ALREADY_PAID } };
    held = hold;
    log(`PayPal held $${hold.amount.toFixed(2)} for "${c.product.title}".`);
    const decision = decide(m, proposal, { now: new Date(), held: hold.amount, cart_total: cartTotal });
    const paypal = { orderId: hold.orderId, authorizationId: hold.authorizationId, held: hold.amount };
    const ids: PayPalRecord = { order_id: hold.orderId, authorization_id: hold.authorizationId, held: hold.amount };

    if (decision.action === "capture") {
      if (!(await reserve(spending, line ?? 0, decision.amount, max))) {
        // Another request under this approval got there first. If it paid for this item, it may be charging
        // this very hold, so it's left to the sweep, which can't release a charged one. Else release it.
        if ((await spentOn(spending)).lines.includes(line ?? 0)) await trackPending(hold.authorizationId);
        else await releaseHold(hold.authorizationId);
        held = null;
        return { status: 400, body: { ...shown, error: "Another purchase under this approval was being made at the same time, so this one wasn't charged." } };
      }
      const capture = await chargeReserved(spending, line ?? 0, hold, decision.amount, max);
      held = null;
      log(`${overriding ? "You chose it anyway" : "Every check passed"}, so PayPal took $${capture.amount.toFixed(2)}.`);
      // The money is taken: failing to read it back must not say otherwise.
      const status = await readOrder(hold.orderId).catch(() => null);
      const proof = record(decision, { ...ids, capture_id: capture.captureId, captured: capture.amount, status: status?.authorization ?? status?.order ?? capture.status });
      // The receipt can refund exactly this charge, and nothing else (sealed, like the approval).
      const refund = seal({ captureId: capture.captureId, orderId: hold.orderId, amount: capture.amount, proof });
      const receipt = { ...shown, outcome: "bought", decision, paypal: { ...paypal, ...capture, readBack: status }, proof, proof_seal: sealProof(proof), refund };
      saveReceipt(spending, line ?? 0, receipt);
      return { status: 200, body: receipt };
    }
    if (decision.action === "void") {
      const released = await releaseHold(hold.authorizationId);
      held = null;
      log(`PayPal released the hold: ${decision.reasons.map((r) => r.message).join(" ")}`);
      // Loop 2 (anonymous): which rules released it, at which store, and which requirement couldn't be checked.
      console.info(`[outcome] ${JSON.stringify({
        at: new Date().toISOString(), outcome: "released", store: c.product.store,
        rules: decision.reasons.map((r) => r.rule),
        unchecked: c.checks.filter((x) => x.verdict !== "checked").map((x) => ({ attr: x.attr, verdict: x.verdict })),
      })}`);
      const status = await readOrder(hold.orderId).catch(() => null);
      const proof = record(decision, { ...ids, status: status?.authorization ?? released.status });
      return { status: 200, body: { ...shown, outcome: "released", decision, paypal: { ...paypal, status: released.status, readBack: status }, proof, proof_seal: sealProof(proof) } };
    }
    // Ask: the hold stays open while the shopper decides, for ANSWER_MINUTES at most. The answer route
    // only accepts this sealed record, which also carries the proof so far.
    log(`It asked you first: ${decision.checkins.map((x) => x.message).join(" ")}`);
    const proof = record(decision, { ...ids, status: hold.status });
    // If the hold can't be recorded, don't leave the shopper's money held with nothing to release it.
    const expires = await trackPending(hold.authorizationId).catch(async (err) => {
      console.error(`[purchase] couldn't record the unanswered hold ${hold.authorizationId}: ${(err as Error).message}`);
      await releaseHold(hold.authorizationId);
      held = null;
      throw new Error("We couldn't save this question, so PayPal released the hold. Nothing was charged.");
    });
    held = null;
    const pending = seal({ memory: MEMORY_ID, spending, line: line ?? 0, authorizationId: hold.authorizationId, orderId: hold.orderId, amount: proposal.total, limit: max, title: c.product.title, proof, expires_at: expires });
    return { status: 200, body: { ...shown, outcome: "ask", decision, paypal, pending, proof_id: proofId, answer_minutes: ANSWER_MINUTES } };
  } catch (err) {
    // Don't leave money held after a failure. If PayPal can't release it now, the sweep tries later.
    if (held && !(err instanceof HoldReleased)) {
      const id = held.authorizationId;
      await releaseHold(id).catch(() => trackPending(id)).catch((e) => console.error(`[purchase] hold ${id} left open: ${(e as Error).message}`));
    }
    if (err instanceof ChargeUnknown || err instanceof HoldReleased) return { status: 502, body: { ...shown, error: err.message } };
    if (err instanceof PayPalError) {
      console.error(`[purchase] ${err.message}`);
      const declined = JSON.stringify(err.body ?? "").includes("INSTRUMENT_DECLINED");
      return { status: 502, body: { ...shown, error: declined ? "PayPal declined the saved account. Nothing was charged." : `PayPal didn't answer${err.status ? ` (${err.status})` : ""}. Nothing was charged.` } };
    }
    return { status: 500, body: { ...shown, error: (err as Error).message } };
  }
}
