/* On-device model adapter tests (gate G24).
   The browser Prompt API is mocked on globalThis.LanguageModel; nothing here
   reaches the network or a real model. Pure modules (guard, context, validate,
   draft) are tested directly; model.ts is tested through the mock. */
import fs from "node:fs";
import path from "node:path";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CONFIG, ASSISTANT_FLAG_KEY, assistantEnabled, assistantMode } from "../src/config.ts";
import {
  DRAFT_LABEL,
  MAX_INPUT_CHARS,
  MODEL_TIMEOUT_MS,
  canOfferModel,
  fallbackMessage,
  modelEnabled,
} from "../src/assistant/guard.ts";
import { buildMinimalCatalogue, capInput } from "../src/assistant/context.ts";
import {
  DRAFT_TYPES,
  DRAFT_TYPE_LABEL,
  draftFailText,
  normaliseUnit,
  numbersInNote,
  parseMovementDraft,
  validateMovementDraft,
  type DraftCatalogue,
} from "../src/assistant/validate.ts";
import { parseNoteDraft } from "../src/assistant/draft.ts";
import {
  MOVEMENT_SCHEMA,
  ModelError,
  SESSION_OPTIONS,
  destroy,
  draftMovement,
  prepare,
  probe,
  summarise,
  tidy,
} from "../src/assistant/model.ts";

const g = globalThis as unknown as { LanguageModel?: unknown };

function setLm(lm: unknown) {
  if (lm === undefined) delete g.LanguageModel;
  else g.LanguageModel = lm;
}

afterEach(async () => {
  await destroy();
  setLm(undefined);
});

type PromptCall = { text: string; opts?: { signal?: AbortSignal; responseConstraint?: unknown } };

function fakeSession(responder: (text: string, opts?: PromptCall["opts"]) => unknown) {
  const calls: PromptCall[] = [];
  let destroyed = 0;
  const session = {
    async prompt(text: string, opts?: PromptCall["opts"]) {
      calls.push({ text, opts });
      return responder(text, opts);
    },
    destroy() {
      destroyed++;
    },
  };
  return { calls, session, destroyedCount: () => destroyed };
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ModelError) return err.code;
    return `raw:${String(err)}`;
  }
  return "resolved";
}

const items = [
  { id: "cement", name: "Cement", unit: "bags", active: true },
  { id: "gravel", name: "Gravel", unit: "tonnes", active: true },
  { id: "blocks", name: "Blocks", unit: "pcs", active: true },
  { id: "old", name: "Old cement", unit: "bags", active: false },
];
const locations = [
  { id: "sitex", name: "Site X", active: true },
  { id: "store", name: "Store", active: true },
  { id: "yard", name: "Yard", active: true },
  { id: "oldloc", name: "Old Site", active: false },
];
const catalogue: DraftCatalogue = { items, locations };

/* ---- probe --------------------------------------------------------------- */

test("G24 probe — four availability states from the runtime API, never throws", async () => {
  // No API on this browser: unavailable, no throw.
  assert.equal(await probe(), "unavailable");

  // Missing create() is treated as no API at all.
  setLm({ availability: async () => "available" });
  assert.equal(await probe(), "unavailable");

  let seen: unknown = null;
  for (const state of ["available", "downloadable", "downloading", "unavailable"]) {
    setLm({
      availability: async (opts: unknown) => {
        seen = opts;
        return state;
      },
      create: async () => fakeSession(() => "").session,
    });
    assert.equal(await probe(), state);
  }
  assert.deepEqual(seen, SESSION_OPTIONS);

  // Unknown answers and a throwing probe both degrade to unavailable.
  setLm({ availability: async () => "maybe-later", create: async () => ({}) });
  assert.equal(await probe(), "unavailable");
  setLm({
    availability: async () => {
      throw new Error("boom");
    },
    create: async () => ({}),
  });
  assert.equal(await probe(), "unavailable");
});

/* ---- guard + runtime flag ------------------------------------------------ */

test("G24 guard — kill switch, offer rule, draft label and fallback wording", () => {
  assert.equal(MAX_INPUT_CHARS, 1000);
  assert.equal(MODEL_TIMEOUT_MS, 20_000);
  assert.equal(DRAFT_LABEL, "Draft from assistant");

  // Only "on-device" turns the model path on; "rules" and "off" are L0 only.
  assert.equal(modelEnabled("off"), false);
  assert.equal(modelEnabled("rules"), false);
  assert.equal(modelEnabled("on-device"), true);

  assert.equal(canOfferModel("on-device", "available"), true);
  for (const [mode, state] of [
    ["on-device", "downloadable"],
    ["on-device", "downloading"],
    ["on-device", "unavailable"],
    ["rules", "available"],
    ["off", "available"],
  ] as const) {
    assert.equal(canOfferModel(mode, state), false, `${mode}/${state}`);
  }

  assert.equal(
    fallbackMessage("timeout"),
    "The on-device model took too long — nothing changed. Try again or edit by hand."
  );
  assert.equal(fallbackMessage("aborted"), "");
  assert.equal(
    fallbackMessage("failed"),
    "The on-device model could not answer — nothing changed. Try again or edit by hand."
  );
  assert.equal(
    fallbackMessage("unavailable"),
    "The on-device model could not answer — nothing changed. Try again or edit by hand."
  );
});

test("G24 runtime flag — compiled default is rules; storage override switches it without a rebuild", () => {
  assert.equal(CONFIG.features.assistant, "rules");
  assert.equal(assistantMode(), "rules");
  assert.equal(assistantEnabled(), true);

  const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const fake = (value: string | null) => ({
    getItem: (key: string) => (key === ASSISTANT_FLAG_KEY ? value : null),
  });
  const install = (value: unknown) =>
    Object.defineProperty(globalThis, "localStorage", {
      value,
      configurable: true,
      writable: true,
    });
  try {
    install(fake("on-device"));
    assert.equal(assistantMode(), "on-device");
    assert.equal(assistantEnabled(), true);
    assert.equal(modelEnabled(assistantMode()), true);

    install(fake("off"));
    assert.equal(assistantMode(), "off");
    assert.equal(assistantEnabled(), false);
    assert.equal(modelEnabled(assistantMode()), false);

    install(fake("rules"));
    assert.equal(assistantMode(), "rules");
    assert.equal(modelEnabled(assistantMode()), false);

    // Anything that is not one of the three modes is ignored.
    install(fake("on-device-maybe"));
    assert.equal(assistantMode(), "rules");

    // Storage that throws falls back to the compiled flag.
    install({
      getItem() {
        throw new Error("blocked");
      },
    });
    assert.equal(assistantMode(), "rules");
  } finally {
    if (desc) Object.defineProperty(globalThis, "localStorage", desc);
    else delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  }
});

/* ---- context ------------------------------------------------------------- */

test("G24 context — input cap and minimal catalogue", () => {
  assert.equal(capInput("  hello  "), "hello");
  assert.equal(capInput("abc", 2), "ab");
  assert.equal(capInput("   abcdef   ", 4), "abcd");
  const long = "x".repeat(MAX_INPUT_CHARS + 500);
  assert.equal(capInput(long).length, MAX_INPUT_CHARS);

  const mini = buildMinimalCatalogue(catalogue);
  assert.deepEqual(mini, {
    items: [
      { name: "Cement", unit: "bags" },
      { name: "Gravel", unit: "tonnes" },
      { name: "Blocks", unit: "pcs" },
    ],
    locations: [{ name: "Site X" }, { name: "Store" }, { name: "Yard" }],
  });
  // No ids, no inactive rows, nothing about reports or people.
  const json = JSON.stringify(mini);
  assert.doesNotMatch(json, /"id"|isSample|Old cement|Old Site/);
  assert.doesNotMatch(json, /reports|workforce|photo/i);
});

/* ---- prepare (download) -------------------------------------------------- */

test("G24 prepare — user-gesture download reports progress and keeps the session", async () => {
  // No API: cannot prepare, no throw.
  assert.equal(await prepare(), false);

  const s = fakeSession(() => "ok");
  const seenOptions: Record<string, unknown>[] = [];
  let created = 0;
  setLm({
    availability: async () => "downloadable",
    create: async (opts: Record<string, unknown>) => {
      created++;
      seenOptions.push(opts);
      const listeners: ((e: { loaded: number; total: number }) => void)[] = [];
      (opts.monitor as (m: unknown) => void)({
        addEventListener: (_type: string, fn: (e: { loaded: number; total: number }) => void) =>
          listeners.push(fn),
      });
      for (const [loaded, total] of [
        [25, 100],
        [50, 100],
        [100, 100],
      ] as const) {
        for (const fn of listeners) fn({ loaded, total });
      }
      return s.session;
    },
  });

  const progress: number[] = [];
  assert.equal(await prepare({ onProgress: (f) => progress.push(f) }), true);
  assert.deepEqual(seenOptions[0]!.expectedInputs, SESSION_OPTIONS.expectedInputs);
  assert.deepEqual(seenOptions[0]!.expectedOutputs, SESSION_OPTIONS.expectedOutputs);
  assert.deepEqual(progress, [0.25, 0.5, 1, 1]);

  // The prepared session is reused by the next action — no second create().
  assert.equal(await tidy("hello"), "ok");
  assert.equal(created, 1);
  assert.equal(s.calls.length, 1);

  // A failed download returns false quietly.
  await destroy();
  setLm({
    availability: async () => "downloadable",
    create: async () => {
      throw new Error("no space");
    },
  });
  assert.equal(await prepare(), false);
});

/* ---- tidy / summarise / draftMovement ------------------------------------ */

test("G24 tidy and summarise — prompts, trimmed output, input cap", async () => {
  const s = fakeSession((text) => (text.includes("You tidy") ? "  Cleaned note.  " : "Two sentences."));
  setLm({ availability: async () => "available", create: async () => s.session });

  assert.equal(await tidy("  messy   note "), "Cleaned note.");
  assert.equal(s.calls.length, 1);
  assert.match(s.calls[0]!.text, /^You tidy notes for a construction site diary\./);
  assert.match(s.calls[0]!.text, /Do not add weather, hours, names, reasons or any new fact\./);
  assert.ok(s.calls[0]!.text.endsWith("Note:\nmessy   note"));
  assert.equal(s.calls[0]!.opts?.responseConstraint, undefined);
  assert.ok(s.calls[0]!.opts?.signal instanceof AbortSignal);

  assert.equal(await summarise("Cement delivered."), "Two sentences.");
  assert.equal(s.calls.length, 2);
  assert.match(s.calls[1]!.text, /^You summarise a construction site diary\./);
  assert.match(s.calls[1]!.text, /Never invent numbers, names, weather, hours or reasons\./);
  assert.ok(s.calls[1]!.text.endsWith("Notes:\nCement delivered."));
  assert.equal(s.calls[1]!.opts?.responseConstraint, undefined);

  // Input longer than the cap is cut before it reaches the model.
  const long = "y".repeat(MAX_INPUT_CHARS + 200);
  await tidy(long);
  assert.ok(s.calls[2]!.text.endsWith("Note:\n" + "y".repeat(MAX_INPUT_CHARS)));
});

test("G24 draftMovement — schema constraint, raw JSON returned, prompt carries only the minimal catalogue", async () => {
  const raw = JSON.stringify({
    type: "receipt",
    item: "Cement",
    qty: 40,
    unit: "bags",
    location: "Site X",
  });
  const s = fakeSession(() => raw);
  setLm({ availability: async () => "available", create: async () => s.session });

  const note = "received 40 bags cement at Site X";
  const out = await draftMovement(note, buildMinimalCatalogue(catalogue));
  assert.equal(out, raw);
  const call = s.calls[0]!;
  assert.equal(call.opts?.responseConstraint, MOVEMENT_SCHEMA);
  assert.deepEqual((MOVEMENT_SCHEMA as { required: string[] }).required, [
    "type",
    "item",
    "qty",
    "location",
  ]);
  assert.deepEqual(
    (MOVEMENT_SCHEMA as { properties: { type: { enum: string[] } } }).properties.type.enum,
    ["receipt", "issue", "return"]
  );
  assert.match(call.text, /Items: Cement \(bags\); Gravel \(tonnes\); Blocks \(pcs\)/);
  assert.match(call.text, /Locations: Site X; Store; Yard/);
  assert.doesNotMatch(call.text, /Old cement|Old Site/);
  assert.ok(call.text.endsWith(`Note:\n${note}`));

  const parsed = parseMovementDraft(out, note, catalogue);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.draft.itemName, "Cement");
    assert.equal(parsed.draft.qty, 40);
    assert.equal(parsed.draft.locationName, "Site X");
  }
});

/* ---- timeout / abort / failure ------------------------------------------- */

test("G24 timeout and abort — quiet ModelError codes, nothing hangs", async () => {
  const hanging = fakeSession(
    (_text, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
      })
  );
  setLm({ availability: async () => "available", create: async () => hanging.session });

  // Timeout: the adapter aborts the call itself and reports "timeout".
  const started = Date.now();
  assert.equal(await errorCode(tidy("hello", { timeoutMs: 25 })), "timeout");
  assert.ok(Date.now() - started < 2000);

  // External abort while a call is running.
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 10);
  assert.equal(await errorCode(tidy("hello", { signal: ctrl.signal, timeoutMs: 5000 })), "aborted");

  // Already aborted before the call starts.
  const pre = new AbortController();
  pre.abort();
  assert.equal(await errorCode(tidy("hello", { signal: pre.signal })), "aborted");

  // Empty input never reaches the model.
  assert.equal(await errorCode(tidy("   ")), "empty");

  // A plain failure is "failed", not a crash.
  await destroy();
  const failing = fakeSession(() => {
    throw new Error("model crashed");
  });
  setLm({ availability: async () => "available", create: async () => failing.session });
  assert.equal(await errorCode(tidy("hello")), "failed");

  // No API at all.
  await destroy();
  setLm(undefined);
  assert.equal(await errorCode(tidy("hello")), "unavailable");

  // destroy() tears the session down once and is safe to repeat.
  await destroy();
  const fresh = fakeSession(() => "ok");
  setLm({ availability: async () => "available", create: async () => fresh.session });
  assert.equal(await tidy("hello"), "ok");
  await destroy();
  assert.equal(fresh.destroyedCount(), 1);
  await destroy();
  assert.equal(fresh.destroyedCount(), 1);
});

/* ---- validate ------------------------------------------------------------ */

test("G24 validateMovementDraft — schema, catalogue, unit and quantity checks", () => {
  const note = "Received 40 bags of cement at Site X and 2.5 tonnes gravel.";
  const good = { type: "receipt", item: "cement", qty: 40, unit: "bags", location: "site x" };

  assert.deepEqual(validateMovementDraft(good, note, catalogue), {
    ok: true,
    draft: {
      type: "receipt",
      itemId: "cement",
      itemName: "Cement",
      unit: "bags",
      qty: 40,
      locationId: "sitex",
      locationName: "Site X",
    },
  });
  // Quantity as a numeric string and a decimal written in the note are fine.
  const dec = validateMovementDraft(
    { type: "Issue", item: "Gravel", qty: "2.5", unit: "tonnes", location: "Yard" },
    note,
    catalogue
  );
  assert.equal(dec.ok, true);
  if (dec.ok) {
    assert.equal(dec.draft.type, "issue");
    assert.equal(dec.draft.qty, 2.5);
    assert.equal(dec.draft.locationName, "Yard");
  }
  // Unit is optional; the item's own unit is used.
  const noUnit = validateMovementDraft(
    { type: "return", item: "Blocks", qty: 40, location: "Store" },
    note,
    catalogue
  );
  assert.equal(noUnit.ok, true);
  if (noUnit.ok) assert.equal(noUnit.draft.unit, "pcs");

  const fail = (value: unknown, reason: string) =>
    assert.deepEqual(validateMovementDraft(value, note, catalogue), { ok: false, reason }, reason);
  fail(null, "invalid_shape");
  fail([], "invalid_shape");
  fail({ type: "receipt", item: "Cement", qty: 40 }, "invalid_shape");
  fail({ type: "receipt", item: "Cement", qty: true, location: "Site X" }, "invalid_shape");
  fail({ type: "transfer", item: "Cement", qty: 40, location: "Site X" }, "bad_type");
  fail({ type: "receipt", item: "Cement", qty: 0, location: "Site X" }, "bad_qty");
  fail({ type: "receipt", item: "Cement", qty: -40, location: "Site X" }, "bad_qty");
  fail({ type: "receipt", item: "Cement", qty: "abc", location: "Site X" }, "bad_qty");
  fail({ type: "receipt", item: "Cement", qty: 1_000_001, location: "Site X" }, "bad_qty");
  // 41 is a positive amount, but the note says 40.
  fail({ type: "receipt", item: "Cement", qty: 41, location: "Site X" }, "quantity_mismatch");
  fail({ type: "receipt", item: "Timber", qty: 40, location: "Site X" }, "unknown_item");
  fail({ type: "receipt", item: "Old cement", qty: 40, location: "Site X" }, "unknown_item");
  fail({ type: "receipt", item: "Cement", qty: 40, location: "Depot" }, "unknown_location");
  fail({ type: "receipt", item: "Cement", qty: 40, location: "Old Site" }, "unknown_location");
  fail({ type: "receipt", item: "Cement", qty: 40, unit: "tonnes", location: "Site X" }, "unit_mismatch");

  // Extra keys from a chatty model are ignored, not rejected.
  const extra = validateMovementDraft({ ...good, reason: "guess" }, note, catalogue);
  assert.equal(extra.ok, true);

  // JSON parsing and wording.
  assert.deepEqual(parseMovementDraft("{not json", note, catalogue), {
    ok: false,
    reason: "invalid_json",
  });
  assert.equal(parseMovementDraft(`  ${JSON.stringify(good)}\n`, note, catalogue).ok, true);
  assert.deepEqual(numbersInNote("40 bags, 2.5 t and 0"), [40, 2.5, 0]);

  assert.deepEqual(DRAFT_TYPES, ["receipt", "issue", "return"]);
  assert.deepEqual(DRAFT_TYPE_LABEL, { receipt: "Delivery", issue: "Issue", return: "Return" });
  assert.equal(draftFailText("invalid_json"), "The model did not return a readable draft.");
  assert.equal(draftFailText("quantity_mismatch"), "The model's quantity did not match the note.");
  assert.equal(draftFailText("unknown_item"), "The model named an item that is not in the stock list.");
  assert.equal(draftFailText("unknown_location"), "The model named a location that is not in the stock list.");
  assert.equal(draftFailText("unit_mismatch"), "The model used a unit the item does not use.");
  assert.equal(draftFailText("bad_qty"), "The model's quantity was not a positive amount.");
  assert.equal(draftFailText("bad_type"), "The model picked an unsupported movement type.");
  assert.equal(draftFailText("invalid_shape"), "That note could not be read.");
  assert.equal(draftFailText("unclear"), "That note could not be read.");
});

/* ---- rules fallback ------------------------------------------------------ */

test("G24 parseNoteDraft — fixed patterns only, everything else is unclear", () => {
  const ok = (note: string) => {
    const r = parseNoteDraft(note, catalogue);
    assert.equal(r.ok, true, note);
    if (!r.ok) throw new Error("unreachable");
    return r.draft;
  };
  const plus = ok("+40 cement Site X");
  assert.deepEqual(
    [plus.type, plus.itemName, plus.qty, plus.unit, plus.locationName],
    ["receipt", "Cement", 40, "bags", "Site X"]
  );

  const minus = ok("−5 bags cement at Site X");
  assert.deepEqual(
    [minus.type, minus.itemName, minus.qty, minus.unit, minus.locationName],
    ["issue", "Cement", 5, "bags", "Site X"]
  );

  const received = ok("  received   40 bags of cement at Site X ");
  assert.deepEqual(
    [received.type, received.itemName, received.qty, received.locationName],
    ["receipt", "Cement", 40, "Site X"]
  );

  const issued = ok("issued 4 pcs Blocks to Yard");
  assert.deepEqual(
    [issued.type, issued.itemName, issued.qty, issued.unit, issued.locationName],
    ["issue", "Blocks", 4, "pcs", "Yard"]
  );

  const returned = ok("returned 2 bags cement from Site X");
  assert.deepEqual([returned.type, returned.qty, returned.locationName], ["return", 2, "Site X"]);

  const decimal = ok("+2.5 tonnes gravel Store");
  assert.deepEqual([decimal.qty, decimal.unit, decimal.itemName], [2.5, "tonnes", "Gravel"]);

  for (const note of [
    "",
    "   ",
    "cement Site X",
    "10 bags cement at Site X",
    "received cement at Site X",
    "received 40 bags of cement at Nowhere",
    "received 40 bags of old cement at Site X",
    "received 40 tonnes cement at Site X",
    "received 40 bags timber at Site X",
    "telephoned the office about the pour",
  ]) {
    assert.deepEqual(parseNoteDraft(note, catalogue), { ok: false, reason: "unclear" }, note);
  }
});

test("G30 note parser — more verbs, unit spellings and trailing punctuation", () => {
  const ok = (note: string) => {
    const r = parseNoteDraft(note, catalogue);
    assert.equal(r.ok, true, note);
    if (!r.ok) throw new Error("unreachable");
    return r.draft;
  };
  const line = (note: string) => {
    const d = ok(note);
    return [d.type, d.itemName, d.qty, d.unit, d.locationName];
  };

  assert.deepEqual(line("took 4 pcs blocks from Yard"), ["issue", "Blocks", 4, "pcs", "Yard"]);
  assert.deepEqual(line("used 2 bag cement at Site X."), ["issue", "Cement", 2, "bags", "Site X"]);
  assert.deepEqual(line("delivered 2 tonnes of gravel at Store"), ["receipt", "Gravel", 2, "tonnes", "Store"]);
  assert.deepEqual(line("got 10 bags cement into Store!"), ["receipt", "Cement", 10, "bags", "Store"]);
  assert.deepEqual(line("consumed 3 pc blocks at Yard"), ["issue", "Blocks", 3, "pcs", "Yard"]);
  assert.deepEqual(line("sent 6 bags cement to Site X;"), ["issue", "Cement", 6, "bags", "Site X"]);
  assert.deepEqual(line("returned 1 tonne gravel to Store"), ["return", "Gravel", 1, "tonnes", "Store"]);
  assert.deepEqual(line("+40 cement Site X."), ["receipt", "Cement", 40, "bags", "Site X"]);

  // Still refuses to guess: wrong unit, unknown names, no verb.
  for (const note of [
    "took 4 tonnes blocks from Yard",
    "used 2 bags cement at Nowhere",
    "delivered 2 bags timber at Store",
    "left 4 bags cement at Site X",
    "brought 4 bags cement at Site X",
  ]) {
    assert.deepEqual(parseNoteDraft(note, catalogue), { ok: false, reason: "unclear" }, note);
  }

  // Unit spellings: normaliseUnit maps variants to the catalogue spelling only.
  assert.equal(normaliseUnit("bag"), "bags");
  assert.equal(normaliseUnit("Bags"), "bags");
  assert.equal(normaliseUnit("ton"), "tonnes");
  assert.equal(normaliseUnit("piece"), "pcs");
  assert.equal(normaliseUnit("m³"), "m³");
  assert.equal(normaliseUnit("widgets"), "");

  // A model draft using a spelling variant of the item's unit is accepted.
  const note = "received 40 bags cement at Site X";
  const spelled = validateMovementDraft(
    { type: "receipt", item: "Cement", qty: 40, unit: "bag", location: "Site X" },
    note,
    catalogue
  );
  assert.equal(spelled.ok, true);
  const wrong = validateMovementDraft(
    { type: "receipt", item: "Cement", qty: 40, unit: "pcs", location: "Site X" },
    note,
    catalogue
  );
  assert.deepEqual(wrong, { ok: false, reason: "unit_mismatch" });
});

/* ---- static guardrails --------------------------------------------------- */

test("G24 confirm-before-write and static guardrails — one lazy adapter, one write path on Confirm", () => {
  const srcDir = path.resolve(process.cwd(), "src");
  const assistantDir = path.join(srcDir, "assistant");
  const read = (rel: string) => fs.readFileSync(path.join(srcDir, rel), "utf8");
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : [full];
    });

  // Only the adapter knows the Prompt API.
  const modelApi = /LanguageModel|languageModel|responseConstraint/;
  const owners = walk(srcDir)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .filter((f) => modelApi.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(srcDir, f).replace(/\\/g, "/"));
  assert.deepEqual(owners, ["assistant/model.ts"]);

  // No hardcoded browser/version/VRAM/GPU checks anywhere in the assistant.
  for (const f of walk(assistantDir)) {
    const s = fs.readFileSync(f, "utf8");
    const name = path.basename(f);
    assert.doesNotMatch(s, /navigator\.userAgent|userAgentData|deviceMemory|hardwareConcurrency|getBattery|requestAdapter|VRAM|vram/i, name);
  }

  // The adapter, validator, rules parser, context and confirm card never
  // import Dexie or the ledger: they cannot write.
  for (const f of ["model.ts", "validate.ts", "draft.ts", "context.ts", "guard.ts", "ConfirmDraft.tsx", "router.ts"]) {
    const s = read(`assistant/${f}`);
    assert.doesNotMatch(s, /register\/ledger|from "\.\.\/db"|dexie|db\.\w+\.(put|add|update|delete)/, f);
    assert.doesNotMatch(s, /\b(recordMovement|db\.reports|stockMovements)\b/, f);
  }

  // The sheet imports the ledger once and calls recordMovement once — inside
  // confirmDraft, which only the Confirm button wires.
  const sheet = read("assistant/AssistantSheet.tsx");
  assert.equal((sheet.match(/recordMovement\(/g) ?? []).length, 1);
  const start = sheet.indexOf("const confirmDraft = async () => {");
  const end = sheet.indexOf("const useText = async () => {");
  const callAt = sheet.indexOf("recordMovement(");
  assert.ok(start > 0 && end > start && callAt > start && callAt < end);
  assert.equal((sheet.match(/onConfirm=/g) ?? []).length, 1);
  assert.match(read("assistant/ConfirmDraft.tsx"), /onClick=\{onConfirm\}/);

  // Lazy load: the only reference to the adapter is import("./model"), after
  // the flag check; the adapter is not statically imported anywhere.
  assert.equal((sheet.match(/void import\("\.\/model"\)/g) ?? []).length, 1);
  assert.equal((sheet.match(/typeof import\("\.\/model"\)/g) ?? []).length, 1);
  assert.match(
    sheet,
    /if \(!modelEnabled\(assistantMode\(\)\)\) \{[\s\S]*?return;[\s\S]{0,400}?void import\("\.\/model"\)/
  );
  const staticImporters = walk(srcDir)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .filter((f) => /from\s+["'][^"']*\/model(?:\.ts)?["']/.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(srcDir, f));
  assert.deepEqual(staticImporters, []);
});
