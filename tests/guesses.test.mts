// Run: npm test
// Guesses are the rules the shopper never literally said. If a guess were mistaken for their own
// words, the approval screen would hide the one thing they most need to check.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isGuess, setGuess, guesses } from "../lib/guesses.ts";
import type { Mandate } from "../lib/mandate.ts";

test("a value the shopper said word for word is theirs, not a guess", () => {
  assert.equal(isGuess("size", "8", "size 8"), false);
  assert.equal(isGuess("waterproof", "yes", "Waterproof"), false);
  assert.equal(isGuess("free returns", "yes", "Free returns please"), false);
  assert.equal(isGuess("scent", "unscented", "unscented if you can"), false);
});

test("an interpreted value, or one with no source phrase, is a guess", () => {
  assert.equal(isGuess("color", "black, grey or navy", "nothing too flashy"), true);
  assert.equal(isGuess("scent", "unscented", "no smell"), true);
  assert.equal(isGuess("size", "8", null), true);
});

test("changing a guess makes it the shopper's own words, so it stops being a guess", () => {
  const m = { source_text: "", payment: { amount_range: { max: null } }, ext: { must_haves: [{ attr: "color", value: "black, grey or navy", source_phrase: "nothing too flashy" }], conditions_of_sale: [] } } as unknown as Mandate;
  assert.equal(guesses(m).length, 1);
  const changed = setGuess(m, { list: "must_haves", index: 0 }, "black");
  assert.equal(changed.ext.must_haves[0].value, "black");
  assert.equal(guesses(changed).length, 0);
});

const priced = (source_text: string, max: number) =>
  ({ source_text, payment: { amount_range: { max, currency: "USD", source_phrase: source_text } }, ext: { must_haves: [], conditions_of_sale: [] } }) as unknown as Mandate;

test("a loose price made into a hard limit is a guess; a stated limit is the shopper's own", () => {
  for (const loose of ["shoes around $80", "shoes, about 80 dollars", "shoes ~$80"]) assert.deepEqual(guesses(priced(loose, 80)).map((g) => [g.list, g.value]), [["price", "80"]], loose);
  for (const firm of ["shoes under $80", "shoes, $80 max", "shoes up to $80"]) assert.deepEqual(guesses(priced(firm, 80)), [], firm);
});

test("changing a guessed limit sets the real limit and makes it the shopper's own; nonsense changes nothing", () => {
  const m = priced("shoes around $80", 80);
  const changed = setGuess(m, { list: "price", index: 0 }, "$95.50");
  assert.equal(changed.payment.amount_range.max, 95.5);
  assert.deepEqual(guesses(changed), []);
  for (const bad of ["cheap", "0", "-5"]) assert.equal(setGuess(m, { list: "price", index: 0 }, bad).payment.amount_range.max, 80, bad);
});
