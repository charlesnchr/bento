import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { peak, resample16to24 } from "../src/bytes.ts";
import { commentaryParts, convertSchema } from "../src/gptLive.ts";
import { discoverAzureLive, hermesKeyNames, normalizeAzureEndpoint } from "../dev/azure.mjs";
import { Sim } from "./sim.ts";

const fast = { settleQuiet: 0.1, settleMax: 1.5, tick: 0.05 };

function pcm24k(amplitude: number, bytes = 4800): string {
  const b = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 2) b.writeInt16LE((i / 2) % 2 === 0 ? amplitude : -amplitude, i);
  return b.toString("base64");
}

function gptSim(config: Record<string, unknown> = {}) {
  return new Sim({
    micEvery: 0.1,
    micBytes: 640,
    config: {
      limits: fast,
      api: "gpt-live",
      platform: "web",
      device: "browser",
      handOff: "named",
      supervise: true,
      ...config,
    } as any,
  });
}

describe("GPT-Live byte and schema helpers", () => {
  test("resample16to24 upsamples 3:2 cleanly across even and odd chunks", () => {
    const state = { prev: 0, phase: 0 };
    const frame = new Uint8Array(640);
    const view = new DataView(frame.buffer);
    for (let i = 0; i < 320; i++) view.setInt16(i * 2, Math.round(Math.sin(i / 10) * 10000), true);
    const up = resample16to24(frame, state);
    assert.equal(up.length, 960);
    assert.ok(peak(up) > 9000 && peak(up) <= 10000);

    const oddState = { prev: 0, phase: 0 };
    const u1 = resample16to24(new Uint8Array(6), oddState);
    const u2 = resample16to24(new Uint8Array(6), oddState);
    assert.equal(u1.length + u2.length, 18);
  });

  test("convertSchema lowercases OpenAPI types recursively", () => {
    const out = convertSchema({
      type: "OBJECT",
      properties: {
        level: { type: "INTEGER" },
        tags: { type: "ARRAY", items: { type: "STRING" } },
      },
      required: ["level"],
    }) as any;
    assert.equal(out.type, "object");
    assert.equal(out.properties.level.type, "integer");
    assert.equal(out.properties.tags.type, "array");
    assert.equal(out.properties.tags.items.type, "string");
    assert.deepEqual(out.required, ["level"]);
  });

  test("commentaryParts splits long UTF-8 text into <=400-byte chunks on whitespace", () => {
    const text = "word ".repeat(250).trim();
    const parts = commentaryParts(text);
    assert.ok(parts.length >= 3);
    assert.equal(parts.join(""), text);
    for (const p of parts) assert.ok(Buffer.byteLength(p, "utf8") <= 400);
  });
});

describe("GPT-Live adapter in Call", () => {
  test("sends session.start with defaults, converts tools, and upsamples mic audio to 24 kHz", () => {
    const s = gptSim({ codingAgent: { projects: ["Bento"] }, hostTools: [{ name: "tv_volume", description: "Set TV volume.", parameters: { type: "OBJECT", properties: { level: { type: "INTEGER" } } } }] });
    s.advance(0.15);

    const connect = s.commands.find((c) => c.type === "ws.connect");
    assert.ok(connect && connect.type === "ws.connect");
    assert.equal(connect.api, "gpt-live");
    assert.equal(connect.model, "gpt-live-1");

    const frames = s.sent().map((f) => JSON.parse(f));
    const start = frames.find((f) => f.type === "session.start");
    assert.ok(start);
    assert.equal(start.session.model, "gpt-live-1");
    assert.equal(start.session.audio.output.voice, "cedar");
    assert.equal(start.session.delegation.type, "responses");
    assert.equal(start.session.delegation.responses.model, "gpt-5.4-mini");
    const toolNames = start.session.delegation.responses.tools.map((t: any) => t.name);
    assert.deepEqual(toolNames, ["ask_hermes", "list_tasks", "check_task", "cancel_task", "ask_coding_agent", "tv_volume"]);
    const tv = start.session.delegation.responses.tools.find((t: any) => t.name === "tv_volume");
    assert.equal(tv.parameters.type, "object");
    assert.equal(tv.parameters.properties.level.type, "integer");

    const audioFrames = frames.filter((f) => f.type === "session.input_audio.append");
    assert.ok(audioFrames.length > 0);
    assert.equal(Buffer.from(audioFrames[0].audio, "base64").length, 960);
  });

  test("drops continuous silent output audio, preserves mid-reply 0.5 s pause as one turn, and ends after quiet gap", () => {
    const s = gptSim();
    s.advance(0.1);
    const silent = pcm24k(10);
    const audible = pcm24k(4000);

    s.gemini({ type: "session.output_audio.delta", delta: silent });
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    assert.equal(s.commands.filter((c) => c.type === "play").length, 0);

    // Part 1 of reply, then 0.5 s quiet pause (below REPLY_GAP 0.7 s), then part 2 -> still one assistant line.
    s.gemini({ type: "session.output_transcript.delta", delta: "Copenhagen ", start_ms: 100, end_ms: 300 });
    s.gemini({ type: "session.output_audio.delta", delta: audible });
    s.advance(0.1);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    s.advance(0.4);
    s.gemini({ type: "session.output_transcript.delta", delta: "is the capital.", start_ms: 800, end_ms: 1100 });
    s.gemini({ type: "session.output_audio.delta", delta: audible });
    assert.deepEqual(s.lines(), [{ role: "assistant", text: "Copenhagen is the capital." }]);

    // After >= 0.7 s of silence, synthetic turnComplete finishes the turn and stops forwarding silence.
    s.advance(0.1);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    s.advance(0.8);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    const playsAfterGap = s.commands.filter((c) => c.type === "play").length;
    s.advance(0.2);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    assert.equal(s.commands.filter((c) => c.type === "play").length, playsAfterGap);
  });

  test("waits for contiguous trailing transcript fragments before dispatching a spoken tool call", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);

    // User begins speaking; Azure emits a tool call early before the final clause arrives 950 ms later.
    s.gemini({ type: "session.input_transcript.delta", delta: "Check my calendar ", start_ms: 100, end_ms: 400 });
    s.advance(0.1);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Calendar"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    // 0.85 s later (within USER_END_QUIET = 1.0 s), the trailing clause arrives.
    s.advance(0.85);
    s.gemini({ type: "session.input_transcript.delta", delta: "for Friday afternoon.", start_ms: 950, end_ms: 1300 });
    assert.equal(s.hermes().length, 0);

    // Once quiet for USER_END_QUIET + settleQuiet, Hermes receives the complete request.
    s.advance(1.3);
    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my calendar for Friday afternoon.");
  });

  test("binds queued typed turns strictly to their own tool calls without merging unsent text", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);

    // User types turn 1 ("Check my calendar") -> sent immediately; user types turn 2 ("Check my inbox") while turn 1 is in flight.
    s.push({ type: "say", text: "Check my calendar" });
    s.push({ type: "say", text: "Check my inbox" });

    // Azure has only received turn 1 so far.
    const sentBeforeComplete = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.item.create");
    assert.equal(sentBeforeComplete.length, 1);
    assert.equal(sentBeforeComplete[0].item.content[0].text, "Check my calendar");

    // Azure calls ask_hermes for turn 1.
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Calendar"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.3);

    // Turn 1 dispatched ONLY "Check my calendar", NOT "Check my inbox"!
    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my calendar");

    // Because handOff is silent, turn 2 ("Check my inbox") flushes next to Azure and dispatches cleanly on its own.
    const sentAfterT1 = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.item.create" && f.item?.role === "user");
    assert.equal(sentAfterT1.length, 2);
    assert.equal(sentAfterT1[1].item.content[0].text, "Check my inbox");

    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c2", name: "ask_hermes", arguments: '{"label":"Inbox"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.3);

    assert.equal(s.hermes().length, 2);
    assert.equal(s.hermes()[1].request, "Check my inbox");
  });

  test("discards incomplete or failed backend function calls before execution", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);
    s.push({ type: "say", text: "Check my inbox" });

    // Incomplete function_call item followed by response.incomplete must never execute or emit function_call_output.
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "incomplete", call_id: "bad1", name: "ask_hermes", arguments: "{}" } },
    });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "bad2", name: "ask_hermes", arguments: "{}" } },
    });
    s.gemini({ type: "response.event", event: { type: "response.incomplete" } });
    s.advance(0.5);

    assert.equal(s.hermes().length, 0);
    const outputs = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.item.create" && f.item?.type === "function_call_output");
    assert.equal(outputs.length, 0);
  });

  test("survives recoverable active-response error and preserves retried typed turn ID even after competing response.created", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);
    s.push({ type: "say", text: "Check my calendar" });
    s.push({ type: "say", text: "Check my inbox" });

    // Competing voice response's response.created arrives BEFORE the conflict error for our client create.
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "error",
      error: { code: "conversation_already_has_active_response", message: "Conversation already has an active response in progress." },
    });
    assert.equal(s.ended(), undefined);

    // Competing voice response finishes -> our retried create goes out with turn 0 ("Check my calendar").
    const createsBefore = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.create").length;
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    const createsAfter = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.create").length;
    assert.equal(createsAfter, createsBefore + 1);

    // Retried response delegates ask_hermes -> must bind to turn 0 ("Check my calendar"), NOT queued turn 1 ("Check my inbox")!
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c_retry", name: "ask_hermes", arguments: '{"label":"Calendar"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.3);

    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my calendar");
  });

  test("binds deferred spoken tool call to the spoken turn even when a typed turn arrives 300 ms later", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);

    s.gemini({ type: "session.input_transcript.delta", delta: "Check my calendar", start_ms: 100, end_ms: 400 });
    s.advance(0.1);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c_spoken", name: "ask_hermes", arguments: '{"label":"Calendar"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });

    // User types another request 300 ms later while the spoken tool call is still deferred.
    s.advance(0.3);
    s.push({ type: "say", text: "Check my inbox" });
    s.advance(0.3);

    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my calendar");
  });

  test("rejected oversized typed input does not truncate an open spoken request", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);

    s.gemini({ type: "session.input_transcript.delta", delta: "Check my calendar ", start_ms: 100, end_ms: 400 });
    s.advance(0.1);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c_trunc", name: "ask_hermes", arguments: '{"label":"Calendar"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });

    // Oversized (>4000 char) typed message is rejected before touching the open spoken turn.
    s.advance(0.3);
    s.push({ type: "say", text: "x".repeat(4001) });
    s.advance(0.3);
    s.gemini({ type: "session.input_transcript.delta", delta: "for next Friday.", start_ms: 700, end_ms: 1000 });
    s.advance(1.3);

    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my calendar for next Friday.");
  });

  test("handles ask_hermes (silent), list_tasks, and async result delivery", () => {
    const s = gptSim({ handOff: "tone", codingAgent: { projects: ["Bento"] } });
    s.advance(0.1);

    s.gemini({ type: "session.input_transcript.delta", delta: "Check my inbox", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Inbox check"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(1.3);

    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my inbox");
    assert.ok(s.hermes()[0].message.includes("Azure GPT-Live"));

    const sentAfterStart = s.sent().map((f) => JSON.parse(f));
    assert.ok(sentAfterStart.some((f) => f.type === "response.item.create" && f.item?.type === "function_call_output" && f.item?.call_id === "c1"));
    assert.equal(sentAfterStart.filter((f) => f.type === "response.create").length, 0);

    // list_tasks (blocking: sends function_call_output AND response.create)
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "l1", name: "list_tasks", arguments: "{}" } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.1);

    const sentAfterList = s.sent().map((f) => JSON.parse(f));
    assert.ok(sentAfterList.some((f) => f.type === "response.item.create" && f.item?.call_id === "l1" && String(f.item?.output).includes("Inbox check")));
    assert.equal(sentAfterList.filter((f) => f.type === "response.create").length, 1);
    s.gemini({ type: "response.event", event: { type: "response.completed" } });

    // Hermes completes -> result injected via response.item.create + response.create
    s.complete("You have two unread emails.");
    s.advance(1.6);
    const sentAfterDone = s.sent().map((f) => JSON.parse(f));
    const injected = sentAfterDone.find((f) => f.type === "response.item.create" && f.item?.role === "user" && String(f.item?.content?.[0]?.text).includes("two unread emails"));
    assert.ok(injected);
    assert.equal(sentAfterDone.filter((f) => f.type === "response.create").length, 2);
  });

  test("queues outbound results while a backend response is in flight", () => {
    const s = gptSim({ handOff: "tone" });
    s.advance(0.1);
    s.gemini({ type: "session.input_transcript.delta", delta: "Check build status", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Build status"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(1.3);

    s.gemini({ type: "response.event", event: { type: "response.in_progress" } });
    s.complete("Build passed.");
    s.advance(1.6);
    const beforeComplete = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.create").length;
    assert.equal(beforeComplete, 0);

    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    const afterComplete = s.sent().map((f) => JSON.parse(f));
    assert.equal(afterComplete.filter((f) => f.type === "response.create").length, 1);
    assert.ok(afterComplete.some((f) => f.type === "response.item.create" && String(f.item?.content?.[0]?.text).includes("Build passed.")));
  });

  test("supports typed say messages, spoken voice commands, and host tools", () => {
    const s = gptSim({
      hostTools: [{ name: "switch_voice_model", description: "Switch model", parameters: { type: "OBJECT", properties: { provider: { type: "STRING" } } } }],
    });
    s.advance(0.1);

    s.push({ type: "say", text: "Switch to Gemini" });
    const afterSay = s.sent().map((f) => JSON.parse(f));
    assert.ok(afterSay.some((f) => f.type === "response.item.create" && f.item?.content?.[0]?.text === "Switch to Gemini"));
    assert.equal(afterSay.filter((f) => f.type === "response.create").length, 1);

    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "h1", name: "switch_voice_model", arguments: '{"provider":"gemini"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    const hostCall = s.toolCalls().find((c) => c.kind === "host");
    assert.ok(hostCall && hostCall.kind === "host");
    assert.equal(hostCall.name, "switch_voice_model");
    s.push({ type: "tool.result", run: hostCall.run, text: "Switching to Gemini Live." });
    assert.ok(s.sent().some((f) => f.includes('"call_id":"h1"') && f.includes("Switching to Gemini Live.")));

    s.gemini({ type: "session.input_transcript.delta", delta: "Goodbye", start_ms: 2000, end_ms: 2400 });
    s.advance(1.5);
    assert.ok(s.ended());
    assert.ok(s.sent().some((f) => f === '{"type":"session.close"}'));
  });

  test("supports standby and comeback with recap in session.start instructions", () => {
    const s = gptSim({ standbyAfter: 1, handOff: "tone" });
    s.advance(0.1);
    s.gemini({ type: "session.input_transcript.delta", delta: "Book a flight to Oslo", start_ms: 100, end_ms: 600 });
    s.advance(0.2);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", status: "completed", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Oslo flight"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(2.5);
    assert.ok(s.statuses().includes("standby"));

    s.complete("Found a direct flight at 9am.");
    s.advance(0.5);
    const s2Frames = s.sent(2).map((f) => JSON.parse(f));
    const start2 = s2Frames.find((f) => f.type === "session.start");
    assert.ok(start2);
    assert.ok(String(start2.session.instructions).includes("Book a flight to Oslo"));
    assert.ok(s2Frames.some((f) => f.type === "response.item.create" && String(f.item?.content?.[0]?.text).includes("direct flight at 9am")));
  });

  test("supports client delegation fallback via chunked commentary and rejects unsupported typed input", () => {
    const s = gptSim({ gptLive: { delegation: "client" }, handOff: "tone" });
    s.advance(0.1);
    const start = JSON.parse(s.sent()[0]);
    assert.deepEqual(start.session.delegation, { type: "client" });

    // Typed input in client mode emits an error instead of sending delegation_id: null.
    s.push({ type: "say", text: "Hello" });
    assert.ok(s.commands.some((c) => c.type === "error" && c.message.includes("client delegation")));
    assert.equal(s.sent().filter((f) => f.includes("session.commentary.append")).length, 0);

    s.gemini({ type: "session.input_transcript.delta", delta: "What's on my calendar?", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "session.delegation.created", delegation: { id: "del_1", type: "delegation", target: "client" }, offset_ms: 500 });
    s.advance(1.3);
    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "What's on my calendar?");

    s.complete("Meeting at 10am. " + "detail ".repeat(100));
    s.advance(1.6);
    const appends = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "session.commentary.append");
    assert.ok(appends.length >= 2);
    for (const a of appends) {
      assert.equal(a.delegation_id, "del_1");
      assert.ok(Buffer.byteLength(a.content, "utf8") <= 400);
    }
  });

  test("delivers final result in client delegation mode with named hand-off", () => {
    const s = gptSim({ gptLive: { delegation: "client" }, handOff: "named" });
    s.advance(0.1);
    s.gemini({ type: "session.input_transcript.delta", delta: "What's on my calendar?", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "session.delegation.created", delegation: { id: "del_named", type: "delegation", target: "client" }, offset_ms: 500 });
    s.advance(1.3);
    assert.equal(s.hermes().length, 1);

    // "Started" acknowledgement went out on del_named; final result must ALSO go out on del_named.
    const startedAppends = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "session.commentary.append");
    assert.ok(startedAppends.some((a) => a.delegation_id === "del_named" && a.content.includes("Started")));

    s.complete("Meeting at 10am.");
    s.advance(1.6);
    const allAppends = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "session.commentary.append");
    assert.ok(allAppends.some((a) => a.delegation_id === "del_named" && a.content.includes("Meeting at 10am.")));
  });
});

describe("dev/azure.mjs credential discovery", () => {
  test("validates origins, reads Hermes key_env, and never pairs mismatched resource keys", () => {
    assert.equal(normalizeAzureEndpoint("https://jules-aiml-2.openai.azure.com/"), "https://jules-aiml-2.openai.azure.com");
    assert.equal(normalizeAzureEndpoint("http://jules-aiml-2.openai.azure.com"), null);
    assert.equal(normalizeAzureEndpoint("https://example.com"), null);

    const yaml = [
      "providers:",
      "  - name: Jules 2",
      "    base_url: https://jules-aiml-2.openai.azure.com/openai/v1/",
      "    key_env: JULES_2_API_KEY",
    ].join("\n");
    assert.deepEqual(hermesKeyNames("https://jules-aiml-2.openai.azure.com", yaml), ["JULES_2_API_KEY"]);

    // Endpoint override for resource B must NOT inherit resource A's probe key!
    const tmp = mkdtempSync(join(os.tmpdir(), "bento-azure-test-"));
    try {
      const probe = join(tmp, "voice-probe.env");
      writeFileSync(probe, "VOICE_PROBE_AZURE_ENDPOINT=https://resource-a.openai.azure.com\nVOICE_PROBE_AZURE_KEY_NAME=KEY_A\n");
      const mismatched = discoverAzureLive({
        env: { VOICE_CORE_AZURE_ENDPOINT: "https://resource-b.openai.azure.com" },
        hermesEnv: { KEY_A: "secret-a" },
        runtimePath: join(tmp, "missing.json"),
        probePath: probe,
        hermesConfigPath: join(tmp, "missing.yaml"),
      });
      assert.equal(mismatched, null);

      const matched = discoverAzureLive({
        env: { VOICE_CORE_AZURE_ENDPOINT: "https://resource-a.openai.azure.com" },
        hermesEnv: { KEY_A: "secret-a" },
        runtimePath: join(tmp, "missing.json"),
        probePath: probe,
        hermesConfigPath: join(tmp, "missing.yaml"),
      });
      assert.deepEqual(matched, { endpoint: "https://resource-a.openai.azure.com", key: "secret-a" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
