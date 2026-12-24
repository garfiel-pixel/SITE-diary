/* Assistant sheet (A1 gate G23 + A2 gate G24).
   L0: three rules buttons answered straight from the dashboard snapshot
   (no model, no network). L1: optional on-device model actions (Tidy notes,
   Summarise today, Log from a note) offered only when features.assistant =
   "on-device" AND the runtime probe reports the model available. The model
   adapter is loaded through dynamic import() only; nothing is saved without
   an explicit Confirm tap. */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { assistantMode } from "../config";
import { db, todayISO, type Report } from "../db";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../register/types";
import { buildDashboard } from "../register/selectors";
import { recordMovement } from "../register/ledger";
import { fmtQty } from "../register/format";
import { SheetWrap } from "../components/SheetWrap";
import {
  ASK_EXAMPLES,
  ASSISTANT_NOTE,
  L0_ACTIONS,
  askAssistant,
  runAssistantAction,
  type AskAnswer,
  type AssistantActionId,
} from "./router";
import { buildFacts, groundModelTurn, turnMatchesSnapshot } from "./answer";
import { recentTurns, toMessages } from "./conversation";
import { DRAFT_LABEL, MAX_INPUT_CHARS, fallbackMessage, modelEnabled } from "./guard";
import type { ModelAvailability } from "./types";
import { buildMinimalCatalogue, capInput } from "./context";
import { parseNoteDraft } from "./draft";
import {
  DRAFT_TYPE_LABEL,
  draftFailText,
  parseMovementDraft,
  type DraftCatalogue,
  type DraftResult,
  type MovementDraft,
} from "./validate";
import { ConfirmDraft } from "./ConfirmDraft";

type ModelModule = typeof import("./model");

interface AssistantData {
  items: StockItem[];
  locations: StockLocation[];
  levels: StockLevel[];
  balances: StockBalance[];
  movements: StockMovement[];
  counts: StockCount[];
  reports: Report[];
}

interface TextDraft {
  kind: "tidy" | "summarise";
  text: string;
  original: string;
}

interface ConversationTurn {
  id: string;
  question: string;
  answer: AskAnswer;
  source: "rules" | "model";
  /** Facts block a model answer was validated against (live-snapshot check). */
  factsKey?: string;
}

const FIELD = {
  border: "1px solid var(--rule)",
  borderRadius: 12,
  background: "var(--field)",
} as const;

/* Memoised: while closed it skips re-renders of the screen behind it (pass a
   stable onClosed, e.g. a useCallback). */
export const AssistantSheet = memo(function AssistantSheet({
  opened,
  onClosed,
  noteText,
  onUseNote,
}: {
  opened: boolean;
  onClosed: () => void;
  /** Diary only: the note being tidied (prefills the L1 input). */
  noteText?: string;
  /** Diary only: accept a tidy/summarise draft into the note field. */
  onUseNote?: (next: string, previous: string) => void;
}) {
  // Only read the tables while the sheet is open: a closed assistant adds no
  // live queries or dashboard work to the screen behind it.
  const data = useLiveQuery<AssistantData | undefined>(async () => {
    if (!opened) return undefined;
    const [items, locations, levels, balances, movements, counts, reports] =
      await Promise.all([
        db.stockItems.toArray(),
        db.stockLocations.toArray(),
        db.stockLevels.toArray(),
        db.stockBalances.toArray(),
        db.stockMovements.toArray(),
        db.stockCounts.toArray(),
        db.reports.toArray(),
      ]);
    return { items, locations, levels, balances, movements, counts, reports };
  }, [opened]);

  const [answerId, setAnswerId] = useState<AssistantActionId | null>(null);
  const [askInput, setAskInput] = useState("");
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [asking, setAsking] = useState(false);
  const [askNotice, setAskNotice] = useState("");

  // ---- L1 state ---------------------------------------------------------
  const [modelState, setModelState] = useState<"off" | "checking" | ModelAvailability>("checking");
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [moveDraft, setMoveDraft] = useState<MovementDraft | null>(null);
  const [moveNote, setMoveNote] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [l1Error, setL1Error] = useState("");
  const modelRef = useRef<ModelModule | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const askAbortRef = useRef<AbortController | null>(null);
  const turnSeq = useRef(0);
  const noteTextRef = useRef(noteText);
  noteTextRef.current = noteText;

  useEffect(() => {
    if (!opened) {
      abortRef.current?.abort();
      abortRef.current = null;
      askAbortRef.current?.abort();
      askAbortRef.current = null;
      const mod = modelRef.current;
      modelRef.current = null;
      if (mod) void mod.destroy();
      setAnswerId(null);
      setAskInput("");
      setTurns([]);
      setAsking(false);
      setAskNotice("");
      setInput("");
      setBusy(null);
      setTextDraft(null);
      setMoveDraft(null);
      setMoveNote("");
      setDraftError(null);
      setStatus("");
      setL1Error("");
      setDownloadProgress(null);
      setPreparing(false);
      setModelState("checking");
      return;
    }
    setInput(noteTextRef.current ?? "");
    if (!modelEnabled(assistantMode())) {
      setModelState("off");
      return;
    }
    let alive = true;
    setModelState("checking");
    // Lazy: the adapter chunk is fetched only when the flag is on-device and
    // the sheet is opened.
    void import("./model")
      .then(async (mod) => {
        if (!alive) return;
        modelRef.current = mod;
        const state = await mod.probe();
        if (alive) {
          setModelState(state);
          if (state === "available") mod.retain();
        }
      })
      .catch(() => {
        if (alive) setModelState("unavailable");
      });
    return () => {
      alive = false;
      abortRef.current?.abort();
      askAbortRef.current?.abort();
    };
  }, [opened]);

  const today = todayISO();
  const snap = useMemo(
    () =>
      data
        ? buildDashboard({
            items: data.items,
            locations: data.locations,
            levels: data.levels,
            balances: data.balances,
            movements: data.movements,
            counts: data.counts,
            reports: data.reports,
            today,
            now: Date.now(),
          })
        : null,
    [data, today]
  );

  // Recomputed from the live snapshot so an open answer updates when stock
  // or diaries change underneath it.
  const answer = answerId && snap ? runAssistantAction(answerId, snap) : null;
  // Rules-sourced turns and model turns whose facts no longer match the live
  // snapshot recompute from the live snapshot, so an open answer never shows
  // numbers that have changed underneath it.
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const shownTurns = useMemo(
    () =>
      snap
        ? turns.map((t) =>
            t.source === "model" && turnMatchesSnapshot(t, snap)
              ? t
              : { ...t, answer: askAssistant(t.question, snap), source: "rules" as const, factsKey: undefined }
          )
        : turns,
    [turns, snap]
  );
  const latest = shownTurns.length ? shownTurns[shownTurns.length - 1]! : null;
  const earlier = shownTurns.slice(0, -1);

  const clearConversation = () => {
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    setAsking(false);
    setTurns([]);
    setAskNotice("");
  };

  const askNow = (text: string) => {
    const startSnap = snapRef.current;
    if (asking || !startSnap) return;
    const q = capInput(text);
    setAskInput(q);
    setAnswerId(null);
    setAskNotice("");
    const rule = askAssistant(q, startSnap);
    const mod = modelRef.current;
    const useModel =
      modelState === "available" && !!mod && q.trim().length > 0 && rule.intent !== "help";
    const id = `t${++turnSeq.current}`;
    if (!useModel) {
      setTurns((prev) => [...prev, { id, question: q, answer: rule, source: "rules" }]);
      return;
    }
    const facts = buildFacts(startSnap);
    const history = toMessages(
      recentTurns(
        shownTurns.map((t) => ({ question: t.question, answer: t.answer.text }))
      )
    );
    setAsking(true);
    const ctrl = new AbortController();
    askAbortRef.current = ctrl;
    void (async () => {
      try {
        const raw = await mod.chat(q, facts, history, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        // Validate against the snapshot as it is now, not when the question
        // was asked: facts may have changed while the model was thinking.
        const live = snapRef.current ?? startSnap;
        const grounded = groundModelTurn(raw, q, live);
        setTurns((prev) => [...prev, { id, question: q, ...grounded }]);
        if (grounded.source !== "model") {
          setAskNotice(
            raw.trim()
              ? "The model’s answer did not match the numbers on this phone — showing the live rules answer instead."
              : "The model returned nothing — showing the live rules answer instead."
          );
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code: unknown }).code)
            : "failed";
        const live = snapRef.current ?? startSnap;
        setTurns((prev) => [
          ...prev,
          { id, question: q, answer: askAssistant(q, live), source: "rules" },
        ]);
        setAskNotice(
          code === "timeout"
            ? "The on-device model took too long — answered from the live numbers instead."
            : "The on-device model could not answer — answered from the live numbers instead."
        );
      } finally {
        if (askAbortRef.current === ctrl) askAbortRef.current = null;
        setAsking(false);
      }
    })();
  };

  // ---- L1 handlers ------------------------------------------------------

  const prepareModel = async () => {
    const mod = modelRef.current;
    if (!mod || preparing) return;
    setPreparing(true);
    setDownloadProgress(null);
    setL1Error("");
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const ok = await mod.prepare({
      signal: ctrl.signal,
      onProgress: (f) => {
        if (!ctrl.signal.aborted) setDownloadProgress(f);
      },
    });
    if (abortRef.current === ctrl) abortRef.current = null;
    setPreparing(false);
    if (ctrl.signal.aborted) return;
    if (!ok) {
      setL1Error("The model could not be prepared on this device.");
      return;
    }
    const next = await mod.probe();
    if (next === "available") mod.retain();
    setModelState(next === "available" ? "available" : next);
  };

  const runText = async (kind: "tidy" | "summarise") => {
    const mod = modelRef.current;
    if (!mod || busy) return;
    const text = capInput(input);
    if (!text) {
      setL1Error("Type or paste a note first.");
      return;
    }
    setL1Error("");
    setStatus("");
    setTextDraft(null);
    setMoveDraft(null);
    setDraftError(null);
    setBusy(kind);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const out =
        kind === "tidy"
          ? await mod.tidy(text, { signal: ctrl.signal })
          : await mod.summarise(text, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (!out) {
        setL1Error(fallbackMessage("failed"));
        return;
      }
      setTextDraft({ kind, text: out, original: text });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code: unknown }).code)
          : "failed";
      const msg = fallbackMessage(code);
      if (msg) setL1Error(msg);
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setBusy((b) => (b === kind ? null : b));
    }
  };

  const runNote = async () => {
    const mod = modelRef.current;
    if (!mod || busy || !data) return;
    const note = capInput(input);
    if (!note) {
      setL1Error("Type a note first, for example: received 40 bags cement at Site X.");
      return;
    }
    setL1Error("");
    setStatus("");
    setTextDraft(null);
    setMoveDraft(null);
    setDraftError(null);
    const catalogue: DraftCatalogue = { items: data.items, locations: data.locations };
    setBusy("note");
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      let raw = "";
      let modelFailed: string | null = null;
      try {
        raw = await mod.draftMovement(note, buildMinimalCatalogue(catalogue), {
          signal: ctrl.signal,
        });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        modelFailed =
          err && typeof err === "object" && "code" in err
            ? String((err as { code: unknown }).code)
            : "failed";
      }
      if (ctrl.signal.aborted) return;

      let reason: string | null = null;
      if (!modelFailed && raw) {
        const parsed: DraftResult = parseMovementDraft(raw, note, catalogue);
        if (parsed.ok) {
          setMoveDraft(parsed.draft);
          setMoveNote(note);
          setStatus("Draft from the on-device model — check it before saving.");
          return;
        }
        reason = draftFailText(parsed.reason);
      }

      // Rules fallback: the same fixed patterns as L0, always shown as a
      // draft; anything unclear points at the movement sheet.
      const rules = parseNoteDraft(note, catalogue);
      if (rules.ok) {
        setMoveDraft(rules.draft);
        setMoveNote(note);
        setStatus(
          modelFailed === "timeout"
            ? "The model took too long — draft made from a fixed pattern instead."
            : "Draft made from a fixed pattern — check it before saving."
        );
        return;
      }
      const why = modelFailed ? fallbackMessage(modelFailed) : (reason ?? "");
      setL1Error(
        [why, "Couldn't read that note — use Add movement in the register."]
          .filter(Boolean)
          .join(" ")
      );
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setBusy((b) => (b === "note" ? null : b));
    }
  };

  const confirmDraft = async () => {
    if (!moveDraft || busy) return;
    setBusy("confirm");
    setDraftError(null);
    const res = await recordMovement({
      itemId: moveDraft.itemId,
      locationId: moveDraft.locationId,
      type: moveDraft.type,
      qty: moveDraft.qty,
      note: `From note: ${moveNote}`.slice(0, 240),
    });
    setBusy((b) => (b === "confirm" ? null : b));
    if (!res.ok) {
      setDraftError(
        res.reason === "negative_stock"
          ? "Not enough stock on hand for that issue — edit the draft or use the movement sheet."
          : "Could not save this movement — check the draft and try again."
      );
      return;
    }
    const saved = moveDraft;
    setMoveDraft(null);
    setDraftError(null);
    setInput("");
    setStatus(
      `Saved ${DRAFT_TYPE_LABEL[saved.type]} · ${fmtQty(saved.qty)} ${saved.unit} at ${saved.locationName}.`
    );
  };

  const useText = async () => {
    if (!textDraft) return;
    if (onUseNote) {
      onUseNote(textDraft.text, noteTextRef.current ?? textDraft.original);
      setInput(textDraft.text);
      setTextDraft(null);
      setStatus("Notes updated from the assistant draft. The original is in Undo.");
      return;
    }
    try {
      await navigator.clipboard.writeText(textDraft.text);
      setStatus("Draft copied — paste it where you need it.");
    } catch {
      setStatus("Copy failed — select the draft text and copy it by hand.");
    }
  };

  const l1Visible =
    modelState === "available" ||
    modelState === "downloadable" ||
    modelState === "downloading";

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Assistant">
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <span className="font-display text-2xl">Assistant</span>
        <span
          className="text-xs"
          data-testid="assistant-mode"
          style={{ color: "var(--muted)" }}
        >
          {modelState === "available"
            ? "On-device · offline"
            : "Rules · offline"}
        </span>
      </div>
      <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
        What do you need?
      </p>

      <div className="flex flex-col gap-2 mb-3">
        {L0_ACTIONS.map((action) => (
          <button
            key={action.id}
            type="button"
            className="chip w-full justify-center"
            data-testid={`assistant-action-${action.id}`}
            aria-pressed={answerId === action.id}
            onClick={() => {
              askAbortRef.current?.abort();
              askAbortRef.current = null;
              setAsking(false);
              setTurns([]);
              setAskNotice("");
              setAnswerId(action.id);
            }}
          >
            {action.label}
          </button>
        ))}
      </div>

      {snap === null ? (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Loading numbers…
        </p>
      ) : latest ? (
        <>
          {earlier.length > 0 && (
            <div
              data-testid="assistant-conversation"
              className="flex flex-col gap-2 mb-2"
            >
              {earlier.map((turn) => (
                <div key={turn.id} data-testid="assistant-turn" className="p-3" style={FIELD}>
                  <p
                    className="text-xs font-semibold mb-1"
                    style={{ color: "var(--muted)" }}
                  >
                    You
                  </p>
                  <p
                    data-testid="assistant-turn-question"
                    className="text-sm mb-2"
                    style={{
                      margin: 0,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      color: "var(--text)",
                    }}
                  >
                    {turn.question || "(empty)"}
                  </p>
                  <p
                    className="text-xs font-semibold mb-1"
                    style={{ color: "var(--muted)" }}
                  >
                    {turn.answer.title}
                  </p>
                  <pre
                    data-testid="assistant-turn-text"
                    className="text-sm"
                    style={{
                      margin: 0,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      fontFamily: "inherit",
                      color: "var(--text)",
                    }}
                  >
                    {turn.answer.text}
                  </pre>
                </div>
              ))}
            </div>
          )}
          <div
            role="status"
            aria-live="polite"
            data-testid="assistant-ask-answer"
            data-intent={latest.answer.intent}
            data-source={latest.source}
            className="p-3"
            style={FIELD}
          >
            <p
              className="text-xs font-semibold mb-1"
              style={{ color: "var(--muted)" }}
            >
              {latest.answer.title}
            </p>
            <pre
              data-testid="assistant-ask-text"
              className="text-sm"
              style={{
                margin: 0,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                fontFamily: "inherit",
                color: "var(--text)",
              }}
            >
              {latest.answer.text}
            </pre>
            <p
              data-testid="assistant-ask-source"
              className="text-xs mt-2"
              style={{ color: "var(--muted)" }}
            >
              {latest.source === "model"
                ? "On-device answer · checked against live numbers."
                : "Rules answer · from live numbers."}
            </p>
          </div>
          {asking && (
            <p
              role="status"
              data-testid="assistant-ask-thinking"
              className="text-sm mt-2"
              style={{ color: "var(--muted)" }}
            >
              Thinking…
            </p>
          )}
          {askNotice && (
            <p
              role="status"
              data-testid="assistant-ask-notice"
              className="text-xs mt-2"
              style={{ color: "var(--muted)" }}
            >
              {askNotice}
            </p>
          )}
          <div className="flex gap-2 flex-wrap mt-2">
            <button
              type="button"
              className="chip"
              data-testid="assistant-ask-clear"
              disabled={asking}
              onClick={clearConversation}
            >
              Clear conversation
            </button>
          </div>
        </>
      ) : asking ? (
        <p
          role="status"
          data-testid="assistant-ask-thinking"
          className="text-sm"
          style={{ color: "var(--muted)" }}
        >
          Thinking…
        </p>
      ) : answer ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="assistant-answer"
          data-action={answer.id}
          className="p-3"
          style={FIELD}
        >
          <pre
            data-testid="assistant-answer-text"
            className="text-sm"
            style={{
              margin: 0,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontFamily: "inherit",
              color: "var(--text)",
            }}
          >
            {answer.text}
          </pre>
        </div>
      ) : (
        <p
          className="text-sm"
          data-testid="assistant-hint"
          style={{ color: "var(--muted)" }}
        >
          Pick a question. Every answer is built from the numbers on this phone.
        </p>
      )}

      <p
        className="text-xs mt-2"
        data-testid="assistant-note"
        style={{ color: "var(--muted)" }}
      >
        {ASSISTANT_NOTE}
      </p>

      {/* ---- L1: on-device model (flag on-device + probe available) ---- */}
      {modelEnabled(assistantMode()) && modelState === "checking" && (
        <p
          className="text-xs mt-3"
          data-testid="assistant-l1-checking"
          style={{ color: "var(--muted)" }}
        >
          Checking this device…
        </p>
      )}

      {l1Visible && (
        <div
          data-testid="assistant-l1"
          className="mt-4 pt-3"
          style={{ borderTop: "1px solid var(--rule)" }}
        >
          <p className="text-sm font-semibold mb-1">On-device model</p>

          {(modelState === "downloadable" || modelState === "downloading") && (
            <>
              <p
                className="text-sm mb-2"
                data-testid="assistant-l1-state"
                style={{ color: "var(--muted)" }}
              >
                {modelState === "downloadable"
                  ? "The model can be downloaded once, then works offline on this device."
                  : "The model download is already in progress on this device."}
              </p>
              <button
                type="button"
                className="chip justify-center mb-2"
                data-testid="assistant-model-prepare"
                disabled={preparing}
                onClick={() => void prepareModel()}
              >
                {preparing
                  ? "Preparing…"
                  : modelState === "downloadable"
                    ? "Download on-device model"
                    : "Finish download"}
              </button>
              {downloadProgress !== null && (
                <p
                  className="text-sm tabular-nums mb-2"
                  role="status"
                  data-testid="assistant-download-progress"
                >
                  Downloading… {Math.round(downloadProgress * 100)}%
                </p>
              )}
              {l1Error && (
                <p
                  role="alert"
                  data-testid="assistant-l1-error"
                  className="text-sm mb-2"
                  style={{ color: "var(--band)" }}
                >
                  {l1Error}
                </p>
              )}
            </>
          )}

          {modelState === "available" && (
            <>
              <p
                className="text-xs mb-2"
                data-testid="assistant-l1-ready"
                style={{ color: "var(--muted)" }}
              >
                Drafts are labelled “{DRAFT_LABEL}”. Nothing is saved until you
                confirm; the model only helps with words.
              </p>
              <label
                htmlFor="assistant-input"
                className="text-sm font-semibold block mb-1"
              >
                Note or text
              </label>
              <textarea
                id="assistant-input"
                data-testid="assistant-input"
                className="w-full p-2 mb-2 text-sm"
                rows={3}
                maxLength={MAX_INPUT_CHARS}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="e.g. received 40 bags cement at Site X"
                style={{
                  border: "1px solid var(--rule)",
                  borderRadius: 12,
                  background: "var(--surface)",
                  color: "var(--text)",
                  fontFamily: "inherit",
                }}
              />
              <div className="flex gap-2 flex-wrap mb-2">
                <button
                  type="button"
                  className="chip"
                  data-testid="assistant-action-tidy"
                  disabled={busy !== null}
                  onClick={() => void runText("tidy")}
                >
                  {busy === "tidy" ? "Tidying…" : "Tidy notes"}
                </button>
                <button
                  type="button"
                  className="chip"
                  data-testid="assistant-action-summarise"
                  disabled={busy !== null}
                  onClick={() => void runText("summarise")}
                >
                  {busy === "summarise" ? "Summarising…" : "Summarise today"}
                </button>
                <button
                  type="button"
                  className="chip"
                  data-testid="assistant-action-note"
                  disabled={busy !== null}
                  onClick={() => void runNote()}
                >
                  {busy === "note" ? "Reading note…" : "Log from a note"}
                </button>
              </div>

              {l1Error && (
                <p
                  role="alert"
                  data-testid="assistant-l1-error"
                  className="text-sm mb-2"
                  style={{ color: "var(--band)" }}
                >
                  {l1Error}
                </p>
              )}
              {status && (
                <p
                  role="status"
                  data-testid="assistant-l1-status"
                  className="text-sm mb-2"
                >
                  {status}
                </p>
              )}

              {textDraft && (
                <div data-testid="text-draft" className="p-3 mt-2" style={FIELD}>
                  <p
                    className="text-xs font-semibold mb-2"
                    data-testid="text-draft-label"
                    style={{ color: "var(--muted)" }}
                  >
                    {DRAFT_LABEL}
                  </p>
                  {textDraft.kind === "tidy" && (
                    <>
                      <p className="text-xs mb-1" style={{ color: "var(--muted)" }}>
                        Before
                      </p>
                      <p
                        className="text-sm mb-2"
                        data-testid="text-draft-before"
                        style={{ whiteSpace: "pre-wrap" }}
                      >
                        {textDraft.original}
                      </p>
                    </>
                  )}
                  <p className="text-xs mb-1" style={{ color: "var(--muted)" }}>
                    {textDraft.kind === "tidy"
                      ? "After — same facts, no new claims"
                      : "Summary — draft"}
                  </p>
                  <p
                    className="text-sm mb-3"
                    data-testid="text-draft-after"
                    style={{ whiteSpace: "pre-wrap" }}
                  >
                    {textDraft.text}
                  </p>
                  <div className="flex gap-2 flex-wrap">
                    <button
                      type="button"
                      className="chip"
                      data-testid="text-draft-use"
                      onClick={() => void useText()}
                    >
                      {onUseNote ? "Use this text" : "Copy text"}
                    </button>
                    <button
                      type="button"
                      className="chip"
                      data-testid="text-draft-discard"
                      onClick={() => setTextDraft(null)}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              )}

              {moveDraft && data && (
                <ConfirmDraft
                  draft={moveDraft}
                  catalogue={{ items: data.items, locations: data.locations }}
                  busy={busy === "confirm"}
                  error={draftError}
                  onConfirm={() => void confirmDraft()}
                  onDiscard={() => {
                    setMoveDraft(null);
                    setDraftError(null);
                    setStatus("");
                  }}
                  onChange={(next) => {
                    setMoveDraft(next);
                    setDraftError(null);
                  }}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* ---- Ask: typed questions, rules only, no network ---- */}
      <div
        data-testid="assistant-ask"
        className="mt-4 pt-3"
        style={{ borderTop: "1px solid var(--rule)" }}
      >
        <p className="text-sm font-semibold mb-1">Ask about your numbers</p>
        <p className="text-xs mb-2" style={{ color: "var(--muted)" }}>
          Type a question — answered from the numbers on this phone.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            askNow(askInput);
          }}
        >
          <label htmlFor="assistant-ask-input" className="sr-only">
            Your question
          </label>
          <div className="flex gap-2 flex-wrap mb-2">
            <input
              id="assistant-ask-input"
              data-testid="assistant-ask-input"
              type="text"
              className="p-2 text-sm"
              maxLength={MAX_INPUT_CHARS}
              value={askInput}
              onChange={(e) => setAskInput(e.target.value)}
              placeholder="e.g. What is low at Site X?"
              autoComplete="off"
              style={{
                flex: "1 1 12rem",
                minWidth: 0,
                minHeight: 48,
                border: "1px solid var(--rule)",
                borderRadius: 12,
                background: "var(--field)",
                color: "var(--text)",
                fontFamily: "inherit",
              }}
            />
            <button
              type="submit"
              className="chip"
              data-testid="assistant-ask-submit"
              disabled={asking}
            >
              Ask
            </button>
          </div>
        </form>
        <p className="text-xs mb-1" style={{ color: "var(--muted)" }}>
          Try one of these
        </p>
        <div className="flex gap-2 flex-wrap">
          {ASK_EXAMPLES.map((example, i) => (
            <button
              key={example}
              type="button"
              className="chip"
              data-testid={`assistant-ask-example-${i}`}
              disabled={asking}
              onClick={() => askNow(example)}
            >
              {example}
            </button>
          ))}
        </div>
      </div>
    </SheetWrap>
  );
});
