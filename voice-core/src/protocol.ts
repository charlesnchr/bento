// Which user turn a function call answers, and what Hermes gets for it. Port of Android's
// CallProtocol.kt (itself a port of the Mac's GeminiLiveProtocol).
//
// A function call is only a request ID: Hermes gets the user's own transcribed, unconsumed words,
// never text the voice model wrote, and transcripts never execute alone. Gemini marks each user
// turn with voiceActivity ACTIVITY_START and ACTIVITY_END; the transcript arrives inside that
// window and the call just after it. A call belongs to the turn it answers, so earlier speech the
// model never acted on and follow-ups after the call are never its request, and a transcript that
// trails the call still joins its own turn.

import { utf8Length } from "./bytes.ts";
import { lastOrNull } from "./kt.ts";

/**
 * A spoken request for Hermes: the user's own transcribed words, and what was said before them.
 * [taskId] is the call's task as the screen keys it ("1", "2", …) once it starts, and [label] its
 * name; Hermes gets neither. A [followUp] continues that task's Hermes session.
 */
export interface HermesCall {
  id: string;
  task: string;
  context: string;
  taskId: string;
  followUp: boolean;
  label: string;
  /** The user turns its words came from, when breaths were joined (CallProtocol.join): a call for one of them is this request again. */
  turns?: number[];
  /** The model said the words point back at something said earlier ("do that with Hermes instead"): the agent finds it in [context]. */
  refersBack?: boolean;
  /** True when the request came from typed text ("Say it" or typed chat) rather than voice transcription. */
  typed?: boolean;
}

export interface ContextOptions {
  /** Maximum number of prior turns to keep (oldest dropped first). */
  maxTurns?: number;
  /** Maximum total characters of formatted context (oldest whole turns dropped first). */
  maxChars?: number;
  /** Maximum characters per assistant turn (and default for user turns when [userMaxLine] is unset). */
  maxLine?: number;
  /** Maximum characters per user turn; lets refers_back keep full user requests while trimming verbose assistant replies. */
  userMaxLine?: number;
}

/** Recent context for a normal new request: enough for immediate references without dumping the whole call. */
export const DEFAULT_CONTEXT: Required<ContextOptions> = { maxTurns: 6, maxChars: 1500, maxLine: 400, userMaxLine: 400 };
/** Narrower context for a follow-up: the target Hermes session or T3 thread already holds its own history. */
export const FOLLOW_UP_CONTEXT: Required<ContextOptions> = { maxTurns: 4, maxChars: 1000, maxLine: 400, userMaxLine: 400 };
/** Wider context when the user points back at an earlier turn: keeps full user turns up to maxChars while trimming long assistant replies. */
export const REFERRED_CONTEXT: Required<ContextOptions> = { maxTurns: 24, maxChars: 6000, maxLine: 800, userMaxLine: 6000 };

const HISTORY_TURNS = 64;
const HISTORY_BYTES = 24_000;
const MAX_ASSISTANT_TIMESTAMPS = 1024;
const TRUNCATED_SUFFIX = "… [truncated]";

export interface Delegation { id: string; at: number; turn: number | null }
interface TurnState { complete: boolean; changed: number | null }

class Turn {
  ended: number | null = null;
  heard: number | null = null;
  text = "";
  consumed = false;
  /** Its first words may be the previous turn's late transcript. */
  ambiguous = false;
  /** History sequence boundary when this turn began, and the context cutoff recorded when consumed. */
  readonly historySeq: number;
  readonly typed: boolean;
  requestBeforeSeq: number | null = null;
  requestTurns: Set<number> | null = null;
  readonly id: number;
  readonly started: number;
  constructor(id: number, started: number, historySeq: number, typed = false) {
    this.id = id;
    this.started = started;
    this.historySeq = historySeq;
    this.typed = typed;
  }
}

interface Entry {
  role: "user" | "assistant";
  at: number;
  lastAt: number;
  /** User turn ID when role is "user", so consecutive user turns stay distinct. */
  turn: number | null;
  /** True when the entry came from typed input rather than voice transcription. */
  typed: boolean;
  seq: number;
  bytes: number;
  text: string;
}

export const TOOL = "ask_hermes";
export const CODE_TOOL = "ask_coding_agent";
export const LIST_TASKS = "list_tasks";
export const CHECK_TASK = "check_task";
export const CANCEL_TASK = "cancel_task";

function safeTake(text: string, n: number): string {
  if (text.length <= n) return text;
  const c = text.charCodeAt(n - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** Cleans stray spacing from joined streaming fragments; typed user input is preserved verbatim. */
function cleanEntry(e: Entry): string {
  if (e.typed) return e.text.trim();
  return e.text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function formatEntry(e: Entry, maxLine: number, userMaxLine: number, markTruncated: boolean): { line: string; clean: string; suffix: string } | null {
  const clean = cleanEntry(e);
  if (clean.length === 0) return null;
  const lineLimit = e.role === "user" ? userMaxLine : maxLine;
  const suffix = markTruncated && e.role === "user" ? TRUNCATED_SUFFIX : "…";
  const body = clean.length > lineLimit
    ? safeTake(clean, Math.max(1, lineLimit - suffix.length)).trimEnd() + suffix
    : clean;
  return { line: `${e.role}: ${body}`, clean, suffix };
}

function clampEntry(e: Entry, clean: string, suffix: string, maxChars: number): string | null {
  const room = maxChars - e.role.length - 2 - suffix.length;
  if (room <= 0) return null;
  return `${e.role}: ${safeTake(clean, room).trimEnd()}${suffix}`;
}

function formatHistory(entries: readonly Entry[], options: ContextOptions = {}): string {
  const maxTurns = options.maxTurns ?? DEFAULT_CONTEXT.maxTurns;
  const maxChars = options.maxChars ?? DEFAULT_CONTEXT.maxChars;
  const maxLine = options.maxLine ?? DEFAULT_CONTEXT.maxLine;
  const userMaxLine = options.userMaxLine ?? maxLine;
  const markTruncated = userMaxLine > maxLine;

  // For refers_back, reserve space up front for the latest non-empty user turn so long assistant
  // replies after it can never crowd it out of the budget.
  let reservedIdx = -1;
  let reservedLine: string | null = null;
  if (markTruncated) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].role !== "user") continue;
      const formatted = formatEntry(entries[i], maxLine, userMaxLine, true);
      if (!formatted) continue;
      reservedIdx = i;
      reservedLine = formatted.line.length <= maxChars
        ? formatted.line
        : clampEntry(entries[i], formatted.clean, formatted.suffix, maxChars);
      break;
    }
  }

  const picked: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0 && picked.length < maxTurns; i--) {
    if (i === reservedIdx && reservedLine != null) {
      const add = picked.length > 0 ? reservedLine.length + 1 : reservedLine.length;
      if (used + add <= maxChars) {
        picked.push(reservedLine);
        used += add;
      } else {
        picked.length = 0;
        picked.push(reservedLine);
        used = reservedLine.length;
        break;
      }
      reservedIdx = -1;
      reservedLine = null;
      continue;
    }
    const e = entries[i];
    const formatted = formatEntry(e, maxLine, userMaxLine, markTruncated);
    if (!formatted) continue;
    const reserveChars = reservedIdx >= 0 && i > reservedIdx && reservedLine != null ? reservedLine.length + 1 : 0;
    const reserveSlots = reservedIdx >= 0 && i > reservedIdx ? 1 : 0;
    const add = picked.length > 0 ? formatted.line.length + 1 : formatted.line.length;
    if (picked.length + reserveSlots >= maxTurns || used + add + reserveChars > maxChars) {
      if (reservedIdx >= 0 && i > reservedIdx) {
        // Stop taking assistant replies after the latest user turn and jump directly to it.
        i = reservedIdx + 1;
        continue;
      }
      if (picked.length === 0) {
        const clamped = clampEntry(e, formatted.clean, formatted.suffix, maxChars);
        if (clamped) picked.push(clamped);
      }
      break;
    }
    picked.push(formatted.line);
    used += add;
  }
  return picked.reverse().join("\n");
}

export class CallProtocol {
  /**
   * Seconds between two user turns under which the earlier, if the model neither answered it nor
   * acted on it, is part of the request the later one finishes (0 = never). The model's activity
   * detection ends a turn at a pause for thought, so a request said in two breaths is two turns.
   */
  join = 0;
  /** The most characters a turn may have and still run: a typed chat raises it, since a message is written, not heard. */
  maxTurn = 4000;
  /**
   * Seconds after a turn ended within which a call may still answer it. Speech the model left for
   * longer isn't a request any more; a typed chat's model answers a message however long it takes.
   */
  patience = 8;
  private seen = new Set<string>();
  private turns: Turn[] = [];
  private history: Entry[] = [];
  /** Timestamps of assistant transcript fragments, kept independent of prompt history eviction for spokeBetween/answered. */
  private assistantSpokeAt: number[] = [];
  private historyBytes = 0;
  private lastTranscriptAt = 0;
  private nextTurn = 0;
  /** In a typed chat, the turn the model is currently answering so queuing many later messages never evicts it. */
  pinnedTurn: number | null = null;
  private nextSeq = 0;
  private breakNext = true;

  /** Marks a turn boundary (e.g. model turn completed, interrupted, or new session) so the next fragment starts a new line. */
  turnBreak(): void {
    this.breakNext = true;
  }

  /** A new user turn begins (ACTIVITY_START). Returns its turn id, or null if rejected. */
  activityStarted(at: number, typed = false): number | null {
    const last = lastOrNull(this.turns);
    if (!Number.isFinite(at) || at < (last?.started ?? 0)) return null;
    this.breakNext = true;
    const turn = new Turn(this.nextTurn, at, this.nextSeq, typed);
    if (last != null && last.text.length === 0 && (last.ended == null || at - last.ended < 3)) turn.ambiguous = true;
    this.turns.push(turn);
    this.nextTurn++;
    while (this.turns.length > 32) {
      if (this.pinnedTurn != null && this.turns[0].id >= this.pinnedTurn) {
        if (this.turns.length <= 256) break;
      }
      this.turns.shift();
    }
    return turn.id;
  }

  /** The current user turn ends (ACTIVITY_END). */
  activityEnded(at: number): void {
    const last = lastOrNull(this.turns);
    if (last == null || !Number.isFinite(at) || last.ended != null || at < last.started) return;
    last.ended = at;
  }

  /** Records a transcript fragment for context and, for the user, the current turn. */
  transcript(role: string, text: string, at: number): void {
    if (role !== "user" && role !== "assistant") return;
    const maxEntry = Math.max(12_000, this.maxTurn * 4);
    const size = utf8Length(text);
    const prev = lastOrNull(this.history);
    if (text.length === 0 || size > maxEntry || !Number.isFinite(at) || at < Math.max(this.lastTranscriptAt, prev?.lastAt ?? 0)) return;
    this.lastTranscriptAt = at;
    if (role === "assistant") {
      this.assistantSpokeAt.push(at);
      if (this.assistantSpokeAt.length > MAX_ASSISTANT_TIMESTAMPS) this.assistantSpokeAt.shift();
    }
    const latestTurn = role === "user" ? lastOrNull(this.turns) : null;
    const currentTurn = latestTurn?.id ?? null;
    const isTyped = latestTurn?.typed === true;
    if (prev != null && !this.breakNext && prev.role === role && prev.turn === currentTurn && prev.typed === isTyped && prev.bytes + size <= maxEntry) {
      const lastCode = prev.text.charCodeAt(prev.text.length - 1);
      const splitSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;
      prev.text += text;
      prev.lastAt = at;
      const nextBytes = splitSurrogate ? utf8Length(prev.text) : prev.bytes + size;
      this.historyBytes += nextBytes - prev.bytes;
      prev.bytes = nextBytes;
    } else {
      this.history.push({ role, at, lastAt: at, turn: currentTurn, typed: isTyped, seq: this.nextSeq++, bytes: size, text });
      this.historyBytes += size;
    }
    this.breakNext = false;
    const maxHistoryBytes = Math.max(HISTORY_BYTES, this.maxTurn);
    while (this.history.length > HISTORY_TURNS || this.historyBytes > maxHistoryBytes) {
      this.historyBytes -= this.history.shift()!.bytes;
    }
    // User words join the latest turn even after its end; a consumed turn keeps its late words, so they can never run.
    if (role !== "user") return;
    const last = lastOrNull(this.turns);
    if (last == null) return;
    // Past maxTurn (4,000) characters a turn never runs, so it stops growing.
    if (last.text.length <= this.maxTurn) last.text += text;
    last.heard = at;
  }

  /** A new call of a delegating tool ([names]), or null for anything else (unknown name, repeated or bad ID). */
  delegation(name: string | null, id: string | null, at: number, names: string[] = [TOOL], exactTurn: number | null = null): Delegation | null {
    if (name == null || !names.includes(name) || !id || id.length >= 200 || this.seen.has(id) || this.seen.size >= 256 || !Number.isFinite(at) || at < 0) return null;
    this.seen.add(id);
    if (exactTurn != null) {
      const pinned = this.turns.find((t) => t.id === exactTurn) ?? null;
      return { id, at, turn: pinned?.id ?? null };
    }
    const started = this.turns.filter((t) => t.started <= at);
    let turn: Turn | null = lastOrNull(started);
    // The model answers a turn just after its end, so a turn still open when the call arrives is a
    // follow-up to one that ended moments before. If an unanswered turn ended a little earlier,
    // which turn the call answers is unclear and nothing runs.
    if (turn != null && turn.ended == null && started.length > 1) {
      const before = started[started.length - 2];
      const end = before.ended;
      if (!before.consumed && end != null && end >= at - 8) turn = at - end <= 2 ? before : null;
    }
    return { id, at, turn: turn?.id ?? null };
  }

  /** Whether the call's turn has ended with words, and when it last changed. */
  turnState(d: Delegation): TurnState {
    const turn = this.turns.find((t) => t.id === d.turn);
    if (!turn) return { complete: false, changed: null };
    const times = [turn.ended, turn.heard].filter((v): v is number => v != null);
    return { complete: turn.ended != null && turn.text.length > 0, changed: times.length ? Math.max(...times) : null };
  }

  /** When the call's turn started (its ACTIVITY_START), if it's still known. */
  startedAt(d: Delegation): number | null {
    return this.turns.find((t) => t.id === d.turn)?.started ?? null;
  }

  /**
   * Whether the user is still saying the request [d] answers, with `join` set: they began another turn within `join`
   * seconds of its turn's end (and of each breath's after that) with the model silent between, and that turn is
   * still open, has no words yet, or ended less than [quiet] seconds ago. The model's activity detection ends a
   * turn at a pause for thought, and the model may act on the first breath alone.
   */
  goingOn(d: Delegation, at: number, quiet: number): boolean {
    if (this.join <= 0) return false;
    const i = this.turns.findIndex((t) => t.id === d.turn);
    if (i < 0) return false;
    let last = this.turns[i];
    for (let j = i + 1; j < this.turns.length; j++) {
      const later = this.turns[j];
      const end = last.ended;
      if (end == null || later.consumed || later.started - end > this.join || this.spokeBetween(end, later.started)) return false;
      if (later.ended == null) return true;
      if (later.text.trim().length === 0) return at - later.ended < quiet;
      if (at - Math.max(later.ended, later.heard ?? 0) < quiet) return true;
      last = later;
    }
    return false;
  }

  /** Whether the model said anything from [from] up to [to]. */
  private spokeBetween(from: number, to: number): boolean {
    return this.assistantSpokeAt.some((t) => t >= from && t < to);
  }

  /** Consumes a declined call's turn so a later call cannot replay it. */
  discardRequest(d: Delegation): void {
    const turn = this.turns.find((t) => t.id === d.turn);
    if (turn) turn.consumed = true;
  }

  /** What was said lately, oldest first, as clean whole-turn context (all history, or before [forDelegation]). */
  context(options: ContextOptions = DEFAULT_CONTEXT, forDelegation?: Delegation): string {
    if (forDelegation == null) return formatHistory(this.history, options);
    const turn = this.turns.find((t) => t.id === forDelegation.turn);
    if (!turn || turn.requestBeforeSeq == null) return formatHistory(this.history, options);
    const beforeSeq = turn.requestBeforeSeq;
    const excluded = turn.requestTurns;
    const entries = this.history.filter((e) => e.seq < beforeSeq && (excluded == null || e.turn == null || !excluded.has(e.turn)));
    return formatHistory(entries, options);
  }

  request(d: Delegation, contextOptions: ContextOptions = DEFAULT_CONTEXT): HermesCall | null {
    const turn = this.turns.find((t) => t.id === d.turn);
    if (!turn || turn.consumed) return null;
    turn.consumed = true;
    // Speech the model left unanswered for long is not this call's request.
    const ended = turn.ended;
    if (ended == null) return null;
    // With `join`, a reply the model began in time and was still making counts as answering: it tells a result that
    // had just come in first, and calls for the request after it.
    let answered = ended;
    if (this.join > 0) {
      for (const t of this.assistantSpokeAt) if (t > answered && t <= d.at && t - answered <= 8) answered = t;
    }
    if (answered < d.at - this.patience || turn.ambiguous || turn.text.length > this.maxTurn) return null;
    let task = turn.text.trim();
    if (task.length === 0) return null;
    // Earlier breaths of the same request: turns just before it that the model let pass without a word or a call.
    let first = turn;
    let allTyped = turn.typed;
    const excluded = new Set<number>([turn.id]);
    if (this.join > 0 && !turn.typed) {
      for (let i = this.turns.indexOf(turn) - 1; i >= 0; i--) {
        const earlier = this.turns[i];
        const end = earlier.ended;
        // A turn whose words may be another's (a transcript that came late) is never joined on.
        if (earlier.consumed || earlier.ambiguous || earlier.typed || end == null || earlier.text.trim().length === 0 || first.started - end > this.join) break;
        if (this.spokeBetween(earlier.started, first.started)) break;
        if (earlier.text.length + task.length > this.maxTurn) break;
        earlier.consumed = true;
        excluded.add(earlier.id);
        allTyped = allTyped && earlier.typed;
        task = earlier.text.trim() + " " + task;
        first = earlier;
      }
    }
    // Later breaths: what the user went on to say while the call settled, when the model acted on the first breath alone.
    const joined = [turn.id];
    if (this.join > 0 && !turn.typed) {
      let last = turn;
      for (let i = this.turns.indexOf(turn) + 1; i < this.turns.length; i++) {
        const later = this.turns[i];
        const end = last.ended;
        if (end == null || later.consumed || later.ambiguous || later.typed || later.ended == null || later.text.trim().length === 0) break;
        if (later.started - end > this.join || this.spokeBetween(end, later.started) || later.text.length + task.length > this.maxTurn) break;
        later.consumed = true;
        excluded.add(later.id);
        allTyped = allTyped && later.typed;
        task = task + " " + later.text.trim();
        joined.push(later.id);
        last = later;
      }
    }
    turn.requestBeforeSeq = first.historySeq;
    turn.requestTurns = excluded;
    const context = this.context(contextOptions, d);
    const request: HermesCall = { id: d.id, task, context, taskId: "", followUp: false, label: "" };
    if (joined.length > 1) request.turns = joined;
    if (allTyped) request.typed = true;
    return request;
  }
}

/** The most of a Hermes reply the voice model gets: the Mac's `LiveHermesResult.limit`, in UTF-16 units. */
export const RESULT_LIMIT = 64000;

/** What the voice model gets for a Hermes reply: all of it, marked only if the core cut it at RESULT_LIMIT. */
export function fullResult(result: string): string {
  if (result.length === 0) return "Hermes returned no text. Do not infer success.";
  if (result.length <= RESULT_LIMIT) return result;
  // Never split a surrogate pair.
  const c = result.charCodeAt(RESULT_LIMIT - 1);
  const end = c >= 0xd800 && c <= 0xdbff ? RESULT_LIMIT - 1 : RESULT_LIMIT;
  return result.slice(0, end) + ` [Bento cut Hermes's reply here at ${RESULT_LIMIT} characters.]`;
}

/** Said before a reply too long to read out; the chat shows all of it. */
export const LONG_RESULT = "Its reply is long: give the gist and tell the user the full answer is on their screen. ";
export const LONG_WORDS = 120;

export function isLong(result: string): boolean {
  return result.split(/\s+/).filter((w) => w.length > 0).length > LONG_WORDS;
}

/**
 * A task's result as its call's last response, by the task's name: marked finished. When Hermes
 * [asked] the user something, it says the task waits for their answer.
 */
export function taskResult(task: string, result: string, asked: string | null = null): string {
  return `Hermes has finished "${task}". ` + (isLong(result) ? LONG_RESULT : "") +
    "Give the user the outcome in your own words, after anything they have just asked. Hermes's reply:\n" +
    (result.length > 0 ? result : "Hermes returned no text. Do not infer success.") +
    (asked != null ? `\n"${task}" is waiting for the user's answer to: ${asked} When they answer, call ask_hermes with continue_task "${task}".` : "");
}

export interface ResponseOptions {
  /** Vertex has no willContinue: it refuses the whole frame with it. */
  vertex?: boolean;
  name?: string;
  task?: string | null;
  status?: string;
  scheduling?: string;
  willContinue?: boolean;
}

/**
 * A function response in the shape Google asks for: status, retryable and a message. WHEN_IDLE
 * waits for the user to finish speaking, so the model always says the outcome; SILENT only informs
 * it. willContinue keeps a non-blocking call open for a later response.
 */
export function response(id: string, message: string, executed: boolean, o: ResponseOptions = {}): string {
  const r: Record<string, unknown> = { id, name: o.name ?? TOOL, scheduling: o.scheduling ?? "WHEN_IDLE" };
  if (o.willContinue && !o.vertex) r.willContinue = true;
  const body: Record<string, unknown> = { status: o.status ?? (executed ? "ok" : "not_executed") };
  if (o.task != null) body.task = o.task;
  body.retryable = false;
  body.message = fullResult(message);
  r.response = body;
  return JSON.stringify({ toolResponse: { functionResponses: [r] } });
}
