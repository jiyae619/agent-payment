"use client";

// Steps 3 to 5 of the flow, one screen at a time: watch it shop (and stop it), choose one of up to
// three checked options, then PayPal holds and code decides (charge, release, or ask you). The
// "why" sentence is the only AI-written text on these screens, and it is tagged as such.

import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { CatalogProduct } from "@/lib/catalog.ts";
import type { CheckResult, Decision } from "@/lib/enforce.ts";
import type { Policy } from "@/lib/policy.ts";
import type { Returns } from "@/lib/check-core.ts";
import { RATING_TEXT, REASON_TEXT, recordEntry, updateEntry, type DontBuyReason, type Outcome, type Rating } from "@/lib/history.ts";
import type { FunnelStep } from "@/lib/shortlist.ts";
import type { RunSnapshot } from "./panels";

type Step = { step: string; text: string; count?: number };
// The live shelf: what the agent found, and what happened to each item as it shopped.
type ShelfItem = { id: string; title: string; price: number; store: string; image: string | null };
// collapsed: the set-aside items have left the grid; lined: the options about to be shown.
type Shelf = { items: ShelfItem[]; kept?: string[]; dropped?: Record<string, string>; checked: Record<string, { ok: number; of: number }>; picked?: string; collapsed?: boolean; lined?: string[] };
const NO_SHELF: Shelf = { items: [], checked: {} };
type Option = { wont_pass?: string[]; can_choose_anyway?: boolean; product: CatalogProduct; checks: CheckResult[]; policy: Policy | null; returns?: Returns; total: number; total_line: string | null };
// One item of a cart on the choose screen: its options and the one recommended.
type CartGroup = { line: number; item: string; quantity: number; recommended: { id: string; reason: string; by: "ai" | "code" } | null; options: Option[] };
type ShopResult = {
  outcome?: "choose" | "bought" | "released" | "ask" | "nothing_found" | "stopped" | "cart";
  options?: Option[];
  groups?: CartGroup[]; // a cart: one group of options per item
  limit?: number; // the spending limit the cart must fit
  items?: (ShopResult & { line: number; item?: string })[]; // a cart's outcome, one per item
  cart_total?: number;
  paid?: Record<number, { title: string; amount: number }>; // back at a cart's options: the items already paid for, by line
  choice?: string; // sealed options; the server only lets the shopper pick one of these
  recommended?: { id: string; reason: string; by: "ai" | "code" };
  message?: string;
  error?: string;
  retry?: boolean; // a temporary failure (PayPal, the AI or the connection): shopping again may work
  funnel?: FunnelStep[];
  pick?: { product: CatalogProduct; reason: string; by: "ai" | "code" | "shopper"; quantity?: number; total?: number; total_line?: string | null };
  checks?: CheckResult[];
  policy?: Policy | null;
  decision?: Decision;
  paypal?: {
    orderId?: string; authorizationId?: string; held?: number; captureId?: string; amount?: number; status?: string;
    readBack?: { order: string; authorization: string | null; capture: { id: string; status: string; amount: number } | null };
  };
  pending?: string;
  answer_minutes?: number;
  refund?: string; // sealed receipt that can refund exactly this charge
  refunded?: { refundId: string; status: string; amount: number };
  proof?: { events: { at: string; what: string }[]; paypal: { order_id: string } };
  proof_seal?: string;
};

const STAGES: Step[] = [
  { step: "search", text: "Search stores" },
  { step: "filter", text: "Keep what fits your limits" },
  { step: "check", text: "Check the listings" },
  { step: "pick", text: "Line up your options" },
];

// How long each real event stays on screen before the next one is shown. The server sends events
// as soon as they happen; with cached answers a whole run takes a few hundred ms, which reads as a
// glitch. Events are never invented or reordered, only spaced out, and a slow run isn't delayed.
const HOLD = { search: 700, filter: 500, collapse: 450, check: 300, item: 140, pick: 350, lineUp: 900 } as const;

// A product's name for the browser's view transitions: the same name on a shelf tile and on its
// option card lets the photo travel from one to the other.
const vt = (kind: string, id: string) => `${kind}-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

// Applies a state change as a view transition (items glide to their new places) where the browser
// supports it and the shopper hasn't asked for reduced motion; otherwise just applies it.
function morph(update: () => void) {
  if (typeof document.startViewTransition !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  document.startViewTransition(() => flushSync(update));
}

// Keeps the shopper's card in view: scrolls to its top only if it is cut off or far down the screen.
function keepCardInView() {
  const card = document.querySelector(".shopper");
  if (!card) return;
  const top = card.getBoundingClientRect().top;
  if (top < 0 || top > window.innerHeight * 0.35) {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
  }
}

// A lost answer doesn't say whether PayPal charged. Trying again is safe: an item is only paid for once.
const NO_ANSWER = "We lost the connection, so we can't tell if this went through. Try again: you won't pay twice for the same item.";

async function post(url: string, body: object) {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { ok: res.ok, r: await res.json() };
  } catch {
    return { ok: false, r: { error: NO_ANSWER } };
  }
}

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

// Save as proof: the sealed record as a file the shopper keeps.
export function saveProof(proof: unknown, seal: string, orderId: string) {
  const blob = new Blob([JSON.stringify({ proof, seal, check_at: "/verify" }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `purchase-proof-${orderId}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// The final outcome of a run, for the shopper's history: bought, released by the rules, or refused by them.
function outcomeOf(r: ShopResult): Outcome | null {
  if (r.outcome === "bought") return "bought";
  if (r.outcome === "released") return r.decision?.action === "ask" ? "refused" : "released";
  return null;
}

function sendFeedback(kind: "dont_buy_reason" | "rating", value: string, r: ShopResult, outcome: Outcome) {
  const asked = r.decision?.action === "ask" ? r.decision.checkins.map((c) => c.rule) : [];
  void fetch("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind, value, store: r.pick?.product.store, outcome, asked_because: asked }),
  }).catch(() => {});
}

// Which step of the flow this screen is: 2 shopping, 3 choosing, 4 paying (and the result).
export type ShopStage = 2 | 3 | 4 | 5; // 5 = finished, every step done

export default function Shopping({ approval, request, item, onEdit, onStage, onSnapshot }: { approval: string; request: string; item: string; onEdit: () => void; onStage: (s: ShopStage) => void; onSnapshot?: (s: RunSnapshot) => void }) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [shelf, setShelf] = useState<Shelf>(NO_SHELF);
  const [result, setResult] = useState<ShopResult | null>(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [buying, setBuying] = useState<string | null>(null);
  // The options screen, kept so the shopper can go back and choose another after a release.
  const [options, setOptions] = useState<ShopResult | null>(null);
  const controller = useRef<AbortController | null>(null);
  const started = useRef(false);
  const timers = useRef<number[]>([]);
  const nextAt = useRef(0);

  // Shows an event no sooner than the previous one's hold time, in the order it arrived.
  function later(show: () => void, hold: number) {
    const now = performance.now();
    const at = Math.max(now, nextAt.current);
    nextAt.current = at + hold;
    timers.current.push(window.setTimeout(show, at - now));
  }
  function clearPaced() {
    timers.current.forEach((t) => clearTimeout(t));
    timers.current = [];
    nextAt.current = 0;
  }
  useEffect(() => () => clearPaced(), []);

  // The final result. With options, the shelf first marks the ones lined up and holds a beat,
  // then the options take its place (their photos glide over from the shelf).
  function showResult(r: ShopResult) {
    if (r.outcome === "choose" && r.options?.length) {
      const ids = r.options.map((o) => o.product.id);
      // Scrolling now, during the beat, lets the photos land where the shopper is looking.
      later(() => {
        setShelf((sh) => ({ ...sh, lined: ids }));
        keepCardInView();
      }, HOLD.lineUp);
    }
    later(() => morph(() => {
      setResult(r);
      setRunning(false);
    }), 0);
  }

  // Stop also cancels screens still waiting to be shown, if the server had already finished.
  function stop() {
    controller.current?.abort();
    clearPaced();
    setResult({ outcome: "stopped" });
    setRunning(false);
  }

  async function run() {
    const ctrl = new AbortController();
    controller.current = ctrl;
    clearPaced();
    setSteps([]);
    setShelf(NO_SHELF);
    setResult(null);
    setRunning(true);
    try {
      const res = await fetch("/api/shop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approval }), signal: ctrl.signal });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        setResult({ error: data.error ?? "Something went wrong. Nothing was charged.", retry: res.status >= 500 });
        setRunning(false);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type === "step") {
            const hold = HOLD[event.step as keyof typeof HOLD] ?? HOLD.check;
            later(() => {
              // In a cart, each item after the first starts its own progress and shelf.
              const nextItem = event.step === "search" && typeof event.line === "number" && event.line > 0;
              if (nextItem) setShelf(NO_SHELF);
              setSteps((s) => (nextItem ? [event] : [...s, event]));
              if (event.items) setShelf((sh) => ({ ...sh, items: event.items }));
              if (event.kept) setShelf((sh) => ({ ...sh, kept: event.kept, dropped: event.dropped }));
              if (event.step === "pick") setShelf((sh) => ({ ...sh, picked: event.id }));
            }, hold);
            // What didn't fit shows its reason for a moment, then steps aside so the rest move up.
            if (event.kept) later(() => morph(() => setShelf((sh) => ({ ...sh, collapsed: true }))), HOLD.collapse);
          } else if (event.type === "item") {
            later(() => setShelf((sh) => ({ ...sh, checked: { ...sh.checked, [event.id]: { ok: event.ok, of: event.of } } })), HOLD.item);
          } else if (event.type === "result") {
            // An error in the stream means PayPal or the AI didn't answer in time: worth one more try.
            showResult(event.error && !event.pick ? { ...event, retry: true } : event);
          }
        }
      }
    } catch {
      // Nothing is ever held while shopping, so a dropped connection or Stop can't leave money held.
      clearPaced();
      setResult(ctrl.signal.aborted ? { outcome: "stopped" } : { error: "The connection dropped. Nothing was held or charged.", retry: true });
      setRunning(false);
    }
  }

  // Approving starts the shopping. The ref keeps React's development double-run from shopping twice.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The shopper picked one option. Only now does PayPal hold money; code then decides.
  async function buy(productId: string, anyway = false) {
    if (!result?.choice) return;
    setBuying(productId);
    const { ok, r } = await post("/api/shop/buy", { choice: result.choice, productId, anyway });
    setBuying(null);
    if (!ok && !r.pick) {
      setResult({ ...result, error: r.error ?? NO_ANSWER });
      return;
    }
    setOptions(result);
    setResult(r);
  }

  // A cart: the shopper picked one option per item (or skipped some). PayPal holds each item on its own.
  async function buyCart(picks: { line: number; productId: string; anyway: boolean }[]) {
    if (!result?.choice) return;
    setBuying("cart");
    const { ok, r } = await post("/api/shop/buy", { choice: result.choice, picks });
    setBuying(null);
    if (!ok || r.outcome !== "cart") {
      setResult({ ...result, error: r.error ?? NO_ANSWER });
      return;
    }
    setOptions(result);
    setResult(r);
  }

  // The answer to one item's question in a cart.
  async function answerItem(line: number, a: "pay" | "dont") {
    const it = result?.items?.find((x) => x.line === line);
    if (!result || !it?.pending) return;
    setBusy(`${line}:${a}`);
    const { r } = await post("/api/shop/answer", { pending: it.pending, answer: a });
    const next = { ...it, ...r, error: r.error, paypal: { ...it.paypal, ...r.paypal }, pending: r.error ? it.pending : undefined, outcome: r.outcome ?? it.outcome };
    setResult({ ...result, items: result.items!.map((x) => (x.line === line ? next : x)) });
    setBusy(null);
  }

  // What this cart has already paid for, over every try: it can't be bought again and counts toward the limit.
  const paid: Record<number, { title: string; amount: number }> = { ...options?.paid };
  for (const x of result?.items ?? []) {
    if (x.outcome === "bought" && x.pick) paid[x.line] = { title: x.pick.product.title, amount: x.paypal?.amount ?? 0 };
  }

  // Tell the page which step this is, for the stepper at the top.
  const cartDone = result?.outcome === "cart" && (result.items ?? []).every((x) => !x.pending);
  const stage: ShopStage = result?.outcome === "cart" && !running ? (cartDone ? 5 : 4) : running || !result || result.outcome === "stopped" || (result.error && !result.pick) ? 2 : result.outcome === "choose" ? 3 : result.outcome === "nothing_found" ? 2 : result.outcome === "bought" || (result.outcome === "released" && !result.pending) ? 5 : 4;
  useEffect(() => {
    onStage(stage);
    keepCardInView();
  }, [stage, onStage]);

  // Tell the page what this run has done so far, for the PayPal and store panels beside it.
  useEffect(() => {
    if (!onSnapshot) return;
    const groupOptions = (r: ShopResult | null) => r?.groups?.flatMap((g) => g.options);
    const list = result?.options ?? groupOptions(result) ?? options?.options ?? groupOptions(options) ?? [];
    // A cart's PayPal and store panels list every item that reached PayPal; the proof shown is the first's.
    const reached = result?.outcome === "cart" ? (result.items ?? []).filter((x) => x.paypal) : [];
    const shown = reached[0] ?? result;
    const pickOf = (r: ShopResult | null) => (r?.pick ? { title: r.pick.product.title, store: r.pick.product.store, total: r.pick.total ?? r.pick.product.price, image: r.pick.product.image, url: r.pick.product.url } : undefined);
    const paypalOf = (r: ShopResult | null) => (r?.paypal ? { ...r.paypal, readBack: r.paypal.readBack ?? null } : undefined);
    const proofIdOf = (r: ShopResult | null) => (r?.proof as { id?: string } | undefined)?.id ?? (r as { proof_id?: string } | null)?.proof_id;
    onSnapshot({
      running,
      found: shelf.items.length,
      kept: shelf.kept?.length ?? 0,
      checked: Object.keys(shelf.checked).length,
      options: list.map((o) => ({
        store: o.product.store, title: o.product.title, total: o.total, wont: (o.wont_pass?.length ?? 0) > 0,
        quotes: o.checks.filter((c) => c.verdict === "checked" && c.quote).map((c) => c.quote!),
      })),
      outcome: shown?.outcome === "cart" ? undefined : shown?.outcome,
      pick: pickOf(shown),
      paypal: paypalOf(shown),
      items: reached.length > 1 ? reached.map((x) => ({ outcome: x.outcome, pick: pickOf(x), paypal: paypalOf(x), proofId: proofIdOf(x) })) : undefined,
      decision: shown?.decision ? { action: shown.decision.action, messages: shown.decision.action === "void" ? shown.decision.reasons.map((x) => x.message) : shown.decision.action === "ask" ? shown.decision.checkins.map((x) => x.message) : [] } : undefined,
      proof: shown?.proof,
      proofSeal: shown?.proof_seal,
      proofId: proofIdOf(shown),
    });
  }, [onSnapshot, running, shelf, result, options]);

  async function answer(a: "pay" | "dont") {
    if (!result?.pending) return;
    setBusy(a);
    const { r } = await post("/api/shop/answer", { pending: result.pending, answer: a });
    setResult({ ...result, ...r, error: r.error, paypal: { ...result.paypal, ...r.paypal }, pending: r.error ? result.pending : undefined, outcome: r.outcome ?? result.outcome });
    setBusy(null);
  }

  // Save each finished purchase to the shopper's history (their browser only).
  const outcome = result ? outcomeOf(result) : null;
  const orderId = result?.paypal?.orderId;
  useEffect(() => {
    if (!result || !outcome || !orderId || !result.pick) return;
    recordEntry({
      id: orderId,
      at: new Date().toISOString(),
      request,
      item,
      product: result.pick.product.title,
      store: result.pick.product.store,
      amount: result.pick.total ?? result.pick.product.price,
      outcome,
      asked_because: result.decision?.action === "ask" ? result.decision.checkins.map((c) => c.rule) : undefined,
      // Refunds happen later, from Your purchases, so the sealed refund token and proof go with the entry.
      ...(outcome === "bought" ? { refund: result.refund, proof: result.proof, proof_seal: result.proof_seal } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId, outcome]);

  // A cart saves each item's finished purchase to the history, like a single purchase.
  const cartKey = (result?.items ?? []).map((x) => `${x.paypal?.orderId}:${outcomeOf(x)}`).join("|");
  useEffect(() => {
    for (const x of result?.items ?? []) {
      const out = outcomeOf(x);
      const id = x.paypal?.orderId;
      if (!out || !id || !x.pick) continue;
      recordEntry({
        id, at: new Date().toISOString(), request, item: x.item ?? item,
        product: x.pick.product.title, store: x.pick.product.store, amount: x.pick.total ?? x.pick.product.price, outcome: out,
        asked_because: x.decision?.action === "ask" ? x.decision.checkins.map((c) => c.rule) : undefined,
        ...(out === "bought" ? { refund: x.refund, proof: x.proof, proof_seal: x.proof_seal } : {}),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartKey]);

  if (running || !result) {
    const got = new Map(steps.map((s) => [s.step, s]));
    // "check" arrives when checking starts, the others when their work is done.
    const last = STAGES.reduce((n, s, i) => (got.has(s.step) ? i : n), -1);
    const isDone = (i: number) => got.has(STAGES[i].step) && (STAGES[i].step !== "check" || i < last);
    const nowIndex = STAGES.findIndex((_, i) => !isDone(i));
    const checking = got.has("check") && !isDone(STAGES.findIndex((s) => s.step === "check"));
    return (
      <section className="sheet" aria-live="polite" aria-labelledby="shop-title">
        <span className="step" id="shop-title">Shopping for you</span>
        <p className="quote small">&ldquo;{request}&rdquo;</p>
        <ol className="progress">
          {STAGES.map((s, i) => {
            const ev = got.get(s.step);
            return (
              <li key={s.step} className={isDone(i) ? "done" : i === nowIndex ? "now" : ""}>
                <span className="dot" aria-hidden />
                {ev?.text ?? s.text}
                {ev?.count !== undefined && <span className="n">{ev.count}</span>}
                {s.step === "check" && checking && <span className="n">{Object.keys(shelf.checked).length}/{shelf.kept?.length ?? 0}</span>}
              </li>
            );
          })}
        </ol>
        {shelf.items.length > 0 && <ShelfView shelf={shelf} />}
        <p className="sub">Nothing is held yet. You choose before PayPal holds anything.</p>
        <button type="button" className="btn secondary" onClick={stop}>Stop</button>
      </section>
    );
  }

  if (result.outcome === "stopped") {
    return (
      <section className="sheet" aria-live="polite">
        <span className="step">Stopped</span>
        <p className="title">Nothing was held or bought.</p>
        <div className="btns">
          <button type="button" className="btn primary" onClick={() => void run()}>Start again</button>
          <button type="button" className="btn secondary" onClick={onEdit}>Edit request</button>
        </div>
      </section>
    );
  }

  if (result.outcome === "choose" && result.groups) {
    return <CartChoose result={result} buying={buying !== null} onBuy={buyCart} onEdit={onEdit} />;
  }

  if (result.outcome === "choose" && result.options) {
    return <Choose result={result} buying={buying} onBuy={buy} onEdit={onEdit} />;
  }

  if (result.outcome === "cart" && result.items) {
    return (
      <>
        {result.items.map((x) => (
          <div key={x.line}>
            {x.error && !x.pick ? (
              <section className="sheet" aria-live="polite"><span className="step">{x.item}</span><p role="alert" className="alert">{x.error}</p></section>
            ) : x.outcome === "bought" ? (
              <Done result={x} tag={`-${x.line}`} />
            ) : (
              <Picked result={x} busy={busy?.startsWith(`${x.line}:`) ? busy.split(":")[1] : busy} onAnswer={(a) => void answerItem(x.line, a)} onEdit={onEdit} tag={`-${x.line}`} heading={x.item} />
            )}
          </div>
        ))}
        {cartDone && options && (options.groups ?? []).some((g) => g.options.length > 0 && !paid[g.line]) && <button type="button" className="link" onClick={() => setResult({ ...options, error: undefined, paid })}>Back to the options</button>}
      </>
    );
  }

  if (result.error && !result.pick) {
    return (
      <section className="sheet" aria-live="polite">
        <p role="alert" className="alert">{result.error}</p>
        {result.retry ? (
          <div className="btns">
            <button type="button" className="btn primary" onClick={() => void run()}>Try again</button>
            <button type="button" className="btn secondary" onClick={onEdit}>Edit request</button>
          </div>
        ) : (
          <button type="button" className="link" onClick={onEdit}>Edit request</button>
        )}
      </section>
    );
  }

  if (result.outcome === "nothing_found" || !result.pick) {
    return (
      <section className="sheet" aria-live="polite">
        <span className="step">Nothing found</span>
        <p className="title">{result.message ?? "Nothing matched your limits."}</p>
        <button type="button" className="link" onClick={onEdit}>Edit request</button>
      </section>
    );
  }

  return (
    <>
      {result.outcome !== "bought" && (
        <Picked result={result} busy={busy} onAnswer={answer} onEdit={onEdit} onBack={options && (options.options?.length ?? 0) > 1 ? () => setResult(options) : undefined} />
      )}
      {outcome === "refused" && orderId && (
        <Ask<DontBuyReason>
          question="Why not? (optional)"
          options={REASON_TEXT}
          onPick={(v) => {
            updateEntry(orderId, { reason: v });
            sendFeedback("dont_buy_reason", v, result, "refused");
          }}
        />
      )}
      {result.outcome === "bought" && <Done result={result} />}
      {result.outcome === "bought" && orderId && (
        <Ask<Rating>
          question="Was this right?"
          options={RATING_TEXT}
          onPick={(v) => {
            updateEntry(orderId, { rating: v });
            sendFeedback("rating", v, result, "bought");
          }}
        />
      )}
    </>
  );
}

// One optional question with a few answers. Answers go to the shopper's history and become
// suggestions they can accept next time; they never change a limit by themselves.
function Ask<T extends string>({ question, options, onPick }: { question: string; options: Record<T, string>; onPick: (v: T) => void }) {
  const [picked, setPicked] = useState<T | null>(null);
  return (
    <section className="sheet" aria-live="polite">
      <span className="step">{question}</span>
      {picked ? (
        <p className="sub">Saved to your history on this device. Next time it can suggest a change, and you decide.</p>
      ) : (
        <div className="starters">
          {(Object.keys(options) as T[]).map((k) => (
            <button key={k} type="button" className="starter" onClick={() => { setPicked(k); onPick(k); }}>{options[k]}</button>
          ))}
        </div>
      )}
    </section>
  );
}

// `tag` keeps element ids unique when a cart shows one of these per item; `heading` names the item.
function Picked({ result, busy, onAnswer, onEdit, onBack, tag = "", heading }: { result: ShopResult; busy: string | null; onAnswer: (a: "pay" | "dont") => void; onEdit: () => void; onBack?: () => void; tag?: string; heading?: string }) {
  const pick = result.pick!;
  const p = pick.product;
  const checks = result.checks ?? [];
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const label = (c: CheckResult) => cap(c.value === "yes" ? c.attr : c.attr === "size" ? `size ${c.value}` : `${c.attr}: ${c.value}`);
  // The store's words, once each. A very short quote ("8") gets its requirement's name so it reads on its own.
  const quotes = [...new Set(checks.filter((c) => c.quote).map((c) => (c.quote!.length <= 3 ? `${cap(c.attr)} ${c.quote}` : c.quote!)))];
  const asking = result.outcome === "ask" && result.decision?.action === "ask";
  const released = result.outcome === "released";
  const amount = pick.total ?? p.price;

  return (
    <section className="sheet" aria-live="polite" aria-labelledby={`pick-title${tag}`}>
      <span className="step" id={`pick-title${tag}`}>{heading ? `${cap(heading)} · ` : ""}{result.outcome === "ask" ? "One question first" : "Your choice"}</span>
      <div className="product">
        {p.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="photo" src={p.image} alt={p.title} />
        ) : (
          <div className="photo" aria-hidden />
        )}
        <div className="p-info">
          <div className="p-title">{p.title}</div>
          {p.url ? (
            <a className="p-link" href={p.url} target="_blank" rel="noreferrer">{p.store} ↗</a>
          ) : (
            <span className="sub">{p.store}</span>
          )}
          <div className="p-price">{pick.total_line ?? money(amount)}</div>
        </div>
      </div>

      {checks.length > 0 && (
        <div className="facts">
          <div className="fact-row">
            <span className="fact-label">Matches</span>
            <span className="chips">
              {checks.map((c, i) => (
                <span key={i} className={`chip ${c.verdict === "checked" ? "ok" : c.verdict === "didnt_match" ? "no" : "ask"}`}>
                  <span className={`mark small ${c.verdict === "checked" ? "ok" : c.verdict === "didnt_match" ? "no" : "ask"}`} aria-hidden>
                    {c.verdict === "checked" ? "✓" : c.verdict === "didnt_match" ? "✕" : "?"}
                  </span>
                  {label(c)}
                  {c.verdict !== "checked" && <span className="sr-only">{c.verdict === "didnt_match" ? " (doesn't match)" : " (couldn't check)"}</span>}
                </span>
              ))}
            </span>
          </div>
          <div className="fact-row">
            <span className="fact-label">Listing says</span>
            <span className="store-words">{quotes.length ? quotes.join(" · ") : "Nothing about these"}</span>
          </div>
        </div>
      )}

      <p className="why"><b>Why this one:</b> {pick.reason}{pick.by === "ai" && <span className="ai-tag">AI</span>}</p>

      {asking && result.decision?.action === "ask" && (
        <>
          {result.decision.checkins.map((c, i) => (
            <div key={i} className="flag"><span className="mark ask" aria-hidden>!</span><span>{c.message}</span></div>
          ))}
          {/* After a failed answer, only the error below knows what happened to the hold. */}
          {!result.error && (
            <p className="sub">
              PayPal is holding {money(result.paypal?.held ?? amount)}. Not charged.
              {result.answer_minutes ? ` Answer within ${result.answer_minutes} minutes, or this expires and nothing is charged.` : ""}
            </p>
          )}
          <div className="btns">
            <button type="button" className="btn primary" disabled={busy !== null} onClick={() => onAnswer("pay")}>{busy === "pay" ? "Paying…" : `Pay ${money(result.paypal?.held ?? amount)}`}</button>
            <button type="button" className="btn secondary" disabled={busy !== null} onClick={() => onAnswer("dont")}>{busy === "dont" ? "Releasing…" : "Don't buy"}</button>
          </div>
        </>
      )}

      {released && (
        <>
          <div className="flag bad" role="status">
            <span className="mark no" aria-hidden>✕</span>
            <span>
              Not bought. PayPal released the hold.
              {result.decision?.action === "void" && (
                <span className="note">{result.decision.reasons.map((r) => r.message).join(" ")}</span>
              )}
              {result.message && <span className="note">{result.message}</span>}
            </span>
          </div>
        </>
      )}

      {result.error && <p role="alert" className="alert">{result.error}</p>}
      {(released || (result.error && !asking)) && (
        <>
          {onBack && <button type="button" className="btn secondary" onClick={onBack}>Choose another option</button>}
          <button type="button" className="link" onClick={onEdit}>Edit request</button>
        </>
      )}

      {result.funnel && (
        <details className="more">
          <summary>How it chose</summary>
          <ol>{result.funnel.map((s, i) => <li key={i}>{s.count} {s.label}</li>)}</ol>
        </details>
      )}
    </section>
  );
}

function Done({ result, tag = "" }: { result: ShopResult; tag?: string }) {
  const pp = result.paypal;
  const asked = result.decision?.action === "ask";
  const charged = pp?.amount ?? 0;
  return (
    <section className="sheet" aria-labelledby={`done-title${tag}`} aria-live="polite">
      <span className="step" id={`done-title${tag}`}>{result.refunded ? "Refunded" : "Done"}</span>
      {result.pick && (
        <div className="product">
          {result.pick.product.image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="photo" src={result.pick.product.image} alt={result.pick.product.title} />
          ) : (
            <div className="photo" aria-hidden />
          )}
          <div className="p-info">
            <div className="p-title">{result.pick.product.title}</div>
            {result.pick.product.url ? (
              <a className="p-link" href={result.pick.product.url} target="_blank" rel="noreferrer">{result.pick.product.store} ↗</a>
            ) : (
              <span className="sub">{result.pick.product.store}</span>
            )}
            {result.pick.total_line && <span className="sub">{result.pick.total_line}</span>}
            <div className="money">{money(charged)}</div>
            <span className="sub">{result.refunded ? "Refunded" : "Charged to PayPal"}</span>
          </div>
        </div>
      )}
      {result.refunded && (
        <div className="flag good" role="status">
          <span className="mark ok" aria-hidden>✓</span>
          <span>PayPal returned {money(result.refunded.amount)} to the PayPal that paid.</span>
        </div>
      )}
      {result.message && <p className="sub">{result.message}</p>}
      <ul className="list">
        <li className="li"><span className="mark ok" aria-hidden>✓</span><span className="what">{asked ? "You said yes when it asked" : "Within your limit"}</span></li>
        {(result.checks ?? []).length > 0 && result.checks!.every((c) => c.verdict === "checked") && (
          <li className="li"><span className="mark ok" aria-hidden>✓</span><span className="what">Every check passed</span></li>
        )}
      </ul>
      <Link className="link" href="/purchases">Your purchases</Link>
    </section>
  );
}

// Watching it shop: every product it found, dimmed with the rule that removed it, then checked,
// then the one it picked. Plain data from the server; no AI text here.
function ShelfView({ shelf }: { shelf: Shelf }) {
  // Tiles keep the order they were found in: moving one in the page would replay its fade-in.
  // Set-aside tiles leave instead, and the rest glide into the gaps (see morph).
  const items = shelf.collapsed ? shelf.items.filter((p) => !shelf.dropped?.[p.id]) : shelf.items;
  const aside = shelf.collapsed ? shelf.items.filter((p) => shelf.dropped?.[p.id]) : [];
  return (
    <>
      <ul className="shelf" aria-label="What it found">
        {items.map((p, i) => {
          const reason = shelf.dropped?.[p.id];
          const kept = shelf.kept?.includes(p.id);
          const check = shelf.checked[p.id];
          const picked = shelf.picked === p.id;
          const lined = shelf.lined?.includes(p.id);
          const state = picked ? "picked" : lined ? "lined" : reason ? "dropped" : kept ? "kept" : "found";
          const status = picked ? "Recommended" : lined ? "Lined up" : reason ? reason : check ? (check.of ? `${check.ok} of ${check.of} confirmed` : "Listing read") : kept ? "Reading listing…" : "";
          return (
            <li key={p.id} className={`tile ${state}`} style={{ "--i": i, viewTransitionName: vt("tile", p.id) } as CSSProperties}>
              {p.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.image} alt="" className="tile-img" loading="lazy" style={{ viewTransitionName: vt("photo", p.id) }} />
              ) : (
                <span className="tile-img" aria-hidden />
              )}
              <span className="tile-title">{p.title}</span>
              <span className="tile-meta">{money(p.price)} · {p.store}</span>
              {/* keyed by its text, so each new status eases in */}
              <span className="tile-status" key={status}>{status}</span>
            </li>
          );
        })}
      </ul>
      {aside.length > 0 && (
        <details className="set-aside">
          <summary>{aside.length} set aside · why</summary>
          <ul>
            {aside.map((p) => (
              <li key={p.id}>{p.title} <span className="sub">· {shelf.dropped![p.id]}</span></li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

// Step 4: up to three options it checked the same way. The recommendation comes first with the
// AI's one-sentence reason; the others show their price and checks, written by code. Nothing is
// held until the shopper taps one, and enforcement still checks the one they choose.
function Choose({ result, buying, onBuy, onEdit }: { result: ShopResult; buying: string | null; onBuy: (id: string, anyway?: boolean) => void; onEdit: () => void }) {
  const rec = result.recommended;
  const options = result.options ?? [];
  return (
    <section className="sheet" aria-live="polite" aria-labelledby="choose-title">
      <span className="step" id="choose-title">Choose one</span>
      {(() => {
        const ok = options.filter((o) => !o.wont_pass?.length).length;
        return (
          <p className="title">
            {ok === 0 ? "None of these pass all your rules" : ok === 1 ? "One option passes all your rules" : `${ok} options pass all your rules`}
          </p>
        );
      })()}
      {options.every((o) => o.wont_pass?.length) && (
        <p className="sub">Nothing is held yet. You can still choose one: it will show you what wasn&apos;t confirmed and ask before PayPal charges anything. Or edit your request.</p>
      )}
      <ul className="options">
        {options.map((o, i) => {
          const blocked = (o.wont_pass?.length ?? 0) > 0;
          const isRec = o.product.id === rec?.id && !blocked;
          return (
            <OptionCard key={o.product.id} o={o} i={i} isRec={isRec} rec={rec}>
              {blocked ? (
                o.can_choose_anyway && (
                  <button type="button" className="btn secondary" disabled={buying !== null} onClick={() => onBuy(o.product.id, true)}>
                    {buying === o.product.id ? "PayPal is holding…" : `Choose anyway · ${money(o.total)}`}
                  </button>
                )
              ) : (
                <button type="button" className={isRec ? "btn primary" : "btn secondary"} disabled={buying !== null} onClick={() => onBuy(o.product.id)}>
                  {buying === o.product.id ? "PayPal is holding…" : `Choose this · ${money(o.total)}`}
                </button>
              )}
            </OptionCard>
          );
        })}
      </ul>
      <p className="sub">PayPal holds the money only after you choose, and charges only if every rule checks out.</p>
      {result.error && <p role="alert" className="alert">{result.error}</p>}
      <button type="button" className="link" onClick={onEdit}>None of these? Edit request</button>
    </section>
  );
}

// One checked option: the product, its checks, its return terms and why it was recommended. The
// action (choose, select) comes from the screen showing it.
function OptionCard({ o, i, isRec, rec, children }: { o: Option; i: number; isRec: boolean; rec?: { reason: string; by: "ai" | "code" } | null; children?: ReactNode }) {
  const blocked = (o.wont_pass?.length ?? 0) > 0;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return (
    <li className={isRec ? "option rec" : blocked ? "option off" : "option"} style={{ "--i": i } as CSSProperties}>
      {isRec && <span className="badge">Recommended</span>}
      <div className="product">
        {o.product.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="photo" src={o.product.image} alt={o.product.title} style={{ viewTransitionName: vt("photo", o.product.id) }} />
        ) : (
          <div className="photo" aria-hidden />
        )}
        <div className="p-info">
          <div className="p-title">{o.product.title}</div>
          {o.product.url ? (
            <a className="p-link" href={o.product.url} target="_blank" rel="noreferrer">{o.product.store} ↗</a>
          ) : (
            <span className="sub">{o.product.store}</span>
          )}
          <div className="p-price">{o.total_line ?? money(o.total)}</div>
        </div>
      </div>
      {o.checks.length > 0 && (
        <span className="chips">
          {o.checks.map((c, i) => (
            <span key={i} className={`chip ${c.verdict === "checked" ? "ok" : c.verdict === "didnt_match" ? "no" : "ask"}`}>
              <span className={`mark small ${c.verdict === "checked" ? "ok" : c.verdict === "didnt_match" ? "no" : "ask"}`} aria-hidden>
                {c.verdict === "checked" ? "✓" : c.verdict === "didnt_match" ? "✕" : "?"}
              </span>
              {cap(c.value === "yes" ? c.attr : c.attr === "size" ? `size ${c.value}` : `${c.attr}: ${c.value}`)}
              {c.verdict !== "checked" && <span className="sr-only">{c.verdict === "didnt_match" ? " (doesn't match)" : " (couldn't check)"}</span>}
            </span>
          ))}
        </span>
      )}
      {o.returns && !blocked && (
        <p className={o.returns.evidence === "listing" || o.returns.evidence === "policy" ? "returns" : "returns ask"}>
          {o.returns.label}
          {o.returns.evidence !== "listing" && o.returns.evidence !== "policy" && ". It will ask you before paying."}
        </p>
      )}
      {isRec && rec && <p className="why"><b>Why this one:</b> {rec.reason}{rec.by === "ai" && <span className="ai-tag">AI</span>}</p>}
      {blocked && <p className="wont"><b>Won&apos;t pass:</b> {o.wont_pass!.join(" ")}</p>}
      {children}
    </li>
  );
}

// A cart: one group of options per item. The shopper selects one per item (or skips an item), sees
// the cart total against the limit, and buys them together. Nothing is held until "Buy these".
function CartChoose({ result, buying, onBuy, onEdit }: { result: ShopResult; buying: boolean; onBuy: (picks: { line: number; productId: string; anyway: boolean }[]) => void; onEdit: () => void }) {
  const groups = result.groups ?? [];
  const paid = result.paid ?? {};
  const spent = Object.values(paid).reduce((sum, x) => sum + x.amount, 0);
  const left = groups.filter((g) => !paid[g.line]);
  const passes = (o: Option) => !(o.wont_pass?.length);
  // Start with each item's recommendation, when it can pass.
  const [picked, setPicked] = useState<Record<number, string | null>>(() =>
    Object.fromEntries(groups.map((g) => [g.line, g.recommended && g.options.some((o) => o.product.id === g.recommended!.id && passes(o)) ? g.recommended.id : null])),
  );
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const chosen = left.flatMap((g) => {
    const o = g.options.find((x) => x.product.id === picked[g.line]);
    return o ? [{ line: g.line, o }] : [];
  });
  const total = Math.round(chosen.reduce((sum, x) => sum + x.o.total, 0) * 100) / 100;
  const over = result.limit !== undefined && Math.round((spent + total) * 100) > Math.round(result.limit * 100);
  return (
    <section className="sheet" aria-live="polite" aria-labelledby="cart-title">
      <span className="step" id="cart-title">Choose one per item</span>
      <p className="title">{groups.length} items, bought together</p>
      <p className="sub">Each item is held and checked on its own. Your {result.limit !== undefined ? money(result.limit) : ""} limit covers them together.</p>
      {groups.map((g) => (
        <div key={g.line} role="group" aria-labelledby={`cart-item-${g.line}`}>
          <p className="step" id={`cart-item-${g.line}`}>{g.quantity > 1 ? `${g.quantity} × ` : ""}{cap(g.item)}</p>
          {paid[g.line] ? (
            <div className="flag good"><span className="mark ok" aria-hidden>✓</span><span>Paid {money(paid[g.line].amount)} for {paid[g.line].title}.</span></div>
          ) : g.options.length === 0 ? (
            <p className="sub">Nothing matched your limits for this item, so it will be skipped.</p>
          ) : (
            <ul className="options">
              {g.options.map((o, i) => {
                const isRec = o.product.id === g.recommended?.id && passes(o);
                const selected = picked[g.line] === o.product.id;
                const can = passes(o) || o.can_choose_anyway;
                return (
                  <OptionCard key={o.product.id} o={o} i={i} isRec={isRec} rec={g.recommended}>
                    {can && (
                      <button type="button" className={selected ? "btn primary" : "btn secondary"} aria-pressed={selected} disabled={buying}
                        onClick={() => setPicked((p) => ({ ...p, [g.line]: selected ? null : o.product.id }))}>
                        {selected ? `Selected · ${money(o.total)}` : passes(o) ? `Select · ${money(o.total)}` : `Select anyway · ${money(o.total)}`}
                      </button>
                    )}
                  </OptionCard>
                );
              })}
            </ul>
          )}
          {!paid[g.line] && g.options.length > 0 && picked[g.line] === null && <p className="sub">Not buying {g.item}.</p>}
        </div>
      ))}
      <p className={over ? "alert" : "sub"} role={over ? "alert" : undefined}>
        Together: {money(spent + total)}{spent > 0 ? `, with the ${money(spent)} you already paid,` : ""}{result.limit !== undefined ? ` of your ${money(result.limit)} limit` : ""}.{over ? " Choose cheaper options or skip an item." : ""}
      </p>
      <button type="button" className="btn primary" disabled={buying || over || chosen.length === 0}
        onClick={() => onBuy(chosen.map((x) => ({ line: x.line, productId: x.o.product.id, anyway: !passes(x.o) })))}>
        {buying ? "PayPal is holding…" : chosen.length === 0 ? "Select at least one" : `Buy ${chosen.length === left.length ? (left.length === 1 ? "this" : "these") : `${chosen.length} of ${left.length} items`} · ${money(total)}`}
      </button>
      <p className="sub">PayPal holds the money only after you buy, and charges each item only if its rules check out.</p>
      {result.error && <p role="alert" className="alert">{result.error}</p>}
      <button type="button" className="link" onClick={onEdit}>None of these? Edit request</button>
    </section>
  );
}
