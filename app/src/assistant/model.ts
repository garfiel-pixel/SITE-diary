/* On-device model adapter (A2, gate G24). The ONLY module that touches the
   browser Prompt API. It is loaded through dynamic import() from the
   assistant sheet when features.assistant = "on-device"; no component
   imports it statically and no model weights are bundled or precached.
   Runtime feature detection only: no user-agent, browser version, memory or
   GPU checks anywhere. A failed probe or call always degrades to L0. */
import type { MinimalCatalogue } from "./context.ts";
import type { ModelAvailability } from "./types.ts";
import { MAX_INPUT_CHARS, MODEL_TIMEOUT_MS } from "./guard.ts";

export type { ModelAvailability } from "./types.ts";

const MODEL_IDLE_MS = 60_000;

/** The same options are passed to availability() and create(). */
export const SESSION_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }],
} as const;

/** JSON schema for a movement draft (passed as responseConstraint). */
export const MOVEMENT_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["receipt", "issue", "return"] },
    item: { type: "string" },
    qty: { type: "number" },
    unit: { type: "string" },
    location: { type: "string" },
  },
  required: ["type", "item", "qty", "location"],
  additionalProperties: false,
} as const;

export type ModelErrorCode = "unavailable" | "empty" | "timeout" | "aborted" | "failed";

export class ModelError extends Error {
  code: ModelErrorCode;
  constructor(code: ModelErrorCode) {
    super(code);
    this.name = "ModelError";
    this.code = code;
  }
}

export interface PromptSession {
  prompt(
    text: string,
    options?: { signal?: AbortSignal; responseConstraint?: unknown }
  ): Promise<string>;
  destroy?(): void | Promise<void>;
}

interface DownloadEvent {
  loaded: number;
  total: number;
}

interface DownloadMonitor {
  addEventListener(type: "downloadprogress", listener: (e: DownloadEvent) => void): void;
}

export interface PromptApi {
  availability(options?: object): Promise<string>;
  create(options?: object): Promise<PromptSession>;
}

function api(): PromptApi | undefined {
  const g = globalThis as unknown as { LanguageModel?: PromptApi };
  const lm = g.LanguageModel;
  if (!lm || typeof lm.availability !== "function" || typeof lm.create !== "function") {
    return undefined;
  }
  return lm;
}

/** Runtime probe. Never throws; an unknown answer is "unavailable". */
export async function probe(): Promise<ModelAvailability> {
  const lm = api();
  if (!lm) return "unavailable";
  try {
    const raw = await lm.availability(SESSION_OPTIONS);
    if (
      raw === "available" ||
      raw === "downloadable" ||
      raw === "downloading" ||
      raw === "unavailable"
    ) {
      return raw;
    }
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

/* ---- one shared session, destroyed after idle --------------------------- */

let shared: PromptSession | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    void destroy();
  }, MODEL_IDLE_MS);
  // Node tests import this module; don't hold the process open.
  (idleTimer as unknown as { unref?: () => void }).unref?.();
}

export async function destroy(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  const s = shared;
  shared = null;
  try {
    await s?.destroy?.();
  } catch {
    /* already gone */
  }
}

async function getSession(signal?: AbortSignal): Promise<PromptSession> {
  if (shared) return shared;
  const lm = api();
  if (!lm) throw new ModelError("unavailable");
  const created = await lm.create({ ...SESSION_OPTIONS, ...(signal ? { signal } : {}) });
  shared = created;
  scheduleIdle();
  return created;
}

/* ---- download (user gesture) with progress ------------------------------ */

export async function prepare(options: {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
} = {}): Promise<boolean> {
  const lm = api();
  if (!lm) return false;
  try {
    const session = await lm.create({
      ...SESSION_OPTIONS,
      ...(options.signal ? { signal: options.signal } : {}),
      monitor(monitor: DownloadMonitor) {
        monitor.addEventListener("downloadprogress", (e) => {
          const total = Number(e.total) || 0;
          const fraction = total > 0 ? Math.max(0, Math.min(1, Number(e.loaded) / total)) : 0;
          options.onProgress?.(fraction);
        });
      },
    });
    // The download is finished; keep the session for the next action.
    shared = session;
    scheduleIdle();
    options.onProgress?.(1);
    return true;
  } catch {
    return false;
  }
}

/* ---- prompting with timeout and abort ----------------------------------- */

interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  responseConstraint?: unknown;
}

/** Trim and cut user text (never the prompt wrapper) before prompting. */
function capText(text: string): string {
  const capped = text.trim().slice(0, MAX_INPUT_CHARS);
  if (!capped) throw new ModelError("empty");
  return capped;
}

async function runPrompt(text: string, opts: RunOptions = {}): Promise<string> {
  const capped = text.trim();
  if (!capped) throw new ModelError("empty");
  if (!api()) throw new ModelError("unavailable");
  if (opts.signal?.aborted) throw new ModelError("aborted");

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? MODEL_TIMEOUT_MS);
  try {
    const session = await getSession(ctrl.signal);
    const out = await session.prompt(capped, {
      signal: ctrl.signal,
      ...(opts.responseConstraint ? { responseConstraint: opts.responseConstraint } : {}),
    });
    scheduleIdle();
    return String(out ?? "").trim();
  } catch (err) {
    if (err instanceof ModelError) throw err;
    if (opts.signal?.aborted) throw new ModelError("aborted");
    if (ctrl.signal.aborted) throw new ModelError("timeout");
    throw new ModelError("failed");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/* ---- the three L1 actions ------------------------------------------------ */

export function tidyPrompt(text: string): string {
  return [
    "You tidy notes for a construction site diary.",
    "Fix spelling, punctuation and capitalisation only.",
    "Keep every fact, number, name and unit exactly as written.",
    "Do not add weather, hours, names, reasons or any new fact.",
    "Keep line breaks and lists as they are; never translate, summarise or drop a number or unit.",
    "If the note is already clean, return it unchanged.",
    "Return only the corrected text.",
    "",
    "Note:",
    text,
  ].join("\n");
}

export function summarisePrompt(text: string): string {
  return [
    "You summarise a construction site diary.",
    "Write 2 to 3 short plain sentences using only facts in the notes.",
    "Never invent numbers, names, weather, hours or reasons.",
    "Write for a site manager reading on a phone: no lists, no headings, no advice.",
    "If the notes are empty, return an empty string.",
    "Return only the summary.",
    "",
    "Notes:",
    text,
  ].join("\n");
}

export function draftPrompt(note: string, catalogue: MinimalCatalogue): string {
  return [
    "You turn one site note into a single stock movement draft.",
    "Return only JSON with keys type, item, qty, unit, location.",
    'type is "receipt", "issue" or "return".',
    "item and location must be copied from the lists below; never guess one that is not listed.",
    "qty must be the number written in the note; never invent, round or change an amount.",
    "If the note has no clear quantity, return qty 0 instead of guessing.",
    "Use the unit shown in the item list when the note does not name a unit.",
    `Items: ${catalogue.items.map((i) => `${i.name} (${i.unit})`).join("; ")}`,
    `Locations: ${catalogue.locations.map((l) => l.name).join("; ")}`,
    "",
    "Note:",
    note,
  ].join("\n");
}

export async function tidy(text: string, opts: RunOptions = {}): Promise<string> {
  return runPrompt(tidyPrompt(capText(text)), opts);
}

export async function summarise(text: string, opts: RunOptions = {}): Promise<string> {
  return runPrompt(summarisePrompt(capText(text)), opts);
}

/** Returns the raw JSON text the model produced; validate.ts checks it. */
export async function draftMovement(
  note: string,
  catalogue: MinimalCatalogue,
  opts: RunOptions = {}
): Promise<string> {
  return runPrompt(draftPrompt(capText(note), catalogue), {
    ...opts,
    responseConstraint: MOVEMENT_SCHEMA,
  });
}
