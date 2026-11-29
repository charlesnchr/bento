import assert from "node:assert/strict";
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
    // 20 ms at 16 kHz = 320 samples (640 bytes) -> 480 samples (960 bytes) at 24 kHz
    const frame = new Uint8Array(640);
    const view = new DataView(frame.buffer);
    for (let i = 0; i < 320; i++) view.setInt16(i * 2, Math.round(Math.sin(i / 10) * 10000), true);
    const up = resample16to24(frame, state);
    assert.equal(up.length, 960);
    assert.ok(peak(up) > 9000 && peak(up) <= 10000);

    // Odd-sized chunks accumulate exact 3:2 output over two chunks (3 + 3 = 6 samples -> 9 samples = 18 bytes)
    const oddState = { prev: 0, phase: 0 };
    const c1 = new Uint8Array(6);
    const c2 = new Uint8Array(6);
    const u1 = resample16to24(c1, oddState);
    const u2 = resample16to24(c2, oddState);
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

    // 640-byte 16 kHz mic frame -> 960-byte 24 kHz session.input_audio.append
    const audioFrames = frames.filter((f) => f.type === "session.input_audio.append");
    assert.ok(audioFrames.length > 0);
    assert.equal(Buffer.from(audioFrames[0].audio, "base64").length, 960);
  });

  test("drops continuous silent output audio and ends spoken turns after quiet gap", () => {
    const s = gptSim();
    s.advance(0.1);
    const silent = pcm24k(10);
    const audible = pcm24k(4000);

    // Idle silent frames never trigger play commands.
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    assert.equal(s.commands.filter((c) => c.type === "play").length, 0);

    // Audible audio plays and records transcript.
    s.gemini({ type: "session.output_transcript.delta", delta: "Copenhagen.", start_ms: 100, end_ms: 400 });
    s.gemini({ type: "session.output_audio.delta", delta: audible });
    assert.equal(s.commands.filter((c) => c.type === "play").length, 1);
    assert.deepEqual(s.lines(), [{ role: "assistant", text: "Copenhagen." }]);

    // After REPLY_GAP of silence, synthetic turnComplete finishes the turn cleanly.
    s.advance(0.1);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    s.advance(0.8);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    const playsAfterGap = s.commands.filter((c) => c.type === "play").length;
    s.advance(0.2);
    s.gemini({ type: "session.output_audio.delta", delta: silent });
    assert.equal(s.commands.filter((c) => c.type === "play").length, playsAfterGap);
  });

  test("handles ask_hermes (named and silent), async result delivery, list/check/cancel, and coding agent", () => {
    const s = gptSim({ handOff: "tone", codingAgent: { projects: ["Bento"] } });
    s.advance(0.1);

    // 1. User speaks -> ask_hermes (silent hand-off: function_call_output WITHOUT response.create)
    s.gemini({ type: "session.input_transcript.delta", delta: "Check my inbox", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Inbox check"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.4);

    assert.equal(s.hermes().length, 1);
    assert.equal(s.hermes()[0].request, "Check my inbox");
    assert.ok(s.hermes()[0].message.includes("Azure GPT-Live"));

    const sentAfterStart = s.sent().map((f) => JSON.parse(f));
    assert.ok(sentAfterStart.some((f) => f.type === "response.item.create" && f.item?.type === "function_call_output" && f.item?.call_id === "c1"));
    assert.equal(sentAfterStart.filter((f) => f.type === "response.create").length, 0);

    // 2. list_tasks (blocking: sends function_call_output AND response.create)
    s.gemini({ type: "response.event", event: { type: "response.created" } });
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", call_id: "l1", name: "list_tasks", arguments: "{}" } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.1);

    const sentAfterList = s.sent().map((f) => JSON.parse(f));
    assert.ok(sentAfterList.some((f) => f.type === "response.item.create" && f.item?.call_id === "l1" && String(f.item?.output).includes("Inbox check")));
    assert.equal(sentAfterList.filter((f) => f.type === "response.create").length, 1);
    s.gemini({ type: "response.event", event: { type: "response.completed" } });

    // 3. Hermes completes -> result injected via response.item.create + response.create
    s.complete("You have two unread emails.");
    s.advance(1.0);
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
      event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Build status"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(0.4);

    // Another backend response is currently in flight when Hermes finishes.
    s.gemini({ type: "response.event", event: { type: "response.in_progress" } });
    s.complete("Build passed.");
    s.advance(1.6);
    const beforeComplete = s.sent().map((f) => JSON.parse(f)).filter((f) => f.type === "response.create").length;
    assert.equal(beforeComplete, 0);

    // Once the in-flight response completes, the queued result flushes immediately.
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

    // Typed say message goes via response.item.create + response.create
    s.push({ type: "say", text: "Switch to Gemini" });
    const afterSay = s.sent().map((f) => JSON.parse(f));
    assert.ok(afterSay.some((f) => f.type === "response.item.create" && f.item?.content?.[0]?.text === "Switch to Gemini"));
    assert.equal(afterSay.filter((f) => f.type === "response.create").length, 1);

    // Host tool runs and answers
    s.gemini({
      type: "response.event",
      event: { type: "response.output_item.done", item: { type: "function_call", call_id: "h1", name: "switch_voice_model", arguments: '{"provider":"gemini"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    const hostCall = s.toolCalls().find((c) => c.kind === "host");
    assert.ok(hostCall && hostCall.kind === "host");
    assert.equal(hostCall.name, "switch_voice_model");
    s.push({ type: "tool.result", run: hostCall.run, text: "Switching to Gemini Live." });
    assert.ok(s.sent().some((f) => f.includes('"call_id":"h1"') && f.includes("Switching to Gemini Live.")));

    // Spoken "goodbye" hangs up cleanly and sends session.close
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
      event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "ask_hermes", arguments: '{"label":"Oslo flight"}' } },
    });
    s.gemini({ type: "response.event", event: { type: "response.completed" } });
    s.advance(2.5);
    assert.ok(s.statuses().includes("standby"));

    // Completing task wakes the call onto socket 2 with recap in session.start instructions.
    s.complete("Found a direct flight at 9am.");
    s.advance(0.5);
    const s2Frames = s.sent(2).map((f) => JSON.parse(f));
    const start2 = s2Frames.find((f) => f.type === "session.start");
    assert.ok(start2);
    assert.ok(String(start2.session.instructions).includes("Book a flight to Oslo"));
    assert.ok(s2Frames.some((f) => f.type === "response.item.create" && String(f.item?.content?.[0]?.text).includes("direct flight at 9am")));
  });

  test("supports client delegation fallback via chunked session.commentary.append", () => {
    const s = gptSim({ gptLive: { delegation: "client" }, handOff: "tone" });
    s.advance(0.1);
    const start = JSON.parse(s.sent()[0]);
    assert.deepEqual(start.session.delegation, { type: "client" });

    s.gemini({ type: "session.input_transcript.delta", delta: "What's on my calendar?", start_ms: 100, end_ms: 500 });
    s.advance(0.2);
    s.gemini({ type: "session.delegation.created", delegation: { id: "del_1", type: "delegation", target: "client" }, offset_ms: 500 });
    s.advance(0.4);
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
});

describe("dev/azure.mjs credential discovery", () => {
  test("validates Azure OpenAI origins and reads Hermes config key_env", () => {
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

    const found = discoverAzureLive({
      env: { VOICE_CORE_AZURE_ENDPOINT: "https://jules-aiml-2.openai.azure.com", VOICE_CORE_AZURE_API_KEY: "test-key" },
      hermesEnv: {},
      runtimePath: "/nonexistent/runtime.json",
      probePath: "/nonexistent/probe.env",
      hermesConfigPath: "/nonexistent/config.yaml",
    });
    assert.deepEqual(found, { endpoint: "https://jules-aiml-2.openai.azure.com", key: "test-key" });
  });
});
