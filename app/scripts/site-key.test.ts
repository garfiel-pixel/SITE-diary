import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSiteKey,
  normaliseShift,
  shiftRank,
  shiftLabel,
  SITE_KEY_VERSION,
  UNASSIGNED_SITE_KEY,
} from "../src/lib/siteKey.ts";

test("normalizeSiteKey — worked examples from the plan", () => {
  assert.equal(
    normalizeSiteKey("Hatfield Road Rehab", "Site X"),
    "hatfield road rehab::site x"
  );
  assert.equal(
    normalizeSiteKey("hatfield road rehab", "  site-x.  "),
    "hatfield road rehab::site x"
  );
  assert.equal(
    normalizeSiteKey("Hatfield Road Rehab", "Site X Phase 2"),
    "hatfield road rehab::site x phase 2"
  );
  assert.notEqual(
    normalizeSiteKey("Hatfield Road Rehab", "Site X"),
    normalizeSiteKey("Hatfield Road Rehab", "Site X Phase 2")
  );
  assert.equal(normalizeSiteKey("Hatfield & Co", "Yard"), "hatfield and co::yard");
  assert.equal(normalizeSiteKey("", "Site X"), "::site x");
  assert.equal(normalizeSiteKey("", ""), UNASSIGNED_SITE_KEY);
});

test("normalizeSiteKey — casing, punctuation, spacing and Unicode do not split a site", () => {
  const variants = ["Site X", "site x", "SITE-X", "Site/X", "Site  X.", " Site\tX\n"];
  const keys = new Set(variants.map((v) => normalizeSiteKey("Proj", v)));
  assert.equal(keys.size, 1);
  assert.equal([...keys][0], "proj::site x");

  assert.equal(
    normalizeSiteKey("Proj", "Site X — Phase 2"),
    "proj::site x phase 2"
  );
  // NFKC folds full-width characters before lowercasing.
  assert.equal(normalizeSiteKey("ＰＲＯＪ", "ＳＩＴＥ　Ｘ"), "proj::site x");
  // Ampersand becomes the word "and"; other symbols become spaces.
  assert.equal(normalizeSiteKey("A&B", "C+D"), "a and b::c d");
});

test("normalizeSiteKey — blank project keeps the :: prefix, blank site still has a key", () => {
  assert.equal(normalizeSiteKey("   ", "Yard"), "::yard");
  assert.equal(normalizeSiteKey("Proj", "   "), "proj::");
  assert.equal(normalizeSiteKey("Proj", ""), "proj::");
});

test("shift helpers", () => {
  assert.equal(SITE_KEY_VERSION, 1);
  assert.equal(normaliseShift("night"), "night");
  assert.equal(normaliseShift("day"), "day");
  assert.equal(normaliseShift(undefined), "day");
  assert.equal(normaliseShift("bogus"), "day");
  assert.equal(shiftRank("day"), 0);
  assert.equal(shiftRank("night"), 1);
  assert.equal(shiftLabel("day"), "Day shift");
  assert.equal(shiftLabel("night"), "Night shift");
});
