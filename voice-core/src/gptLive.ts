// Azure GPT-Live adapter (`api: "gpt-live"`, `/openai/v1/live/sessions`): translates between the
// Gemini-shaped internal frames `Call` speaks and Azure GPT-Live's full-duplex WebSocket protocol.
//
// Two protocol gaps are bridged here so every voice-core feature (multi-task Hermes & T3 coding
// delegation, continue_task, list/check/cancel_task, host tools, typed `say`, standby & comeback,
// voice commands, attention windows, and host briefs) works identically on GPT-Live:
//
// 1. Audio & turns: hosts send 16 kHz PCM16 mono and expect 24 kHz PCM16 mono. GPT-Live wants
//    24 kHz in and streams continuous 24 kHz output frames including digital silence, with no
//    explicit ACTIVITY_START/END or turnComplete events. We upsample 16->24 kHz on the way out,
//    synthesize ACTIVITY_START/END from `session.input_transcript.delta` quiet gaps, drop idle
//    silent output frames (peak < SILENT_PEAK), and synthesize generationComplete/turnComplete
//    once output audio goes quiet for REPLY_GAP seconds.
// 2. Delegation & async injection: by default we use GPT-Live's built-in Responses delegation
//    (`delegation: { type: "responses", responses: { model, instructions, tools } }`), which runs
//    on the same WebSocket and gives full function calling plus `response.item.create` /
//    `response.create` for typed turns, silent notes, and async task results. `delegation: "client"`
//    is also supported as a fallback using 400-byte UTF-8 `session.commentary.append` chunks.

import { decodeBase64, encodeBase64, peak, resample16to24, utf8Length, type ResamplerState } from "./bytes.ts";
import { TOOL } from "./protocol.ts";
import { GPT_LIVE_BACKEND_MODEL, gptLiveVoiceInstruction, toolDeclarations, type Resume, type Setup } from "./setup.ts";
import type { GptLiveConfig } from "./types.ts";

type Json = Record<string, unknown>;

/** Output audio deltas peaking below this int16 amplitude are GPT-Live's continuous silence stream. */
export const SILENT_PEAK = 64;
/** Seconds after the last input transcript delta before the synthetic user turn ends. */
export const USER_END_QUIET = 1.0;
/** Seconds of quiet output audio before a spoken reply turn is considered complete. */
export const REPLY_GAP = 0.7;
/** Short trailing silence forwarded during a reply so brief inter-word pauses don't starve playback. */
const AUDIO_TRAIL_MAX = 0.25;
/** GPT-Live rejects input audio appends larger than 1 second of 24 kHz PCM16 (48,000 bytes). */
const MAX_AUDIO_CHUNK = 48_000;
/** Conservative per-append UTF-8 byte cap for `session.commentary.append` (API cap is 500 tokens). */
const COMMENTARY_BYTES = 400;
/** Gap in stream timestamps (ms) between user transcript deltas that starts a new user turn. */
const USER_GAP_MS = 1200;

function obj(v: unknown): Json | null {
  return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(o: Json | null, key: string): string | null {
  const v = o?.[key];
  return typeof v === "string" ? v : null;
}
function num(o: Json | null, key: string): number | null {
  const v = o?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function parse(data: string): Json | null {
  try { return obj(JSON.parse(data)); } catch { return null; }
}

/** Converts Gemini's uppercase OpenAPI schema types ("OBJECT", "STRING", ...) to JSON Schema lowercase. */
export function convertSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(convertSchema);
  const o = obj(schema);
  if (!o) return schema;
  const out: Json = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "type" && typeof v === "string") out[k] = v.toLowerCase();
    else out[k] = convertSchema(v);
  }
  return out;
}

/** Builds OpenAI Responses API function tool definitions from `Setup`. */
export function responsesTools(setup: Setup): Json[] {
  return toolDeclarations(setup).map((d) => {
    const params = d.parameters !== undefined ? convertSchema(d.parameters) : { type: "object", properties: {} };
    return {
      type: "function",
      name: d.name,
      description: d.description,
      parameters: params,
    };
  });
}

/**
 * Splits [text] into UTF-8 chunks of at most [maxBytes] bytes, preferring whitespace boundaries
 * and never splitting surrogate pairs or multi-byte characters (mirrors Swift's LiveHermesResult.parts).
 */
export function commentaryParts(text: string, maxBytes = COMMENTARY_BYTES): string[] {
  if (text.length === 0) return [];
  const parts: string[] = [];
  let part = "";
  let partBytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let ch = text[i];
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { ch = text.slice(i, i + 2); i++; }
    }
    const chBytes = utf8Length(ch);
    while (part.length > 0 && partBytes + chBytes > maxBytes) {
      let cut = -1;
      for (let j = part.length - 1; j > 0; j--) {
        if (/\s/.test(part[j])) { cut = j; break; }
      }
      if (cut > 0) {
        parts.push(part.slice(0, cut + 1));
        part = part.slice(cut + 1);
        partBytes = utf8Length(part);
      } else {
        parts.push(part);
        part = "";
        partBytes = 0;
      }
    }
    part += ch;
    partBytes += chBytes;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

export interface GptLiveStep {
  /** Synthetic Gemini-shaped frames to feed to `Call.receive()`. */
  frames: string[];
  /** Outgoing GPT-Live wire frames to send on the WebSocket. */
  send: string[];
}

export class GptLive {
  private readonly platform: string;
  private readonly backendModel: string;
  private readonly delegation: "responses" | "client";
  private readonly customInstruction: boolean;
  private resampler: ResamplerState = { prev: 0, phase: 0 };

  private userActive = false;
  private userHasWords = false;
  private lastUserAt = 0;
  private lastUserEndMs = -1;

  private modelSpeaking = false;
  private quietSince: number | null = null;
  private lastModelAt = 0;

  private responseInFlight = false;
  private pendingCalls = new Map<string, boolean>();
  private pendingOutputs: string[] = [];
  private wantsReply = false;
  private outboundQueue: { item: Json; create: boolean }[] = [];
  private lastClientDelegationId: string | null = null;

  constructor(platform: string, config?: GptLiveConfig, customInstruction = false) {
    this.platform = platform;
    this.backendModel = config?.backendModel?.trim() || GPT_LIVE_BACKEND_MODEL;
    this.delegation = config?.delegation === "client" ? "client" : "responses";
    this.customInstruction = customInstruction;
  }

  resetSession(): void {
    this.resampler = { prev: 0, phase: 0 };
    this.userActive = false;
    this.userHasWords = false;
    this.lastUserAt = 0;
    this.lastUserEndMs = -1;
    this.modelSpeaking = false;
    this.quietSince = null;
    this.lastModelAt = 0;
    this.responseInFlight = false;
    this.pendingCalls.clear();
    this.pendingOutputs = [];
    this.wantsReply = false;
    this.outboundQueue = [];
    this.lastClientDelegationId = null;
  }

  /** Builds `{"type":"session.start",...}` for a new or resumed GPT-Live WebSocket. */
  setupFrame(setup: Setup, resume: Resume | null): string {
    const resumeBlock = resume ? `${resume.instruction}\n${resume.recap}` : "";
    const voiceInstructions = (this.customInstruction
      ? setup.instruction
      : gptLiveVoiceInstruction(this.platform, setup.hostTools, setup.codingProjects != null, this.delegation)) + resumeBlock;
    const session: Json = {
      model: setup.model,
      audio: { output: { voice: setup.voice } },
      instructions: voiceInstructions,
    };
    if (this.delegation === "client") {
      session.delegation = { type: "client" };
    } else {
      session.delegation = {
        type: "responses",
        responses: {
          model: this.backendModel,
          instructions: setup.instruction + resumeBlock,
          tools: responsesTools(setup),
          tool_choice: "auto",
          reasoning: { effort: "none" },
        },
      };
    }
    return JSON.stringify({ type: "session.start", session });
  }

  /** Upsamples 16 kHz PCM16 mono into 24 kHz `session.input_audio.append` frames (<= 48,000 B each). */
  audioFrames(pcm16k: Uint8Array): string[] {
    const up = resample16to24(pcm16k, this.resampler);
    if (up.length === 0) return [];
    const frames: string[] = [];
    for (let at = 0; at < up.length; at += MAX_AUDIO_CHUNK) {
      const slice = up.subarray(at, Math.min(up.length, at + MAX_AUDIO_CHUNK));
      frames.push(`{"type":"session.input_audio.append","audio":"${encodeBase64(slice)}"}`);
    }
    return frames;
  }

  closeFrame(): string {
    return '{"type":"session.close"}';
  }

  /** Translates one outgoing Gemini-shaped frame from `Call` into zero or more GPT-Live wire frames. */
  translateOutgoing(frame: string, recap: boolean): string[] {
    if (recap) return [];
    const f = parse(frame);
    if (!f) return [];
    if (f.realtimeInput !== undefined) return [];

    const content = obj(f.clientContent);
    if (content) {
      const turns = arr(content.turns);
      const out: string[] = [];
      turns.forEach((turn, i) => {
        const text = arr(obj(turn)?.parts)
          .map((p) => str(obj(p), "text"))
          .filter((t): t is string => t != null && t.length > 0)
          .join("\n");
        if (text.length === 0) return;
        const complete = content.turnComplete === true && i === turns.length - 1;
        if (this.delegation === "client") {
          if (!complete) return;
          for (const part of commentaryParts(text)) {
            out.push(JSON.stringify({ type: "session.commentary.append", delegation_id: this.lastClientDelegationId, content: part }));
          }
          return;
        }
        const item: Json = { type: "message", role: "user", content: [{ type: "input_text", text }] };
        out.push(...this.enqueueClientItem(item, complete));
      });
      return out;
    }

    const responses = arr(obj(f.toolResponse)?.functionResponses);
    if (responses.length > 0) {
      const out: string[] = [];
      for (const raw of responses) {
        const r = obj(raw);
        const id = str(r, "id");
        if (!r || !id) continue;
        const scheduling = str(r, "scheduling") ?? "WHEN_IDLE";
        const body = obj(r.response) ?? {};
        if (this.delegation === "client") {
          if (scheduling === "SILENT") continue;
          const msg = str(body, "message") ?? JSON.stringify(body);
          for (const part of commentaryParts(msg)) {
            out.push(JSON.stringify({ type: "session.commentary.append", delegation_id: id, content: part }));
          }
          continue;
        }
        const itemFrame = JSON.stringify({
          type: "response.item.create",
          item: { type: "function_call_output", call_id: id, output: JSON.stringify(body) },
        });
        if (this.pendingCalls.has(id)) {
          this.pendingCalls.set(id, true);
          if (scheduling !== "SILENT") this.wantsReply = true;
          this.pendingOutputs.push(itemFrame);
        } else {
          // Answer to an unbatched call: send directly if idle, otherwise queue.
          out.push(...this.enqueueClientItem({ type: "function_call_output", call_id: id, output: JSON.stringify(body) }, scheduling !== "SILENT"));
        }
      }
      out.push(...this.flushResponses());
      return out;
    }

    return [];
  }

  /** Translates one incoming GPT-Live WebSocket frame into synthetic Gemini frames and wire replies. */
  onMessage(data: string, t: number): GptLiveStep {
    const frames: string[] = [];
    const send: string[] = [];
    if (data.length > 4 * 1024 * 1024) return { frames, send };
    const event = parse(data);
    if (!event) return { frames, send };
    const type = str(event, "type");

    switch (type) {
      case "session.started":
        frames.push('{"setupComplete":{}}');
        break;

      case "session.input_transcript.delta": {
        const delta = str(event, "delta");
        if (!delta) break;
        const startMs = num(event, "start_ms");
        const endMs = num(event, "end_ms");
        if (this.userActive && startMs != null && this.lastUserEndMs >= 0 && startMs - this.lastUserEndMs >= USER_GAP_MS) {
          frames.push('{"voiceActivity":{"type":"ACTIVITY_END"}}');
          this.userActive = false;
          this.userHasWords = false;
        }
        if (!this.userActive) {
          this.userActive = true;
          this.userHasWords = false;
          frames.push('{"voiceActivity":{"type":"ACTIVITY_START"}}');
        }
        this.userHasWords = true;
        this.lastUserAt = t;
        if (endMs != null) this.lastUserEndMs = endMs;
        frames.push(JSON.stringify({ serverContent: { inputTranscription: { text: delta } } }));
        break;
      }

      case "session.output_transcript.delta": {
        const delta = str(event, "delta");
        if (!delta) break;
        this.modelSpeaking = true;
        this.quietSince = null;
        this.lastModelAt = t;
        frames.push(JSON.stringify({ serverContent: { outputTranscription: { text: delta } } }));
        break;
      }

      case "session.output_audio.delta": {
        const delta = str(event, "delta");
        const pcm = delta != null ? decodeBase64(delta) : null;
        if (delta == null || pcm == null || pcm.length === 0 || pcm.length % 2 !== 0 || pcm.length > 480_000) {
          frames.push('{"error":{"message":"GPT-Live sent audio Bento can\'t play"}}');
          break;
        }
        if (peak(pcm) >= SILENT_PEAK) {
          this.modelSpeaking = true;
          this.quietSince = null;
          this.lastModelAt = t;
          frames.push(JSON.stringify({
            serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: delta } }] } },
          }));
        } else if (this.modelSpeaking) {
          if (this.quietSince == null) this.quietSince = t;
          if (t - this.quietSince < AUDIO_TRAIL_MAX) {
            frames.push(JSON.stringify({
              serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: delta } }] } },
            }));
          } else if (t - this.quietSince >= REPLY_GAP) {
            this.modelSpeaking = false;
            this.quietSince = null;
            frames.push('{"serverContent":{"generationComplete":true,"turnComplete":true}}');
          }
        }
        break;
      }

      case "session.delegation.created": {
        const dg = obj(event.delegation);
        const id = str(dg, "id");
        const target = str(dg, "target");
        if (this.delegation === "client" && target === "client" && id) {
          this.lastClientDelegationId = id;
          if (this.userActive && this.userHasWords) {
            this.userActive = false;
            this.userHasWords = false;
            frames.push('{"voiceActivity":{"type":"ACTIVITY_END"}}');
          }
          frames.push(JSON.stringify({ toolCall: { functionCalls: [{ id, name: TOOL, args: {} }] } }));
        }
        break;
      }

      case "response.event": {
        const ev = obj(event.event);
        const et = str(ev, "type");
        if (et === "response.created" || et === "response.in_progress") {
          this.responseInFlight = true;
        } else if (et === "response.output_item.done") {
          const item = obj(ev?.item);
          if (str(item, "type") === "function_call") {
            const callId = str(item, "call_id");
            const name = str(item, "name");
            if (callId && name) {
              let args: Json = {};
              const rawArgs = str(item, "arguments");
              if (rawArgs) {
                try { args = obj(JSON.parse(rawArgs)) ?? {}; } catch {}
              }
              this.pendingCalls.set(callId, false);
              if (this.userActive && this.userHasWords) {
                this.userActive = false;
                this.userHasWords = false;
                frames.push('{"voiceActivity":{"type":"ACTIVITY_END"}}');
              }
              frames.push(JSON.stringify({ toolCall: { functionCalls: [{ id: callId, name, args }] } }));
            }
          }
        } else if (et === "response.completed" || et === "response.failed" || et === "response.incomplete") {
          this.responseInFlight = false;
          if (et !== "response.completed" && this.pendingCalls.size > 0 && [...this.pendingCalls.values()].every((v) => !v)) {
            this.pendingCalls.clear();
            this.pendingOutputs = [];
            this.wantsReply = false;
          }
          send.push(...this.flushResponses());
        }
        break;
      }

      case "error": {
        const err = obj(event.error);
        const message = str(err, "message") ?? str(err, "code") ?? "unknown error";
        frames.push(JSON.stringify({ error: { message } }));
        break;
      }

      default:
        break;
    }

    return { frames, send };
  }

  /** Periodic tick: closes quiet user turns and quiet spoken replies. */
  tick(t: number): GptLiveStep {
    const frames: string[] = [];
    if (this.userActive && t - this.lastUserAt >= USER_END_QUIET) {
      this.userActive = false;
      this.userHasWords = false;
      frames.push('{"voiceActivity":{"type":"ACTIVITY_END"}}');
    }
    if (this.modelSpeaking && (
      (this.quietSince != null && t - this.quietSince >= REPLY_GAP) ||
      (this.quietSince == null && t - this.lastModelAt >= REPLY_GAP * 2)
    )) {
      this.modelSpeaking = false;
      this.quietSince = null;
      frames.push('{"serverContent":{"generationComplete":true,"turnComplete":true}}');
    }
    return { frames, send: [] };
  }

  private enqueueClientItem(item: Json, create: boolean): string[] {
    if (!this.responseInFlight && this.pendingCalls.size === 0 && this.outboundQueue.length === 0) {
      const out = [JSON.stringify({ type: "response.item.create", item })];
      if (create) {
        this.responseInFlight = true;
        out.push('{"type":"response.create"}');
      }
      return out;
    }
    this.outboundQueue.push({ item, create });
    return this.flushResponses();
  }

  private flushResponses(): string[] {
    if (this.responseInFlight) return [];
    const out: string[] = [];
    if (this.pendingCalls.size > 0) {
      for (const answered of this.pendingCalls.values()) {
        if (!answered) return out;
      }
      out.push(...this.pendingOutputs.splice(0));
      this.pendingCalls.clear();
      const speak = this.wantsReply;
      this.wantsReply = false;
      if (speak) {
        this.responseInFlight = true;
        out.push('{"type":"response.create"}');
        return out;
      }
    }
    while (this.outboundQueue.length > 0) {
      const next = this.outboundQueue.shift()!;
      out.push(JSON.stringify({ type: "response.item.create", item: next.item }));
      if (next.create) {
        this.responseInFlight = true;
        out.push('{"type":"response.create"}');
        break;
      }
    }
    return out;
  }
}
