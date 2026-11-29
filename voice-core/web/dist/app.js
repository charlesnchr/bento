// src/commands.ts
var FILLER = /* @__PURE__ */ new Set([
  "hey",
  "ok",
  "okay",
  "please",
  "now",
  "just",
  "so",
  "um",
  "uh",
  "oh",
  "alright",
  "right",
  "yeah",
  "yes",
  "thanks",
  "thank",
  "you",
  "gemini"
]);
function words(text) {
  return text.toLowerCase().replace(/['’`]/g, "").replace(/[^\p{L}\p{Nd}]+/gu, " ").trim().split(" ").filter((w) => w.length > 0);
}
function commandIn(utterance, commands, names = []) {
  const ignored = /* @__PURE__ */ new Set([...FILLER, ...names.flatMap(words)]);
  const said = words(utterance);
  let from = 0;
  let to = said.length;
  while (from < to && ignored.has(said[from])) from++;
  while (to > from && ignored.has(said[to - 1])) to--;
  if (from === to || to - from > 5) return null;
  const core2 = said.slice(from, to).join(" ");
  const is = (phrases) => phrases.some((p) => words(p).join(" ") === core2);
  if (is(commands.hangUp)) return "hangUp";
  if (is(commands.cancelAll ?? [])) return "cancelAll";
  if (is(commands.stop)) return "stop";
  return null;
}

// web/audio.ts
var WORKLETS = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.frame = new Int16Array(320);
    this.n = 0;
    // A windowed-sinc low-pass at 7 kHz, so nothing above 16 kHz's 8 kHz limit folds back into speech.
    const taps = 47, cut = 7000 / sampleRate;
    this.taps = new Float32Array(taps);
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const m = k - (taps - 1) / 2;
      const sinc = m === 0 ? 2 * cut : Math.sin(2 * Math.PI * cut * m) / (Math.PI * m);
      const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (taps - 1));
      this.taps[k] = sinc * w;
      sum += this.taps[k];
    }
    for (let k = 0; k < taps; k++) this.taps[k] /= sum;
    this.history = new Float32Array(taps);
    this.at = 0;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    const taps = this.taps, h = this.history, n = taps.length;
    for (let i = 0; i < input.length; i++) {
      h[this.at] = input[i];
      this.at = (this.at + 1) % n;
      // Only the samples kept need filtering: at most one in every step.
      if (this.pos > 1) { this.pos -= 1; continue; }
      let x = 0;
      for (let k = 0, j = this.at; k < n; k++, j = j + 1 === n ? 0 : j + 1) x += taps[k] * h[j];
      while (this.pos <= 1) {
        const s = Math.max(-1, Math.min(1, x));
        this.frame[this.n++] = s < 0 ? s * 32768 : s * 32767;
        if (this.n === this.frame.length) {
          this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
          this.frame = new Int16Array(320);
          this.n = 0;
        }
        this.pos += this.step;
      }
      this.pos -= 1;
    }
    return true;
  }
}

class Playback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];      // Float32Arrays at the context's rate
    this.offset = 0;
    this.cues = [];
    this.cueOffset = 0;
    this.reported = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "play") this.queue.push(m.samples);
      else if (m.type === "cue") this.cues.push(m.samples);
      else if (m.type === "flush") { this.queue = []; this.offset = 0; }
      else if (m.type === "stop") { this.queue = []; this.offset = 0; this.cues = []; this.cueOffset = 0; }
    };
  }
  process(_, outputs) {
    const out = outputs[0][0];
    out.fill(0);
    for (let i = 0; i < out.length && this.queue.length; i++) {
      out[i] = this.queue[0][this.offset++];
      if (this.offset >= this.queue[0].length) { this.queue.shift(); this.offset = 0; }
    }
    for (let i = 0; i < out.length && this.cues.length; i++) {
      out[i] = Math.max(-1, Math.min(1, out[i] + this.cues[0][this.cueOffset++]));
      if (this.cueOffset >= this.cues[0].length) { this.cues.shift(); this.cueOffset = 0; }
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    if (currentTime - this.reported > 0.1) {
      this.reported = currentTime;
      let queued = -this.offset;
      for (const q of this.queue) queued += q.length;
      this.port.postMessage({ queued: queued / sampleRate });
    }
    return true;
  }
}
registerProcessor("capture", Capture);
registerProcessor("playback", Playback);
`;
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
}
function toFloats(pcm, rate, target) {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const n = Math.floor(pcm.byteLength / 2);
  const out = new Float32Array(Math.floor(n * target / rate));
  const step = rate / target;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const a = view.getInt16(2 * Math.min(j, n - 1), true);
    const b = view.getInt16(2 * Math.min(j + 1, n - 1), true);
    out[i] = (a + (b - a) * (x - j)) / 32768;
  }
  return out;
}
var CallAudio = class {
  constructor() {
    this.context = null;
    this.playback = null;
    this.capture = null;
    this.stream = null;
    this.source = null;
    this.micOpts = null;
    this.onMicFrame = null;
    /** Incremented on every startMic/stopMic so superseded or cancelled getUserMedia calls never leak tracks. */
    this.micGen = 0;
    this.opening = null;
    this.stateListener = null;
    /** Seconds of speech queued, as the worklet last said. */
    this.queued = 0;
    /** The microphone's level, RMS of the last frame (0 to 1). */
    this.level = 0;
  }
  onAudioStateChange(listener) {
    this.stateListener = listener;
  }
  /** True when an AudioContext exists but the browser suspended it pending a user gesture. */
  get audioSuspended() {
    return this.context != null && this.context.state !== "running";
  }
  async resumeAudio() {
    const ctx = this.context;
    if (!ctx) return false;
    if (ctx.state === "running") return true;
    try {
      await ctx.resume();
    } catch {
    }
    return ctx.state === "running";
  }
  async open() {
    if (this.opening) {
      await this.opening;
      if (this.context?.state === "suspended") await this.context.resume().catch(() => {
      });
      return;
    }
    if (this.context) {
      if (this.context.state === "suspended") await this.context.resume().catch(() => {
      });
      return;
    }
    const init = (async () => {
      let ctx = null;
      try {
        ctx = new AudioContext({ latencyHint: "interactive" });
        ctx.onstatechange = () => this.stateListener?.();
        const url = URL.createObjectURL(new Blob([WORKLETS], { type: "text/javascript" }));
        await ctx.audioWorklet.addModule(url);
        const playback = new AudioWorkletNode(ctx, "playback", { numberOfInputs: 0, outputChannelCount: [2] });
        playback.port.onmessage = (e) => {
          this.queued = e.data.queued;
        };
        playback.connect(ctx.destination);
        this.context = ctx;
        this.playback = playback;
        this.stateListener?.();
      } catch (err) {
        try {
          await ctx?.close?.();
        } catch {
        }
        throw err;
      } finally {
        this.opening = null;
      }
    })();
    this.opening = init;
    await init;
  }
  /** Seconds from a sample leaving the worklet to the speaker, as the browser reckons it. */
  get outputLatency() {
    if (!this.context) return null;
    return this.context.baseLatency + (this.context.outputLatency ?? 0);
  }
  get micActive() {
    return this.capture != null && this.stream != null && this.stream.getTracks().some((t) => t.readyState === "live");
  }
  /** Starts the microphone if it isn't already running with the same options; otherwise swaps the frame callback cleanly. */
  async ensureMic(onFrame, options) {
    if (this.micActive && this.micOpts && this.micOpts.echoCancellation === options.echoCancellation && this.micOpts.noiseSuppression === options.noiseSuppression && this.micOpts.autoGainControl === options.autoGainControl) {
      await this.open();
      this.onMicFrame = onFrame;
      return;
    }
    await this.startMic(onFrame, options);
  }
  async startMic(onFrame, options) {
    this.stopMic();
    const gen = ++this.micGen;
    await this.open();
    if (gen !== this.micGen) return;
    const context = this.context;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, ...options } });
    if (gen !== this.micGen) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    let source = null;
    let capture = null;
    try {
      source = context.createMediaStreamSource(stream);
      capture = new AudioWorkletNode(context, "capture", { numberOfOutputs: 0 });
      capture.port.onmessage = (e) => {
        const frame = new Int16Array(e.data);
        let sum = 0;
        for (const s of frame) sum += s * s;
        this.level = Math.sqrt(sum / frame.length) / 32768;
        this.onMicFrame?.(frame, this.level);
      };
      source.connect(capture);
    } catch (err) {
      source?.disconnect();
      capture?.port.close();
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
    this.stream = stream;
    this.micOpts = { ...options };
    this.onMicFrame = onFrame;
    this.source = source;
    this.capture = capture;
  }
  stopMic() {
    this.micGen++;
    this.source?.disconnect();
    this.capture?.port.close();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source = null;
    this.capture = null;
    this.stream = null;
    this.micOpts = null;
    this.onMicFrame = null;
    this.level = 0;
  }
  play(pcm64) {
    if (!this.context || !this.playback) return;
    const samples = toFloats(base64ToBytes(pcm64), 24e3, this.context.sampleRate);
    this.playback.port.postMessage({ type: "play", samples }, [samples.buffer]);
  }
  cue(pcm64) {
    if (!this.context || !this.playback) return;
    const samples = toFloats(base64ToBytes(pcm64), 24e3, this.context.sampleRate);
    this.playback.port.postMessage({ type: "cue", samples }, [samples.buffer]);
  }
  flush() {
    this.playback?.port.postMessage({ type: "flush" });
  }
  stopPlayback() {
    this.playback?.port.postMessage({ type: "stop" });
    this.queued = 0;
  }
  stop() {
    this.stopMic();
    this.stopPlayback();
  }
};

// web/replay.ts
function line(o) {
  const text = JSON.stringify(o).replace(/"(data|pcm)":"[A-Za-z0-9+/=]{40,}"/g, '"$1":"\u2026"').replace(/\\"data\\":\\"[A-Za-z0-9+/=]{40,}\\"/g, '\\"data\\":\\"\u2026\\"');
  return text.length > 400 ? text.slice(0, 400) + "\u2026" : text;
}
function telling(o) {
  if (o.type === "mic" || o.type === "tick" || o.type === "play") return false;
  if (o.type === "ws.send" && String(o.data).startsWith('{"realtimeInput":{"audio"')) return false;
  if (o.type === "ws.message" && String(o.data).includes('"inlineData"') && !String(o.data).includes('"turnComplete"')) return false;
  return true;
}
function run(core2, r) {
  const created = JSON.parse(core2.create(JSON.stringify(r.config), r.start));
  const out = [created.commands.filter(telling).map(line)];
  for (const e of r.events) out.push(JSON.parse(core2.push(created.id, JSON.stringify(e))).filter(telling).map(line));
  return out;
}
var Replay = class {
  constructor(root, load) {
    this.root = root;
    this.load = load;
    root.innerHTML = `
      <h2>Trace replay</h2>
      <div class="bar"><select class="pick" aria-label="Recording"></select><button type="button" class="refresh" title="Refresh list" aria-label="Refresh list">\u21BB</button><button type="button" class="go">Replay</button>
      <label class="toggle-all"><input type="checkbox" class="all"> Show audio and ticks</label><span class="summary"></span></div>
      <div class="timeline"></div>`;
    root.querySelector(".refresh").onclick = () => void this.list();
    root.querySelector(".go").onclick = () => void this.replay().catch((err) => this.say(`Replay failed: ${err.message}`));
    void this.list();
  }
  say(text) {
    this.root.querySelector(".summary").textContent = text;
  }
  async list() {
    const pick = this.root.querySelector(".pick");
    pick.innerHTML = "";
    const traces = await (await fetch("/traces")).json();
    const scenarios = await (await fetch("/scenarios")).json();
    const traceGroup = document.createElement("optgroup");
    traceGroup.label = "Recorded calls";
    for (const t of traces) traceGroup.append(new Option(`${t.name} (${Math.round(t.bytes / 1024)} KB)`, `/traces/${t.name}`));
    const scenarioGroup = document.createElement("optgroup");
    scenarioGroup.label = "Scenarios";
    for (const s of scenarios) scenarioGroup.append(new Option(s, `/scenarios/${s}.json`));
    pick.append(traceGroup, scenarioGroup);
  }
  async recording(url) {
    const text = await (await fetch(url, { cache: "no-store" })).text();
    if (url.endsWith(".json")) return JSON.parse(text);
    const [header, ...events] = text.trim().split("\n").map((l) => JSON.parse(l));
    return { ...header, events };
  }
  async replay() {
    const url = this.root.querySelector(".pick").value;
    if (!url) return;
    const r = await this.recording(url);
    const latest = await this.load();
    let recorded = null;
    if (r.version && r.version !== latest.version) {
      const response = await fetch(`/versions/${r.version}.js`, { method: "HEAD" });
      if (response.ok) recorded = await this.load(`/versions/${r.version}.js`);
    }
    const now2 = run(latest, r);
    const then = recorded ? run(recorded, r) : null;
    const all = this.root.querySelector(".all").checked;
    const timeline = this.root.querySelector(".timeline");
    timeline.innerHTML = "";
    let first = -1;
    let differ = 0;
    const rows = [];
    const add = (cls, t, text) => {
      const row = document.createElement("div");
      row.className = `row ${cls}`;
      row.innerHTML = `<span class="t">${t}</span>`;
      const b = document.createElement("span");
      b.className = "b";
      b.textContent = text;
      row.append(b);
      timeline.append(row);
      rows.push(row);
      return row;
    };
    const t0 = r.start;
    for (let i = 0; i <= r.events.length; i++) {
      const e = i === 0 ? null : r.events[i - 1];
      const nowOut = now2[i];
      const thenOut = then ? then[i] : nowOut;
      const same = nowOut.length === thenOut.length && nowOut.every((c, j) => c === thenOut[j]);
      if (!same) {
        differ++;
        if (first < 0) first = i;
      }
      if (!same || all || e && telling(e) || nowOut.length > 0) {
        if (e && (all || telling(e) || !same)) add("in", (e.t - t0).toFixed(2), line(e));
        const t = e ? (e.t - t0).toFixed(2) : "0.00";
        if (same) for (const c of nowOut) add("out", t, c);
        else {
          for (const c of thenOut) add("out gone", t, `\u2212 ${c}`);
          for (const c of nowOut) add("out new", t, `+ ${c}`);
        }
      }
    }
    const versions = then ? `recorded by ${r.version}, replayed by it and by ${latest.version}` : `replayed by ${latest.version}` + (r.version && r.version !== latest.version ? ` (the recording's build ${r.version} isn't kept here)` : "");
    this.say(`${r.events.length} events, ${versions}. ` + (then ? differ ? `${differ} events answered differently, the first at event ${first}.` : "Both answered every event the same." : ""));
    if (first >= 0) timeline.querySelector(".gone, .new")?.scrollIntoView({ block: "center" });
  }
};

// web/scroll.ts
var AutoScroller = class {
  constructor(pane, options = {}) {
    this.pinned = true;
    this.jumping = false;
    this.lastScrollTop = 0;
    this.pane = pane;
    this.pinThreshold = options.pinThreshold ?? 32;
    this.jumpThreshold = options.jumpThreshold ?? 120;
    this.onJumpChange = options.onJumpChange;
    this.isEmpty = options.isEmpty;
    this.lastScrollTop = pane.scrollTop;
  }
  get isPinned() {
    return this.pinned;
  }
  distance() {
    return Math.max(0, this.pane.scrollHeight - this.pane.scrollTop - this.pane.clientHeight);
  }
  isVisible() {
    return this.pane.clientHeight > 0;
  }
  snapToBottom() {
    if (!this.isVisible()) return;
    this.pane.scrollTop = this.pane.scrollHeight;
    this.lastScrollTop = this.pane.scrollTop;
  }
  updateJump() {
    if (!this.onJumpChange) return;
    const empty = this.isEmpty?.() ?? false;
    const show = !empty && this.isVisible() && !this.jumping && this.distance() > this.jumpThreshold;
    this.onJumpChange(show);
  }
  /** Call after content is added, updated, or removed in the pane. */
  onContent(force = false) {
    if (force) {
      this.pinned = true;
      this.jumping = false;
    }
    if (this.pinned) {
      if (this.jumping && this.pane.scrollTo && this.isVisible()) {
        this.pane.scrollTo({ top: this.pane.scrollHeight, behavior: "smooth" });
      } else {
        this.snapToBottom();
      }
    }
    this.updateJump();
  }
  /** Call when the pane's viewport resizes (bars appearing, keyboard, tab switch). */
  onResize() {
    if (!this.isVisible()) return;
    if (this.pinned) {
      this.jumping = false;
      this.snapToBottom();
    } else {
      this.lastScrollTop = this.pane.scrollTop;
    }
    this.updateJump();
  }
  /** Call from the pane's scroll event listener. */
  onScroll() {
    if (!this.isVisible()) return;
    const top = this.pane.scrollTop;
    const dist = this.distance();
    const movedUp = top < this.lastScrollTop;
    this.lastScrollTop = top;
    if (dist <= this.pinThreshold) {
      this.pinned = true;
      this.jumping = false;
    } else if (movedUp) {
      this.pinned = false;
      this.jumping = false;
    }
    this.updateJump();
  }
  /** Call from the pane's scrollend event listener. */
  onScrollEnd() {
    if (!this.isVisible() || !this.jumping) return;
    this.jumping = false;
    if (this.distance() > this.pinThreshold) this.pinned = false;
    this.updateJump();
  }
  /** Call on user wheel-up or touchstart so an active smooth jump yields to the user. */
  cancelJump() {
    if (!this.jumping) return;
    this.jumping = false;
    if (this.isVisible()) {
      const top = this.pane.scrollTop;
      if (this.pane.scrollTo) this.pane.scrollTo({ top, behavior: "instant" });
      else this.pane.scrollTop = top;
      this.lastScrollTop = this.pane.scrollTop;
      if (this.distance() > this.pinThreshold) this.pinned = false;
    }
    this.updateJump();
  }
  /** Re-pin and scroll smoothly to the bottom (used by the jump-to-latest button). */
  jumpToBottom() {
    this.pinned = true;
    if (!this.isVisible()) {
      this.updateJump();
      return;
    }
    if (this.distance() <= this.pinThreshold || !this.pane.scrollTo) {
      this.jumping = false;
      this.snapToBottom();
    } else {
      this.jumping = true;
      this.lastScrollTop = this.pane.scrollTop;
      this.pane.scrollTo({ top: this.pane.scrollHeight, behavior: "smooth" });
    }
    this.updateJump();
  }
  /** Recompute pinned state from the current position after a user-driven layout change (e.g. expanding a result). */
  syncFromPosition() {
    if (!this.isVisible()) return;
    this.jumping = false;
    this.lastScrollTop = this.pane.scrollTop;
    this.pinned = this.distance() <= this.pinThreshold;
    this.updateJump();
  }
  /** Pause auto-scroll explicitly (e.g. when revealing an older result card). */
  unpin() {
    this.pinned = false;
    this.jumping = false;
    this.updateJump();
  }
};

// web/ui.ts
function normalizeDensity(value) {
  return value === "comfortable" ? "comfortable" : "compact";
}
function normalizeSideFilter(value) {
  if (value === "active" || value === "results") return value;
  return "all";
}
function parsePrefix(text) {
  const m = text.match(/^\/(t3|code|h|hermes)\s+(.*)$/is);
  if (!m) return { mode: null, rest: text };
  return { mode: /^(t3|code)$/i.test(m[1]) ? "t3" : "hermes", rest: m[2].trim() };
}
function canFollowUpResult(resultSession, activeSession2, hasTask) {
  return activeSession2 > 0 && resultSession === activeSession2 && hasTask;
}
function shouldClearUnreadResults(isMobile, drawerOpen, filter) {
  return !isMobile || drawerOpen && filter !== "active";
}
function resolveMobileBannerFilter(current, activeTotal, unreadResults) {
  if (activeTotal > 0) return current === "results" ? "all" : current;
  if (unreadResults > 0) return "results";
  return current;
}
function plainPreview(text, maxLen = 150) {
  const cleaned = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_, code) => ` ${code.trim()} `).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "").replace(/`([^`\n]+)`/g, "$1").replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen);
  const space = cut.lastIndexOf(" ");
  const base = space > Math.floor(maxLen * 0.6) ? cut.slice(0, space) : cut;
  return `${base.replace(/[.,;:\s-]+$/, "")}\u2026`;
}
function formatShortTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function resolveSideSections(filter, counts2) {
  if (filter === "results") {
    return {
      showTasksSection: false,
      showEmptyTasks: false,
      showResultsSection: true,
      showEmptyResults: counts2.results === 0,
      showEarlierSection: false,
      showDoneSection: false
    };
  }
  if (filter === "active") {
    return {
      showTasksSection: true,
      showEmptyTasks: counts2.active === 0 && counts2.earlier === 0,
      showResultsSection: false,
      showEmptyResults: false,
      showEarlierSection: counts2.earlier > 0,
      showDoneSection: counts2.done > 0
    };
  }
  const hasAnythingAboveDone = counts2.active > 0 || counts2.results > 0 || counts2.earlier > 0;
  return {
    showTasksSection: counts2.active > 0 || !hasAnythingAboveDone,
    showEmptyTasks: !hasAnythingAboveDone,
    showResultsSection: counts2.results > 0,
    showEmptyResults: false,
    showEarlierSection: counts2.earlier > 0,
    showDoneSection: counts2.done > 0
  };
}

// web/wakeClient.ts
var RECENT_MAX_BYTES = Math.round(1.5 * 32e3);
var WakeClient = class {
  constructor(callbacks, createWorker = () => new Worker("/wake.worker.js", { type: "module" })) {
    this.worker = null;
    this.loadedModelId = null;
    this.loadingModelId = null;
    this.currentThreshold = 0.7;
    this.gen = 0;
    this.seq = 0;
    this.lastSuppressedSeq = 0;
    this.lastAckedSeq = 0;
    this.recent = [];
    this.recentBytes = 0;
    this.ready = false;
    this.callbacks = callbacks;
    this.createWorker = createWorker;
  }
  /** Latest monotonic sequence number assigned by `feed()`. */
  get lastSeq() {
    return this.seq;
  }
  /** Highest sequence number of an in-flight suppressed frame, or 0 if none are scoring. */
  get inFlightSuppressedSeq() {
    return this.lastSuppressedSeq > this.lastAckedSeq ? this.lastSuppressedSeq : 0;
  }
  /** True while at least one suppressed frame is still queued or scoring in the worker. */
  get suppressedInFlight() {
    return this.inFlightSuppressedSeq > 0;
  }
  clearRecent() {
    this.recent = [];
    this.recentBytes = 0;
  }
  clearSuppressedTracking() {
    const hadInFlight = this.suppressedInFlight;
    this.lastSuppressedSeq = 0;
    this.lastAckedSeq = 0;
    if (hadInFlight) this.callbacks.onSuppressedSettled?.();
  }
  ensureWorker() {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = (e) => {
      const m = e.data;
      if (typeof m.gen === "number" && m.gen !== this.gen) return;
      if (m.type === "ready") {
        this.loadingModelId = null;
        this.loadedModelId = m.modelId;
        this.ready = true;
        this.callbacks.onReady?.(m.modelId, m.warmupMs);
      } else if (m.type === "ack") {
        const wasInFlight = this.suppressedInFlight;
        if (typeof m.seq === "number" && m.seq > this.lastAckedSeq) this.lastAckedSeq = m.seq;
        if (wasInFlight && !this.suppressedInFlight) this.callbacks.onSuppressedSettled?.();
      } else if (m.type === "detected") {
        const trailing = [];
        const rest = new Uint8Array(m.restBytes);
        const hitSeq = typeof m.seq === "number" ? m.seq : Number.MAX_SAFE_INTEGER;
        const hitItem = this.recent.find((item) => item.seq === hitSeq);
        if (rest.byteLength > 0) {
          trailing.push({ seq: hitSeq, bytes: rest, suppressed: hitItem?.suppressed ?? false });
        }
        for (const item of this.recent) {
          if (item.seq > hitSeq) trailing.push({ seq: item.seq, bytes: item.bytes, suppressed: item.suppressed });
        }
        this.clearRecent();
        this.lastSuppressedSeq = 0;
        this.lastAckedSeq = 0;
        this.callbacks.onDetected({
          score: m.score,
          atFrame: m.atFrame,
          trailing,
          inferMs: m.inferMs
        });
      } else if (m.type === "telemetry") {
        this.callbacks.onTelemetry?.({
          score: m.score,
          peak: m.peak,
          gateOpen: m.gateOpen,
          frames: m.frames,
          scored: m.scored,
          inferMs: m.inferMs
        });
      } else if (m.type === "error") {
        this.loadingModelId = null;
        this.ready = false;
        this.clearSuppressedTracking();
        this.callbacks.onError?.(String(m.message ?? "wake worker error"));
      }
    };
    worker.onerror = (err) => {
      this.loadingModelId = null;
      this.ready = false;
      this.clearSuppressedTracking();
      this.callbacks.onError?.(err.message || "wake worker failed");
    };
    this.worker = worker;
    return worker;
  }
  /** Loads (or switches to) the named model; ignores stale results from earlier loads. */
  load(modelId, threshold) {
    this.currentThreshold = threshold;
    const worker = this.ensureWorker();
    if (this.ready && this.loadedModelId === modelId) {
      worker.postMessage({ type: "config", threshold });
      return;
    }
    if (this.loadingModelId === modelId) {
      worker.postMessage({ type: "config", threshold });
      return;
    }
    this.gen++;
    this.ready = false;
    this.loadingModelId = modelId;
    this.clearRecent();
    this.clearSuppressedTracking();
    worker.postMessage({
      type: "load",
      gen: this.gen,
      modelId,
      url: `/wake/models/${encodeURIComponent(modelId)}.onnx`,
      threshold,
      wasmPaths: "/ort/"
    });
  }
  setThreshold(threshold) {
    this.currentThreshold = threshold;
    this.worker?.postMessage({ type: "config", threshold });
  }
  /** Feeds a 16 kHz PCM16 chunk to the worker; returns its sequence number (or 0 if not ready). */
  feed(samples, suppressed = false) {
    if (!this.ready || !this.worker) return 0;
    const seq = ++this.seq;
    if (suppressed) this.lastSuppressedSeq = seq;
    const bytes = new Uint8Array(samples.byteLength);
    bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    this.recent.push({ seq, bytes, suppressed });
    this.recentBytes += bytes.byteLength;
    while (this.recentBytes > RECENT_MAX_BYTES && this.recent.length > 1) {
      this.recentBytes -= this.recent.shift().bytes.byteLength;
    }
    const copy = new Int16Array(samples.length);
    copy.set(samples);
    this.worker.postMessage({ type: "feed", gen: this.gen, seq, ack: suppressed, pcm: copy.buffer }, [copy.buffer]);
    return seq;
  }
  reset() {
    this.clearRecent();
    this.clearSuppressedTracking();
    if (!this.worker || !this.ready) return;
    this.gen++;
    this.worker.postMessage({ type: "reset", gen: this.gen });
  }
  dispose() {
    this.gen++;
    this.ready = false;
    this.loadedModelId = null;
    this.loadingModelId = null;
    this.clearRecent();
    this.clearSuppressedTracking();
    if (this.worker) {
      this.worker.postMessage({ type: "dispose", gen: this.gen });
      this.worker.terminate();
      this.worker = null;
    }
  }
  get modelId() {
    return this.loadedModelId ?? this.loadingModelId;
  }
  get threshold() {
    return this.currentThreshold;
  }
};
var ScreenWakeLock = class {
  constructor(requestLock = () => navigator.wakeLock?.request("screen") ?? Promise.resolve(void 0)) {
    this.sentinel = null;
    this.gen = 0;
    this.requestLock = requestLock;
  }
  get held() {
    return this.sentinel != null && !this.sentinel.released;
  }
  async acquire(stillWanted) {
    if (this.held || !stillWanted()) return;
    const gen = ++this.gen;
    try {
      const lock = await this.requestLock();
      if (!lock) return;
      if (gen !== this.gen || !stillWanted()) {
        void lock.release().catch(() => {
        });
        return;
      }
      this.sentinel = lock;
      lock.addEventListener?.("release", () => {
        if (this.sentinel === lock) this.sentinel = null;
      });
    } catch {
    }
  }
  release() {
    this.gen++;
    const lock = this.sentinel;
    this.sentinel = null;
    void lock?.release().catch(() => {
    });
  }
};
function validBriefPcmBytes(pcm) {
  if (typeof pcm !== "string" || pcm.length === 0 || pcm.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(pcm)) return -1;
  const pad = pcm.endsWith("==") ? 2 : pcm.endsWith("=") ? 1 : 0;
  const size = Math.floor(pcm.length * 3 / 4) - pad;
  return size > 0 && size % 2 === 0 && size <= 288e4 ? size : -1;
}
var WakeAudioGate = class {
  constructor(maxDeferred = 60) {
    this.whileSpeaking = "send";
    this.muted = false;
    this.speechUntil = 0;
    this.deliverMax = 30;
    this.briefWait = 3;
    this.activeBrief = null;
    this.readyBriefs = [];
    this.requestedBriefs = /* @__PURE__ */ new Map();
    this.lastEventRanAnnounce = false;
    this.lastCut = null;
    this.lastStoppedBriefAt = null;
    this.replayFloorSeq = 0;
    this.deferred = [];
    this.maxDeferred = maxDeferred;
  }
  reset(whileSpeaking = "send", floorSeq = 0, limits = {}) {
    this.whileSpeaking = whileSpeaking;
    this.muted = limits.muted === true;
    this.speechUntil = 0;
    this.deliverMax = typeof limits.deliverMax === "number" ? limits.deliverMax : 30;
    this.briefWait = typeof limits.briefWait === "number" ? limits.briefWait : 3;
    this.activeBrief = null;
    this.readyBriefs = [];
    this.requestedBriefs.clear();
    this.lastEventRanAnnounce = false;
    this.lastCut = null;
    this.lastStoppedBriefAt = null;
    this.replayFloorSeq = floorSeq;
    this.deferred = [];
  }
  get hasDeferred() {
    return this.deferred.length > 0;
  }
  isSuppressed(t) {
    return this.whileSpeaking !== "send" && t < this.speechUntil;
  }
  onBriefRequest(id, eventTime) {
    if (id) this.requestedBriefs.set(id, eventTime);
  }
  onPlay(pcmBase64, eventTime, source) {
    const pad = pcmBase64.endsWith("==") ? 2 : pcmBase64.endsWith("=") ? 1 : 0;
    const pcmBytes = Math.max(0, Math.floor(pcmBase64.length * 3 / 4) - pad);
    this.speechUntil = Math.max(this.speechUntil, eventTime) + pcmBytes / 48e3;
    if (source === "announcer") {
      const briefAt = this.readyBriefs.shift() ?? eventTime;
      this.activeBrief = { from: eventTime, until: this.speechUntil, briefAt };
      this.lastStoppedBriefAt = null;
    }
  }
  onFlush(eventTime, hushed = false) {
    this.speechUntil = Math.min(this.speechUntil, eventTime);
    if (this.activeBrief && eventTime >= this.activeBrief.until) {
      this.activeBrief = null;
    }
    if (this.activeBrief) {
      const a = this.activeBrief;
      this.activeBrief = null;
      const played = (eventTime - a.from) / Math.max(0.1, a.until - a.from);
      if (hushed) {
        this.lastStoppedBriefAt = a.briefAt;
        this.lastCut = null;
      } else if (played < 0.8 && eventTime - a.briefAt < this.deliverMax) {
        this.readyBriefs.push(a.briefAt);
        this.lastCut = { at: eventTime, briefAt: a.briefAt };
      }
      return;
    }
    if (hushed && this.lastCut && eventTime - this.lastCut.at < 6) {
      const idx = this.readyBriefs.lastIndexOf(this.lastCut.briefAt);
      if (idx >= 0) {
        this.readyBriefs.splice(idx, 1);
        this.lastStoppedBriefAt = this.lastCut.briefAt;
      }
      this.lastCut = null;
    } else if (hushed) {
      this.lastCut = null;
    }
  }
  /** Mirrors core command side effects for playback, flushes, briefs, and voice stop commands. */
  observeCommands(commands, eventTime, eventType) {
    const hushed = eventType === "interrupt" || eventType === "stop" || commands.some((c) => c.type === "voiceCommand" && (c.command === "stop" || c.command === "cancelAll"));
    for (const c of commands) {
      if (c.type === "play" && typeof c.pcm === "string") {
        this.onPlay(c.pcm, eventTime, typeof c.source === "string" ? c.source : void 0);
      } else if (c.type === "flush") {
        this.onFlush(eventTime, hushed);
      } else if (c.type === "brief" && typeof c.id === "string") {
        this.onBriefRequest(c.id, eventTime);
      } else if (c.type === "log" && typeof c.message === "string" && c.message.startsWith("not a stop after all") && this.lastStoppedBriefAt != null) {
        this.readyBriefs.push(this.lastStoppedBriefAt);
        this.lastStoppedBriefAt = null;
      }
    }
    if (eventType !== "mic" && this.lastEventRanAnnounce) {
      this.lastEventRanAnnounce = false;
      for (const [id, askedAt] of this.requestedBriefs) {
        if (eventTime - askedAt >= this.briefWait) this.requestedBriefs.delete(id);
      }
    }
  }
  /**
   * Called immediately before pushing an event to the core. Returns any deferred unsuppressed
   * gap frames that must reach the core first so new playback cannot silence them.
   */
  beforePush(event, eventTime = 0) {
    if (event.type === "mic") return [];
    if (event.type === "mute") {
      this.lastEventRanAnnounce = false;
      this.muted = true;
      return this.flushDeferred();
    }
    if (event.type === "unmute") {
      this.lastEventRanAnnounce = false;
      this.muted = false;
      return [];
    }
    let acceptedBrief = false;
    if (event.type === "brief.failed" && typeof event.id === "string") {
      this.requestedBriefs.delete(event.id);
    } else if (event.type === "brief.ready" && typeof event.id === "string") {
      if (this.requestedBriefs.delete(event.id)) {
        const valid = validBriefPcmBytes(event.pcm) > 0 && typeof event.text === "string" && event.text.trim().length > 0;
        if (valid) {
          this.readyBriefs.push(eventTime);
          acceptedBrief = true;
        }
      }
    }
    this.lastEventRanAnnounce = event.type === "tick" || acceptedBrief;
    if (this.deferred.length === 0) return [];
    const canStartPlayback = acceptedBrief || this.readyBriefs.length > 0 && event.type === "tick" || event.type === "ws.message" && String(event.data ?? "").includes('"inlineData"');
    return canStartPlayback ? this.flushDeferred() : [];
  }
  flushDeferred() {
    if (this.deferred.length === 0) return [];
    const items = this.deferred.splice(0);
    for (const item of items) {
      if (item.floorSeq > this.replayFloorSeq) this.replayFloorSeq = item.floorSeq;
    }
    return items.map(({ pcm, t }) => ({ pcm, t }));
  }
  /** Detaches deferred frames before `push({ type: "wake" })` without bumping `replayFloorSeq` yet. */
  takeDeferred() {
    return this.deferred.splice(0);
  }
  onMicFrame(params) {
    if (this.muted) {
      return [{ pcm: params.pcm, t: params.t }];
    }
    const floorSeq = params.seq > 0 ? params.seq : params.lastSeq;
    if (!params.suppressed && this.whileSpeaking !== "send" && params.inFlightSuppressedSeq > this.replayFloorSeq) {
      this.deferred.push({ seq: params.seq, floorSeq, pcm: params.pcm, t: params.t });
      if (this.deferred.length > this.maxDeferred) return this.flushDeferred();
      return [];
    }
    const out = this.flushDeferred();
    if (!params.suppressed && floorSeq > this.replayFloorSeq) {
      this.replayFloorSeq = floorSeq;
    }
    out.push({ pcm: params.pcm, t: params.t });
    return out;
  }
  /**
   * Computes the ordered mic frames to replay after `push({ type: "wake" })`, skipping any chunk
   * at or below `replayFloorSeq` so already-forwarded gap frames are never followed by older audio.
   */
  planWakeReplay(hit, deferred, bytesToBase642) {
    const deferredSeqs = new Set(deferred.map((d) => d.seq).filter((s) => s > 0));
    const out = [];
    const replayedSeqs = /* @__PURE__ */ new Set();
    let maxFloor = this.replayFloorSeq;
    for (const chunk of hit.trailing) {
      if (chunk.bytes.byteLength === 0) continue;
      if (chunk.seq <= this.replayFloorSeq) continue;
      if (!chunk.suppressed && !deferredSeqs.has(chunk.seq)) continue;
      if (chunk.seq > 0) {
        replayedSeqs.add(chunk.seq);
        if (chunk.seq > maxFloor) maxFloor = chunk.seq;
      }
      out.push({ pcm: bytesToBase642(chunk.bytes) });
    }
    for (const item of deferred) {
      if (item.floorSeq > maxFloor) maxFloor = item.floorSeq;
      if (item.seq > 0 && replayedSeqs.has(item.seq)) continue;
      out.push({ pcm: item.pcm, t: item.t });
    }
    this.replayFloorSeq = maxFloor;
    return out;
  }
};

// web/app.ts
var GEMINI_VOICES = ["Charon", "Puck", "Kore", "Fenrir", "Aoede", "Orus", "Leda", "Zephyr", "Iapetus", "Algenib"];
var GPT_LIVE_VOICES = ["cedar", "marin", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];
var SWITCH_VOICE_TOOL = {
  name: "switch_voice_model",
  description: "Switches the active voice model between Gemini Live and Azure GPT-Live for this conversation. Use when the user asks to switch to GPT-Live or Gemini Live.",
  parameters: {
    type: "OBJECT",
    properties: {
      provider: { type: "STRING", enum: ["gemini", "gpt-live"], description: "Target voice model: gemini (Gemini Live) or gpt-live (Azure GPT-Live)." }
    },
    required: ["provider"]
  }
};
var $ = (id) => document.getElementById(id);
var now = () => performance.now() / 1e3;
var checked = (id) => $(id).checked;
async function loadCore(url = "/voice-core.js") {
  const source = await (await fetch(url, { cache: "no-store" })).text();
  const scope = {};
  new Function("globalThis", source)(scope);
  if (!scope.VoiceCore) throw new Error("the bundle didn't define VoiceCore");
  return scope.VoiceCore;
}
var FAKE_TV = [
  { name: "tv_volume", description: "Sets the living-room TV's volume, 0 to 100.", parameters: { type: "OBJECT", properties: { level: { type: "INTEGER" } }, required: ["level"] } },
  { name: "tv_pause", description: "Pauses or resumes what's playing on the TV.", parameters: { type: "OBJECT", properties: { pause: { type: "BOOLEAN" } } } }
];
var PRESETS = {
  web: { platform: "web", device: "browser", standbyAfter: 30, handOff: "named", supervise: true, vocabulary: ["Hermes", "Bento", "Woodhouse", "Pennyworth", "T3"] },
  "web wake word": {
    platform: "web",
    device: "browser",
    standbyAfter: 20,
    hangUpAfter: 120,
    handOff: "named",
    supervise: true,
    attention: { mode: "window", afterWake: 8, window: 5, afterQuestion: 10, afterHandOff: 3, afterAnnouncement: 0 },
    vocabulary: ["Hermes", "Bento", "Woodhouse", "Pennyworth", "T3"]
  },
  android: { platform: "Android", device: "phone", standbyAfter: 20 },
  "android wake word": { platform: "Android", device: "phone", standbyAfter: 20, hangUpAfter: 15 },
  macos: { platform: "macOS", device: "Mac", standbyAfter: 20 },
  echo: {
    platform: "Echo",
    device: "speaker",
    hangUpAfter: 6,
    standbyAfter: 8,
    earcons: true,
    vocabulary: ["Hermes", "Bento", "Woodhouse"],
    mic: { whileSpeaking: "wake", gainDb: 0 },
    hostTools: FAKE_TV
  }
};
var audio = new CallAudio();
var server;
var core = null;
var callId = 0;
var sessionSeq = 0;
var activeSession = 0;
var callName = "";
var ticker = 0;
var traceTimer = 0;
var startedAt = now();
var sockets = /* @__PURE__ */ new Map();
var captionSockets = /* @__PURE__ */ new Set();
var runs = /* @__PURE__ */ new Map();
var tasks = /* @__PURE__ */ new Map();
var results = /* @__PURE__ */ new Map();
var nextResultSeq = 0;
var sideFilter = "all";
var unreadMobileResults = 0;
var flashTimer = 0;
var earlierActiveCount = 0;
var earlierWaitingCount = 0;
var counts = { mic: 0, play: 0, sent: 0 };
var fakeTvLevel = 15;
var coreStatus = "idle";
var muted = false;
var holding = false;
var screenWakeLock = new ScreenWakeLock();
var wakeArmed = false;
var armGen = 0;
var coreWantsWake = false;
var wakePeriodCallId = null;
var wakeGate = new WakeAudioGate();
var wakeLoading = false;
var wakeStarting = false;
var startingCall = false;
var openingChunks = [];
var openingBytes = 0;
var OPENING_MAX_BYTES = 10 * 32e3;
var wakeLastTel = null;
var medium = "voice";
var activeApi = "gemini";
var pendingSwitchTimer = 0;
var pendingSwitchTarget = null;
var thinking = false;
var requests = /* @__PURE__ */ new Map();
var ending = Promise.resolve();
var HISTORY = "voice.history";
var HISTORY_MAX_AGE = 12 * 3600 * 1e3;
var chat = [];
var lastLine = null;
function remember(role, text, speaker, join = false) {
  const last = chat.at(-1);
  if (join && last && last.role === role && last.speaker === speaker) last.text += text;
  else chat.push(speaker ? { role, speaker, text } : { role, text });
  if (chat.length > 200) chat.splice(0, chat.length - 200);
  localStorage.setItem(HISTORY, JSON.stringify({ at: Date.now(), chat }));
}
function savedHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY) ?? "null");
    return saved && Date.now() - saved.at < HISTORY_MAX_AGE && Array.isArray(saved.chat) ? saved.chat : [];
  } catch {
    return [];
  }
}
function twoNoteTone(f1, f2, noteSec, amp) {
  const rate = 24e3, n = Math.round(rate * noteSec * 2), half = Math.round(rate * noteSec), out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const first = i < half;
    const t = i / rate, f = first ? f1 : f2, local = first ? t : t - noteSec;
    const env = Math.min(1, local * 60, (noteSec - local) * 60);
    out[i] = Math.round(Math.sin(2 * Math.PI * f * t) * Math.max(0, env) * amp);
  }
  return bytesToBase64(new Uint8Array(out.buffer));
}
var APPROVAL_TONE = twoNoteTone(660, 880, 0.16, 6e3);
var WAKE_TONE = twoNoteTone(587.33, 880, 0.11, 5500);
var SLEEP_TONE = twoNoteTone(659.25, 493.88, 0.11, 3400);
var metrics = { rtt: [], reply: [], lastVoice: 0, lastPlay: 0, replied: true };
function median(xs) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function showMetrics() {
  const parts = [];
  const rtt = median(metrics.rtt);
  if (rtt != null) parts.push(`${Math.round(rtt * 1e3)} ms`);
  const reply = median(metrics.reply);
  if (reply != null) parts.push(`reply ${metrics.reply.at(-1).toFixed(1)}s (${reply.toFixed(1)}s med)`);
  const out = audio.outputLatency;
  if (out != null) parts.push(`audio ${Math.round(out * 1e3)} ms`);
  let buffered = 0;
  for (const ws of sockets.values()) buffered += ws.bufferedAmount;
  if (buffered > 32e3) parts.push(`upload +${(buffered / 32e3).toFixed(1)}s`);
  $("metrics").textContent = parts.join(" \xB7 ");
}
async function ping() {
  const t = now();
  try {
    await fetch("/ping", { cache: "no-store" });
    metrics.rtt.push(now() - t);
    if (metrics.rtt.length > 12) metrics.rtt.shift();
  } catch {
  }
  showMetrics();
}
function applyTheme(choice) {
  const root = document.documentElement;
  if (choice === "dark" || choice === "light") root.dataset.theme = choice;
  else delete root.dataset.theme;
  const dark = choice === "dark" || choice !== "light" && matchMedia("(prefers-color-scheme: dark)").matches;
  const meta = document.getElementById("theme-color");
  if (meta) meta.setAttribute("content", dark ? "#0e0f0f" : "#f6f5f0");
  for (const btn of Array.from(document.querySelectorAll("#theme-picker button"))) {
    btn.classList.toggle("on", btn.dataset.theme === (choice || "system"));
  }
}
function applyDensity(choice) {
  const density = normalizeDensity(choice);
  const root = document.documentElement;
  if (density === "comfortable") root.dataset.density = "comfortable";
  else delete root.dataset.density;
  for (const btn of Array.from(document.querySelectorAll("#density-picker button"))) {
    btn.classList.toggle("on", btn.dataset.density === density);
  }
  requestAnimationFrame(() => updateAllResultClamping());
}
function setCallButton(live2) {
  const btn = $("call");
  btn.classList.toggle("live", live2);
  const label = btn.querySelector(".call-label");
  if (label) label.textContent = live2 ? "Hang up" : "Call";
}
function syncResumeButtons(show) {
  $("resume").hidden = !show;
  $("hero-resume").hidden = !show;
}
function syncComposer() {
  const input = $("text");
  const trimmed = input.value.trim();
  $("sendbtn").classList.toggle("ready", trimmed.length > 0);
  const parsed = parsePrefix(trimmed);
  $("mode-wrap").dataset.mode = parsed.mode ?? $("mode").value;
}
function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor(total % 3600 / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
var VIZ_WEIGHTS = [0.48, 0.86, 1, 0.78, 0.44];
function updateVisualizer(mode, level) {
  const viz = $("viz");
  viz.dataset.mode = mode;
  const bars = viz.children;
  if (mode === "listening" || mode === "working") {
    const energy = Math.min(1, level * 14);
    for (let i = 0; i < bars.length; i++) {
      const h = 0.24 + energy * VIZ_WEIGHTS[i] * 0.76;
      bars[i].style.transform = `scaleY(${h.toFixed(2)})`;
    }
  } else {
    for (let i = 0; i < bars.length; i++) bars[i].style.transform = "";
  }
}
function notify(title, body) {
  if (!document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body: body.slice(0, 180), icon: "/web/icons/icon-192.png", tag: title });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
  }
}
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("on"), 1800);
}
function log(kind, text, cls = "") {
  const pane = $("log");
  const row = document.createElement("div");
  row.className = `row ${cls}`;
  row.innerHTML = `<span class="t">${(now() - startedAt).toFixed(2)}</span><span class="k">${kind}</span>`;
  const body = document.createElement("span");
  body.className = "b";
  body.textContent = text;
  row.append(body);
  const stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 30;
  pane.append(row);
  while (pane.childElementCount > 3e3) pane.firstElementChild.remove();
  if (stick) pane.scrollTop = pane.scrollHeight;
}
function brief(data) {
  return data.replace(/"(data|audio|delta)":"[A-Za-z0-9+/=]{40,}"/g, (m, k) => `"${k}":"\u2026${Math.round((m.length - k.length - 5) * 3 / 4)} bytes"`).slice(0, 600);
}
function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function markdown(text) {
  const blocks = escapeHtml(text.trim()).split(/```(?:\w+)?\n?/);
  return blocks.map((block, i) => {
    if (i % 2 === 1) return `<pre><code>${block.replace(/\n$/, "")}</code></pre>`;
    const inline = (s) => s.replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>').replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
    let html = "";
    let list = null;
    for (const raw of block.split("\n")) {
      const item = raw.match(/^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/);
      if (item) {
        const kind = item[1] ? "ol" : "ul";
        if (list !== kind) {
          if (list) html += `</${list}>`;
          html += `<${kind}>`;
          list = kind;
        }
        html += `<li>${inline(item[2])}</li>`;
        continue;
      }
      if (list) {
        html += `</${list}>`;
        list = null;
      }
      const heading = raw.match(/^#{1,6}\s+(.*)$/);
      html += heading ? `<div class="md-h">${inline(heading[1])}</div>` : raw.trim() === "" ? "<br>" : `${inline(raw)}<br>`;
    }
    if (list) html += `</${list}>`;
    return html.replace(/(<br>)+$/, "");
  }).join("");
}
var transcriptScroll = new AutoScroller($("transcript"), {
  onJumpChange: (show) => {
    $("jumpbottom").hidden = !show;
  },
  isEmpty: () => !$("empty").hidden
});
function scrollDown(force = false) {
  transcriptScroll.onContent(force);
}
var openLine = null;
function assistantSpeaker() {
  return medium === "voice" && activeApi === "gpt-live" ? "GPT-Live" : "Gemini";
}
function transcript(role, text, line2) {
  $("empty").hidden = true;
  const pane = $("transcript");
  const last = pane.lastElementChild;
  if (openLine === line2 && last && last.dataset.role === role) last.querySelector(".text").textContent += text;
  else {
    const row = document.createElement("div");
    row.className = `line ${role}`;
    row.dataset.role = role;
    row.innerHTML = `<span class="who">${role === "user" ? "You" : assistantSpeaker()}</span><span class="text"></span>`;
    row.querySelector(".text").textContent = text.trimStart();
    pane.append(row);
    openLine = line2;
  }
  scrollDown();
}
function caption(text) {
  const pane = $("transcript");
  let row = document.getElementById("caption");
  if (text == null) {
    row?.remove();
    scrollDown();
    return;
  }
  $("empty").hidden = true;
  if (!row) {
    row = document.createElement("div");
    row.id = "caption";
    row.className = "line user caption";
    row.innerHTML = `<span class="who">You</span><span class="text"></span>`;
    pane.prepend(row);
  }
  row.querySelector(".text").textContent = text;
  scrollDown();
}
function note(text) {
  $("empty").hidden = true;
  const row = document.createElement("div");
  row.className = "line note";
  row.textContent = text;
  $("transcript").append(row);
  openLine = null;
  scrollDown();
}
function resultClampPx(el) {
  const raw = getComputedStyle(el).getPropertyValue("--res-clamp-max").trim();
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : 64;
}
function syncExpandAllButton() {
  const clamped = [...results.values()].filter((r) => r.card.classList.contains("clamped"));
  const btn = $("toggle-all-results");
  btn.hidden = clamped.length === 0;
  if (clamped.length === 0) return;
  const anyCollapsed = clamped.some((r) => !r.card.classList.contains("open"));
  btn.textContent = anyCollapsed ? "Expand all" : "Collapse all";
}
function setResultOpen(entry, open) {
  const clamped = entry.card.classList.contains("clamped");
  const next = clamped && open;
  entry.card.classList.toggle("open", next);
  entry.head.setAttribute("aria-expanded", String(!clamped || next));
  entry.moreBtn.textContent = next ? "Show less" : "Show more";
  syncExpandAllButton();
}
function updateResultClamping(entry) {
  if (entry.body.offsetParent === null) return;
  const overflows = entry.body.scrollHeight > resultClampPx(entry.card) + 4;
  entry.card.classList.toggle("clamped", overflows);
  if (!overflows) entry.card.classList.remove("open");
  entry.moreBtn.hidden = !overflows;
  const isOpen = entry.card.classList.contains("open");
  entry.moreBtn.textContent = isOpen ? "Show less" : "Show more";
  entry.head.setAttribute("aria-expanded", String(!overflows || isOpen));
}
function updateAllResultClamping() {
  for (const entry of results.values()) updateResultClamping(entry);
  syncExpandAllButton();
}
function syncResultFollowUpButtons() {
  for (const entry of results.values()) {
    if (!entry.followBtn) continue;
    const canFollow = canFollowUpResult(entry.sessionId, activeSession, Boolean(entry.taskId && tasks.has(entry.taskId)));
    entry.followBtn.hidden = !canFollow;
    if (!canFollow) entry.card.querySelector("form")?.remove();
  }
}
function clearUnreadIfResultsVisible() {
  if (unreadMobileResults === 0) return;
  const drawerOpen = document.body.classList.contains("tasks-open");
  if (shouldClearUnreadResults(mobileLayout.matches, drawerOpen, sideFilter)) {
    unreadMobileResults = 0;
    updateTaskChrome();
  }
}
function focusResult(id) {
  const entry = results.get(id);
  if (!entry) return;
  if (sideFilter === "active") setSideFilter("all");
  if (mobileLayout.matches) setTasksOpen(true);
  requestAnimationFrame(() => {
    updateResultClamping(entry);
    if (entry.card.classList.contains("clamped")) setResultOpen(entry, true);
    for (const r of results.values()) r.card.classList.remove("flash");
    void entry.card.offsetWidth;
    entry.card.classList.add("flash");
    clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => entry.card.classList.remove("flash"), 1400);
    entry.card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
}
function result(agent, label, text, failed = false, taskId, sessionId = activeSession) {
  $("empty").hidden = true;
  const id = `res-${++nextResultSeq}`;
  const who = agent === "t3" ? "T3" : "Hermes";
  const agentCls = agent === "t3" ? "t3" : "";
  const snippet = plainPreview(text, 160) || "(empty response)";
  const refRow = document.createElement("button");
  refRow.type = "button";
  refRow.className = `line handoff ${agentCls} ${failed ? "failed" : ""}`.trim();
  refRow.dataset.resultId = id;
  refRow.innerHTML = `<span class="badge ${agentCls}">${who}</span><span class="handoff-label">${escapeHtml(label)}</span><span class="handoff-snippet">${escapeHtml(snippet)}</span><span class="handoff-cue">${failed ? "Failed" : "Open \u2197"}</span>`;
  refRow.onclick = () => focusResult(id);
  $("transcript").append(refRow);
  openLine = null;
  scrollDown();
  const card = document.createElement("article");
  card.className = `res-card ${agentCls} ${failed ? "failed" : ""}`.trim();
  card.dataset.resultId = id;
  const head = document.createElement("button");
  head.type = "button";
  head.className = "res-head";
  head.setAttribute("aria-expanded", "true");
  head.innerHTML = `<span class="badge ${agentCls}">${who}</span><span class="res-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>` + (failed ? `<span class="res-pill">Failed</span>` : "") + `<span class="res-time">${formatShortTime(/* @__PURE__ */ new Date())}</span><span class="res-chev" aria-hidden="true"></span>`;
  const body = document.createElement("div");
  body.className = "res-body";
  body.innerHTML = markdown(text);
  const foot = document.createElement("div");
  foot.className = "res-foot";
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "res-act primary";
  moreBtn.textContent = "Show more";
  moreBtn.hidden = true;
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "res-act";
  copyBtn.textContent = "Copy";
  copyBtn.onclick = () => {
    void navigator.clipboard?.writeText(text);
    toast("Result copied");
  };
  foot.append(moreBtn, copyBtn);
  let followBtn;
  if (taskId) {
    followBtn = document.createElement("button");
    followBtn.type = "button";
    followBtn.className = "res-act";
    followBtn.textContent = "Follow up";
    followBtn.onclick = () => {
      if (!canFollowUpResult(sessionId, activeSession, tasks.has(taskId))) {
        syncResultFollowUpButtons();
        return;
      }
      const view = tasks.get(taskId);
      if (view) followUpForm(card, view.c, sessionId);
    };
    foot.append(followBtn);
  }
  card.append(head, body, foot);
  const entry = { id, agent, label, text, failed, taskId, sessionId, card, head, body, moreBtn, followBtn, refRow };
  const toggle = () => {
    if (!entry.card.classList.contains("clamped")) return;
    setResultOpen(entry, !entry.card.classList.contains("open"));
  };
  head.onclick = toggle;
  moreBtn.onclick = toggle;
  results.set(id, entry);
  $("results").prepend(card);
  const drawerOpen = document.body.classList.contains("tasks-open");
  if (!shouldClearUnreadResults(mobileLayout.matches, drawerOpen, sideFilter)) unreadMobileResults++;
  syncSideLayout();
  updateTaskChrome();
  requestAnimationFrame(() => {
    updateResultClamping(entry);
    syncExpandAllButton();
  });
  return id;
}
function elapsed(seconds) {
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m ${Math.floor(seconds % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
var noTasks = document.getElementById("notasks");
var live = (state) => state === "running" || state.startsWith("waiting");
var isActiveTask = (view) => live(view.c.state) || Boolean(view.approval);
function setSideFilter(filter) {
  sideFilter = normalizeSideFilter(filter);
  for (const btn of Array.from(document.querySelectorAll("#side-tabs button"))) {
    const on = btn.dataset.filter === sideFilter;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  syncSideLayout();
  clearUnreadIfResultsVisible();
  requestAnimationFrame(() => updateAllResultClamping());
}
function syncSideLayout() {
  const all = [...tasks.values()];
  const activeCurrent = all.filter(isActiveTask).length;
  const activeTotal = activeCurrent + earlierActiveCount;
  const resultsTotal = results.size;
  const earlierShown = $("earlier").childElementCount;
  const doneTotal = $("donenow").childElementCount + $("doneearlier").childElementCount;
  const vis = resolveSideSections(sideFilter, {
    active: activeCurrent,
    results: resultsTotal,
    earlier: earlierShown,
    done: doneTotal
  });
  $("tasks-section").hidden = !vis.showTasksSection;
  noTasks.hidden = !vis.showEmptyTasks;
  $("results-section").hidden = !vis.showResultsSection;
  $("noresults").hidden = !vis.showEmptyResults;
  $("earlierbox").hidden = !vis.showEarlierSection;
  $("donebox").hidden = !vis.showDoneSection;
  $("side-active-n").textContent = activeTotal > 0 ? String(activeTotal) : "";
  $("side-results-n").textContent = resultsTotal > 0 ? String(resultsTotal) : "";
  $("resultscount").textContent = resultsTotal > 0 ? `\xB7 ${resultsTotal}` : "";
  $("donecount").textContent = doneTotal > 0 ? `\xB7 ${doneTotal}` : "";
  syncResultFollowUpButtons();
}
function updateTaskChrome() {
  const all = [...tasks.values()];
  const activeCurrent = all.filter(isActiveTask).length;
  const waiting = all.filter((t) => t.c.state.startsWith("waiting") || Boolean(t.approval)).length;
  const activeTotal = activeCurrent + earlierActiveCount;
  const attentionTotal = waiting + earlierWaitingCount;
  const badgeCount = activeTotal > 0 ? activeTotal : unreadMobileResults;
  const badge = $("tasks-badge");
  badge.hidden = badgeCount === 0;
  badge.textContent = String(badgeCount);
  badge.classList.toggle("warn", attentionTotal > 0);
  const bar = $("mobile-tasks-bar");
  const showBar = activeTotal > 0 || unreadMobileResults > 0;
  bar.hidden = !showBar;
  bar.classList.toggle("visible", showBar);
  bar.classList.toggle("warn", attentionTotal > 0);
  if (showBar) {
    const approval = all.find((t) => t.approval);
    const label = approval ? `Approval needed: ${approval.c.label}` : attentionTotal > 0 ? `${attentionTotal} task${attentionTotal > 1 ? "s" : ""} waiting for you` : activeTotal > 0 ? `${activeTotal} active task${activeTotal > 1 ? "s" : ""}` : `${unreadMobileResults} new agent result${unreadMobileResults > 1 ? "s" : ""}`;
    $("mtb-text").textContent = label;
  }
}
function showTasks(force = false) {
  const pane = $("tasks");
  const done = $("donenow");
  const open = document.activeElement?.closest?.(".task");
  if (!force && open && (pane.contains(open) || done.contains(open)) && open.querySelector("form")) return;
  pane.innerHTML = "";
  done.innerHTML = "";
  const all = [...tasks.values()].reverse();
  if (all.length === 0) {
    pane.append(noTasks);
    $("taskcount").textContent = "";
    $("cancelall").hidden = true;
    syncSideLayout();
    updateTaskChrome();
    return;
  }
  const running = all.filter((t) => t.c.state === "running").length;
  const activeCount = all.filter(isActiveTask).length;
  $("taskcount").textContent = running > 0 ? `${running} running` : activeCount > 0 ? `${activeCount} waiting` : "";
  $("cancelall").hidden = !callId || running < 2;
  for (const view of all) {
    const t = view.c;
    const waiting = t.state.startsWith("waiting");
    const card = document.createElement("div");
    card.className = `task ${waiting ? "waiting" : t.state}`;
    const age = (view.ended ?? now()) - view.since;
    card.innerHTML = `<div class="meta-row"><span class="badge ${t.agent === "t3" ? "t3" : ""}">${t.agent === "t3" ? "T3" : "Hermes"}</span><span class="label"></span><span class="state">${t.state === "running" ? '<span class="spin"></span>' : ""}${escapeHtml(t.state)}</span><span class="age">${elapsed(age)}</span></div><div class="p"></div>`;
    const labelEl = card.querySelector(".label");
    labelEl.textContent = t.label;
    labelEl.title = t.label;
    card.querySelector(".p").textContent = t.progress ?? t.request;
    if (t.question) {
      const q = document.createElement("div");
      q.className = "q";
      q.textContent = `Asks: ${t.question}`;
      card.append(q);
    }
    if (view.approval && t.state === "running") {
      const box = document.createElement("div");
      box.className = "approval";
      box.innerHTML = `<div class="approval-head">Hermes asks to run</div><code></code><div class="acts"></div>`;
      box.querySelector("code").textContent = view.approval.command;
      const answer = (choice) => {
        view.approval = void 0;
        showTasks(true);
        void fetch("/hermes/approval", { method: "POST", body: JSON.stringify({ call: callName, taskId: t.id, choice }) }).then((r) => toast(r.ok ? choice === "once" ? "Approved" : "Denied" : "That approval had already lapsed"));
      };
      for (const [label, choice] of [["Approve once", "once"], ["Deny", "deny"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        if (choice === "once") b.className = "go";
        else b.className = "danger";
        b.onclick = () => answer(choice);
        box.querySelector(".acts").append(b);
      }
      card.append(box);
    }
    if (t.state !== "running") view.approval = void 0;
    const acts = document.createElement("div");
    acts.className = "acts";
    const button = (text, fn, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      if (cls) b.className = cls;
      b.onclick = fn;
      acts.append(b);
      return b;
    };
    if (callId && activeSession > 0) {
      const originSession = activeSession;
      button(waiting ? "Answer" : "Follow up", () => followUpForm(card, t, originSession));
      if (t.state === "running") button("Cancel", () => push({ type: "cancelTask", task: t.id }), "danger");
    }
    if (view.resultId) button("Result", () => focusResult(view.resultId));
    if (view.thread) button("Copy id", () => {
      void navigator.clipboard?.writeText(view.thread);
      toast("Thread id copied");
    });
    if (acts.childElementCount) card.append(acts);
    (isActiveTask(view) ? pane : done).append(card);
  }
  if (pane.childElementCount === 0) pane.append(noTasks);
  syncSideLayout();
  updateTaskChrome();
}
function followUpForm(card, t, originSession) {
  const existing = card.querySelector("form");
  if (existing) {
    existing.querySelector("input")?.focus();
    return;
  }
  const form = document.createElement("form");
  form.className = "followup-form";
  form.innerHTML = `<input type="text" placeholder="Tell \u201C${escapeHtml(t.label)}\u201D\u2026" enterkeyhint="send"><button type="submit">Send</button>`;
  const input = form.querySelector("input");
  form.onsubmit = (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (text) {
      if (!canFollowUpResult(originSession, activeSession, tasks.has(t.id))) {
        toast("That task's call has ended");
      } else {
        push({ type: "steer", task: t.id, text });
        note(`You \u2192 ${t.label}: ${text}`);
        scrollDown(true);
      }
    }
    input.blur();
    form.remove();
    showTasks();
  };
  input.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      input.blur();
      form.remove();
      showTasks();
    }
  };
  card.append(form);
  input.focus();
}
async function showEarlier() {
  let list = [];
  try {
    list = await (await fetch("/agent/recent", { cache: "no-store" })).json();
  } catch {
  }
  const current = new Set([...tasks.values()].map((v) => v.thread).filter(Boolean));
  list = list.filter((t) => !current.has(t.thread));
  const pane = $("earlier");
  const done = $("doneearlier");
  pane.innerHTML = "";
  done.innerHTML = "";
  earlierActiveCount = 0;
  earlierWaitingCount = 0;
  for (const t of list) {
    const card = document.createElement("div");
    const state = t.waiting ? "waiting for approval in T3" : t.status;
    card.className = `task ${t.status === "running" ? "running" : t.waiting ? "waiting" : "finished"}`;
    const ago = Math.max(0, (Date.now() - Date.parse(t.updated)) / 1e3);
    card.innerHTML = `<div class="meta-row"><span class="badge t3">T3</span><span class="label"></span><span class="state">${t.status === "running" ? '<span class="spin"></span>' : ""}${escapeHtml(state)}</span><span class="age">${elapsed(ago)} ago</span></div><div class="p"></div>`;
    const labelEl = card.querySelector(".label");
    labelEl.textContent = t.title;
    labelEl.title = t.title;
    card.querySelector(".p").textContent = t.last || (t.branch ? `On ${t.branch}` : "");
    const acts = document.createElement("div");
    acts.className = "acts";
    if (t.pr) {
      const a = document.createElement("a");
      a.href = t.pr;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = "PR \u2197";
      acts.append(a);
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy id";
    copy.onclick = () => {
      void navigator.clipboard?.writeText(t.thread);
      toast("Thread id copied");
    };
    acts.append(copy);
    card.append(acts);
    const active = t.status === "running" || t.waiting;
    if (active) earlierActiveCount++;
    if (t.waiting) earlierWaitingCount++;
    (active ? pane : done).append(card);
  }
  syncSideLayout();
  updateTaskChrome();
}
var STATUS_TEXT = {
  idle: "Idle",
  connecting: "Connecting\u2026",
  listening: "Listening",
  working: "Listening \xB7 tasks running",
  dormant: "Dormant \xB7 waiting for wake word",
  standby: "Paused while tasks run \xB7 speak to resume",
  waking: "Resuming\u2026",
  ended: "Ended"
};
function showStatus(message) {
  const typed = Boolean(callId) && medium === "text";
  const speaking = Boolean(callId) && !typed && coreStatus !== "standby" && coreStatus !== "dormant" && audio.queued > 0.05;
  const armedIdle = !callId && wakeArmed;
  const shown = callId ? speaking || typed && thinking ? "speaking" : coreStatus : armedIdle ? "armed" : coreStatus;
  $("status").className = shown;
  document.body.dataset.state = callId ? shown : armedIdle ? "armed" : "idle";
  document.body.classList.toggle("in-session", Boolean(callId));
  const wakeLabel = selectedWakeModel()?.label ?? "wake word";
  let text = armedIdle ? wakeLoading ? `Loading \u201C${wakeLabel}\u201D\u2026` : audio.audioSuspended ? `Tap anywhere to activate \u201C${wakeLabel}\u201D` : `Waiting for \u201C${wakeLabel}\u201D` : speaking ? "Speaking" : coreStatus === "dormant" ? `Dormant \xB7 say \u201C${wakeLabel}\u201D` : STATUS_TEXT[coreStatus] ?? coreStatus;
  if (typed && coreStatus !== "ended") text = thinking ? "Writing\u2026" : coreStatus === "working" ? "Chat \xB7 tasks running" : "Chat";
  if (callId && !typed && muted && !holding && !speaking) text += " \xB7 muted";
  if (holding) text = "Talking (hold)";
  if (message) text = `${text}: ${message}`;
  if (coreStatus !== "ended" || message || armedIdle) $("statustext").textContent = text;
  $("hush").classList.toggle("live", speaking || typed && thinking);
  const bar = $("callbar");
  bar.hidden = !callId;
  $("wake-now").hidden = !(callId && !typed && (coreStatus === "dormant" || coreStatus === "standby"));
  if (callId) {
    $("callbar-state").textContent = text;
    $("calltimer").hidden = typed;
    if (!typed) $("calltimer").textContent = formatClock(now() - startedAt);
    const vizMode = typed ? thinking ? "thinking" : "idle" : speaking ? "speaking" : muted && !holding ? "muted" : shown;
    updateVisualizer(vizMode, muted && !holding ? 0 : audio.level);
  }
}
function push(event, t = now()) {
  if (!core || !callId) return [];
  const flushed = wakeGate.beforePush(event, t);
  if (medium === "voice") {
    for (const item of flushed) {
      if (!callId) break;
      counts.mic++;
      push({ type: "mic", pcm: item.pcm }, item.t);
    }
  }
  const e = { ...event, t };
  const quiet = e.type === "mic" || e.type === "tick";
  if (!quiet) log("in", e.type === "ws.message" ? `ws ${e.sid} \u2190 ${brief(String(e.data))}` : JSON.stringify(e).slice(0, 400), "in");
  const commands = JSON.parse(core.push(callId, JSON.stringify(e)));
  run2(commands, t, typeof event.type === "string" ? event.type : void 0);
  return commands;
}
function run2(commands, eventTime = now(), eventType) {
  wakeGate.observeCommands(commands, eventTime, eventType);
  for (const c of commands) {
    switch (c.type) {
      case "ws.connect":
        connect(c.sid, c.purpose === "captions", c.api);
        break;
      case "ws.send": {
        sockets.get(c.sid)?.send(c.data);
        const isAudio = c.data.startsWith('{"realtimeInput":{"audio"') || c.data.startsWith('{"type":"session.input_audio.append"');
        if (!isAudio) log("out", `ws ${c.sid} \u2192 ${brief(c.data)}`, "out");
        else if (!captionSockets.has(c.sid)) counts.sent++;
        break;
      }
      case "ws.close":
        sockets.get(c.sid)?.close();
        sockets.delete(c.sid);
        log("out", `ws ${c.sid} close`, "out");
        break;
      case "mic.start": {
        log("out", c.type, "out");
        const pendingOpening = wakeStarting ? openingChunks.splice(0) : [];
        openingBytes = 0;
        wakeStarting = false;
        void audio.ensureMic(onMic, micOptions()).catch((err) => {
          log("error", `microphone: ${err.message}`, "err");
          toast(`Microphone: ${err.message}`);
        });
        if (pendingOpening.length > 0) {
          const totalMs = Math.round(pendingOpening.reduce((s, b) => s + b.byteLength, 0) / 32);
          log("out", `flushing ${totalMs} ms spoken after wake word`, "out");
          queueMicrotask(() => {
            if (!callId) return;
            for (const chunk of pendingOpening) {
              if (!callId) break;
              counts.mic++;
              push({ type: "mic", pcm: bytesToBase64(chunk) });
            }
          });
        }
        break;
      }
      case "mic.restart":
        log("out", c.type, "out");
        void audio.startMic(onMic, micOptions()).catch((err) => {
          log("error", `microphone: ${err.message}`, "err");
          toast(`Microphone: ${err.message}`);
        });
        break;
      case "mic.stop":
        if (!wakeArmed) audio.stopMic();
        break;
      case "play": {
        const t = now();
        if (!metrics.replied && audio.queued < 0.05 && t - metrics.lastPlay > 0.6 && metrics.lastVoice > 0 && t - metrics.lastVoice < 10) {
          metrics.reply.push(t - metrics.lastVoice);
          if (metrics.reply.length > 20) metrics.reply.shift();
          metrics.replied = true;
          showMetrics();
        }
        metrics.lastPlay = t;
        audio.play(c.pcm);
        counts.play++;
        break;
      }
      case "flush":
        audio.flush();
        log("out", "flush", "out");
        break;
      case "cue":
        audio.cue(c.pcm);
        log("out", `cue ${c.earcon}`, "out");
        if (c.earcon === "taskStarted") metrics.replied = true;
        break;
      case "wakeword":
        ensureCoreWake(Boolean(c.on));
        break;
      case "tool.call":
        void tool(c);
        break;
      case "tool.cancel":
        cancelRun(c.run, c.reason);
        break;
      case "tool.steer":
        void steerRun(c);
        break;
      case "status": {
        const prev = coreStatus;
        coreStatus = c.status;
        if (c.status === "dormant" && prev !== "dormant" && checked("wake-cue")) audio.cue(SLEEP_TONE);
        showStatus(c.status === "ended" ? c.message ?? void 0 : void 0);
        log("status", c.status + (c.message ? `: ${c.message}` : ""), "status");
        if (c.status === "ended") {
          if (c.message) note(c.message);
          end();
        }
        break;
      }
      case "llm.request":
        void generate(c.id, c.body);
        break;
      case "llm.cancel":
        requests.get(c.id)?.abort();
        requests.delete(c.id);
        log("out", `request ${c.id} dropped`, "out");
        break;
      case "thinking":
        thinking = c.on;
        showStatus();
        break;
      case "error":
        note(c.message);
        log("error", c.message, "err");
        break;
      case "caption":
        caption(c.text);
        break;
      case "transcript":
        transcript(c.role, c.text, c.line);
        remember(c.role, c.text, c.role === "assistant" ? assistantSpeaker() : void 0, lastLine === c.line);
        lastLine = c.line;
        break;
      case "task": {
        const view = tasks.get(c.id) ?? { c, since: now(), ended: null };
        if (c.state === "running" && view.c.state !== "running") {
          view.since = now();
          view.ended = null;
        }
        if (c.state !== "running" && view.ended == null) view.ended = now();
        view.c = c;
        tasks.set(c.id, view);
        showTasks();
        break;
      }
      case "questions":
        break;
      case "micSilent":
        $("micwarn").hidden = !c.silent;
        break;
      case "voiceCommand":
        toast(`Heard \u201C${c.heard}\u201D: ${c.command === "stop" ? "stopped" : c.command === "cancelAll" ? "cancelling every task" : "hanging up"}`);
        log("out", `voice command ${c.command}: ${c.heard}`, "out");
        break;
      case "log":
        log(c.level, c.message, c.level === "warn" ? "warn" : "");
        break;
      default:
        log("out", JSON.stringify(c).slice(0, 300), "out");
    }
  }
}
function flushDeferredMic() {
  const items = wakeGate.flushDeferred();
  if (!callId || medium !== "voice") return;
  for (const item of items) {
    if (!callId) break;
    counts.mic++;
    push({ type: "mic", pcm: item.pcm }, item.t);
  }
}
function onMic(samples, level) {
  const t = now();
  const suppressed = callId !== 0 && medium === "voice" && wakeGate.isSuppressed(t);
  const seq = shouldFeedWake() ? wakeClient.feed(samples, suppressed) : 0;
  if (wakeStarting) {
    const copy = new Uint8Array(samples.byteLength);
    copy.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    openingChunks.push(copy);
    openingBytes += copy.byteLength;
    while (openingBytes > OPENING_MAX_BYTES && openingChunks.length > 1) {
      openingBytes -= openingChunks.shift().byteLength;
    }
    return;
  }
  if (!callId || medium !== "voice") return;
  if (level > 0.03 && !(muted && !holding)) {
    metrics.lastVoice = t;
    if (audio.queued < 0.05) metrics.replied = false;
  }
  const pcm = bytesToBase64(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
  const toSend = wakeGate.onMicFrame({
    pcm,
    t,
    seq,
    lastSeq: wakeClient.lastSeq,
    inFlightSuppressedSeq: wakeClient.inFlightSuppressedSeq,
    suppressed
  });
  for (const item of toSend) {
    if (!callId) break;
    counts.mic++;
    push({ type: "mic", pcm: item.pcm }, item.t);
  }
}
function connect(sid, captions, api) {
  const query = captions ? "?for=captions" : api === "gpt-live" ? "?api=gpt-live" : "";
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live${query}`);
  sockets.set(sid, ws);
  if (captions) captionSockets.add(sid);
  const label = api === "gpt-live" ? "azure gpt-live" : server.route;
  log("out", `ws ${sid} connect (${label}${captions ? ", captions" : ""})`, "out");
  ws.onopen = () => push({ type: "ws.open", sid });
  ws.onmessage = (m) => push({ type: "ws.message", sid, data: typeof m.data === "string" ? m.data : "" });
  ws.onclose = (e) => {
    if (sockets.get(sid) !== ws && sockets.has(sid)) return;
    const httpStatus = e.code >= 4100 && e.code < 4600 ? e.code - 4e3 : void 0;
    push({ type: "ws.closed", sid, code: httpStatus ? void 0 : e.code, reason: e.reason, httpStatus });
  };
}
async function generate(id, body) {
  const abort = new AbortController();
  requests.set(id, abort);
  log("out", `request ${id} \u2192 ${server.textModel} (${Math.round(body.length / 1024)} KB)`, "out");
  try {
    const response = await fetch("/generate", { method: "POST", signal: abort.signal, headers: { "content-type": "application/json" }, body });
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      push({ type: "llm.end", id, status: response.status, error: `HTTP ${response.status}${text ? ": " + text.replace(/\s+/g, " ").slice(0, 200) : ""}` });
      return;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (; ; ) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let cut;
      while ((cut = buffer.indexOf("\n")) >= 0) {
        const line2 = buffer.slice(0, cut).replace(/\r$/, "");
        buffer = buffer.slice(cut + 1);
        if (line2.startsWith("data:")) push({ type: "llm.data", id, data: line2.slice(5).trim() });
      }
    }
    push({ type: "llm.end", id });
  } catch (err) {
    if (!abort.signal.aborted) push({ type: "llm.end", id, error: err.message });
  } finally {
    requests.delete(id);
  }
}
function cancelRun(key, reason) {
  const r = runs.get(key);
  log("out", `cancel ${key} (${reason})`, "out");
  if (!r) return;
  runs.delete(key);
  r.abort.abort();
  if (reason === "cancelled" && !checked("fakehermes")) {
    void fetch(r.agent === "t3" ? "/agent/cancel" : "/hermes/stop", { method: "POST", body: JSON.stringify({ call: callName, taskId: r.taskId }) });
  }
}
async function steerRun(c) {
  const r = runs.get(c.run);
  log("out", `steer ${c.run}: ${c.text}`, "out");
  if (checked("fakehermes")) return;
  const ok = r != null && await fetch(c.agent === "t3" ? "/agent/steer" : "/hermes/steer", { method: "POST", body: JSON.stringify({ call: callName, taskId: r.taskId, text: c.message }) }).then((x) => x.ok, () => false);
  if (!ok) push({ type: "tool.steerFailed", run: c.run, text: c.text });
  else toast(`${c.agent === "t3" ? "The coding agent" : "Hermes"} took the follow-up while it works`);
}
async function tool(c) {
  if (c.kind === "host") {
    log("out", `host tool ${c.name} ${JSON.stringify(c.args)}`, "out");
    if (c.name === "switch_voice_model") {
      const target = c.args?.provider === "gpt-live" ? "gpt-live" : "gemini";
      const label = target === "gpt-live" ? "Azure GPT-Live" : "Gemini Live";
      const current = activeApi === "gpt-live" ? "gpt-live" : "gemini";
      if (target === "gpt-live" && !server.gptLive) {
        push({ type: "tool.result", run: c.run, text: "Azure GPT-Live is not configured on this server." });
        return;
      }
      if (developerOverrides().hasApi) {
        push({ type: "tool.result", run: c.run, text: 'Cannot switch voice models because Developer config JSON explicitly sets "api".' });
        return;
      }
      if (target === current) {
        push({ type: "tool.result", run: c.run, text: `Already using ${label}.` });
        return;
      }
      if (hasActiveTasks()) {
        push({ type: "tool.result", run: c.run, text: "Cannot switch voice models while tasks are active or waiting. Wait for them to finish or cancel them first." });
        return;
      }
      push({ type: "tool.result", run: c.run, text: `Switching to ${label} now. Say a short handover like "Switching to ${label}".` });
      scheduleProviderSwitch(target);
      return;
    }
    const answer = c.name === "tv_volume" ? `The TV is at ${fakeTvLevel = Number(c.args?.level ?? fakeTvLevel)}.` : c.name === "tv_pause" ? c.args?.pause === false ? "Playing." : "Paused." : "Done.";
    setTimeout(() => push({ type: "tool.result", run: c.run, text: answer }), 300);
    return;
  }
  const agent = c.agent === "t3" ? "t3" : "hermes";
  const originSession = activeSession;
  log("out", `${agent} ${c.followUp ? "follow-up" : "task"} "${c.label}"${c.project ? ` in ${c.project}` : ""}: ${c.request}`, "out");
  const abort = new AbortController();
  runs.set(c.run, { abort, agent, taskId: c.taskId });
  const done = (text, failed = false) => {
    if (!runs.has(c.run)) return;
    runs.delete(c.run);
    const view = tasks.get(c.taskId);
    const resId = result(agent, c.label, text, failed, c.taskId, originSession);
    notify(`${agent === "t3" ? "T3" : "Hermes"} \xB7 ${c.label}`, text);
    if (!failed) {
      remember("assistant", text, `${agent === "t3" ? "T3" : "Hermes"} \xB7 ${c.label}`);
      lastLine = null;
    }
    if (view) {
      view.resultId = resId;
      showTasks();
    }
    push({ type: "tool.result", run: c.run, text, failed });
  };
  if (checked("fakehermes")) {
    const timer = setTimeout(() => done(`(Fake ${agent === "t3" ? "T3" : "Hermes"}) Done: \u201C${c.request}\u201D. Nothing was actually run.`), Number($("fakedelay").value) * 1e3);
    abort.signal.onabort = () => clearTimeout(timer);
    return;
  }
  try {
    const response = await fetch(agent === "t3" ? "/agent" : "/hermes", {
      method: "POST",
      signal: abort.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ call: callName, taskId: c.taskId, followUp: c.followUp, message: c.message, label: c.label, request: c.request, project: c.project, approvals: "screen" })
    });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (; ; ) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += value;
      let cut;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = block.match(/^event: (.*)$/m)?.[1];
        if (!event) continue;
        const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] ?? "{}");
        if (event === "progress") push({ type: "task.progress", task: c.taskId, text: data.text });
        else if (event === "thread") {
          const view = tasks.get(c.taskId);
          if (view) {
            view.thread = data.thread;
            showTasks();
          }
        } else if (event === "approval") {
          const view = tasks.get(c.taskId);
          if (view) {
            view.approval = { command: data.command };
            showTasks(true);
          }
          toast(`Hermes asks to run: ${data.command.slice(0, 80)}`);
          notify(`Hermes \xB7 ${c.label} needs your approval`, data.command);
          audio.cue(APPROVAL_TONE);
        } else if (event === "result") done(data.text, data.failed);
        else if (event === "error") {
          runs.delete(c.run);
          push({ type: "tool.error", run: c.run, message: data.message });
        }
      }
    }
    if (runs.has(c.run)) {
      runs.delete(c.run);
      push({ type: "tool.error", run: c.run, message: "the server closed the stream without a result" });
    }
  } catch (err) {
    if (!abort.signal.aborted && runs.has(c.run)) {
      runs.delete(c.run);
      push({ type: "tool.error", run: c.run, message: err.message });
    }
  }
}
function micOptions() {
  const aec = checked("aec");
  return { echoCancellation: aec, noiseSuppression: aec, autoGainControl: aec };
}
function numberSetting(id, fallback, min = 0, max = 3600) {
  const n = Number($(id).value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
function developerOverrides() {
  try {
    const given = JSON.parse($("config").value);
    if (!given || typeof given !== "object") {
      return { nonWebPlatform: null, hasApi: false, hasAttention: false, hasHangUp: false, hasStandby: false, hasMicWhileSpeaking: false };
    }
    const nonWebPlatform = typeof given.platform === "string" && given.platform !== "web" ? given.platform : null;
    const mic = given.mic && typeof given.mic === "object" ? given.mic : null;
    return {
      nonWebPlatform,
      hasApi: given.api !== void 0,
      hasAttention: given.attention !== void 0,
      hasHangUp: given.hangUpAfter !== void 0,
      hasStandby: given.standbyAfter !== void 0,
      hasMicWhileSpeaking: mic != null && mic.whileSpeaking !== void 0
    };
  } catch {
    return { nonWebPlatform: null, hasApi: false, hasAttention: false, hasHangUp: false, hasStandby: false, hasMicWhileSpeaking: false };
  }
}
function hasActiveTasks() {
  return [...tasks.values()].some(isActiveTask);
}
function selectedProvider() {
  const el = document.getElementById("provider");
  if (el?.value === "gpt-live" && server?.gptLive) return "gpt-live";
  return "gemini";
}
function updateRouteBadge(api) {
  if (!server) return;
  const eff = api ?? (selectedProvider() === "gpt-live" ? "gpt-live" : server.route);
  if (eff === "gpt-live" && server.gptLive) {
    $("route").textContent = `Azure \xB7 ${server.gptLive.model}`;
  } else {
    $("route").textContent = `${server.route === "vertex" ? "Vertex" : "Gemini API"} \xB7 ${server.model.split("/").pop()}`;
  }
}
function syncVoiceOptions(provider) {
  const select = $("voice");
  const voices = provider === "gpt-live" ? GPT_LIVE_VOICES : GEMINI_VOICES;
  const storageKey = provider === "gpt-live" ? "voice.gpt-live-voice" : "voice.voice";
  const saved = localStorage.getItem(storageKey);
  select.innerHTML = "";
  for (const v of voices) select.add(new Option(v, v));
  select.value = saved && voices.includes(saved) ? saved : voices[0];
}
function setProvider(provider) {
  const next = provider === "gpt-live" && server?.gptLive ? "gpt-live" : "gemini";
  $("provider").value = next;
  localStorage.setItem("voice.provider", next);
  syncVoiceOptions(next);
  updateRouteBadge();
}
function cancelProviderSwitch() {
  window.clearInterval(pendingSwitchTimer);
  pendingSwitchTimer = 0;
  pendingSwitchTarget = null;
}
function scheduleProviderSwitch(target) {
  cancelProviderSwitch();
  pendingSwitchTarget = target;
  const scheduledAt = now();
  let heardAudio = false;
  pendingSwitchTimer = window.setInterval(() => {
    if (!callId || pendingSwitchTarget !== target) {
      cancelProviderSwitch();
      return;
    }
    if (audio.queued > 0.05) heardAudio = true;
    const elapsedS = now() - scheduledAt;
    const done = heardAudio && audio.queued < 0.05 && elapsedS >= 0.8 || elapsedS >= 3;
    if (!done) return;
    cancelProviderSwitch();
    if (hasActiveTasks()) {
      toast("Kept current voice model while tasks are active");
      return;
    }
    if (developerOverrides().hasApi) {
      toast("Voice model is locked by Developer config JSON");
      return;
    }
    setProvider(target);
    note(`Switching to ${target === "gpt-live" ? "Azure GPT-Live" : "Gemini Live"}\u2026`);
    push({ type: "stop" });
    void start(true).catch((err) => {
      toast(err.message);
      log("error", err.message, "err");
    });
  }, 150);
}
function readConfig(typed = false) {
  const given = JSON.parse($("config").value);
  const provider = selectedProvider();
  const useGptLive = given.api === "gpt-live" || given.api === void 0 && provider === "gpt-live";
  const config = {
    model: useGptLive ? server.gptLive?.model ?? "gpt-live-1" : server.model,
    api: useGptLive ? "gpt-live" : server.route === "vertex" ? "vertex" : "gemini",
    today: (/* @__PURE__ */ new Date()).toISOString().slice(0, 10),
    ...given,
    trace: checked("trace")
  };
  if (useGptLive && config.gptLive === void 0 && server.gptLive?.backendModel) {
    config.gptLive = { backendModel: server.gptLive.backendModel };
  }
  if (checked("ptt")) config.muted = true;
  if (given.voice === void 0) {
    if (useGptLive && provider !== "gpt-live") {
      config.voice = localStorage.getItem("voice.gpt-live-voice") || GPT_LIVE_VOICES[0];
    } else if (!useGptLive && provider === "gpt-live") {
      config.voice = localStorage.getItem("voice.voice") || GEMINI_VOICES[0];
    } else {
      config.voice = $("voice").value;
    }
  }
  if (config.steering === void 0) config.steering = ["hermes", "t3"];
  if (config.handOff === void 0 && config.platform === "web") config.handOff = "named";
  if (config.supervise === void 0 && config.platform === "web") config.supervise = true;
  if (checked("coding") && (server.t3 || checked("fakehermes")) && config.codingAgent === void 0) config.codingAgent = { projects: server.t3 ?? [] };
  if (!useGptLive && checked("captions") && server.captionsModel && config.captions === void 0) config.captions = { model: server.captionsModel };
  const nonWeb = typeof given.platform === "string" && given.platform !== "web";
  if (!typed && !nonWeb && server.gptLive && given.hostTools === void 0 && given.api === void 0) {
    config.hostTools = [SWITCH_VOICE_TOOL];
  }
  if (!nonWeb) {
    const signaling = $("signaling").value;
    if (given.attention === void 0 && (signaling === "window" || signaling === "echo")) {
      config.attention = {
        mode: "window",
        afterWake: numberSetting("attn-after-wake", 8, 1, 60),
        window: numberSetting("attn-window", 5, 0, 60),
        afterQuestion: numberSetting("attn-after-question", 10, 0, 60),
        afterHandOff: 3,
        afterAnnouncement: 0
      };
    }
    if (given.hangUpAfter === void 0) {
      config.hangUpAfter = numberSetting("hangup-after", signaling === "echo" ? 15 : 300, 0, 3600);
    }
    if (signaling === "echo" && given.standbyAfter === void 0) {
      config.standbyAfter = 8;
    }
    const givenMic = given.mic && typeof given.mic === "object" ? given.mic : null;
    if ((!givenMic || givenMic.whileSpeaking === void 0) && (checked("wake-barge") || signaling === "echo")) {
      config.mic = { gainDb: 0, ...givenMic ?? {}, whileSpeaking: "wake" };
    }
  }
  return config;
}
async function start(carryOn = false, typed = false) {
  if (startingCall || callId) return false;
  startingCall = true;
  try {
    await ending;
    if (callId) return false;
    let given;
    try {
      given = readConfig(typed);
    } catch (err) {
      toast(`The developer settings aren't valid JSON: ${err.message}`);
      return false;
    }
    if (typed) {
      if (!server.textModel) {
        toast("This server has no text model for a chat: start a call to type to it");
        return false;
      }
      given = { ...given, medium: "text", muted: false };
      delete given.captions;
    }
    $("call").disabled = true;
    $("hero-call").disabled = true;
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission().catch(() => {
    });
    let loadedCore;
    try {
      if (!typed) await audio.open();
      loadedCore = await loadCore();
    } finally {
      $("call").disabled = false;
      $("hero-call").disabled = false;
    }
    if (callId) return false;
    core = loadedCore;
    if (typed) {
      wakeStarting = false;
      openingChunks = [];
      openingBytes = 0;
      if (wakeArmed) audio.stopMic();
    }
    medium = typed ? "text" : "voice";
    activeApi = given.api === "gpt-live" ? "gpt-live" : given.api === "vertex" ? "vertex" : "gemini";
    if (!typed) updateRouteBadge(activeApi);
    thinking = false;
    $("version").textContent = core.version;
    $("log").innerHTML = "";
    if (!typed && (tasks.size > 0 || $("transcript").childElementCount > 1)) note(`New call \xB7 ${(/* @__PURE__ */ new Date()).toLocaleTimeString()}`);
    scrollDown(true);
    tasks.clear();
    activeSession = ++sessionSeq;
    showTasks();
    counts = { mic: 0, play: 0, sent: 0 };
    metrics.reply = [];
    startedAt = now();
    muted = given.muted === true;
    const micCfg = given.mic && typeof given.mic === "object" ? given.mic : null;
    const limitsCfg = given.limits && typeof given.limits === "object" ? given.limits : null;
    const announceCfg = given.announce && typeof given.announce === "object" ? given.announce : null;
    wakeGate.reset(typeof micCfg?.whileSpeaking === "string" ? micCfg.whileSpeaking : "send", wakeClient.lastSeq, {
      deliverMax: typeof limitsCfg?.deliverMax === "number" ? limitsCfg.deliverMax : 30,
      briefWait: typeof announceCfg?.briefWait === "number" ? announceCfg.briefWait : 3,
      muted
    });
    wakePeriodCallId = null;
    wakeClient.reset();
    if (typed) {
      if (chat.length > 0 && given.history === void 0) given.history = chat;
    } else if (carryOn && given.history === void 0) given.history = savedHistory();
    else if (!carryOn) chat = [];
    if (carryOn && !typed) chat = savedHistory();
    lastLine = null;
    openLine = null;
    syncResumeButtons(false);
    callName = `${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${typed ? "chat" : "web"}-${core.version}`;
    const created = JSON.parse(core.create(JSON.stringify(given), now()));
    callId = created.id;
    if (!typed) {
      setCallButton(true);
      $("mic").disabled = false;
    }
    $("hush").disabled = false;
    $("mic").classList.toggle("muted", muted);
    run2(created.commands);
    showStatus();
    ticker = window.setInterval(() => {
      push({ type: "tick" });
      const level = muted && !holding ? 0 : audio.level;
      const strength = Math.min(1, level * 12);
      $("ring").style.opacity = String(strength);
      $("ring").style.transform = `scale(${(1 + strength * 0.12).toFixed(3)})`;
      $("counts").textContent = `mic ${counts.mic} \xB7 sent ${counts.sent} \xB7 played ${counts.play} \xB7 queued ${audio.queued.toFixed(1)} s`;
      showStatus();
    }, 100);
    traceTimer = window.setInterval(() => {
      void saveTrace();
      void ping();
      showTasks();
    }, 5e3);
    void ping();
    if (!typed) {
      stopWords.start();
      await acquireWakeLock();
    }
    return true;
  } finally {
    startingCall = false;
  }
}
async function callButton() {
  if (callId && medium === "voice") {
    hangUp();
    return;
  }
  if (callId) {
    if ([...tasks.values()].some((v) => v.c.state === "running")) {
      toast("The chat's tasks are still running: wait for them or cancel them, then call");
      return;
    }
    push({ type: "stop" });
    await start(true);
    return;
  }
  await start();
}
function hangUp() {
  cancelProviderSwitch();
  if (callId) push({ type: "stop", message: "You hung up." });
}
function end() {
  cancelProviderSwitch();
  window.clearInterval(ticker);
  window.clearInterval(traceTimer);
  stopWords.stop();
  activeSession = 0;
  syncResultFollowUpButtons();
  coreWantsWake = false;
  wakeGate.reset("send", wakeClient.lastSeq);
  wakePeriodCallId = wakeArmed ? 0 : null;
  wakeStarting = false;
  openingChunks = [];
  openingBytes = 0;
  const finishedId = callId;
  const finishedCore = core;
  callId = 0;
  ending = saveTrace(finishedId, finishedCore).then(() => {
    if (finishedCore && finishedId) finishedCore.dispose(finishedId);
    showTasks();
    syncWakeUi();
  });
  if (wakeArmed) {
    audio.stopPlayback();
    wakeClient.reset();
    void audio.ensureMic(onMic, micOptions()).catch((err) => {
      log("error", `wake microphone: ${err.message}`, "err");
      toast(`Wake microphone: ${err.message}`);
      void armWake(false);
    });
  } else {
    audio.stop();
    releaseWakeLock();
  }
  for (const ws of sockets.values()) ws.close();
  sockets.clear();
  for (const r of runs.values()) r.abort.abort();
  runs.clear();
  for (const r of requests.values()) r.abort();
  requests.clear();
  thinking = false;
  setCallButton(false);
  for (const id of ["mic", "hush"]) $(id).disabled = true;
  $("ring").style.opacity = "0";
  $("ring").style.transform = "";
  $("callbar").hidden = true;
  $("micwarn").hidden = true;
  document.body.dataset.state = wakeArmed ? "armed" : "idle";
  document.body.classList.remove("in-session");
  syncResumeButtons(chat.length > 0);
  void showEarlier();
  syncWakeUi();
}
function setMuted(value) {
  if (!callId || muted === value) return;
  muted = value;
  if (muted) {
    flushDeferredMic();
    wakeClient.reset();
  }
  $("mic").classList.toggle("muted", muted);
  push({ type: muted ? "mute" : "unmute" });
  showStatus();
}
async function saveTrace(id = callId, targetCore = core) {
  if (!targetCore || !id || !checked("trace")) return;
  const kept = JSON.parse(targetCore.trace(id));
  if (!kept) return;
  const lines = [];
  if (kept.config) lines.push(JSON.stringify({ version: kept.version, config: kept.config, start: kept.start }));
  for (const e of kept.events) lines.push(JSON.stringify(e));
  if (lines.length === 0) return;
  await fetch(`/traces?name=${encodeURIComponent(callName)}.jsonl`, { method: "POST", body: lines.join("\n") + "\n" }).catch(() => {
  });
  $("tracename").textContent = `trace ${callName}.jsonl`;
}
var StopWords = class {
  constructor() {
    this.rec = null;
    this.on = false;
    this.commands = { stop: [], hangUp: [], cancelAll: [] };
  }
  get supported() {
    return "webkitSpeechRecognition" in window || "SpeechRecognition" in window;
  }
  start() {
    if (!checked("stopword") || !this.supported || !core) return;
    this.commands = JSON.parse(core.defaults()).voiceCommands;
    const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    this.rec = new Recognition();
    this.rec.continuous = true;
    this.rec.interimResults = true;
    this.rec.lang = navigator.language || "en-GB";
    this.rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript;
        const command = commandIn(text, this.commands, ["Woodhouse", "Hermes", "Bento"]);
        if (command === "stop" && audio.queued > 0.05) {
          log("out", `local stop word: ${text}`, "out");
          toast(`Heard \u201C${text.trim()}\u201D: stopped`);
          push({ type: "interrupt" });
        } else if (command === "cancelAll" && e.results[i].isFinal) {
          log("out", `local cancel-all: ${text}`, "out");
          push({ type: "cancelAll" });
          push({ type: "interrupt" });
        } else if (command === "hangUp" && e.results[i].isFinal) {
          log("out", `local hang-up: ${text}`, "out");
          hangUp();
        }
      }
    };
    this.rec.onend = () => {
      if (this.on) setTimeout(() => {
        try {
          this.rec?.start();
        } catch {
        }
      }, 250);
    };
    this.rec.onerror = (e) => {
      if (e.error === "not-allowed") this.on = false;
    };
    this.on = true;
    try {
      this.rec.start();
    } catch {
    }
  }
  stop() {
    this.on = false;
    try {
      this.rec?.stop();
    } catch {
    }
    this.rec = null;
  }
};
var stopWords = new StopWords();
async function acquireWakeLock() {
  await screenWakeLock.acquire(() => !document.hidden && (callId !== 0 || wakeArmed));
}
function releaseWakeLock() {
  screenWakeLock.release();
}
function selectedWakeModel() {
  const models = server?.wakeModels ?? [];
  if (models.length === 0) return null;
  const pick = $("wake-model").value;
  return models.find((m) => m.id === pick) ?? models.find((m) => m.id === "pennyworth") ?? models[0];
}
function wakeThreshold() {
  const n = Number($("wake-threshold").value);
  return Number.isFinite(n) ? Math.max(0.1, Math.min(0.99, n)) : 0.7;
}
function shouldFeedWake() {
  if (wakeStarting || startingCall) return false;
  if (callId === 0) return wakeArmed;
  return medium === "voice" && coreWantsWake && !(muted && !holding);
}
function canAcceptWakeHit() {
  if (wakeStarting || startingCall) return false;
  if (callId === 0) return wakeArmed && wakePeriodCallId === 0;
  return medium === "voice" && !(muted && !holding) && wakePeriodCallId === callId;
}
function renderWakeTelemetry() {
  const active = callId === 0 && wakeArmed || callId !== 0 && medium === "voice" && coreWantsWake;
  if (!active) {
    $("heard").textContent = "";
    return;
  }
  const label = selectedWakeModel()?.label ?? "wake word";
  if (wakeLoading) {
    $("heard").textContent = `Loading wake word \u201C${label}\u201D\u2026`;
    return;
  }
  if (callId === 0 && audio.audioSuspended) {
    $("heard").textContent = `Audio paused by browser \xB7 tap or press a key to resume \u201C${label}\u201D`;
    return;
  }
  if (!wakeLastTel) {
    $("heard").textContent = `Wake \u201C${label}\u201D ready (threshold ${wakeThreshold().toFixed(2)})`;
    return;
  }
  const state = wakeLastTel.gateOpen ? `scoring ${wakeLastTel.score.toFixed(2)}` : "quiet";
  const speed = wakeLastTel.inferMs > 0 ? ` \xB7 ${wakeLastTel.inferMs.toFixed(1)} ms` : "";
  $("heard").textContent = `Wake \u201C${label}\u201D \xB7 ${state} \xB7 peak ${wakeLastTel.peak.toFixed(2)}${speed}`;
}
function syncWakeUi() {
  const model = selectedWakeModel();
  const hasModels = model != null;
  const label = model?.label ?? "wake word";
  const btn = $("wakebtn");
  btn.hidden = !hasModels;
  btn.classList.toggle("on", wakeArmed);
  btn.classList.toggle("loading", wakeLoading && (wakeArmed || coreWantsWake));
  btn.setAttribute("aria-pressed", String(wakeArmed));
  btn.title = wakeArmed ? `Stop wake word \u201C${label}\u201D (W)` : `Listen for \u201C${label}\u201D (W)`;
  const hero = $("hero-wake");
  hero.hidden = !hasModels;
  hero.classList.toggle("on", wakeArmed);
  hero.textContent = wakeArmed ? wakeLoading ? `Loading \u201C${label}\u201D\u2026` : audio.audioSuspended ? `Activate \u201C${label}\u201D` : `Listening for \u201C${label}\u201D` : `Listen for \u201C${label}\u201D`;
  $("wake-enabled").checked = wakeArmed;
  renderWakeTelemetry();
  showStatus();
}
function syncSignalingUi() {
  const ov = developerOverrides();
  const signalingEl = $("signaling");
  const signaling = signalingEl.value;
  const nonWeb = ov.nonWebPlatform != null;
  signalingEl.disabled = nonWeb || ov.hasAttention;
  const windowControls = !nonWeb && !ov.hasAttention && (signaling === "window" || signaling === "echo");
  for (const id of ["attn-after-wake", "attn-window", "attn-after-question"]) {
    $(id).disabled = !windowControls;
  }
  $("hangup-after").disabled = nonWeb || ov.hasHangUp;
  const barge = $("wake-barge");
  if (nonWeb || ov.hasMicWhileSpeaking) {
    barge.disabled = true;
  } else if (signaling === "echo") {
    barge.checked = true;
    barge.disabled = true;
  } else {
    barge.disabled = false;
    barge.checked = localStorage.getItem("voice.wake-barge") === "1";
  }
  const overridden = [];
  if (ov.hasAttention) overridden.push("attention");
  if (ov.hasHangUp) overridden.push("hangUpAfter");
  if (ov.hasMicWhileSpeaking) overridden.push("mic.whileSpeaking");
  const hasModels = (server?.wakeModels?.length ?? 0) > 0;
  $("signaling-help").textContent = nonWeb ? `Developer preset (${ov.nonWebPlatform}) controls signaling.` : overridden.length > 0 ? `Developer config sets ${overridden.join(", ")}.` : !hasModels && signaling !== "open" ? "No wake models on server: use the Wake button when dormant." : "Applied on the next call unless overridden in Developer JSON.";
}
var wakeClient = new WakeClient({
  onReady(modelId, warmupMs) {
    wakeLoading = false;
    log("out", `wake word ready: ${modelId}${warmupMs > 0 ? ` (${warmupMs} ms)` : ""}`, "out");
    syncWakeUi();
  },
  onDetected(hit) {
    onWakeDetected(hit);
  },
  onTelemetry(tel) {
    wakeLastTel = tel;
    renderWakeTelemetry();
  },
  onSuppressedSettled() {
    flushDeferredMic();
  },
  onError(message) {
    wakeLoading = false;
    flushDeferredMic();
    log("error", `wake word: ${message}`, "err");
    toast(`Wake word error: ${message}`);
    if (wakeArmed) void armWake(false);
    else syncWakeUi();
  }
});
async function armWake(on, persist = true) {
  const model = selectedWakeModel();
  if (on && !model) {
    toast("No wake word models found on the server");
    $("wake-enabled").checked = false;
    return;
  }
  const gen = ++armGen;
  wakeArmed = on;
  if (persist) localStorage.setItem("voice.wake-enabled", on ? "1" : "0");
  if (on && model) {
    wakeLastTel = null;
    if (!wakeClient.ready || wakeClient.modelId !== model.id) wakeLoading = true;
    wakeClient.load(model.id, wakeThreshold());
    if (!callId) {
      try {
        await audio.ensureMic(onMic, micOptions());
        if (gen !== armGen || !wakeArmed) return;
        wakePeriodCallId = 0;
        wakeClient.reset();
        await acquireWakeLock();
      } catch (err) {
        if (gen !== armGen) return;
        wakeArmed = false;
        wakeLoading = false;
        if (!callId) {
          audio.stopMic();
          releaseWakeLock();
        }
        if (persist) localStorage.setItem("voice.wake-enabled", "0");
        toast(`Microphone: ${err.message}`);
        log("error", `wake microphone: ${err.message}`, "err");
      }
    }
  } else {
    wakeLoading = false;
    wakeLastTel = null;
    if (!callId) {
      wakePeriodCallId = null;
      audio.stopMic();
      releaseWakeLock();
      wakeClient.reset();
    }
  }
  syncWakeUi();
}
function ensureCoreWake(on) {
  coreWantsWake = on;
  const model = selectedWakeModel();
  if (on) {
    if (!model) {
      log("warn", "core asked for wake word, but no models are available", "warn");
    } else {
      wakeLastTel = null;
      const preserveInFlight = wakePeriodCallId === callId && wakeClient.modelId === model.id && wakeClient.suppressedInFlight;
      wakePeriodCallId = callId;
      if (!wakeClient.ready || wakeClient.modelId !== model.id) wakeLoading = true;
      wakeClient.load(model.id, wakeThreshold());
      if (!preserveInFlight) wakeClient.reset();
      log("out", `wake word listening (${model.label})`, "out");
    }
  } else {
    if (!wakeArmed) wakeLastTel = null;
    log("out", "wake word off", "out");
  }
  syncWakeUi();
}
function onWakeDetected(hit) {
  if (!canAcceptWakeHit()) return;
  const label = selectedWakeModel()?.label ?? "wake word";
  log("out", `wake detected \u201C${label}\u201D (score ${hit.score.toFixed(2)}, ${hit.inferMs.toFixed(1)} ms)`, "out");
  if (checked("wake-cue")) void audio.open().then(() => audio.cue(WAKE_TONE)).catch(() => {
  });
  toast(`Heard \u201C${label}\u201D (${hit.score.toFixed(2)})`);
  if (callId !== 0) {
    const deferred = wakeGate.takeDeferred();
    push({ type: "wake" });
    for (const item of wakeGate.planWakeReplay(hit, deferred, bytesToBase64)) {
      if (!callId) break;
      counts.mic++;
      if (item.t !== void 0) push({ type: "mic", pcm: item.pcm }, item.t);
      else push({ type: "mic", pcm: item.pcm });
    }
    return;
  }
  wakeStarting = true;
  openingChunks = [];
  openingBytes = 0;
  for (const chunk of hit.trailing) {
    if (chunk.bytes.byteLength === 0) continue;
    openingChunks.push(chunk.bytes);
    openingBytes += chunk.bytes.byteLength;
    while (openingBytes > OPENING_MAX_BYTES && openingChunks.length > 1) {
      openingBytes -= openingChunks.shift().byteLength;
    }
  }
  void start(chat.length > 0).then((started) => {
    if (!started && wakeStarting) {
      wakeStarting = false;
      openingChunks = [];
      openingBytes = 0;
      syncWakeUi();
    }
  }).catch((err) => {
    wakeStarting = false;
    openingChunks = [];
    openingBytes = 0;
    toast(err.message);
    log("error", err.message, "err");
    syncWakeUi();
  });
}
function settingsFromStorage() {
  for (const id of ["aec", "stopword", "ptt", "captions", "coding", "fakehermes", "trace", "wake-cue", "wake-barge"]) {
    const v = localStorage.getItem(`voice.${id}`);
    if (v != null) $(id).checked = v === "1";
    $(id).addEventListener("change", () => {
      localStorage.setItem(`voice.${id}`, checked(id) ? "1" : "0");
      if (id === "aec" && wakeArmed && !callId) {
        void audio.startMic(onMic, micOptions()).catch((err) => toast(`Microphone: ${err.message}`));
      }
    });
  }
  for (const [id, key] of [
    ["fakedelay", "voice.fakedelay"],
    ["attn-after-wake", "voice.attn-after-wake"],
    ["attn-window", "voice.attn-window"],
    ["attn-after-question", "voice.attn-after-question"],
    ["hangup-after", "voice.hangup-after"]
  ]) {
    const saved = localStorage.getItem(key);
    if (saved != null) $(id).value = saved;
    $(id).addEventListener("change", () => {
      localStorage.setItem(key, $(id).value);
      if (id === "hangup-after") localStorage.setItem("voice.hangup-custom", "1");
    });
  }
  const thresh = localStorage.getItem("voice.wake-threshold");
  if (thresh != null) $("wake-threshold").value = thresh;
  $("wake-threshold-val").textContent = wakeThreshold().toFixed(2);
  $("wake-threshold").addEventListener("input", () => {
    const v = wakeThreshold();
    $("wake-threshold-val").textContent = v.toFixed(2);
    localStorage.setItem("voice.wake-threshold", v.toFixed(2));
    wakeClient.setThreshold(v);
    renderWakeTelemetry();
  });
  const signaling = localStorage.getItem("voice.signaling");
  if (signaling) $("signaling").value = signaling;
  $("signaling").addEventListener("change", () => {
    const mode2 = $("signaling").value;
    localStorage.setItem("voice.signaling", mode2);
    if (localStorage.getItem("voice.hangup-custom") !== "1") {
      const def = mode2 === "echo" ? "15" : "300";
      $("hangup-after").value = def;
      localStorage.setItem("voice.hangup-after", def);
    }
    syncSignalingUi();
  });
  $("wake-enabled").addEventListener("change", () => void armWake(checked("wake-enabled")));
  $("wake-model").addEventListener("change", () => {
    const id = $("wake-model").value;
    localStorage.setItem("voice.wake-model", id);
    if (wakeArmed || coreWantsWake) {
      wakeLoading = true;
      wakeLastTel = null;
      wakeClient.load(id, wakeThreshold());
      syncWakeUi();
    } else {
      syncWakeUi();
    }
  });
  const savedProvider = localStorage.getItem("voice.provider");
  const initialProvider = savedProvider === "gpt-live" && server.gptLive ? "gpt-live" : "gemini";
  $("provider").value = initialProvider;
  syncVoiceOptions(initialProvider);
  updateRouteBadge();
  $("provider").addEventListener("change", () => {
    const p = $("provider").value === "gpt-live" ? "gpt-live" : "gemini";
    setProvider(p);
  });
  $("voice").addEventListener("change", () => {
    const key = selectedProvider() === "gpt-live" ? "voice.gpt-live-voice" : "voice.voice";
    localStorage.setItem(key, $("voice").value);
  });
  const mode = localStorage.getItem("voice.mode");
  if (mode) $("mode").value = mode;
  $("mode").addEventListener("change", () => {
    localStorage.setItem("voice.mode", $("mode").value);
    syncComposer();
  });
  const theme = localStorage.getItem("voice.theme") ?? "system";
  applyTheme(theme);
  for (const btn of Array.from(document.querySelectorAll("#theme-picker button"))) {
    btn.onclick = () => {
      const choice = btn.dataset.theme ?? "system";
      localStorage.setItem("voice.theme", choice);
      applyTheme(choice);
    };
  }
  const density = localStorage.getItem("voice.density");
  applyDensity(density);
  for (const btn of Array.from(document.querySelectorAll("#density-picker button"))) {
    btn.onclick = () => {
      const choice = normalizeDensity(btn.dataset.density);
      localStorage.setItem("voice.density", choice);
      applyDensity(choice);
    };
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if ((localStorage.getItem("voice.theme") ?? "system") === "system") applyTheme("system");
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (callId || wakeArmed)) void acquireWakeLock();
  });
  audio.onAudioStateChange(() => syncWakeUi());
  const resumeIfSuspended = () => {
    if (audio.audioSuspended && (wakeArmed || callId)) {
      void audio.resumeAudio().then(() => syncWakeUi());
    }
  };
  document.addEventListener("pointerdown", resumeIfSuspended, { passive: true });
  document.addEventListener("pointerup", resumeIfSuspended, { passive: true });
  document.addEventListener("click", resumeIfSuspended, { passive: true });
  document.addEventListener("keydown", resumeIfSuspended, { passive: true });
  syncSignalingUi();
}
var mobileLayout = matchMedia("(max-width: 920px)");
var drawerOpener = null;
function setTasksOpen(open, opener) {
  const canOpen = mobileLayout.matches && !$("talk").hidden;
  const next = open && canOpen;
  const wasOpen = document.body.classList.contains("tasks-open");
  document.body.classList.toggle("tasks-open", next);
  const header = document.querySelector("header");
  if (header) header.inert = next;
  $("convo").inert = next;
  $("side").inert = mobileLayout.matches && !next;
  $("tasks-toggle").setAttribute("aria-expanded", String(next));
  $("mobile-tasks-bar").setAttribute("aria-expanded", String(next));
  if (next && !wasOpen) {
    drawerOpener = opener ?? document.activeElement;
    clearUnreadIfResultsVisible();
    $("tasks-close").focus();
    requestAnimationFrame(() => updateAllResultClamping());
  } else if (!next && wasOpen) {
    const target = drawerOpener;
    drawerOpener = null;
    if (target && target.isConnected && !target.hidden && target.offsetParent !== null) {
      target.focus();
    } else if (target === $("mobile-tasks-bar")) {
      const fallback = $("tasks-toggle");
      if (!fallback.hidden && fallback.offsetParent !== null) fallback.focus();
    }
  }
}
function tabs() {
  const views = { talk: $("talk"), dev: $("dev"), replay: $("replaymain") };
  for (const name of Object.keys(views)) {
    $(`tab-${name}`).onclick = () => {
      for (const [other, el] of Object.entries(views)) {
        el.hidden = other !== name;
        $(`tab-${other}`).classList.toggle("on", other === name);
      }
      $("tasks-toggle").hidden = name !== "talk";
      setTasksOpen(false);
      if (name === "talk") requestAnimationFrame(() => updateAllResultClamping());
    };
  }
  for (const btn of Array.from(document.querySelectorAll("#side-tabs button"))) {
    btn.onclick = () => setSideFilter(normalizeSideFilter(btn.dataset.filter));
  }
  $("toggle-all-results").onclick = () => {
    const clamped = [...results.values()].filter((r) => r.card.classList.contains("clamped"));
    const openAll = clamped.some((r) => !r.card.classList.contains("open"));
    for (const entry of clamped) setResultOpen(entry, openAll);
  };
  $("gear").onclick = () => {
    $("settings").hidden = false;
  };
  $("closesettings").onclick = () => {
    $("settings").hidden = true;
  };
  $("closesettings-x").onclick = () => {
    $("settings").hidden = true;
  };
  $("settings").onclick = (e) => {
    if (e.target === $("settings")) $("settings").hidden = true;
  };
  const openMobileTasksDrawer = (opener) => {
    const activeTotal = [...tasks.values()].filter(isActiveTask).length + earlierActiveCount;
    const nextFilter = resolveMobileBannerFilter(sideFilter, activeTotal, unreadMobileResults);
    if (nextFilter !== sideFilter) setSideFilter(nextFilter);
    setTasksOpen(true, opener);
  };
  $("tasks-toggle").onclick = () => {
    if (document.body.classList.contains("tasks-open")) setTasksOpen(false);
    else openMobileTasksDrawer($("tasks-toggle"));
  };
  $("mobile-tasks-bar").onclick = () => openMobileTasksDrawer($("mobile-tasks-bar"));
  $("tasks-close").onclick = () => setTasksOpen(false);
  $("side-backdrop").onclick = () => setTasksOpen(false);
  mobileLayout.addEventListener("change", () => {
    setTasksOpen(false);
    clearUnreadIfResultsVisible();
    requestAnimationFrame(() => updateAllResultClamping());
  });
  setTasksOpen(false);
}
function typing() {
  const el = document.activeElement;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}
function keys() {
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("settings").hidden) {
        $("settings").hidden = true;
        return;
      }
      if (document.body.classList.contains("tasks-open") && mobileLayout.matches && !$("talk").hidden) {
        setTasksOpen(false);
        return;
      }
      if (callId) {
        push({ type: "interrupt" });
        audio.flush();
        return;
      }
      return;
    }
    if (typing() || !$("settings").hidden || document.body.classList.contains("tasks-open") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "m" || e.key === "M") {
      setMuted(!muted);
      e.preventDefault();
    } else if (e.key === "w" || e.key === "W") {
      void armWake(!wakeArmed);
      e.preventDefault();
    } else if (e.key === "/") {
      $("text").focus();
      e.preventDefault();
    } else if (e.code === "Space" && callId && muted && !e.repeat) {
      holding = true;
      push({ type: "unmute" });
      showStatus();
      e.preventDefault();
    }
  });
  document.addEventListener("keyup", (e) => {
    if (e.code === "Space" && holding) {
      holding = false;
      flushDeferredMic();
      wakeClient.reset();
      push({ type: "mute" });
      showStatus();
    }
  });
}
async function submitText(e) {
  e.preventDefault();
  const input = $("text");
  let text = input.value.trim();
  if (!text) return;
  if (!callId) {
    input.value = "";
    syncComposer();
    try {
      await start(false, true);
    } catch (err) {
      toast(err.message);
      log("error", err.message, "err");
    }
    if (!callId) {
      input.value = text;
      syncComposer();
      return;
    }
  }
  const parsed = parsePrefix(text);
  const mode = parsed.mode ?? $("mode").value;
  text = parsed.rest;
  if (!text) return;
  if (mode === "say") {
    push({ type: "say", text });
    scrollDown(true);
  } else {
    push({ type: "ask", text, agent: mode });
    note(`You \u2192 new ${mode === "t3" ? "coding" : "Hermes"} task: ${text}`);
    scrollDown(true);
  }
  input.value = "";
  syncComposer();
}
async function main() {
  applyTheme(localStorage.getItem("voice.theme") ?? "system");
  applyDensity(localStorage.getItem("voice.density"));
  server = await (await fetch("/config")).json();
  if (!server.gptLive) {
    const opt = $("provider").querySelector('option[value="gpt-live"]');
    if (opt) opt.disabled = true;
    $("provider-help").textContent = "Azure GPT-Live is not configured on this server.";
  }
  updateRouteBadge();
  $("version").textContent = server.version;
  $("build").textContent = `core ${server.version}`;
  settingsFromStorage();
  const wakeSelect = $("wake-model");
  const wakeList = server.wakeModels ?? [];
  for (const m of wakeList) wakeSelect.add(new Option(m.label, m.id));
  const savedWakeModel = localStorage.getItem("voice.wake-model");
  if (savedWakeModel && wakeList.some((m) => m.id === savedWakeModel)) wakeSelect.value = savedWakeModel;
  else if (wakeList.some((m) => m.id === "pennyworth")) wakeSelect.value = "pennyworth";
  if (wakeList.length === 0) {
    $("wake-enabled").disabled = true;
    wakeSelect.disabled = true;
    $("wake-help").textContent = "No .onnx wake word models found on the server.";
  }
  if (!server.hermes) {
    $("fakehermes").checked = true;
    $("fakehermes").disabled = true;
  }
  if (!server.t3) $("codinghelp").textContent = "T3 isn't available on the server: only with fake answers.";
  else $("codinghelp").textContent = `Code changes go to a T3 Code thread in one of: ${server.t3.join(", ")}.`;
  if (!stopWords.supported) {
    $("stopword").checked = false;
    $("stopword").disabled = true;
  }
  const preset = $("preset");
  for (const name of Object.keys(PRESETS)) preset.add(new Option(name, name));
  preset.value = localStorage.getItem("voice-core.preset") ?? "web";
  if (!PRESETS[preset.value]) preset.value = "web";
  $("config").value = localStorage.getItem("voice-core.config") ?? JSON.stringify(PRESETS[preset.value], null, 2);
  syncSignalingUi();
  preset.onchange = () => {
    $("config").value = JSON.stringify(PRESETS[preset.value], null, 2);
    localStorage.setItem("voice-core.preset", preset.value);
    localStorage.removeItem("voice-core.config");
    syncSignalingUi();
  };
  $("config").oninput = () => {
    localStorage.setItem("voice-core.config", $("config").value);
    syncSignalingUi();
  };
  $("defaults").onclick = async () => {
    const c = core ?? await loadCore();
    $("defaultsview").textContent = JSON.stringify(JSON.parse(c.defaults()), null, 2);
    $("defaultsview").hidden = !$("defaultsview").hidden;
  };
  const onCallClick = () => void callButton().catch((err) => {
    toast(err.message);
    log("error", err.message, "err");
  });
  const onHeroCallClick = () => {
    if (!callId) void start().catch((err) => {
      toast(err.message);
      log("error", err.message, "err");
    });
  };
  const onResumeClick = () => void start(true).catch((err) => {
    toast(err.message);
    log("error", err.message, "err");
  });
  $("call").onclick = onCallClick;
  $("hero-call").onclick = onHeroCallClick;
  $("hero-wake").onclick = () => {
    if (wakeArmed && audio.audioSuspended) {
      void audio.resumeAudio().then(() => syncWakeUi());
      return;
    }
    void armWake(!wakeArmed);
  };
  $("wakebtn").onclick = () => {
    if (wakeArmed && audio.audioSuspended) {
      void audio.resumeAudio().then(() => syncWakeUi());
      return;
    }
    void armWake(!wakeArmed);
  };
  $("wake-now").onclick = () => {
    if (callId) {
      flushDeferredMic();
      wakeClient.reset();
      push({ type: "resume" });
    }
  };
  $("resume").onclick = onResumeClick;
  $("hero-resume").onclick = onResumeClick;
  syncWakeUi();
  if (localStorage.getItem("voice.wake-enabled") === "1" && wakeList.length > 0) {
    void navigator.permissions?.query({ name: "microphone" }).then((p) => {
      if (p.state === "granted") void armWake(true, false);
    }).catch(() => {
    });
  }
  if (savedHistory().length > 0) {
    syncResumeButtons(true);
    $("resume").title = "Call again, carrying on from the last conversation";
  }
  $("mic").onclick = () => setMuted(!muted);
  $("hush").onclick = () => {
    push({ type: "interrupt" });
    audio.flush();
  };
  $("cancelall").onclick = () => push({ type: "cancelAll" });
  $("donebox").addEventListener("toggle", () => {
    if ($("donebox").open) $("donebox").scrollIntoView({ block: "nearest" });
  });
  $("say").onsubmit = (e) => void submitText(e);
  $("text").addEventListener("input", syncComposer);
  const transcriptPane = $("transcript");
  transcriptPane.addEventListener("scroll", () => transcriptScroll.onScroll(), { passive: true });
  transcriptPane.addEventListener("scrollend", () => transcriptScroll.onScrollEnd(), { passive: true });
  transcriptPane.addEventListener("wheel", (e) => {
    if (e.deltaY < 0) transcriptScroll.cancelJump();
  }, { passive: true });
  transcriptPane.addEventListener("touchstart", () => transcriptScroll.cancelJump(), { passive: true });
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => transcriptScroll.onResize()).observe(transcriptPane);
    new ResizeObserver(() => updateAllResultClamping()).observe($("results"));
  }
  $("jumpbottom").onclick = () => transcriptScroll.jumpToBottom();
  syncComposer();
  syncSideLayout();
  tabs();
  keys();
  const events = new EventSource("/events");
  events.addEventListener("core", (e) => {
    const { version } = JSON.parse(e.data);
    $("version").textContent = version + (callId && core && core.version !== version ? ` (next call; this one runs ${core.version})` : "");
    $("build").textContent = `core ${version}`;
  });
  events.addEventListener("app", () => {
    if (!callId) location.reload();
    else toast("The page changed: reload after this call");
  });
  events.addEventListener("error", (e) => {
    const data = e.data;
    if (data) toast(`Build failed: ${JSON.parse(data).message}`);
  });
  new Replay($("replay"), loadCore);
  void ping();
  void showEarlier();
  window.setInterval(() => void showEarlier(), 3e4);
}
void main();
export {
  loadCore
};
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vLi4vc3JjL2NvbW1hbmRzLnRzIiwgIi4uL2F1ZGlvLnRzIiwgIi4uL3JlcGxheS50cyIsICIuLi9zY3JvbGwudHMiLCAiLi4vdWkudHMiLCAiLi4vd2FrZUNsaWVudC50cyIsICIuLi9hcHAudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbIi8vIFNwb2tlbiBjb21tYW5kcyB0aGUgY29yZSBhY3RzIG9uIHdpdGhvdXQgdGhlIG1vZGVsOiBcInN0b3BcIiBhbmQgXCJoYW5nIHVwXCIuIEFuIHV0dGVyYW5jZSBjb3VudHNcbi8vIG9ubHkgd2hlbiBpdCBpcyBvbmUgb2YgdGhlIHBocmFzZXMgYW5kIG5vdGhpbmcgbW9yZSwgb25jZSBuYW1lcyBhbmQgZmlsbGVycyBhcm91bmQgaXQgYXJlIGdvbmUsXG4vLyBzbyBcIldvb2Rob3VzZSwgc3RvcCBwbGVhc2VcIiBzdG9wcyBhbmQgXCJzdG9wIHRoZSBQZW5ueXdvcnRoIHRhc2tcIiBnb2VzIHRvIHRoZSBtb2RlbCBhcyB1c3VhbC5cblxuaW1wb3J0IHR5cGUgeyBWb2ljZUNvbW1hbmRzIH0gZnJvbSBcIi4vdHlwZXMudHNcIjtcblxuZXhwb3J0IHR5cGUgVm9pY2VDb21tYW5kID0gXCJzdG9wXCIgfCBcImhhbmdVcFwiIHwgXCJjYW5jZWxBbGxcIjtcblxuLyoqIFdvcmRzIHRoYXQgbWF5IGNvbWUgYmVmb3JlIG9yIGFmdGVyIGEgY29tbWFuZCB3aXRob3V0IGNoYW5naW5nIGl0LiAqL1xuY29uc3QgRklMTEVSID0gbmV3IFNldChbXG4gIFwiaGV5XCIsIFwib2tcIiwgXCJva2F5XCIsIFwicGxlYXNlXCIsIFwibm93XCIsIFwianVzdFwiLCBcInNvXCIsIFwidW1cIiwgXCJ1aFwiLCBcIm9oXCIsIFwiYWxyaWdodFwiLCBcInJpZ2h0XCIsIFwieWVhaFwiLCBcInllc1wiLCBcInRoYW5rc1wiLCBcInRoYW5rXCIsIFwieW91XCIsXG4gIFwiZ2VtaW5pXCIsXG5dKTtcblxuLyoqIFt0ZXh0XSBhcyBsb3dlci1jYXNlIHdvcmRzLCBhcG9zdHJvcGhlcyBkcm9wcGVkIChcIlRoYXQnc1wiIGlzIFwidGhhdHNcIikuICovXG5leHBvcnQgZnVuY3Rpb24gd29yZHModGV4dDogc3RyaW5nKTogc3RyaW5nW10ge1xuICByZXR1cm4gdGV4dC50b0xvd2VyQ2FzZSgpLnJlcGxhY2UoL1snXHUyMDE5YF0vZywgXCJcIikucmVwbGFjZSgvW15cXHB7TH1cXHB7TmR9XSsvZ3UsIFwiIFwiKS50cmltKCkuc3BsaXQoXCIgXCIpLmZpbHRlcigodykgPT4gdy5sZW5ndGggPiAwKTtcbn1cblxuLyoqIFRoZSBjb21tYW5kIFt1dHRlcmFuY2VdIGlzLCBpZiBpdCdzIG9uZSBhbmQgbm90aGluZyBtb3JlOyBbbmFtZXNdICh0aGUgYXNzaXN0YW50J3MsIFwiV29vZGhvdXNlXCIpIGRvbid0IGNvdW50LiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNvbW1hbmRJbih1dHRlcmFuY2U6IHN0cmluZywgY29tbWFuZHM6IFZvaWNlQ29tbWFuZHMsIG5hbWVzOiBzdHJpbmdbXSA9IFtdKTogVm9pY2VDb21tYW5kIHwgbnVsbCB7XG4gIGNvbnN0IGlnbm9yZWQgPSBuZXcgU2V0KFsuLi5GSUxMRVIsIC4uLm5hbWVzLmZsYXRNYXAod29yZHMpXSk7XG4gIGNvbnN0IHNhaWQgPSB3b3Jkcyh1dHRlcmFuY2UpO1xuICBsZXQgZnJvbSA9IDA7XG4gIGxldCB0byA9IHNhaWQubGVuZ3RoO1xuICB3aGlsZSAoZnJvbSA8IHRvICYmIGlnbm9yZWQuaGFzKHNhaWRbZnJvbV0pKSBmcm9tKys7XG4gIHdoaWxlICh0byA+IGZyb20gJiYgaWdub3JlZC5oYXMoc2FpZFt0byAtIDFdKSkgdG8tLTtcbiAgaWYgKGZyb20gPT09IHRvIHx8IHRvIC0gZnJvbSA+IDUpIHJldHVybiBudWxsO1xuICBjb25zdCBjb3JlID0gc2FpZC5zbGljZShmcm9tLCB0bykuam9pbihcIiBcIik7XG4gIGNvbnN0IGlzID0gKHBocmFzZXM6IHN0cmluZ1tdKSA9PiBwaHJhc2VzLnNvbWUoKHApID0+IHdvcmRzKHApLmpvaW4oXCIgXCIpID09PSBjb3JlKTtcbiAgaWYgKGlzKGNvbW1hbmRzLmhhbmdVcCkpIHJldHVybiBcImhhbmdVcFwiO1xuICBpZiAoaXMoY29tbWFuZHMuY2FuY2VsQWxsID8/IFtdKSkgcmV0dXJuIFwiY2FuY2VsQWxsXCI7XG4gIGlmIChpcyhjb21tYW5kcy5zdG9wKSkgcmV0dXJuIFwic3RvcFwiO1xuICByZXR1cm4gbnVsbDtcbn1cblxuLyoqIFdvcmRzIHRoYXQgdGFrZSBhIHJlcXVlc3QgYmFjay4gKi9cbmNvbnN0IENBTkNFTFMgPSAvXFxiKD86Y2FuY2VsKD86c3xsP2VkfGw/aW5nKT98YWJvcnQoPzpzfGVkfGluZyk/fGtpbGx8c2NyYXB8c2NyYXRjaHxkcm9wfGZvcmdldHx1bmRvfHRlcm1pbmF0ZXxuZXZlciA/bWluZHxjYWxsICg/Oml0fHRoYXR8dGhpcykgb2ZmfCg/OmRvbnR8ZG8gbm90KSAoPzpib3RoZXJ8bmVlZHx3YW50fGRvKXxubyBuZWVkfG5vIGxvbmdlcnxub3QgYW55bW9yZXxsZWF2ZSBpdHxza2lwICg/Oml0fHRoYXQpKVxcYi87XG5jb25zdCBTVE9QUyA9IC9cXGIoPzpzdG9wXFx3KnxoYWx0fHF1aXR8ZW5kKVxcYi87XG4vKiogUmVxdWVzdHMgdG8gc3RvcCBzcGVha2luZy90YWxraW5nIGFib3V0IGEgdG9waWMsIG5vdCB0byBjYW5jZWwgYSBydW5uaW5nIHRhc2suICovXG5jb25zdCBTVE9QX1NQRUFLSU5HID0gL1xcYig/OnN0b3B8cXVpdClcXHMrKD86dGFsa2luZ3xzcGVha2luZ3xjaGF0dGluZ3xyYW1ibGluZ3xyZXBlYXRpbmd8bWVudGlvbmluZ3xyZWFkaW5nfGV4cGxhaW5pbmd8dGVsbGluZ3xhc2tpbmd8Z29pbmdcXHMrb24pXFxiLztcblxuLyoqXG4gKiBXaGV0aGVyIFt1dHRlcmFuY2VdIGFza3MgZm9yIGEgdGFzayB0byBiZSBjYW5jZWxsZWQsIGZvciBhIGNhbmNlbF90YXNrIHRoZSBtb2RlbCBjYWxsZWQgb24gaXQuIFwiU3RvcFwiIGFsb25lIGFuZCB0aGVcbiAqIG90aGVyIHN0b3AgYW5kIGhhbmctdXAgcGhyYXNlcyBkb24ndDogdGhleSBtZWFuIHN0b3AgdGFsa2luZy4gT3RoZXJ3aXNlIGl0IGRvZXMgd2hlbiBpdCBzYXlzIHNvIGluIHdvcmRzLCB3aGVuIGl0XG4gKiBuYW1lcyB0aGUgdGFzayAoW25hbWVkXSksIG9yIHdoZW4gaXQgc2F5cyB0byBzdG9wIHNvbWV0aGluZyBtb3JlIHRoYW4gdGhlIHRhbGtpbmcgKFwic3RvcCB3b3JraW5nIG9uIHRoYXRcIikuXG4gKiBXb3JkcyB0aGF0IHNheSBub25lIG9mIHRoaXMgKGEgbWlzaGVhcmluZyBzdWNoIGFzIFwiU3RhYml0XCIpIGRvbid0LiBXaXRoIG5vdGhpbmcgaGVhcmQgdGhlcmUgaXMgbm90aGluZyB0byBqdWRnZSBieS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGFza3NUb0NhbmNlbCh1dHRlcmFuY2U6IHN0cmluZywgY29tbWFuZHM6IFZvaWNlQ29tbWFuZHMsIG5hbWVzOiBzdHJpbmdbXSwgbmFtZWQ6IGJvb2xlYW4pOiBib29sZWFuIHtcbiAgY29uc3Qgc2FpZCA9IHdvcmRzKHV0dGVyYW5jZSkuam9pbihcIiBcIik7XG4gIGlmIChzYWlkLmxlbmd0aCA9PT0gMCkgcmV0dXJuIHRydWU7XG4gIGNvbnN0IGNvbW1hbmQgPSBjb21tYW5kSW4odXR0ZXJhbmNlLCBjb21tYW5kcywgbmFtZXMpO1xuICBpZiAoY29tbWFuZCA9PT0gXCJzdG9wXCIgfHwgY29tbWFuZCA9PT0gXCJoYW5nVXBcIikgcmV0dXJuIGZhbHNlO1xuICBpZiAoU1RPUF9TUEVBS0lORy50ZXN0KHNhaWQpICYmICFDQU5DRUxTLnRlc3Qoc2FpZCkpIHJldHVybiBmYWxzZTtcbiAgcmV0dXJuIGNvbW1hbmQgPT09IFwiY2FuY2VsQWxsXCIgfHwgbmFtZWQgfHwgQ0FOQ0VMUy50ZXN0KHNhaWQpIHx8IFNUT1BTLnRlc3Qoc2FpZCk7XG59XG4iLCAiLy8gVGhlIGJyb3dzZXIncyBtaWNyb3Bob25lIGFuZCBzcGVha2VyIGZvciBhIGNhbGw6IDE2IGtIeiBQQ00xNiBmcmFtZXMgb3V0IG9mIHRoZSBtaWNyb3Bob25lLFxuLy8gMjQga0h6IFBDTTE2IGludG8gdGhlIHNwZWFrZXIsIGFuZCB0b25lcyBsYWlkIG92ZXIgd2hhdGV2ZXIgcGxheXMuIEJvdGggcnVuIGluIEF1ZGlvV29ya2xldHMgb25cbi8vIG9uZSBBdWRpb0NvbnRleHQgYXQgdGhlIGRldmljZSdzIHJhdGUsIHJlc2FtcGxpbmcgdGhlcmUuXG5cbmNvbnN0IFdPUktMRVRTID0gYFxuY2xhc3MgQ2FwdHVyZSBleHRlbmRzIEF1ZGlvV29ya2xldFByb2Nlc3NvciB7XG4gIGNvbnN0cnVjdG9yKCkge1xuICAgIHN1cGVyKCk7XG4gICAgdGhpcy5zdGVwID0gc2FtcGxlUmF0ZSAvIDE2MDAwO1xuICAgIHRoaXMucG9zID0gMDtcbiAgICB0aGlzLmZyYW1lID0gbmV3IEludDE2QXJyYXkoMzIwKTtcbiAgICB0aGlzLm4gPSAwO1xuICAgIC8vIEEgd2luZG93ZWQtc2luYyBsb3ctcGFzcyBhdCA3IGtIeiwgc28gbm90aGluZyBhYm92ZSAxNiBrSHoncyA4IGtIeiBsaW1pdCBmb2xkcyBiYWNrIGludG8gc3BlZWNoLlxuICAgIGNvbnN0IHRhcHMgPSA0NywgY3V0ID0gNzAwMCAvIHNhbXBsZVJhdGU7XG4gICAgdGhpcy50YXBzID0gbmV3IEZsb2F0MzJBcnJheSh0YXBzKTtcbiAgICBsZXQgc3VtID0gMDtcbiAgICBmb3IgKGxldCBrID0gMDsgayA8IHRhcHM7IGsrKykge1xuICAgICAgY29uc3QgbSA9IGsgLSAodGFwcyAtIDEpIC8gMjtcbiAgICAgIGNvbnN0IHNpbmMgPSBtID09PSAwID8gMiAqIGN1dCA6IE1hdGguc2luKDIgKiBNYXRoLlBJICogY3V0ICogbSkgLyAoTWF0aC5QSSAqIG0pO1xuICAgICAgY29uc3QgdyA9IDAuNDIgLSAwLjUgKiBNYXRoLmNvcygoMiAqIE1hdGguUEkgKiBrKSAvICh0YXBzIC0gMSkpICsgMC4wOCAqIE1hdGguY29zKCg0ICogTWF0aC5QSSAqIGspIC8gKHRhcHMgLSAxKSk7XG4gICAgICB0aGlzLnRhcHNba10gPSBzaW5jICogdztcbiAgICAgIHN1bSArPSB0aGlzLnRhcHNba107XG4gICAgfVxuICAgIGZvciAobGV0IGsgPSAwOyBrIDwgdGFwczsgaysrKSB0aGlzLnRhcHNba10gLz0gc3VtO1xuICAgIHRoaXMuaGlzdG9yeSA9IG5ldyBGbG9hdDMyQXJyYXkodGFwcyk7XG4gICAgdGhpcy5hdCA9IDA7XG4gIH1cbiAgcHJvY2VzcyhpbnB1dHMpIHtcbiAgICBjb25zdCBpbnB1dCA9IGlucHV0c1swXSAmJiBpbnB1dHNbMF1bMF07XG4gICAgaWYgKCFpbnB1dCkgcmV0dXJuIHRydWU7XG4gICAgY29uc3QgdGFwcyA9IHRoaXMudGFwcywgaCA9IHRoaXMuaGlzdG9yeSwgbiA9IHRhcHMubGVuZ3RoO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgaW5wdXQubGVuZ3RoOyBpKyspIHtcbiAgICAgIGhbdGhpcy5hdF0gPSBpbnB1dFtpXTtcbiAgICAgIHRoaXMuYXQgPSAodGhpcy5hdCArIDEpICUgbjtcbiAgICAgIC8vIE9ubHkgdGhlIHNhbXBsZXMga2VwdCBuZWVkIGZpbHRlcmluZzogYXQgbW9zdCBvbmUgaW4gZXZlcnkgc3RlcC5cbiAgICAgIGlmICh0aGlzLnBvcyA+IDEpIHsgdGhpcy5wb3MgLT0gMTsgY29udGludWU7IH1cbiAgICAgIGxldCB4ID0gMDtcbiAgICAgIGZvciAobGV0IGsgPSAwLCBqID0gdGhpcy5hdDsgayA8IG47IGsrKywgaiA9IGogKyAxID09PSBuID8gMCA6IGogKyAxKSB4ICs9IHRhcHNba10gKiBoW2pdO1xuICAgICAgd2hpbGUgKHRoaXMucG9zIDw9IDEpIHtcbiAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCB4KSk7XG4gICAgICAgIHRoaXMuZnJhbWVbdGhpcy5uKytdID0gcyA8IDAgPyBzICogMzI3NjggOiBzICogMzI3Njc7XG4gICAgICAgIGlmICh0aGlzLm4gPT09IHRoaXMuZnJhbWUubGVuZ3RoKSB7XG4gICAgICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKHRoaXMuZnJhbWUuYnVmZmVyLCBbdGhpcy5mcmFtZS5idWZmZXJdKTtcbiAgICAgICAgICB0aGlzLmZyYW1lID0gbmV3IEludDE2QXJyYXkoMzIwKTtcbiAgICAgICAgICB0aGlzLm4gPSAwO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMucG9zICs9IHRoaXMuc3RlcDtcbiAgICAgIH1cbiAgICAgIHRoaXMucG9zIC09IDE7XG4gICAgfVxuICAgIHJldHVybiB0cnVlO1xuICB9XG59XG5cbmNsYXNzIFBsYXliYWNrIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHtcbiAgY29uc3RydWN0b3IoKSB7XG4gICAgc3VwZXIoKTtcbiAgICB0aGlzLnF1ZXVlID0gW107ICAgICAgLy8gRmxvYXQzMkFycmF5cyBhdCB0aGUgY29udGV4dCdzIHJhdGVcbiAgICB0aGlzLm9mZnNldCA9IDA7XG4gICAgdGhpcy5jdWVzID0gW107XG4gICAgdGhpcy5jdWVPZmZzZXQgPSAwO1xuICAgIHRoaXMucmVwb3J0ZWQgPSAwO1xuICAgIHRoaXMucG9ydC5vbm1lc3NhZ2UgPSAoZSkgPT4ge1xuICAgICAgY29uc3QgbSA9IGUuZGF0YTtcbiAgICAgIGlmIChtLnR5cGUgPT09IFwicGxheVwiKSB0aGlzLnF1ZXVlLnB1c2gobS5zYW1wbGVzKTtcbiAgICAgIGVsc2UgaWYgKG0udHlwZSA9PT0gXCJjdWVcIikgdGhpcy5jdWVzLnB1c2gobS5zYW1wbGVzKTtcbiAgICAgIGVsc2UgaWYgKG0udHlwZSA9PT0gXCJmbHVzaFwiKSB7IHRoaXMucXVldWUgPSBbXTsgdGhpcy5vZmZzZXQgPSAwOyB9XG4gICAgICBlbHNlIGlmIChtLnR5cGUgPT09IFwic3RvcFwiKSB7IHRoaXMucXVldWUgPSBbXTsgdGhpcy5vZmZzZXQgPSAwOyB0aGlzLmN1ZXMgPSBbXTsgdGhpcy5jdWVPZmZzZXQgPSAwOyB9XG4gICAgfTtcbiAgfVxuICBwcm9jZXNzKF8sIG91dHB1dHMpIHtcbiAgICBjb25zdCBvdXQgPSBvdXRwdXRzWzBdWzBdO1xuICAgIG91dC5maWxsKDApO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgb3V0Lmxlbmd0aCAmJiB0aGlzLnF1ZXVlLmxlbmd0aDsgaSsrKSB7XG4gICAgICBvdXRbaV0gPSB0aGlzLnF1ZXVlWzBdW3RoaXMub2Zmc2V0KytdO1xuICAgICAgaWYgKHRoaXMub2Zmc2V0ID49IHRoaXMucXVldWVbMF0ubGVuZ3RoKSB7IHRoaXMucXVldWUuc2hpZnQoKTsgdGhpcy5vZmZzZXQgPSAwOyB9XG4gICAgfVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgb3V0Lmxlbmd0aCAmJiB0aGlzLmN1ZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIG91dFtpXSA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBvdXRbaV0gKyB0aGlzLmN1ZXNbMF1bdGhpcy5jdWVPZmZzZXQrK10pKTtcbiAgICAgIGlmICh0aGlzLmN1ZU9mZnNldCA+PSB0aGlzLmN1ZXNbMF0ubGVuZ3RoKSB7IHRoaXMuY3Vlcy5zaGlmdCgpOyB0aGlzLmN1ZU9mZnNldCA9IDA7IH1cbiAgICB9XG4gICAgZm9yIChsZXQgYyA9IDE7IGMgPCBvdXRwdXRzWzBdLmxlbmd0aDsgYysrKSBvdXRwdXRzWzBdW2NdLnNldChvdXQpO1xuICAgIGlmIChjdXJyZW50VGltZSAtIHRoaXMucmVwb3J0ZWQgPiAwLjEpIHtcbiAgICAgIHRoaXMucmVwb3J0ZWQgPSBjdXJyZW50VGltZTtcbiAgICAgIGxldCBxdWV1ZWQgPSAtdGhpcy5vZmZzZXQ7XG4gICAgICBmb3IgKGNvbnN0IHEgb2YgdGhpcy5xdWV1ZSkgcXVldWVkICs9IHEubGVuZ3RoO1xuICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKHsgcXVldWVkOiBxdWV1ZWQgLyBzYW1wbGVSYXRlIH0pO1xuICAgIH1cbiAgICByZXR1cm4gdHJ1ZTtcbiAgfVxufVxucmVnaXN0ZXJQcm9jZXNzb3IoXCJjYXB0dXJlXCIsIENhcHR1cmUpO1xucmVnaXN0ZXJQcm9jZXNzb3IoXCJwbGF5YmFja1wiLCBQbGF5YmFjayk7XG5gO1xuXG5mdW5jdGlvbiBiYXNlNjRUb0J5dGVzKGI2NDogc3RyaW5nKTogVWludDhBcnJheSB7XG4gIGNvbnN0IGJpbiA9IGF0b2IoYjY0KTtcbiAgY29uc3Qgb3V0ID0gbmV3IFVpbnQ4QXJyYXkoYmluLmxlbmd0aCk7XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgYmluLmxlbmd0aDsgaSsrKSBvdXRbaV0gPSBiaW4uY2hhckNvZGVBdChpKTtcbiAgcmV0dXJuIG91dDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGJ5dGVzVG9CYXNlNjQoYnl0ZXM6IFVpbnQ4QXJyYXkpOiBzdHJpbmcge1xuICBsZXQgYmluID0gXCJcIjtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBieXRlcy5sZW5ndGg7IGkgKz0gMHg4MDAwKSBiaW4gKz0gU3RyaW5nLmZyb21DaGFyQ29kZSguLi5ieXRlcy5zdWJhcnJheShpLCBpICsgMHg4MDAwKSk7XG4gIHJldHVybiBidG9hKGJpbik7XG59XG5cbi8qKiBQQ00xNiBsaXR0bGUtZW5kaWFuIGF0IFtyYXRlXSwgYXMgZmxvYXRzIGF0IHRoZSBjb250ZXh0J3MgcmF0ZS4gKi9cbmZ1bmN0aW9uIHRvRmxvYXRzKHBjbTogVWludDhBcnJheSwgcmF0ZTogbnVtYmVyLCB0YXJnZXQ6IG51bWJlcik6IEZsb2F0MzJBcnJheSB7XG4gIGNvbnN0IHZpZXcgPSBuZXcgRGF0YVZpZXcocGNtLmJ1ZmZlciwgcGNtLmJ5dGVPZmZzZXQsIHBjbS5ieXRlTGVuZ3RoKTtcbiAgY29uc3QgbiA9IE1hdGguZmxvb3IocGNtLmJ5dGVMZW5ndGggLyAyKTtcbiAgY29uc3Qgb3V0ID0gbmV3IEZsb2F0MzJBcnJheShNYXRoLmZsb29yKChuICogdGFyZ2V0KSAvIHJhdGUpKTtcbiAgY29uc3Qgc3RlcCA9IHJhdGUgLyB0YXJnZXQ7XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgb3V0Lmxlbmd0aDsgaSsrKSB7XG4gICAgY29uc3QgeCA9IGkgKiBzdGVwO1xuICAgIGNvbnN0IGogPSBNYXRoLmZsb29yKHgpO1xuICAgIGNvbnN0IGEgPSB2aWV3LmdldEludDE2KDIgKiBNYXRoLm1pbihqLCBuIC0gMSksIHRydWUpO1xuICAgIGNvbnN0IGIgPSB2aWV3LmdldEludDE2KDIgKiBNYXRoLm1pbihqICsgMSwgbiAtIDEpLCB0cnVlKTtcbiAgICBvdXRbaV0gPSAoYSArIChiIC0gYSkgKiAoeCAtIGopKSAvIDMyNzY4O1xuICB9XG4gIHJldHVybiBvdXQ7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgTWljT3B0aW9ucyB7IGVjaG9DYW5jZWxsYXRpb246IGJvb2xlYW47IG5vaXNlU3VwcHJlc3Npb246IGJvb2xlYW47IGF1dG9HYWluQ29udHJvbDogYm9vbGVhbiB9XG5cbmV4cG9ydCBjbGFzcyBDYWxsQXVkaW8ge1xuICBwcml2YXRlIGNvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHBsYXliYWNrOiBBdWRpb1dvcmtsZXROb2RlIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgY2FwdHVyZTogQXVkaW9Xb3JrbGV0Tm9kZSB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBzb3VyY2U6IE1lZGlhU3RyZWFtQXVkaW9Tb3VyY2VOb2RlIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgbWljT3B0czogTWljT3B0aW9ucyB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIG9uTWljRnJhbWU6ICgoc2FtcGxlczogSW50MTZBcnJheSwgbGV2ZWw6IG51bWJlcikgPT4gdm9pZCkgfCBudWxsID0gbnVsbDtcbiAgLyoqIEluY3JlbWVudGVkIG9uIGV2ZXJ5IHN0YXJ0TWljL3N0b3BNaWMgc28gc3VwZXJzZWRlZCBvciBjYW5jZWxsZWQgZ2V0VXNlck1lZGlhIGNhbGxzIG5ldmVyIGxlYWsgdHJhY2tzLiAqL1xuICBwcml2YXRlIG1pY0dlbiA9IDA7XG4gIHByaXZhdGUgb3BlbmluZzogUHJvbWlzZTx2b2lkPiB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHN0YXRlTGlzdGVuZXI6ICgoKSA9PiB2b2lkKSB8IG51bGwgPSBudWxsO1xuICAvKiogU2Vjb25kcyBvZiBzcGVlY2ggcXVldWVkLCBhcyB0aGUgd29ya2xldCBsYXN0IHNhaWQuICovXG4gIHF1ZXVlZCA9IDA7XG4gIC8qKiBUaGUgbWljcm9waG9uZSdzIGxldmVsLCBSTVMgb2YgdGhlIGxhc3QgZnJhbWUgKDAgdG8gMSkuICovXG4gIGxldmVsID0gMDtcblxuICBvbkF1ZGlvU3RhdGVDaGFuZ2UobGlzdGVuZXI6ICgoKSA9PiB2b2lkKSB8IG51bGwpOiB2b2lkIHtcbiAgICB0aGlzLnN0YXRlTGlzdGVuZXIgPSBsaXN0ZW5lcjtcbiAgfVxuXG4gIC8qKiBUcnVlIHdoZW4gYW4gQXVkaW9Db250ZXh0IGV4aXN0cyBidXQgdGhlIGJyb3dzZXIgc3VzcGVuZGVkIGl0IHBlbmRpbmcgYSB1c2VyIGdlc3R1cmUuICovXG4gIGdldCBhdWRpb1N1c3BlbmRlZCgpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5jb250ZXh0ICE9IG51bGwgJiYgdGhpcy5jb250ZXh0LnN0YXRlICE9PSBcInJ1bm5pbmdcIjtcbiAgfVxuXG4gIGFzeW5jIHJlc3VtZUF1ZGlvKCk6IFByb21pc2U8Ym9vbGVhbj4ge1xuICAgIGNvbnN0IGN0eCA9IHRoaXMuY29udGV4dDtcbiAgICBpZiAoIWN0eCkgcmV0dXJuIGZhbHNlO1xuICAgIGlmIChjdHguc3RhdGUgPT09IFwicnVubmluZ1wiKSByZXR1cm4gdHJ1ZTtcbiAgICB0cnkgeyBhd2FpdCBjdHgucmVzdW1lKCk7IH0gY2F0Y2gge31cbiAgICByZXR1cm4gKGN0eC5zdGF0ZSBhcyBBdWRpb0NvbnRleHRTdGF0ZSkgPT09IFwicnVubmluZ1wiO1xuICB9XG5cbiAgYXN5bmMgb3BlbigpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAodGhpcy5vcGVuaW5nKSB7XG4gICAgICBhd2FpdCB0aGlzLm9wZW5pbmc7XG4gICAgICBpZiAodGhpcy5jb250ZXh0Py5zdGF0ZSA9PT0gXCJzdXNwZW5kZWRcIikgYXdhaXQgdGhpcy5jb250ZXh0LnJlc3VtZSgpLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgaWYgKHRoaXMuY29udGV4dCkgeyBpZiAodGhpcy5jb250ZXh0LnN0YXRlID09PSBcInN1c3BlbmRlZFwiKSBhd2FpdCB0aGlzLmNvbnRleHQucmVzdW1lKCkuY2F0Y2goKCkgPT4ge30pOyByZXR1cm47IH1cbiAgICBjb25zdCBpbml0ID0gKGFzeW5jICgpID0+IHtcbiAgICAgIGxldCBjdHg6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICAgICAgdHJ5IHtcbiAgICAgICAgY3R4ID0gbmV3IEF1ZGlvQ29udGV4dCh7IGxhdGVuY3lIaW50OiBcImludGVyYWN0aXZlXCIgfSk7XG4gICAgICAgIGN0eC5vbnN0YXRlY2hhbmdlID0gKCkgPT4gdGhpcy5zdGF0ZUxpc3RlbmVyPy4oKTtcbiAgICAgICAgY29uc3QgdXJsID0gVVJMLmNyZWF0ZU9iamVjdFVSTChuZXcgQmxvYihbV09SS0xFVFNdLCB7IHR5cGU6IFwidGV4dC9qYXZhc2NyaXB0XCIgfSkpO1xuICAgICAgICBhd2FpdCBjdHguYXVkaW9Xb3JrbGV0LmFkZE1vZHVsZSh1cmwpO1xuICAgICAgICBjb25zdCBwbGF5YmFjayA9IG5ldyBBdWRpb1dvcmtsZXROb2RlKGN0eCwgXCJwbGF5YmFja1wiLCB7IG51bWJlck9mSW5wdXRzOiAwLCBvdXRwdXRDaGFubmVsQ291bnQ6IFsyXSB9KTtcbiAgICAgICAgcGxheWJhY2sucG9ydC5vbm1lc3NhZ2UgPSAoZSkgPT4geyB0aGlzLnF1ZXVlZCA9IGUuZGF0YS5xdWV1ZWQ7IH07XG4gICAgICAgIHBsYXliYWNrLmNvbm5lY3QoY3R4LmRlc3RpbmF0aW9uKTtcbiAgICAgICAgdGhpcy5jb250ZXh0ID0gY3R4O1xuICAgICAgICB0aGlzLnBsYXliYWNrID0gcGxheWJhY2s7XG4gICAgICAgIHRoaXMuc3RhdGVMaXN0ZW5lcj8uKCk7XG4gICAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgICAgdHJ5IHsgYXdhaXQgY3R4Py5jbG9zZT8uKCk7IH0gY2F0Y2gge31cbiAgICAgICAgdGhyb3cgZXJyO1xuICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgdGhpcy5vcGVuaW5nID0gbnVsbDtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHRoaXMub3BlbmluZyA9IGluaXQ7XG4gICAgYXdhaXQgaW5pdDtcbiAgfVxuXG4gIC8qKiBTZWNvbmRzIGZyb20gYSBzYW1wbGUgbGVhdmluZyB0aGUgd29ya2xldCB0byB0aGUgc3BlYWtlciwgYXMgdGhlIGJyb3dzZXIgcmVja29ucyBpdC4gKi9cbiAgZ2V0IG91dHB1dExhdGVuY3koKTogbnVtYmVyIHwgbnVsbCB7XG4gICAgaWYgKCF0aGlzLmNvbnRleHQpIHJldHVybiBudWxsO1xuICAgIHJldHVybiB0aGlzLmNvbnRleHQuYmFzZUxhdGVuY3kgKyAoKHRoaXMuY29udGV4dCBhcyBBdWRpb0NvbnRleHQgJiB7IG91dHB1dExhdGVuY3k/OiBudW1iZXIgfSkub3V0cHV0TGF0ZW5jeSA/PyAwKTtcbiAgfVxuXG4gIGdldCBtaWNBY3RpdmUoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuY2FwdHVyZSAhPSBudWxsICYmIHRoaXMuc3RyZWFtICE9IG51bGwgJiYgdGhpcy5zdHJlYW0uZ2V0VHJhY2tzKCkuc29tZSgodCkgPT4gdC5yZWFkeVN0YXRlID09PSBcImxpdmVcIik7XG4gIH1cblxuICAvKiogU3RhcnRzIHRoZSBtaWNyb3Bob25lIGlmIGl0IGlzbid0IGFscmVhZHkgcnVubmluZyB3aXRoIHRoZSBzYW1lIG9wdGlvbnM7IG90aGVyd2lzZSBzd2FwcyB0aGUgZnJhbWUgY2FsbGJhY2sgY2xlYW5seS4gKi9cbiAgYXN5bmMgZW5zdXJlTWljKG9uRnJhbWU6IChzYW1wbGVzOiBJbnQxNkFycmF5LCBsZXZlbDogbnVtYmVyKSA9PiB2b2lkLCBvcHRpb25zOiBNaWNPcHRpb25zKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKFxuICAgICAgdGhpcy5taWNBY3RpdmUgJiZcbiAgICAgIHRoaXMubWljT3B0cyAmJlxuICAgICAgdGhpcy5taWNPcHRzLmVjaG9DYW5jZWxsYXRpb24gPT09IG9wdGlvbnMuZWNob0NhbmNlbGxhdGlvbiAmJlxuICAgICAgdGhpcy5taWNPcHRzLm5vaXNlU3VwcHJlc3Npb24gPT09IG9wdGlvbnMubm9pc2VTdXBwcmVzc2lvbiAmJlxuICAgICAgdGhpcy5taWNPcHRzLmF1dG9HYWluQ29udHJvbCA9PT0gb3B0aW9ucy5hdXRvR2FpbkNvbnRyb2xcbiAgICApIHtcbiAgICAgIGF3YWl0IHRoaXMub3BlbigpO1xuICAgICAgdGhpcy5vbk1pY0ZyYW1lID0gb25GcmFtZTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgYXdhaXQgdGhpcy5zdGFydE1pYyhvbkZyYW1lLCBvcHRpb25zKTtcbiAgfVxuXG4gIGFzeW5jIHN0YXJ0TWljKG9uRnJhbWU6IChzYW1wbGVzOiBJbnQxNkFycmF5LCBsZXZlbDogbnVtYmVyKSA9PiB2b2lkLCBvcHRpb25zOiBNaWNPcHRpb25zKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgdGhpcy5zdG9wTWljKCk7XG4gICAgY29uc3QgZ2VuID0gKyt0aGlzLm1pY0dlbjtcbiAgICBhd2FpdCB0aGlzLm9wZW4oKTtcbiAgICBpZiAoZ2VuICE9PSB0aGlzLm1pY0dlbikgcmV0dXJuO1xuICAgIGNvbnN0IGNvbnRleHQgPSB0aGlzLmNvbnRleHQhO1xuICAgIGNvbnN0IHN0cmVhbSA9IGF3YWl0IG5hdmlnYXRvci5tZWRpYURldmljZXMuZ2V0VXNlck1lZGlhKHsgYXVkaW86IHsgY2hhbm5lbENvdW50OiAxLCAuLi5vcHRpb25zIH0gfSk7XG4gICAgaWYgKGdlbiAhPT0gdGhpcy5taWNHZW4pIHtcbiAgICAgIHN0cmVhbS5nZXRUcmFja3MoKS5mb3JFYWNoKCh0KSA9PiB0LnN0b3AoKSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGxldCBzb3VyY2U6IE1lZGlhU3RyZWFtQXVkaW9Tb3VyY2VOb2RlIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGNhcHR1cmU6IEF1ZGlvV29ya2xldE5vZGUgfCBudWxsID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgc291cmNlID0gY29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShzdHJlYW0pO1xuICAgICAgY2FwdHVyZSA9IG5ldyBBdWRpb1dvcmtsZXROb2RlKGNvbnRleHQsIFwiY2FwdHVyZVwiLCB7IG51bWJlck9mT3V0cHV0czogMCB9KTtcbiAgICAgIGNhcHR1cmUucG9ydC5vbm1lc3NhZ2UgPSAoZSkgPT4ge1xuICAgICAgICBjb25zdCBmcmFtZSA9IG5ldyBJbnQxNkFycmF5KGUuZGF0YSBhcyBBcnJheUJ1ZmZlcik7XG4gICAgICAgIGxldCBzdW0gPSAwO1xuICAgICAgICBmb3IgKGNvbnN0IHMgb2YgZnJhbWUpIHN1bSArPSBzICogcztcbiAgICAgICAgdGhpcy5sZXZlbCA9IE1hdGguc3FydChzdW0gLyBmcmFtZS5sZW5ndGgpIC8gMzI3Njg7XG4gICAgICAgIHRoaXMub25NaWNGcmFtZT8uKGZyYW1lLCB0aGlzLmxldmVsKTtcbiAgICAgIH07XG4gICAgICBzb3VyY2UuY29ubmVjdChjYXB0dXJlKTtcbiAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgIHNvdXJjZT8uZGlzY29ubmVjdCgpO1xuICAgICAgY2FwdHVyZT8ucG9ydC5jbG9zZSgpO1xuICAgICAgc3RyZWFtLmdldFRyYWNrcygpLmZvckVhY2goKHQpID0+IHQuc3RvcCgpKTtcbiAgICAgIHRocm93IGVycjtcbiAgICB9XG4gICAgdGhpcy5zdHJlYW0gPSBzdHJlYW07XG4gICAgdGhpcy5taWNPcHRzID0geyAuLi5vcHRpb25zIH07XG4gICAgdGhpcy5vbk1pY0ZyYW1lID0gb25GcmFtZTtcbiAgICB0aGlzLnNvdXJjZSA9IHNvdXJjZTtcbiAgICB0aGlzLmNhcHR1cmUgPSBjYXB0dXJlO1xuICB9XG5cbiAgc3RvcE1pYygpOiB2b2lkIHtcbiAgICB0aGlzLm1pY0dlbisrO1xuICAgIHRoaXMuc291cmNlPy5kaXNjb25uZWN0KCk7XG4gICAgdGhpcy5jYXB0dXJlPy5wb3J0LmNsb3NlKCk7XG4gICAgdGhpcy5zdHJlYW0/LmdldFRyYWNrcygpLmZvckVhY2goKHQpID0+IHQuc3RvcCgpKTtcbiAgICB0aGlzLnNvdXJjZSA9IG51bGw7XG4gICAgdGhpcy5jYXB0dXJlID0gbnVsbDtcbiAgICB0aGlzLnN0cmVhbSA9IG51bGw7XG4gICAgdGhpcy5taWNPcHRzID0gbnVsbDtcbiAgICB0aGlzLm9uTWljRnJhbWUgPSBudWxsO1xuICAgIHRoaXMubGV2ZWwgPSAwO1xuICB9XG5cbiAgcGxheShwY202NDogc3RyaW5nKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmNvbnRleHQgfHwgIXRoaXMucGxheWJhY2spIHJldHVybjtcbiAgICBjb25zdCBzYW1wbGVzID0gdG9GbG9hdHMoYmFzZTY0VG9CeXRlcyhwY202NCksIDI0MDAwLCB0aGlzLmNvbnRleHQuc2FtcGxlUmF0ZSk7XG4gICAgdGhpcy5wbGF5YmFjay5wb3J0LnBvc3RNZXNzYWdlKHsgdHlwZTogXCJwbGF5XCIsIHNhbXBsZXMgfSwgW3NhbXBsZXMuYnVmZmVyXSk7XG4gIH1cblxuICBjdWUocGNtNjQ6IHN0cmluZyk6IHZvaWQge1xuICAgIGlmICghdGhpcy5jb250ZXh0IHx8ICF0aGlzLnBsYXliYWNrKSByZXR1cm47XG4gICAgY29uc3Qgc2FtcGxlcyA9IHRvRmxvYXRzKGJhc2U2NFRvQnl0ZXMocGNtNjQpLCAyNDAwMCwgdGhpcy5jb250ZXh0LnNhbXBsZVJhdGUpO1xuICAgIHRoaXMucGxheWJhY2sucG9ydC5wb3N0TWVzc2FnZSh7IHR5cGU6IFwiY3VlXCIsIHNhbXBsZXMgfSwgW3NhbXBsZXMuYnVmZmVyXSk7XG4gIH1cblxuICBmbHVzaCgpOiB2b2lkIHtcbiAgICB0aGlzLnBsYXliYWNrPy5wb3J0LnBvc3RNZXNzYWdlKHsgdHlwZTogXCJmbHVzaFwiIH0pO1xuICB9XG5cbiAgc3RvcFBsYXliYWNrKCk6IHZvaWQge1xuICAgIHRoaXMucGxheWJhY2s/LnBvcnQucG9zdE1lc3NhZ2UoeyB0eXBlOiBcInN0b3BcIiB9KTtcbiAgICB0aGlzLnF1ZXVlZCA9IDA7XG4gIH1cblxuICBzdG9wKCk6IHZvaWQge1xuICAgIHRoaXMuc3RvcE1pYygpO1xuICAgIHRoaXMuc3RvcFBsYXliYWNrKCk7XG4gIH1cbn1cbiIsICIvLyBUaGUgcmVwbGF5IHZpZXc6IGEgcmVjb3JkZWQgY2FsbCAoYSB0cmFjZSBmcm9tIGFueSBob3N0LCBvciBhIHNjZW5hcmlvKSBydW4gYWdhaW4gdGhyb3VnaCB0aGVcbi8vIGNvcmUsIGFzIHRoZSBidWlsZCB0aGF0IHJlY29yZGVkIGl0IGRpZCBhbmQgYXMgdGhlIGxhdGVzdCBkb2VzLCBzaWRlIGJ5IHNpZGUuIFdoZXJlIHRoZXkgcGFydFxuLy8gaXMgd2hlcmUgYSBjaGFuZ2UgaW4gc3JjLyBjaGFuZ2VkIHdoYXQgdGhlIGNhbGwgZG9lcyB3aXRoIHRoZSBzYW1lIHdvcmRzIGFuZCB0aGUgc2FtZSBtb2RlbC5cblxuaW50ZXJmYWNlIENvcmUge1xuICB2ZXJzaW9uOiBzdHJpbmc7XG4gIGNyZWF0ZShjb25maWc6IHN0cmluZywgdDogbnVtYmVyKTogc3RyaW5nO1xuICBwdXNoKGlkOiBudW1iZXIsIGV2ZW50OiBzdHJpbmcpOiBzdHJpbmc7XG59XG5cbmludGVyZmFjZSBSZWNvcmRpbmcgeyB2ZXJzaW9uPzogc3RyaW5nOyBjb25maWc6IHVua25vd247IHN0YXJ0OiBudW1iZXI7IGV2ZW50czogUmVjb3JkPHN0cmluZywgYW55PltdIH1cblxuLyoqIFdoYXQgYSBjb21tYW5kIG9yIGV2ZW50IGxvb2tzIGxpa2UgaW4gYSB0aW1lbGluZTogYXVkaW8gY3V0IG91dCwgb25lIGxpbmUuICovXG5mdW5jdGlvbiBsaW5lKG86IFJlY29yZDxzdHJpbmcsIGFueT4pOiBzdHJpbmcge1xuICBjb25zdCB0ZXh0ID0gSlNPTi5zdHJpbmdpZnkobykucmVwbGFjZSgvXCIoZGF0YXxwY20pXCI6XCJbQS1aYS16MC05Ky89XXs0MCx9XCIvZywgJ1wiJDFcIjpcIlx1MjAyNlwiJylcbiAgICAucmVwbGFjZSgvXFxcXFwiZGF0YVxcXFxcIjpcXFxcXCJbQS1aYS16MC05Ky89XXs0MCx9XFxcXFwiL2csICdcXFxcXCJkYXRhXFxcXFwiOlxcXFxcIlx1MjAyNlxcXFxcIicpO1xuICByZXR1cm4gdGV4dC5sZW5ndGggPiA0MDAgPyB0ZXh0LnNsaWNlKDAsIDQwMCkgKyBcIlx1MjAyNlwiIDogdGV4dDtcbn1cblxuLyoqIEF1ZGlvIGFuZCB0aWNrcyBzYXkgbm90aGluZyBhIHJlYWRlciBuZWVkczsgdGhlIHJlc3QgZG9lcy4gKi9cbmZ1bmN0aW9uIHRlbGxpbmcobzogUmVjb3JkPHN0cmluZywgYW55Pik6IGJvb2xlYW4ge1xuICBpZiAoby50eXBlID09PSBcIm1pY1wiIHx8IG8udHlwZSA9PT0gXCJ0aWNrXCIgfHwgby50eXBlID09PSBcInBsYXlcIikgcmV0dXJuIGZhbHNlO1xuICBpZiAoby50eXBlID09PSBcIndzLnNlbmRcIiAmJiBTdHJpbmcoby5kYXRhKS5zdGFydHNXaXRoKCd7XCJyZWFsdGltZUlucHV0XCI6e1wiYXVkaW9cIicpKSByZXR1cm4gZmFsc2U7XG4gIGlmIChvLnR5cGUgPT09IFwid3MubWVzc2FnZVwiICYmIFN0cmluZyhvLmRhdGEpLmluY2x1ZGVzKCdcImlubGluZURhdGFcIicpICYmICFTdHJpbmcoby5kYXRhKS5pbmNsdWRlcygnXCJ0dXJuQ29tcGxldGVcIicpKSByZXR1cm4gZmFsc2U7XG4gIHJldHVybiB0cnVlO1xufVxuXG5mdW5jdGlvbiBydW4oY29yZTogQ29yZSwgcjogUmVjb3JkaW5nKTogc3RyaW5nW11bXSB7XG4gIGNvbnN0IGNyZWF0ZWQgPSBKU09OLnBhcnNlKGNvcmUuY3JlYXRlKEpTT04uc3RyaW5naWZ5KHIuY29uZmlnKSwgci5zdGFydCkpO1xuICBjb25zdCBvdXQ6IHN0cmluZ1tdW10gPSBbY3JlYXRlZC5jb21tYW5kcy5maWx0ZXIodGVsbGluZykubWFwKGxpbmUpXTtcbiAgZm9yIChjb25zdCBlIG9mIHIuZXZlbnRzKSBvdXQucHVzaCgoSlNPTi5wYXJzZShjb3JlLnB1c2goY3JlYXRlZC5pZCwgSlNPTi5zdHJpbmdpZnkoZSkpKSBhcyBSZWNvcmQ8c3RyaW5nLCBhbnk+W10pLmZpbHRlcih0ZWxsaW5nKS5tYXAobGluZSkpO1xuICByZXR1cm4gb3V0O1xufVxuXG5leHBvcnQgY2xhc3MgUmVwbGF5IHtcbiAgcHJpdmF0ZSByZWFkb25seSByb290OiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBsb2FkOiAodXJsPzogc3RyaW5nKSA9PiBQcm9taXNlPENvcmU+O1xuXG4gIGNvbnN0cnVjdG9yKHJvb3Q6IEhUTUxFbGVtZW50LCBsb2FkOiAodXJsPzogc3RyaW5nKSA9PiBQcm9taXNlPENvcmU+KSB7XG4gICAgdGhpcy5yb290ID0gcm9vdDtcbiAgICB0aGlzLmxvYWQgPSBsb2FkO1xuICAgIHJvb3QuaW5uZXJIVE1MID0gYFxuICAgICAgPGgyPlRyYWNlIHJlcGxheTwvaDI+XG4gICAgICA8ZGl2IGNsYXNzPVwiYmFyXCI+PHNlbGVjdCBjbGFzcz1cInBpY2tcIiBhcmlhLWxhYmVsPVwiUmVjb3JkaW5nXCI+PC9zZWxlY3Q+PGJ1dHRvbiB0eXBlPVwiYnV0dG9uXCIgY2xhc3M9XCJyZWZyZXNoXCIgdGl0bGU9XCJSZWZyZXNoIGxpc3RcIiBhcmlhLWxhYmVsPVwiUmVmcmVzaCBsaXN0XCI+XHUyMUJCPC9idXR0b24+PGJ1dHRvbiB0eXBlPVwiYnV0dG9uXCIgY2xhc3M9XCJnb1wiPlJlcGxheTwvYnV0dG9uPlxuICAgICAgPGxhYmVsIGNsYXNzPVwidG9nZ2xlLWFsbFwiPjxpbnB1dCB0eXBlPVwiY2hlY2tib3hcIiBjbGFzcz1cImFsbFwiPiBTaG93IGF1ZGlvIGFuZCB0aWNrczwvbGFiZWw+PHNwYW4gY2xhc3M9XCJzdW1tYXJ5XCI+PC9zcGFuPjwvZGl2PlxuICAgICAgPGRpdiBjbGFzcz1cInRpbWVsaW5lXCI+PC9kaXY+YDtcbiAgICAocm9vdC5xdWVyeVNlbGVjdG9yKFwiLnJlZnJlc2hcIikgYXMgSFRNTEVsZW1lbnQpLm9uY2xpY2sgPSAoKSA9PiB2b2lkIHRoaXMubGlzdCgpO1xuICAgIChyb290LnF1ZXJ5U2VsZWN0b3IoXCIuZ29cIikgYXMgSFRNTEVsZW1lbnQpLm9uY2xpY2sgPSAoKSA9PiB2b2lkIHRoaXMucmVwbGF5KCkuY2F0Y2goKGVycikgPT4gdGhpcy5zYXkoYFJlcGxheSBmYWlsZWQ6ICR7ZXJyLm1lc3NhZ2V9YCkpO1xuICAgIHZvaWQgdGhpcy5saXN0KCk7XG4gIH1cblxuICBwcml2YXRlIHNheSh0ZXh0OiBzdHJpbmcpIHtcbiAgICAodGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoXCIuc3VtbWFyeVwiKSBhcyBIVE1MRWxlbWVudCkudGV4dENvbnRlbnQgPSB0ZXh0O1xuICB9XG5cbiAgcHJpdmF0ZSBhc3luYyBsaXN0KCkge1xuICAgIGNvbnN0IHBpY2sgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcihcIi5waWNrXCIpIGFzIEhUTUxTZWxlY3RFbGVtZW50O1xuICAgIHBpY2suaW5uZXJIVE1MID0gXCJcIjtcbiAgICBjb25zdCB0cmFjZXM6IHsgbmFtZTogc3RyaW5nOyBieXRlczogbnVtYmVyIH1bXSA9IGF3YWl0IChhd2FpdCBmZXRjaChcIi90cmFjZXNcIikpLmpzb24oKTtcbiAgICBjb25zdCBzY2VuYXJpb3M6IHN0cmluZ1tdID0gYXdhaXQgKGF3YWl0IGZldGNoKFwiL3NjZW5hcmlvc1wiKSkuanNvbigpO1xuICAgIGNvbnN0IHRyYWNlR3JvdXAgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwib3B0Z3JvdXBcIik7XG4gICAgdHJhY2VHcm91cC5sYWJlbCA9IFwiUmVjb3JkZWQgY2FsbHNcIjtcbiAgICBmb3IgKGNvbnN0IHQgb2YgdHJhY2VzKSB0cmFjZUdyb3VwLmFwcGVuZChuZXcgT3B0aW9uKGAke3QubmFtZX0gKCR7TWF0aC5yb3VuZCh0LmJ5dGVzIC8gMTAyNCl9IEtCKWAsIGAvdHJhY2VzLyR7dC5uYW1lfWApKTtcbiAgICBjb25zdCBzY2VuYXJpb0dyb3VwID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcIm9wdGdyb3VwXCIpO1xuICAgIHNjZW5hcmlvR3JvdXAubGFiZWwgPSBcIlNjZW5hcmlvc1wiO1xuICAgIGZvciAoY29uc3QgcyBvZiBzY2VuYXJpb3MpIHNjZW5hcmlvR3JvdXAuYXBwZW5kKG5ldyBPcHRpb24ocywgYC9zY2VuYXJpb3MvJHtzfS5qc29uYCkpO1xuICAgIHBpY2suYXBwZW5kKHRyYWNlR3JvdXAsIHNjZW5hcmlvR3JvdXApO1xuICB9XG5cbiAgcHJpdmF0ZSBhc3luYyByZWNvcmRpbmcodXJsOiBzdHJpbmcpOiBQcm9taXNlPFJlY29yZGluZz4ge1xuICAgIGNvbnN0IHRleHQgPSBhd2FpdCAoYXdhaXQgZmV0Y2godXJsLCB7IGNhY2hlOiBcIm5vLXN0b3JlXCIgfSkpLnRleHQoKTtcbiAgICBpZiAodXJsLmVuZHNXaXRoKFwiLmpzb25cIikpIHJldHVybiBKU09OLnBhcnNlKHRleHQpO1xuICAgIGNvbnN0IFtoZWFkZXIsIC4uLmV2ZW50c10gPSB0ZXh0LnRyaW0oKS5zcGxpdChcIlxcblwiKS5tYXAoKGwpID0+IEpTT04ucGFyc2UobCkpO1xuICAgIHJldHVybiB7IC4uLmhlYWRlciwgZXZlbnRzIH07XG4gIH1cblxuICBwcml2YXRlIGFzeW5jIHJlcGxheSgpIHtcbiAgICBjb25zdCB1cmwgPSAodGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoXCIucGlja1wiKSBhcyBIVE1MU2VsZWN0RWxlbWVudCkudmFsdWU7XG4gICAgaWYgKCF1cmwpIHJldHVybjtcbiAgICBjb25zdCByID0gYXdhaXQgdGhpcy5yZWNvcmRpbmcodXJsKTtcbiAgICBjb25zdCBsYXRlc3QgPSBhd2FpdCB0aGlzLmxvYWQoKTtcbiAgICBsZXQgcmVjb3JkZWQ6IENvcmUgfCBudWxsID0gbnVsbDtcbiAgICBpZiAoci52ZXJzaW9uICYmIHIudmVyc2lvbiAhPT0gbGF0ZXN0LnZlcnNpb24pIHtcbiAgICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgZmV0Y2goYC92ZXJzaW9ucy8ke3IudmVyc2lvbn0uanNgLCB7IG1ldGhvZDogXCJIRUFEXCIgfSk7XG4gICAgICBpZiAocmVzcG9uc2Uub2spIHJlY29yZGVkID0gYXdhaXQgdGhpcy5sb2FkKGAvdmVyc2lvbnMvJHtyLnZlcnNpb259LmpzYCk7XG4gICAgfVxuICAgIGNvbnN0IG5vdyA9IHJ1bihsYXRlc3QsIHIpO1xuICAgIGNvbnN0IHRoZW4gPSByZWNvcmRlZCA/IHJ1bihyZWNvcmRlZCwgcikgOiBudWxsO1xuICAgIGNvbnN0IGFsbCA9ICh0aGlzLnJvb3QucXVlcnlTZWxlY3RvcihcIi5hbGxcIikgYXMgSFRNTElucHV0RWxlbWVudCkuY2hlY2tlZDtcbiAgICBjb25zdCB0aW1lbGluZSA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKFwiLnRpbWVsaW5lXCIpIGFzIEhUTUxFbGVtZW50O1xuICAgIHRpbWVsaW5lLmlubmVySFRNTCA9IFwiXCI7XG4gICAgbGV0IGZpcnN0ID0gLTE7XG4gICAgbGV0IGRpZmZlciA9IDA7XG4gICAgY29uc3Qgcm93czogSFRNTEVsZW1lbnRbXSA9IFtdO1xuICAgIGNvbnN0IGFkZCA9IChjbHM6IHN0cmluZywgdDogc3RyaW5nLCB0ZXh0OiBzdHJpbmcpID0+IHtcbiAgICAgIGNvbnN0IHJvdyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJkaXZcIik7XG4gICAgICByb3cuY2xhc3NOYW1lID0gYHJvdyAke2Nsc31gO1xuICAgICAgcm93LmlubmVySFRNTCA9IGA8c3BhbiBjbGFzcz1cInRcIj4ke3R9PC9zcGFuPmA7XG4gICAgICBjb25zdCBiID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcInNwYW5cIik7XG4gICAgICBiLmNsYXNzTmFtZSA9IFwiYlwiO1xuICAgICAgYi50ZXh0Q29udGVudCA9IHRleHQ7XG4gICAgICByb3cuYXBwZW5kKGIpO1xuICAgICAgdGltZWxpbmUuYXBwZW5kKHJvdyk7XG4gICAgICByb3dzLnB1c2gocm93KTtcbiAgICAgIHJldHVybiByb3c7XG4gICAgfTtcbiAgICBjb25zdCB0MCA9IHIuc3RhcnQ7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPD0gci5ldmVudHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGUgPSBpID09PSAwID8gbnVsbCA6IHIuZXZlbnRzW2kgLSAxXTtcbiAgICAgIGNvbnN0IG5vd091dCA9IG5vd1tpXTtcbiAgICAgIGNvbnN0IHRoZW5PdXQgPSB0aGVuID8gdGhlbltpXSA6IG5vd091dDtcbiAgICAgIGNvbnN0IHNhbWUgPSBub3dPdXQubGVuZ3RoID09PSB0aGVuT3V0Lmxlbmd0aCAmJiBub3dPdXQuZXZlcnkoKGMsIGopID0+IGMgPT09IHRoZW5PdXRbal0pO1xuICAgICAgaWYgKCFzYW1lKSB7IGRpZmZlcisrOyBpZiAoZmlyc3QgPCAwKSBmaXJzdCA9IGk7IH1cbiAgICAgIGlmICghc2FtZSB8fCBhbGwgfHwgKGUgJiYgdGVsbGluZyhlKSkgfHwgbm93T3V0Lmxlbmd0aCA+IDApIHtcbiAgICAgICAgaWYgKGUgJiYgKGFsbCB8fCB0ZWxsaW5nKGUpIHx8ICFzYW1lKSkgYWRkKFwiaW5cIiwgKGUudCAtIHQwKS50b0ZpeGVkKDIpLCBsaW5lKGUpKTtcbiAgICAgICAgY29uc3QgdCA9IGUgPyAoZS50IC0gdDApLnRvRml4ZWQoMikgOiBcIjAuMDBcIjtcbiAgICAgICAgaWYgKHNhbWUpIGZvciAoY29uc3QgYyBvZiBub3dPdXQpIGFkZChcIm91dFwiLCB0LCBjKTtcbiAgICAgICAgZWxzZSB7XG4gICAgICAgICAgZm9yIChjb25zdCBjIG9mIHRoZW5PdXQpIGFkZChcIm91dCBnb25lXCIsIHQsIGBcdTIyMTIgJHtjfWApO1xuICAgICAgICAgIGZvciAoY29uc3QgYyBvZiBub3dPdXQpIGFkZChcIm91dCBuZXdcIiwgdCwgYCsgJHtjfWApO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuICAgIGNvbnN0IHZlcnNpb25zID0gdGhlbiA/IGByZWNvcmRlZCBieSAke3IudmVyc2lvbn0sIHJlcGxheWVkIGJ5IGl0IGFuZCBieSAke2xhdGVzdC52ZXJzaW9ufWAgOiBgcmVwbGF5ZWQgYnkgJHtsYXRlc3QudmVyc2lvbn1gICtcbiAgICAgIChyLnZlcnNpb24gJiYgci52ZXJzaW9uICE9PSBsYXRlc3QudmVyc2lvbiA/IGAgKHRoZSByZWNvcmRpbmcncyBidWlsZCAke3IudmVyc2lvbn0gaXNuJ3Qga2VwdCBoZXJlKWAgOiBcIlwiKTtcbiAgICB0aGlzLnNheShgJHtyLmV2ZW50cy5sZW5ndGh9IGV2ZW50cywgJHt2ZXJzaW9uc30uIGAgKyAodGhlbiA/IChkaWZmZXIgPyBgJHtkaWZmZXJ9IGV2ZW50cyBhbnN3ZXJlZCBkaWZmZXJlbnRseSwgdGhlIGZpcnN0IGF0IGV2ZW50ICR7Zmlyc3R9LmAgOiBcIkJvdGggYW5zd2VyZWQgZXZlcnkgZXZlbnQgdGhlIHNhbWUuXCIpIDogXCJcIikpO1xuICAgIGlmIChmaXJzdCA+PSAwKSB0aW1lbGluZS5xdWVyeVNlbGVjdG9yKFwiLmdvbmUsIC5uZXdcIik/LnNjcm9sbEludG9WaWV3KHsgYmxvY2s6IFwiY2VudGVyXCIgfSk7XG4gIH1cbn1cbiIsICIvKiogTWluaW1hbCBzY3JvbGxpbmcgcGFuZSBzdXJmYWNlIHNvIGF1dG8tc2Nyb2xsIGxvZ2ljIHN0YXlzIHRlc3RhYmxlIHdpdGhvdXQgYSBicm93c2VyIERPTS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2Nyb2xsUGFuZSB7XG4gIHNjcm9sbFRvcDogbnVtYmVyO1xuICByZWFkb25seSBzY3JvbGxIZWlnaHQ6IG51bWJlcjtcbiAgcmVhZG9ubHkgY2xpZW50SGVpZ2h0OiBudW1iZXI7XG4gIHNjcm9sbFRvPyhvcHRpb25zOiB7IHRvcDogbnVtYmVyOyBiZWhhdmlvcj86IFNjcm9sbEJlaGF2aW9yIH0pOiB2b2lkO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEF1dG9TY3JvbGxlck9wdGlvbnMge1xuICAvKiogRGlzdGFuY2UgZnJvbSB0aGUgYm90dG9tIChweCkgdGhhdCBzdGlsbCBjb3VudHMgYXMgcGlubmVkLiAqL1xuICBwaW5UaHJlc2hvbGQ/OiBudW1iZXI7XG4gIC8qKiBEaXN0YW5jZSBmcm9tIHRoZSBib3R0b20gKHB4KSBwYXN0IHdoaWNoIHRoZSBqdW1wLXRvLWxhdGVzdCBjb250cm9sIGlzIHNob3duLiAqL1xuICBqdW1wVGhyZXNob2xkPzogbnVtYmVyO1xuICAvKiogQ2FsbGVkIHdoZW5ldmVyIHRoZSBqdW1wLXRvLWxhdGVzdCBjb250cm9sJ3MgdmlzaWJpbGl0eSBtYXkgaGF2ZSBjaGFuZ2VkLiAqL1xuICBvbkp1bXBDaGFuZ2U/OiAoc2hvdzogYm9vbGVhbikgPT4gdm9pZDtcbiAgLyoqIFdoZW4gdHJ1ZSAoZm9yIGV4YW1wbGUgd2hpbGUgdGhlIGVtcHR5IHN0YXRlIGlzIHNob3duKSwga2VlcCB0aGUganVtcCBjb250cm9sIGhpZGRlbi4gKi9cbiAgaXNFbXB0eT86ICgpID0+IGJvb2xlYW47XG59XG5cbi8qKlxuICogS2VlcHMgYSB0cmFuc2NyaXB0IHBhbmUgcGlubmVkIHRvIHRoZSBib3R0b20gYXMgbWVzc2FnZXMgc3RyZWFtIGluLCB3aXRob3V0IG1lYXN1cmluZ1xuICogbmVhci1ib3R0b20gYWZ0ZXIgYW4gYXBwZW5kIGhhcyBhbHJlYWR5IGdyb3duIHNjcm9sbEhlaWdodCwgYW5kIHlpZWxkcyBpbW1lZGlhdGVseSB3aGVuXG4gKiB0aGUgdXNlciBzY3JvbGxzIHVwIHRvIHJlYWQgZWFybGllciBtZXNzYWdlcy5cbiAqL1xuZXhwb3J0IGNsYXNzIEF1dG9TY3JvbGxlciB7XG4gIHByaXZhdGUgcmVhZG9ubHkgcGFuZTogU2Nyb2xsUGFuZTtcbiAgcHJpdmF0ZSByZWFkb25seSBwaW5UaHJlc2hvbGQ6IG51bWJlcjtcbiAgcHJpdmF0ZSByZWFkb25seSBqdW1wVGhyZXNob2xkOiBudW1iZXI7XG4gIHByaXZhdGUgcmVhZG9ubHkgb25KdW1wQ2hhbmdlPzogKHNob3c6IGJvb2xlYW4pID0+IHZvaWQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgaXNFbXB0eT86ICgpID0+IGJvb2xlYW47XG4gIHByaXZhdGUgcGlubmVkID0gdHJ1ZTtcbiAgcHJpdmF0ZSBqdW1waW5nID0gZmFsc2U7XG4gIHByaXZhdGUgbGFzdFNjcm9sbFRvcCA9IDA7XG5cbiAgY29uc3RydWN0b3IocGFuZTogU2Nyb2xsUGFuZSwgb3B0aW9uczogQXV0b1Njcm9sbGVyT3B0aW9ucyA9IHt9KSB7XG4gICAgdGhpcy5wYW5lID0gcGFuZTtcbiAgICB0aGlzLnBpblRocmVzaG9sZCA9IG9wdGlvbnMucGluVGhyZXNob2xkID8/IDMyO1xuICAgIHRoaXMuanVtcFRocmVzaG9sZCA9IG9wdGlvbnMuanVtcFRocmVzaG9sZCA/PyAxMjA7XG4gICAgdGhpcy5vbkp1bXBDaGFuZ2UgPSBvcHRpb25zLm9uSnVtcENoYW5nZTtcbiAgICB0aGlzLmlzRW1wdHkgPSBvcHRpb25zLmlzRW1wdHk7XG4gICAgdGhpcy5sYXN0U2Nyb2xsVG9wID0gcGFuZS5zY3JvbGxUb3A7XG4gIH1cblxuICBnZXQgaXNQaW5uZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMucGlubmVkO1xuICB9XG5cbiAgcHJpdmF0ZSBkaXN0YW5jZSgpOiBudW1iZXIge1xuICAgIHJldHVybiBNYXRoLm1heCgwLCB0aGlzLnBhbmUuc2Nyb2xsSGVpZ2h0IC0gdGhpcy5wYW5lLnNjcm9sbFRvcCAtIHRoaXMucGFuZS5jbGllbnRIZWlnaHQpO1xuICB9XG5cbiAgcHJpdmF0ZSBpc1Zpc2libGUoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMucGFuZS5jbGllbnRIZWlnaHQgPiAwO1xuICB9XG5cbiAgcHJpdmF0ZSBzbmFwVG9Cb3R0b20oKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmlzVmlzaWJsZSgpKSByZXR1cm47XG4gICAgdGhpcy5wYW5lLnNjcm9sbFRvcCA9IHRoaXMucGFuZS5zY3JvbGxIZWlnaHQ7XG4gICAgdGhpcy5sYXN0U2Nyb2xsVG9wID0gdGhpcy5wYW5lLnNjcm9sbFRvcDtcbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlSnVtcCgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMub25KdW1wQ2hhbmdlKSByZXR1cm47XG4gICAgY29uc3QgZW1wdHkgPSB0aGlzLmlzRW1wdHk/LigpID8/IGZhbHNlO1xuICAgIGNvbnN0IHNob3cgPSAhZW1wdHkgJiYgdGhpcy5pc1Zpc2libGUoKSAmJiAhdGhpcy5qdW1waW5nICYmIHRoaXMuZGlzdGFuY2UoKSA+IHRoaXMuanVtcFRocmVzaG9sZDtcbiAgICB0aGlzLm9uSnVtcENoYW5nZShzaG93KTtcbiAgfVxuXG4gIC8qKiBDYWxsIGFmdGVyIGNvbnRlbnQgaXMgYWRkZWQsIHVwZGF0ZWQsIG9yIHJlbW92ZWQgaW4gdGhlIHBhbmUuICovXG4gIG9uQ29udGVudChmb3JjZSA9IGZhbHNlKTogdm9pZCB7XG4gICAgaWYgKGZvcmNlKSB7XG4gICAgICB0aGlzLnBpbm5lZCA9IHRydWU7XG4gICAgICB0aGlzLmp1bXBpbmcgPSBmYWxzZTtcbiAgICB9XG4gICAgaWYgKHRoaXMucGlubmVkKSB7XG4gICAgICBpZiAodGhpcy5qdW1waW5nICYmIHRoaXMucGFuZS5zY3JvbGxUbyAmJiB0aGlzLmlzVmlzaWJsZSgpKSB7XG4gICAgICAgIHRoaXMucGFuZS5zY3JvbGxUbyh7IHRvcDogdGhpcy5wYW5lLnNjcm9sbEhlaWdodCwgYmVoYXZpb3I6IFwic21vb3RoXCIgfSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLnNuYXBUb0JvdHRvbSgpO1xuICAgICAgfVxuICAgIH1cbiAgICB0aGlzLnVwZGF0ZUp1bXAoKTtcbiAgfVxuXG4gIC8qKiBDYWxsIHdoZW4gdGhlIHBhbmUncyB2aWV3cG9ydCByZXNpemVzIChiYXJzIGFwcGVhcmluZywga2V5Ym9hcmQsIHRhYiBzd2l0Y2gpLiAqL1xuICBvblJlc2l6ZSgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuaXNWaXNpYmxlKCkpIHJldHVybjtcbiAgICBpZiAodGhpcy5waW5uZWQpIHtcbiAgICAgIHRoaXMuanVtcGluZyA9IGZhbHNlO1xuICAgICAgdGhpcy5zbmFwVG9Cb3R0b20oKTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5sYXN0U2Nyb2xsVG9wID0gdGhpcy5wYW5lLnNjcm9sbFRvcDtcbiAgICB9XG4gICAgdGhpcy51cGRhdGVKdW1wKCk7XG4gIH1cblxuICAvKiogQ2FsbCBmcm9tIHRoZSBwYW5lJ3Mgc2Nyb2xsIGV2ZW50IGxpc3RlbmVyLiAqL1xuICBvblNjcm9sbCgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuaXNWaXNpYmxlKCkpIHJldHVybjtcbiAgICBjb25zdCB0b3AgPSB0aGlzLnBhbmUuc2Nyb2xsVG9wO1xuICAgIGNvbnN0IGRpc3QgPSB0aGlzLmRpc3RhbmNlKCk7XG4gICAgY29uc3QgbW92ZWRVcCA9IHRvcCA8IHRoaXMubGFzdFNjcm9sbFRvcDtcbiAgICB0aGlzLmxhc3RTY3JvbGxUb3AgPSB0b3A7XG5cbiAgICBpZiAoZGlzdCA8PSB0aGlzLnBpblRocmVzaG9sZCkge1xuICAgICAgdGhpcy5waW5uZWQgPSB0cnVlO1xuICAgICAgdGhpcy5qdW1waW5nID0gZmFsc2U7XG4gICAgfSBlbHNlIGlmIChtb3ZlZFVwKSB7XG4gICAgICB0aGlzLnBpbm5lZCA9IGZhbHNlO1xuICAgICAgdGhpcy5qdW1waW5nID0gZmFsc2U7XG4gICAgfVxuICAgIHRoaXMudXBkYXRlSnVtcCgpO1xuICB9XG5cbiAgLyoqIENhbGwgZnJvbSB0aGUgcGFuZSdzIHNjcm9sbGVuZCBldmVudCBsaXN0ZW5lci4gKi9cbiAgb25TY3JvbGxFbmQoKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmlzVmlzaWJsZSgpIHx8ICF0aGlzLmp1bXBpbmcpIHJldHVybjtcbiAgICB0aGlzLmp1bXBpbmcgPSBmYWxzZTtcbiAgICBpZiAodGhpcy5kaXN0YW5jZSgpID4gdGhpcy5waW5UaHJlc2hvbGQpIHRoaXMucGlubmVkID0gZmFsc2U7XG4gICAgdGhpcy51cGRhdGVKdW1wKCk7XG4gIH1cblxuICAvKiogQ2FsbCBvbiB1c2VyIHdoZWVsLXVwIG9yIHRvdWNoc3RhcnQgc28gYW4gYWN0aXZlIHNtb290aCBqdW1wIHlpZWxkcyB0byB0aGUgdXNlci4gKi9cbiAgY2FuY2VsSnVtcCgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuanVtcGluZykgcmV0dXJuO1xuICAgIHRoaXMuanVtcGluZyA9IGZhbHNlO1xuICAgIGlmICh0aGlzLmlzVmlzaWJsZSgpKSB7XG4gICAgICBjb25zdCB0b3AgPSB0aGlzLnBhbmUuc2Nyb2xsVG9wO1xuICAgICAgaWYgKHRoaXMucGFuZS5zY3JvbGxUbykgdGhpcy5wYW5lLnNjcm9sbFRvKHsgdG9wLCBiZWhhdmlvcjogXCJpbnN0YW50XCIgfSk7XG4gICAgICBlbHNlIHRoaXMucGFuZS5zY3JvbGxUb3AgPSB0b3A7XG4gICAgICB0aGlzLmxhc3RTY3JvbGxUb3AgPSB0aGlzLnBhbmUuc2Nyb2xsVG9wO1xuICAgICAgaWYgKHRoaXMuZGlzdGFuY2UoKSA+IHRoaXMucGluVGhyZXNob2xkKSB0aGlzLnBpbm5lZCA9IGZhbHNlO1xuICAgIH1cbiAgICB0aGlzLnVwZGF0ZUp1bXAoKTtcbiAgfVxuXG4gIC8qKiBSZS1waW4gYW5kIHNjcm9sbCBzbW9vdGhseSB0byB0aGUgYm90dG9tICh1c2VkIGJ5IHRoZSBqdW1wLXRvLWxhdGVzdCBidXR0b24pLiAqL1xuICBqdW1wVG9Cb3R0b20oKTogdm9pZCB7XG4gICAgdGhpcy5waW5uZWQgPSB0cnVlO1xuICAgIGlmICghdGhpcy5pc1Zpc2libGUoKSkge1xuICAgICAgdGhpcy51cGRhdGVKdW1wKCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmICh0aGlzLmRpc3RhbmNlKCkgPD0gdGhpcy5waW5UaHJlc2hvbGQgfHwgIXRoaXMucGFuZS5zY3JvbGxUbykge1xuICAgICAgdGhpcy5qdW1waW5nID0gZmFsc2U7XG4gICAgICB0aGlzLnNuYXBUb0JvdHRvbSgpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmp1bXBpbmcgPSB0cnVlO1xuICAgICAgdGhpcy5sYXN0U2Nyb2xsVG9wID0gdGhpcy5wYW5lLnNjcm9sbFRvcDtcbiAgICAgIHRoaXMucGFuZS5zY3JvbGxUbyh7IHRvcDogdGhpcy5wYW5lLnNjcm9sbEhlaWdodCwgYmVoYXZpb3I6IFwic21vb3RoXCIgfSk7XG4gICAgfVxuICAgIHRoaXMudXBkYXRlSnVtcCgpO1xuICB9XG5cbiAgLyoqIFJlY29tcHV0ZSBwaW5uZWQgc3RhdGUgZnJvbSB0aGUgY3VycmVudCBwb3NpdGlvbiBhZnRlciBhIHVzZXItZHJpdmVuIGxheW91dCBjaGFuZ2UgKGUuZy4gZXhwYW5kaW5nIGEgcmVzdWx0KS4gKi9cbiAgc3luY0Zyb21Qb3NpdGlvbigpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuaXNWaXNpYmxlKCkpIHJldHVybjtcbiAgICB0aGlzLmp1bXBpbmcgPSBmYWxzZTtcbiAgICB0aGlzLmxhc3RTY3JvbGxUb3AgPSB0aGlzLnBhbmUuc2Nyb2xsVG9wO1xuICAgIHRoaXMucGlubmVkID0gdGhpcy5kaXN0YW5jZSgpIDw9IHRoaXMucGluVGhyZXNob2xkO1xuICAgIHRoaXMudXBkYXRlSnVtcCgpO1xuICB9XG5cbiAgLyoqIFBhdXNlIGF1dG8tc2Nyb2xsIGV4cGxpY2l0bHkgKGUuZy4gd2hlbiByZXZlYWxpbmcgYW4gb2xkZXIgcmVzdWx0IGNhcmQpLiAqL1xuICB1bnBpbigpOiB2b2lkIHtcbiAgICB0aGlzLnBpbm5lZCA9IGZhbHNlO1xuICAgIHRoaXMuanVtcGluZyA9IGZhbHNlO1xuICAgIHRoaXMudXBkYXRlSnVtcCgpO1xuICB9XG59XG4iLCAiLy8gUHVyZSBVSSBoZWxwZXJzIGZvciB0aGUgVm9pY2Ugd2ViIHN1cmZhY2UgKGRlbnNpdHksIGFnZW50LXBhbmUgZmlsdGVyaW5nLCBjb21wYWN0IHByZXZpZXdzKS5cblxuZXhwb3J0IHR5cGUgU2lkZUZpbHRlciA9IFwiYWxsXCIgfCBcImFjdGl2ZVwiIHwgXCJyZXN1bHRzXCI7XG5leHBvcnQgdHlwZSBEZW5zaXR5ID0gXCJjb21wYWN0XCIgfCBcImNvbWZvcnRhYmxlXCI7XG5cbmV4cG9ydCBpbnRlcmZhY2UgU2lkZUNvdW50cyB7XG4gIGFjdGl2ZTogbnVtYmVyO1xuICByZXN1bHRzOiBudW1iZXI7XG4gIGVhcmxpZXI6IG51bWJlcjtcbiAgZG9uZTogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFNpZGVWaXNpYmlsaXR5IHtcbiAgc2hvd1Rhc2tzU2VjdGlvbjogYm9vbGVhbjtcbiAgc2hvd0VtcHR5VGFza3M6IGJvb2xlYW47XG4gIHNob3dSZXN1bHRzU2VjdGlvbjogYm9vbGVhbjtcbiAgc2hvd0VtcHR5UmVzdWx0czogYm9vbGVhbjtcbiAgc2hvd0VhcmxpZXJTZWN0aW9uOiBib29sZWFuO1xuICBzaG93RG9uZVNlY3Rpb246IGJvb2xlYW47XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBub3JtYWxpemVEZW5zaXR5KHZhbHVlOiBzdHJpbmcgfCBudWxsIHwgdW5kZWZpbmVkKTogRGVuc2l0eSB7XG4gIHJldHVybiB2YWx1ZSA9PT0gXCJjb21mb3J0YWJsZVwiID8gXCJjb21mb3J0YWJsZVwiIDogXCJjb21wYWN0XCI7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBub3JtYWxpemVTaWRlRmlsdGVyKHZhbHVlOiBzdHJpbmcgfCBudWxsIHwgdW5kZWZpbmVkKTogU2lkZUZpbHRlciB7XG4gIGlmICh2YWx1ZSA9PT0gXCJhY3RpdmVcIiB8fCB2YWx1ZSA9PT0gXCJyZXN1bHRzXCIpIHJldHVybiB2YWx1ZTtcbiAgcmV0dXJuIFwiYWxsXCI7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZVByZWZpeCh0ZXh0OiBzdHJpbmcpOiB7IG1vZGU6IFwiaGVybWVzXCIgfCBcInQzXCIgfCBudWxsOyByZXN0OiBzdHJpbmcgfSB7XG4gIGNvbnN0IG0gPSB0ZXh0Lm1hdGNoKC9eXFwvKHQzfGNvZGV8aHxoZXJtZXMpXFxzKyguKikkL2lzKTtcbiAgaWYgKCFtKSByZXR1cm4geyBtb2RlOiBudWxsLCByZXN0OiB0ZXh0IH07XG4gIHJldHVybiB7IG1vZGU6IC9eKHQzfGNvZGUpJC9pLnRlc3QobVsxXSkgPyBcInQzXCIgOiBcImhlcm1lc1wiLCByZXN0OiBtWzJdLnRyaW0oKSB9O1xufVxuXG4vKiogQSByZXN1bHQgY2FyZCBtYXkgb25seSBzdGVlciBhIHRhc2sgdGhhdCBiZWxvbmdzIHRvIHRoZSBzYW1lIGFjdGl2ZSBzZXNzaW9uICh0YXNrIElEcyByZXN0YXJ0IHBlciBjYWxsKS4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjYW5Gb2xsb3dVcFJlc3VsdChyZXN1bHRTZXNzaW9uOiBudW1iZXIsIGFjdGl2ZVNlc3Npb246IG51bWJlciwgaGFzVGFzazogYm9vbGVhbik6IGJvb2xlYW4ge1xuICByZXR1cm4gYWN0aXZlU2Vzc2lvbiA+IDAgJiYgcmVzdWx0U2Vzc2lvbiA9PT0gYWN0aXZlU2Vzc2lvbiAmJiBoYXNUYXNrO1xufVxuXG4vKiogVW5yZWFkIG1vYmlsZSByZXN1bHQgYWxlcnRzIG9ubHkgY2xlYXIgb25jZSB0aGUgUmVzdWx0cyBzZWN0aW9uIGlzIGFjdHVhbGx5IHZpc2libGUgdG8gdGhlIHVzZXIuICovXG5leHBvcnQgZnVuY3Rpb24gc2hvdWxkQ2xlYXJVbnJlYWRSZXN1bHRzKGlzTW9iaWxlOiBib29sZWFuLCBkcmF3ZXJPcGVuOiBib29sZWFuLCBmaWx0ZXI6IFNpZGVGaWx0ZXIpOiBib29sZWFuIHtcbiAgcmV0dXJuICFpc01vYmlsZSB8fCAoZHJhd2VyT3BlbiAmJiBmaWx0ZXIgIT09IFwiYWN0aXZlXCIpO1xufVxuXG4vKiogUGljayB0aGUgZmlsdGVyIHRvIHNob3cgd2hlbiB0YXBwaW5nIHRoZSBtb2JpbGUgbGl2ZS1zdGF0dXMgYmFubmVyIHNvIHRoZSBhZHZlcnRpc2VkIGl0ZW0gaXMgdmlzaWJsZS4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZXNvbHZlTW9iaWxlQmFubmVyRmlsdGVyKGN1cnJlbnQ6IFNpZGVGaWx0ZXIsIGFjdGl2ZVRvdGFsOiBudW1iZXIsIHVucmVhZFJlc3VsdHM6IG51bWJlcik6IFNpZGVGaWx0ZXIge1xuICBpZiAoYWN0aXZlVG90YWwgPiAwKSByZXR1cm4gY3VycmVudCA9PT0gXCJyZXN1bHRzXCIgPyBcImFsbFwiIDogY3VycmVudDtcbiAgaWYgKHVucmVhZFJlc3VsdHMgPiAwKSByZXR1cm4gXCJyZXN1bHRzXCI7XG4gIHJldHVybiBjdXJyZW50O1xufVxuXG4vKiogRmxhdHRlbiBhIE1hcmtkb3duIGFnZW50IHJlcGx5IGludG8gYSBzaW5nbGUtbGluZSBwbGFpbi10ZXh0IHByZXZpZXcgZm9yIGlubGluZSBoYW5kb2ZmIGNoaXBzLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHBsYWluUHJldmlldyh0ZXh0OiBzdHJpbmcsIG1heExlbiA9IDE1MCk6IHN0cmluZyB7XG4gIGNvbnN0IGNsZWFuZWQgPSB0ZXh0XG4gICAgLnJlcGxhY2UoL2BgYFteXFxuXSpcXG4/KFtcXHNcXFNdKj8pYGBgL2csIChfLCBjb2RlOiBzdHJpbmcpID0+IGAgJHtjb2RlLnRyaW0oKX0gYClcbiAgICAucmVwbGFjZSgvXFxbKFteXFxdXFxuXSspXFxdXFwoKGh0dHBzPzpcXC9cXC9bXlxccyldKylcXCkvZywgXCIkMVwiKVxuICAgIC5yZXBsYWNlKC9eI3sxLDZ9XFxzKy9nbSwgXCJcIilcbiAgICAucmVwbGFjZSgvXlxccyooPzpbLSpcdTIwMjJdfFxcZCtbLildKVxccysvZ20sIFwiXCIpXG4gICAgLnJlcGxhY2UoL2AoW15gXFxuXSspYC9nLCBcIiQxXCIpXG4gICAgLnJlcGxhY2UoL1xcKlxcKihbXipcXG5dKylcXCpcXCovZywgXCIkMVwiKVxuICAgIC5yZXBsYWNlKC9fXyhbXl9cXG5dKylfXy9nLCBcIiQxXCIpXG4gICAgLnJlcGxhY2UoL1xccysvZywgXCIgXCIpXG4gICAgLnRyaW0oKTtcbiAgaWYgKGNsZWFuZWQubGVuZ3RoIDw9IG1heExlbikgcmV0dXJuIGNsZWFuZWQ7XG4gIGNvbnN0IGN1dCA9IGNsZWFuZWQuc2xpY2UoMCwgbWF4TGVuKTtcbiAgY29uc3Qgc3BhY2UgPSBjdXQubGFzdEluZGV4T2YoXCIgXCIpO1xuICBjb25zdCBiYXNlID0gc3BhY2UgPiBNYXRoLmZsb29yKG1heExlbiAqIDAuNikgPyBjdXQuc2xpY2UoMCwgc3BhY2UpIDogY3V0O1xuICByZXR1cm4gYCR7YmFzZS5yZXBsYWNlKC9bLiw7Olxccy1dKyQvLCBcIlwiKX1cdTIwMjZgO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZm9ybWF0U2hvcnRUaW1lKGRhdGU6IERhdGUpOiBzdHJpbmcge1xuICBjb25zdCBwYWQgPSAobjogbnVtYmVyKSA9PiBTdHJpbmcobikucGFkU3RhcnQoMiwgXCIwXCIpO1xuICByZXR1cm4gYCR7cGFkKGRhdGUuZ2V0SG91cnMoKSl9OiR7cGFkKGRhdGUuZ2V0TWludXRlcygpKX1gO1xufVxuXG4vKiogRGVjaWRlIHdoaWNoIHNlY3Rpb25zIG9mIHRoZSByaWdodC1oYW5kIEFnZW50IFdvcmtzcGFjZSBhcmUgdmlzaWJsZSBmb3IgYSBnaXZlbiBmaWx0ZXIgYW5kIGNvdW50cy4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZXNvbHZlU2lkZVNlY3Rpb25zKGZpbHRlcjogU2lkZUZpbHRlciwgY291bnRzOiBTaWRlQ291bnRzKTogU2lkZVZpc2liaWxpdHkge1xuICBpZiAoZmlsdGVyID09PSBcInJlc3VsdHNcIikge1xuICAgIHJldHVybiB7XG4gICAgICBzaG93VGFza3NTZWN0aW9uOiBmYWxzZSxcbiAgICAgIHNob3dFbXB0eVRhc2tzOiBmYWxzZSxcbiAgICAgIHNob3dSZXN1bHRzU2VjdGlvbjogdHJ1ZSxcbiAgICAgIHNob3dFbXB0eVJlc3VsdHM6IGNvdW50cy5yZXN1bHRzID09PSAwLFxuICAgICAgc2hvd0VhcmxpZXJTZWN0aW9uOiBmYWxzZSxcbiAgICAgIHNob3dEb25lU2VjdGlvbjogZmFsc2UsXG4gICAgfTtcbiAgfVxuICBpZiAoZmlsdGVyID09PSBcImFjdGl2ZVwiKSB7XG4gICAgcmV0dXJuIHtcbiAgICAgIHNob3dUYXNrc1NlY3Rpb246IHRydWUsXG4gICAgICBzaG93RW1wdHlUYXNrczogY291bnRzLmFjdGl2ZSA9PT0gMCAmJiBjb3VudHMuZWFybGllciA9PT0gMCxcbiAgICAgIHNob3dSZXN1bHRzU2VjdGlvbjogZmFsc2UsXG4gICAgICBzaG93RW1wdHlSZXN1bHRzOiBmYWxzZSxcbiAgICAgIHNob3dFYXJsaWVyU2VjdGlvbjogY291bnRzLmVhcmxpZXIgPiAwLFxuICAgICAgc2hvd0RvbmVTZWN0aW9uOiBjb3VudHMuZG9uZSA+IDAsXG4gICAgfTtcbiAgfVxuICAvLyBcImFsbFwiOiBoaWRlIHRoZSBlbXB0eSBhY3RpdmUtdGFza3MgcGxhY2Vob2xkZXIgYXMgc29vbiBhcyByZXN1bHRzIG9yIGVhcmxpZXIgYWdlbnRzIGV4aXN0XG4gIC8vIHNvIGZpbmlzaGVkIHJlc3BvbnNlcyB0YWtlIHRoZSB0b3Agb2YgdGhlIHBhbmUgd2l0aG91dCB3YXN0ZWQgc3BhY2UuXG4gIGNvbnN0IGhhc0FueXRoaW5nQWJvdmVEb25lID0gY291bnRzLmFjdGl2ZSA+IDAgfHwgY291bnRzLnJlc3VsdHMgPiAwIHx8IGNvdW50cy5lYXJsaWVyID4gMDtcbiAgcmV0dXJuIHtcbiAgICBzaG93VGFza3NTZWN0aW9uOiBjb3VudHMuYWN0aXZlID4gMCB8fCAhaGFzQW55dGhpbmdBYm92ZURvbmUsXG4gICAgc2hvd0VtcHR5VGFza3M6ICFoYXNBbnl0aGluZ0Fib3ZlRG9uZSxcbiAgICBzaG93UmVzdWx0c1NlY3Rpb246IGNvdW50cy5yZXN1bHRzID4gMCxcbiAgICBzaG93RW1wdHlSZXN1bHRzOiBmYWxzZSxcbiAgICBzaG93RWFybGllclNlY3Rpb246IGNvdW50cy5lYXJsaWVyID4gMCxcbiAgICBzaG93RG9uZVNlY3Rpb246IGNvdW50cy5kb25lID4gMCxcbiAgfTtcbn1cbiIsICIvLyBNYWluLXRocmVhZCBjb250cm9sbGVyIGZvciB0aGUgd2FrZSB3b3JkIFdlYiBXb3JrZXIgYW5kIFNjcmVlbiBXYWtlIExvY2sgaGVscGVyLlxuLy8gVGFncyBldmVyeSBsb2FkIGFuZCByZXNldCB3aXRoIGEgbW9ub3RvbmljIGdlbmVyYXRpb24gKGBnZW5gKSBzbyBzdGFsZSBkZXRlY3Rpb25zIG9yIHJlYWR5IGV2ZW50c1xuLy8gYWZ0ZXIgYSBtb2RlbCBzd2l0Y2ggb3IgcmVzZXQgYXJlIGlnbm9yZWQsIGFuZCBrZWVwcyBhIHNob3J0IHJpbmcgYnVmZmVyIG9mIHJlY2VudCBmZWQgY2h1bmtzXG4vLyBpbmRleGVkIGJ5IGBzZXFgICh3aXRoIHBlci1mcmFtZSBgc3VwcHJlc3NlZGAgZmxhZ3MpIHNvIGF1ZGlvIGNhcHR1cmVkIHdoaWxlIHRoZSB3b3JrZXIgd2FzXG4vLyBzY29yaW5nIGlzIHByZXNlcnZlZCBpbiBgaGl0LnRyYWlsaW5nYCB3aXRob3V0IGR1cGxpY2F0aW5nIHVuc3VwcHJlc3NlZCBmcmFtZXMuXG5cbmV4cG9ydCBpbnRlcmZhY2UgV2FrZVRlbGVtZXRyeSB7XG4gIHNjb3JlOiBudW1iZXI7XG4gIHBlYWs6IG51bWJlcjtcbiAgZ2F0ZU9wZW46IGJvb2xlYW47XG4gIGZyYW1lczogbnVtYmVyO1xuICBzY29yZWQ6IG51bWJlcjtcbiAgaW5mZXJNczogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFdha2VUcmFpbGluZ0NodW5rIHtcbiAgLyoqIFNlcXVlbmNlIG51bWJlciBmcm9tIGBmZWVkKClgLCBtYXRjaGluZyB0aGUgZmVkIGNodW5rLiAqL1xuICBzZXE6IG51bWJlcjtcbiAgYnl0ZXM6IFVpbnQ4QXJyYXk7XG4gIC8qKiBUcnVlIHdoZW4gdGhlIGNvcmUgc3VwcHJlc3NlZCAoc2lsZW5jZWQpIHRoaXMgZnJhbWUgZHVyaW5nIGF1ZGlibGUgcGxheWJhY2sgKGB3aGlsZVNwZWFraW5nICE9PSBcInNlbmRcImApLiAqL1xuICBzdXBwcmVzc2VkOiBib29sZWFuO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFdha2VEZXRlY3Rpb25FdmVudCB7XG4gIHNjb3JlOiBudW1iZXI7XG4gIGF0RnJhbWU6IG51bWJlcjtcbiAgLyoqIEF1ZGlvIGNodW5rcyBzcG9rZW4gYWZ0ZXIgdGhlIHdha2Ugd29yZDogdGhlIHRyaWdnZXJpbmcgY2h1bmsncyB0YWlsIHBsdXMgYW55IGNodW5rcyBhbHJlYWR5IHNlbnQgYWZ0ZXIgaXQuICovXG4gIHRyYWlsaW5nOiBXYWtlVHJhaWxpbmdDaHVua1tdO1xuICBpbmZlck1zOiBudW1iZXI7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgV2FrZUNsaWVudENhbGxiYWNrcyB7XG4gIG9uUmVhZHk/OiAobW9kZWxJZDogc3RyaW5nLCB3YXJtdXBNczogbnVtYmVyKSA9PiB2b2lkO1xuICBvbkRldGVjdGVkOiAoaGl0OiBXYWtlRGV0ZWN0aW9uRXZlbnQpID0+IHZvaWQ7XG4gIG9uVGVsZW1ldHJ5PzogKHQ6IFdha2VUZWxlbWV0cnkpID0+IHZvaWQ7XG4gIC8qKiBDYWxsZWQgb25jZSBhbGwgaW4tZmxpZ2h0IHN1cHByZXNzZWQgZnJhbWVzIGhhdmUgYmVlbiBzY29yZWQgd2l0aG91dCBmaXJpbmcgYSBkZXRlY3Rpb24uICovXG4gIG9uU3VwcHJlc3NlZFNldHRsZWQ/OiAoKSA9PiB2b2lkO1xuICBvbkVycm9yPzogKG1lc3NhZ2U6IHN0cmluZykgPT4gdm9pZDtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBXb3JrZXJMaWtlIHtcbiAgb25tZXNzYWdlOiAoKGU6IE1lc3NhZ2VFdmVudDxSZWNvcmQ8c3RyaW5nLCBhbnk+PikgPT4gdm9pZCkgfCBudWxsO1xuICBvbmVycm9yOiAoKGU6IEVycm9yRXZlbnQpID0+IHZvaWQpIHwgbnVsbDtcbiAgcG9zdE1lc3NhZ2UobWVzc2FnZTogdW5rbm93biwgdHJhbnNmZXI/OiBUcmFuc2ZlcmFibGVbXSk6IHZvaWQ7XG4gIHRlcm1pbmF0ZSgpOiB2b2lkO1xufVxuXG4vKiogTWF4IGJ1ZmZlcmVkIHBvc3QtZmVlZCBhdWRpbyAofjEuNSBzIGF0IDIwIG1zIGNodW5rcykgdG8gY292ZXIgd29ya2VyIHNjb3JpbmcgbGF0ZW5jeS4gKi9cbmNvbnN0IFJFQ0VOVF9NQVhfQllURVMgPSBNYXRoLnJvdW5kKDEuNSAqIDMyXzAwMCk7XG5cbmV4cG9ydCBjbGFzcyBXYWtlQ2xpZW50IHtcbiAgcHJpdmF0ZSB3b3JrZXI6IFdvcmtlckxpa2UgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSBjYWxsYmFja3M6IFdha2VDbGllbnRDYWxsYmFja3M7XG4gIHByaXZhdGUgcmVhZG9ubHkgY3JlYXRlV29ya2VyOiAoKSA9PiBXb3JrZXJMaWtlO1xuICBwcml2YXRlIGxvYWRlZE1vZGVsSWQ6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGxvYWRpbmdNb2RlbElkOiBzdHJpbmcgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBjdXJyZW50VGhyZXNob2xkID0gMC43O1xuICBwcml2YXRlIGdlbiA9IDA7XG4gIHByaXZhdGUgc2VxID0gMDtcbiAgcHJpdmF0ZSBsYXN0U3VwcHJlc3NlZFNlcSA9IDA7XG4gIHByaXZhdGUgbGFzdEFja2VkU2VxID0gMDtcbiAgcHJpdmF0ZSByZWNlbnQ6IHsgc2VxOiBudW1iZXI7IGJ5dGVzOiBVaW50OEFycmF5OyBzdXBwcmVzc2VkOiBib29sZWFuIH1bXSA9IFtdO1xuICBwcml2YXRlIHJlY2VudEJ5dGVzID0gMDtcbiAgcmVhZHkgPSBmYWxzZTtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBjYWxsYmFja3M6IFdha2VDbGllbnRDYWxsYmFja3MsXG4gICAgY3JlYXRlV29ya2VyOiAoKSA9PiBXb3JrZXJMaWtlID0gKCkgPT4gbmV3IFdvcmtlcihcIi93YWtlLndvcmtlci5qc1wiLCB7IHR5cGU6IFwibW9kdWxlXCIgfSksXG4gICkge1xuICAgIHRoaXMuY2FsbGJhY2tzID0gY2FsbGJhY2tzO1xuICAgIHRoaXMuY3JlYXRlV29ya2VyID0gY3JlYXRlV29ya2VyO1xuICB9XG5cbiAgLyoqIExhdGVzdCBtb25vdG9uaWMgc2VxdWVuY2UgbnVtYmVyIGFzc2lnbmVkIGJ5IGBmZWVkKClgLiAqL1xuICBnZXQgbGFzdFNlcSgpOiBudW1iZXIge1xuICAgIHJldHVybiB0aGlzLnNlcTtcbiAgfVxuXG4gIC8qKiBIaWdoZXN0IHNlcXVlbmNlIG51bWJlciBvZiBhbiBpbi1mbGlnaHQgc3VwcHJlc3NlZCBmcmFtZSwgb3IgMCBpZiBub25lIGFyZSBzY29yaW5nLiAqL1xuICBnZXQgaW5GbGlnaHRTdXBwcmVzc2VkU2VxKCk6IG51bWJlciB7XG4gICAgcmV0dXJuIHRoaXMubGFzdFN1cHByZXNzZWRTZXEgPiB0aGlzLmxhc3RBY2tlZFNlcSA/IHRoaXMubGFzdFN1cHByZXNzZWRTZXEgOiAwO1xuICB9XG5cbiAgLyoqIFRydWUgd2hpbGUgYXQgbGVhc3Qgb25lIHN1cHByZXNzZWQgZnJhbWUgaXMgc3RpbGwgcXVldWVkIG9yIHNjb3JpbmcgaW4gdGhlIHdvcmtlci4gKi9cbiAgZ2V0IHN1cHByZXNzZWRJbkZsaWdodCgpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5pbkZsaWdodFN1cHByZXNzZWRTZXEgPiAwO1xuICB9XG5cbiAgcHJpdmF0ZSBjbGVhclJlY2VudCgpOiB2b2lkIHtcbiAgICB0aGlzLnJlY2VudCA9IFtdO1xuICAgIHRoaXMucmVjZW50Qnl0ZXMgPSAwO1xuICB9XG5cbiAgcHJpdmF0ZSBjbGVhclN1cHByZXNzZWRUcmFja2luZygpOiB2b2lkIHtcbiAgICBjb25zdCBoYWRJbkZsaWdodCA9IHRoaXMuc3VwcHJlc3NlZEluRmxpZ2h0O1xuICAgIHRoaXMubGFzdFN1cHByZXNzZWRTZXEgPSAwO1xuICAgIHRoaXMubGFzdEFja2VkU2VxID0gMDtcbiAgICBpZiAoaGFkSW5GbGlnaHQpIHRoaXMuY2FsbGJhY2tzLm9uU3VwcHJlc3NlZFNldHRsZWQ/LigpO1xuICB9XG5cbiAgcHJpdmF0ZSBlbnN1cmVXb3JrZXIoKTogV29ya2VyTGlrZSB7XG4gICAgaWYgKHRoaXMud29ya2VyKSByZXR1cm4gdGhpcy53b3JrZXI7XG4gICAgY29uc3Qgd29ya2VyID0gdGhpcy5jcmVhdGVXb3JrZXIoKTtcbiAgICB3b3JrZXIub25tZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudDxSZWNvcmQ8c3RyaW5nLCBhbnk+PikgPT4ge1xuICAgICAgY29uc3QgbSA9IGUuZGF0YTtcbiAgICAgIGlmICh0eXBlb2YgbS5nZW4gPT09IFwibnVtYmVyXCIgJiYgbS5nZW4gIT09IHRoaXMuZ2VuKSByZXR1cm47XG4gICAgICBpZiAobS50eXBlID09PSBcInJlYWR5XCIpIHtcbiAgICAgICAgdGhpcy5sb2FkaW5nTW9kZWxJZCA9IG51bGw7XG4gICAgICAgIHRoaXMubG9hZGVkTW9kZWxJZCA9IG0ubW9kZWxJZDtcbiAgICAgICAgdGhpcy5yZWFkeSA9IHRydWU7XG4gICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uUmVhZHk/LihtLm1vZGVsSWQsIG0ud2FybXVwTXMpO1xuICAgICAgfSBlbHNlIGlmIChtLnR5cGUgPT09IFwiYWNrXCIpIHtcbiAgICAgICAgY29uc3Qgd2FzSW5GbGlnaHQgPSB0aGlzLnN1cHByZXNzZWRJbkZsaWdodDtcbiAgICAgICAgaWYgKHR5cGVvZiBtLnNlcSA9PT0gXCJudW1iZXJcIiAmJiBtLnNlcSA+IHRoaXMubGFzdEFja2VkU2VxKSB0aGlzLmxhc3RBY2tlZFNlcSA9IG0uc2VxO1xuICAgICAgICBpZiAod2FzSW5GbGlnaHQgJiYgIXRoaXMuc3VwcHJlc3NlZEluRmxpZ2h0KSB0aGlzLmNhbGxiYWNrcy5vblN1cHByZXNzZWRTZXR0bGVkPy4oKTtcbiAgICAgIH0gZWxzZSBpZiAobS50eXBlID09PSBcImRldGVjdGVkXCIpIHtcbiAgICAgICAgY29uc3QgdHJhaWxpbmc6IFdha2VUcmFpbGluZ0NodW5rW10gPSBbXTtcbiAgICAgICAgY29uc3QgcmVzdCA9IG5ldyBVaW50OEFycmF5KG0ucmVzdEJ5dGVzIGFzIEFycmF5QnVmZmVyKTtcbiAgICAgICAgY29uc3QgaGl0U2VxID0gdHlwZW9mIG0uc2VxID09PSBcIm51bWJlclwiID8gbS5zZXEgOiBOdW1iZXIuTUFYX1NBRkVfSU5URUdFUjtcbiAgICAgICAgY29uc3QgaGl0SXRlbSA9IHRoaXMucmVjZW50LmZpbmQoKGl0ZW0pID0+IGl0ZW0uc2VxID09PSBoaXRTZXEpO1xuICAgICAgICBpZiAocmVzdC5ieXRlTGVuZ3RoID4gMCkge1xuICAgICAgICAgIHRyYWlsaW5nLnB1c2goeyBzZXE6IGhpdFNlcSwgYnl0ZXM6IHJlc3QsIHN1cHByZXNzZWQ6IGhpdEl0ZW0/LnN1cHByZXNzZWQgPz8gZmFsc2UgfSk7XG4gICAgICAgIH1cbiAgICAgICAgZm9yIChjb25zdCBpdGVtIG9mIHRoaXMucmVjZW50KSB7XG4gICAgICAgICAgaWYgKGl0ZW0uc2VxID4gaGl0U2VxKSB0cmFpbGluZy5wdXNoKHsgc2VxOiBpdGVtLnNlcSwgYnl0ZXM6IGl0ZW0uYnl0ZXMsIHN1cHByZXNzZWQ6IGl0ZW0uc3VwcHJlc3NlZCB9KTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLmNsZWFyUmVjZW50KCk7XG4gICAgICAgIHRoaXMubGFzdFN1cHByZXNzZWRTZXEgPSAwO1xuICAgICAgICB0aGlzLmxhc3RBY2tlZFNlcSA9IDA7XG4gICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uRGV0ZWN0ZWQoe1xuICAgICAgICAgIHNjb3JlOiBtLnNjb3JlLFxuICAgICAgICAgIGF0RnJhbWU6IG0uYXRGcmFtZSxcbiAgICAgICAgICB0cmFpbGluZyxcbiAgICAgICAgICBpbmZlck1zOiBtLmluZmVyTXMsXG4gICAgICAgIH0pO1xuICAgICAgfSBlbHNlIGlmIChtLnR5cGUgPT09IFwidGVsZW1ldHJ5XCIpIHtcbiAgICAgICAgdGhpcy5jYWxsYmFja3Mub25UZWxlbWV0cnk/Lih7XG4gICAgICAgICAgc2NvcmU6IG0uc2NvcmUsXG4gICAgICAgICAgcGVhazogbS5wZWFrLFxuICAgICAgICAgIGdhdGVPcGVuOiBtLmdhdGVPcGVuLFxuICAgICAgICAgIGZyYW1lczogbS5mcmFtZXMsXG4gICAgICAgICAgc2NvcmVkOiBtLnNjb3JlZCxcbiAgICAgICAgICBpbmZlck1zOiBtLmluZmVyTXMsXG4gICAgICAgIH0pO1xuICAgICAgfSBlbHNlIGlmIChtLnR5cGUgPT09IFwiZXJyb3JcIikge1xuICAgICAgICB0aGlzLmxvYWRpbmdNb2RlbElkID0gbnVsbDtcbiAgICAgICAgdGhpcy5yZWFkeSA9IGZhbHNlO1xuICAgICAgICB0aGlzLmNsZWFyU3VwcHJlc3NlZFRyYWNraW5nKCk7XG4gICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uRXJyb3I/LihTdHJpbmcobS5tZXNzYWdlID8/IFwid2FrZSB3b3JrZXIgZXJyb3JcIikpO1xuICAgICAgfVxuICAgIH07XG4gICAgd29ya2VyLm9uZXJyb3IgPSAoZXJyKSA9PiB7XG4gICAgICB0aGlzLmxvYWRpbmdNb2RlbElkID0gbnVsbDtcbiAgICAgIHRoaXMucmVhZHkgPSBmYWxzZTtcbiAgICAgIHRoaXMuY2xlYXJTdXBwcmVzc2VkVHJhY2tpbmcoKTtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uRXJyb3I/LihlcnIubWVzc2FnZSB8fCBcIndha2Ugd29ya2VyIGZhaWxlZFwiKTtcbiAgICB9O1xuICAgIHRoaXMud29ya2VyID0gd29ya2VyO1xuICAgIHJldHVybiB3b3JrZXI7XG4gIH1cblxuICAvKiogTG9hZHMgKG9yIHN3aXRjaGVzIHRvKSB0aGUgbmFtZWQgbW9kZWw7IGlnbm9yZXMgc3RhbGUgcmVzdWx0cyBmcm9tIGVhcmxpZXIgbG9hZHMuICovXG4gIGxvYWQobW9kZWxJZDogc3RyaW5nLCB0aHJlc2hvbGQ6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuY3VycmVudFRocmVzaG9sZCA9IHRocmVzaG9sZDtcbiAgICBjb25zdCB3b3JrZXIgPSB0aGlzLmVuc3VyZVdvcmtlcigpO1xuICAgIGlmICh0aGlzLnJlYWR5ICYmIHRoaXMubG9hZGVkTW9kZWxJZCA9PT0gbW9kZWxJZCkge1xuICAgICAgd29ya2VyLnBvc3RNZXNzYWdlKHsgdHlwZTogXCJjb25maWdcIiwgdGhyZXNob2xkIH0pO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBpZiAodGhpcy5sb2FkaW5nTW9kZWxJZCA9PT0gbW9kZWxJZCkge1xuICAgICAgd29ya2VyLnBvc3RNZXNzYWdlKHsgdHlwZTogXCJjb25maWdcIiwgdGhyZXNob2xkIH0pO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICB0aGlzLmdlbisrO1xuICAgIHRoaXMucmVhZHkgPSBmYWxzZTtcbiAgICB0aGlzLmxvYWRpbmdNb2RlbElkID0gbW9kZWxJZDtcbiAgICB0aGlzLmNsZWFyUmVjZW50KCk7XG4gICAgdGhpcy5jbGVhclN1cHByZXNzZWRUcmFja2luZygpO1xuICAgIHdvcmtlci5wb3N0TWVzc2FnZSh7XG4gICAgICB0eXBlOiBcImxvYWRcIixcbiAgICAgIGdlbjogdGhpcy5nZW4sXG4gICAgICBtb2RlbElkLFxuICAgICAgdXJsOiBgL3dha2UvbW9kZWxzLyR7ZW5jb2RlVVJJQ29tcG9uZW50KG1vZGVsSWQpfS5vbm54YCxcbiAgICAgIHRocmVzaG9sZCxcbiAgICAgIHdhc21QYXRoczogXCIvb3J0L1wiLFxuICAgIH0pO1xuICB9XG5cbiAgc2V0VGhyZXNob2xkKHRocmVzaG9sZDogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5jdXJyZW50VGhyZXNob2xkID0gdGhyZXNob2xkO1xuICAgIHRoaXMud29ya2VyPy5wb3N0TWVzc2FnZSh7IHR5cGU6IFwiY29uZmlnXCIsIHRocmVzaG9sZCB9KTtcbiAgfVxuXG4gIC8qKiBGZWVkcyBhIDE2IGtIeiBQQ00xNiBjaHVuayB0byB0aGUgd29ya2VyOyByZXR1cm5zIGl0cyBzZXF1ZW5jZSBudW1iZXIgKG9yIDAgaWYgbm90IHJlYWR5KS4gKi9cbiAgZmVlZChzYW1wbGVzOiBJbnQxNkFycmF5LCBzdXBwcmVzc2VkID0gZmFsc2UpOiBudW1iZXIge1xuICAgIGlmICghdGhpcy5yZWFkeSB8fCAhdGhpcy53b3JrZXIpIHJldHVybiAwO1xuICAgIGNvbnN0IHNlcSA9ICsrdGhpcy5zZXE7XG4gICAgaWYgKHN1cHByZXNzZWQpIHRoaXMubGFzdFN1cHByZXNzZWRTZXEgPSBzZXE7XG4gICAgY29uc3QgYnl0ZXMgPSBuZXcgVWludDhBcnJheShzYW1wbGVzLmJ5dGVMZW5ndGgpO1xuICAgIGJ5dGVzLnNldChuZXcgVWludDhBcnJheShzYW1wbGVzLmJ1ZmZlciwgc2FtcGxlcy5ieXRlT2Zmc2V0LCBzYW1wbGVzLmJ5dGVMZW5ndGgpKTtcbiAgICB0aGlzLnJlY2VudC5wdXNoKHsgc2VxLCBieXRlcywgc3VwcHJlc3NlZCB9KTtcbiAgICB0aGlzLnJlY2VudEJ5dGVzICs9IGJ5dGVzLmJ5dGVMZW5ndGg7XG4gICAgd2hpbGUgKHRoaXMucmVjZW50Qnl0ZXMgPiBSRUNFTlRfTUFYX0JZVEVTICYmIHRoaXMucmVjZW50Lmxlbmd0aCA+IDEpIHtcbiAgICAgIHRoaXMucmVjZW50Qnl0ZXMgLT0gdGhpcy5yZWNlbnQuc2hpZnQoKSEuYnl0ZXMuYnl0ZUxlbmd0aDtcbiAgICB9XG4gICAgY29uc3QgY29weSA9IG5ldyBJbnQxNkFycmF5KHNhbXBsZXMubGVuZ3RoKTtcbiAgICBjb3B5LnNldChzYW1wbGVzKTtcbiAgICB0aGlzLndvcmtlci5wb3N0TWVzc2FnZSh7IHR5cGU6IFwiZmVlZFwiLCBnZW46IHRoaXMuZ2VuLCBzZXEsIGFjazogc3VwcHJlc3NlZCwgcGNtOiBjb3B5LmJ1ZmZlciB9LCBbY29weS5idWZmZXJdKTtcbiAgICByZXR1cm4gc2VxO1xuICB9XG5cbiAgcmVzZXQoKTogdm9pZCB7XG4gICAgdGhpcy5jbGVhclJlY2VudCgpO1xuICAgIHRoaXMuY2xlYXJTdXBwcmVzc2VkVHJhY2tpbmcoKTtcbiAgICBpZiAoIXRoaXMud29ya2VyIHx8ICF0aGlzLnJlYWR5KSByZXR1cm47XG4gICAgdGhpcy5nZW4rKztcbiAgICB0aGlzLndvcmtlci5wb3N0TWVzc2FnZSh7IHR5cGU6IFwicmVzZXRcIiwgZ2VuOiB0aGlzLmdlbiB9KTtcbiAgfVxuXG4gIGRpc3Bvc2UoKTogdm9pZCB7XG4gICAgdGhpcy5nZW4rKztcbiAgICB0aGlzLnJlYWR5ID0gZmFsc2U7XG4gICAgdGhpcy5sb2FkZWRNb2RlbElkID0gbnVsbDtcbiAgICB0aGlzLmxvYWRpbmdNb2RlbElkID0gbnVsbDtcbiAgICB0aGlzLmNsZWFyUmVjZW50KCk7XG4gICAgdGhpcy5jbGVhclN1cHByZXNzZWRUcmFja2luZygpO1xuICAgIGlmICh0aGlzLndvcmtlcikge1xuICAgICAgdGhpcy53b3JrZXIucG9zdE1lc3NhZ2UoeyB0eXBlOiBcImRpc3Bvc2VcIiwgZ2VuOiB0aGlzLmdlbiB9KTtcbiAgICAgIHRoaXMud29ya2VyLnRlcm1pbmF0ZSgpO1xuICAgICAgdGhpcy53b3JrZXIgPSBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGdldCBtb2RlbElkKCk6IHN0cmluZyB8IG51bGwge1xuICAgIHJldHVybiB0aGlzLmxvYWRlZE1vZGVsSWQgPz8gdGhpcy5sb2FkaW5nTW9kZWxJZDtcbiAgfVxuXG4gIGdldCB0aHJlc2hvbGQoKTogbnVtYmVyIHtcbiAgICByZXR1cm4gdGhpcy5jdXJyZW50VGhyZXNob2xkO1xuICB9XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgV2FrZUxvY2tTZW50aW5lbExpa2Uge1xuICByZWFkb25seSByZWxlYXNlZD86IGJvb2xlYW47XG4gIHJlbGVhc2UoKTogUHJvbWlzZTx2b2lkPjtcbiAgYWRkRXZlbnRMaXN0ZW5lcj8odHlwZTogc3RyaW5nLCBsaXN0ZW5lcjogKCkgPT4gdm9pZCk6IHZvaWQ7XG59XG5cbi8qKlxuICogV3JhcHMgdGhlIFNjcmVlbiBXYWtlIExvY2sgQVBJIHNvIGJyb3dzZXItaW5pdGlhdGVkIHJlbGVhc2VzIChzdWNoIGFzIGhpZGluZyBhIHRhYikgY2xlYXIgdGhlXG4gKiBzdG9yZWQgc2VudGluZWwgYW5kIGFsbG93IHJlYWNxdWlyaW5nIG9uIHZpc2liaWxpdHkgcmVzdG9yZSwgd2hpbGUgY2FuY2VsbGluZyBpbi1mbGlnaHQgcmVxdWVzdHMuXG4gKi9cbmV4cG9ydCBjbGFzcyBTY3JlZW5XYWtlTG9jayB7XG4gIHByaXZhdGUgc2VudGluZWw6IFdha2VMb2NrU2VudGluZWxMaWtlIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgZ2VuID0gMDtcbiAgcHJpdmF0ZSByZWFkb25seSByZXF1ZXN0TG9jazogKCkgPT4gUHJvbWlzZTxXYWtlTG9ja1NlbnRpbmVsTGlrZSB8IHVuZGVmaW5lZD47XG5cbiAgY29uc3RydWN0b3IoXG4gICAgcmVxdWVzdExvY2s6ICgpID0+IFByb21pc2U8V2FrZUxvY2tTZW50aW5lbExpa2UgfCB1bmRlZmluZWQ+ID0gKCkgPT5cbiAgICAgIChuYXZpZ2F0b3IgYXMgYW55KS53YWtlTG9jaz8ucmVxdWVzdChcInNjcmVlblwiKSA/PyBQcm9taXNlLnJlc29sdmUodW5kZWZpbmVkKSxcbiAgKSB7XG4gICAgdGhpcy5yZXF1ZXN0TG9jayA9IHJlcXVlc3RMb2NrO1xuICB9XG5cbiAgZ2V0IGhlbGQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuc2VudGluZWwgIT0gbnVsbCAmJiAhdGhpcy5zZW50aW5lbC5yZWxlYXNlZDtcbiAgfVxuXG4gIGFzeW5jIGFjcXVpcmUoc3RpbGxXYW50ZWQ6ICgpID0+IGJvb2xlYW4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAodGhpcy5oZWxkIHx8ICFzdGlsbFdhbnRlZCgpKSByZXR1cm47XG4gICAgY29uc3QgZ2VuID0gKyt0aGlzLmdlbjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgbG9jayA9IGF3YWl0IHRoaXMucmVxdWVzdExvY2soKTtcbiAgICAgIGlmICghbG9jaykgcmV0dXJuO1xuICAgICAgaWYgKGdlbiAhPT0gdGhpcy5nZW4gfHwgIXN0aWxsV2FudGVkKCkpIHtcbiAgICAgICAgdm9pZCBsb2NrLnJlbGVhc2UoKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIHRoaXMuc2VudGluZWwgPSBsb2NrO1xuICAgICAgbG9jay5hZGRFdmVudExpc3RlbmVyPy4oXCJyZWxlYXNlXCIsICgpID0+IHtcbiAgICAgICAgaWYgKHRoaXMuc2VudGluZWwgPT09IGxvY2spIHRoaXMuc2VudGluZWwgPSBudWxsO1xuICAgICAgfSk7XG4gICAgfSBjYXRjaCB7fVxuICB9XG5cbiAgcmVsZWFzZSgpOiB2b2lkIHtcbiAgICB0aGlzLmdlbisrO1xuICAgIGNvbnN0IGxvY2sgPSB0aGlzLnNlbnRpbmVsO1xuICAgIHRoaXMuc2VudGluZWwgPSBudWxsO1xuICAgIHZvaWQgbG9jaz8ucmVsZWFzZSgpLmNhdGNoKCgpID0+IHt9KTtcbiAgfVxufVxuXG5leHBvcnQgaW50ZXJmYWNlIERlZmVycmVkTWljRnJhbWUge1xuICBzZXE6IG51bWJlcjtcbiAgZmxvb3JTZXE6IG51bWJlcjtcbiAgcGNtOiBzdHJpbmc7XG4gIHQ6IG51bWJlcjtcbn1cblxuLyoqXG4gKiBNaXJyb3JzIHRoZSB2b2ljZSBjb3JlJ3MgcGxheWJhY2sgc3VwcHJlc3Npb24gY2xvY2sgYW5kIGNvb3JkaW5hdGVzIGRlZmVycmVkIHBvc3QtcGxheWJhY2tcbiAqIG1pY3JvcGhvbmUgZnJhbWVzIHdpdGggYXN5bmNocm9ub3VzIHdha2Utd29yZCB0YWlsIHJlcGxheS5cbiAqXG4gKiBTZXBhcmF0aW5nIHdha2UgYWNjZXB0YW5jZSBmcm9tIHJlcGxheSBlbGlnaWJpbGl0eSAoYHJlcGxheUZsb29yU2VxYCkgZW5zdXJlcyB0aGF0IGZvcndhcmRpbmdcbiAqIGEgZ2FwIGZyYW1lIGJlZm9yZSBuZXcgcGxheWJhY2sgbmV2ZXIgc2lsZW5jZXMgZ2FwIGF1ZGlvLCBuZXZlciBkaXNjYXJkcyBhIHZhbGlkIHdha2UgaGl0LFxuICogYW5kIG5ldmVyIHJlcGxheXMgb2xkZXIgc3VwcHJlc3NlZCBhdWRpbyBhZnRlciBuZXdlciBhdWRpbyBhbHJlYWR5IHNlbnQgdG8gdGhlIGNvcmUuXG4gKi9cbmZ1bmN0aW9uIHZhbGlkQnJpZWZQY21CeXRlcyhwY206IHVua25vd24pOiBudW1iZXIge1xuICBpZiAodHlwZW9mIHBjbSAhPT0gXCJzdHJpbmdcIiB8fCBwY20ubGVuZ3RoID09PSAwIHx8IHBjbS5sZW5ndGggJSA0ICE9PSAwKSByZXR1cm4gLTE7XG4gIGlmICghL15bQS1aYS16MC05Ky9dKj17MCwyfSQvLnRlc3QocGNtKSkgcmV0dXJuIC0xO1xuICBjb25zdCBwYWQgPSBwY20uZW5kc1dpdGgoXCI9PVwiKSA/IDIgOiBwY20uZW5kc1dpdGgoXCI9XCIpID8gMSA6IDA7XG4gIGNvbnN0IHNpemUgPSBNYXRoLmZsb29yKChwY20ubGVuZ3RoICogMykgLyA0KSAtIHBhZDtcbiAgcmV0dXJuIHNpemUgPiAwICYmIHNpemUgJSAyID09PSAwICYmIHNpemUgPD0gMl84ODBfMDAwID8gc2l6ZSA6IC0xO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFdha2VBdWRpb0dhdGVMaW1pdHMge1xuICBkZWxpdmVyTWF4PzogbnVtYmVyO1xuICBicmllZldhaXQ/OiBudW1iZXI7XG4gIG11dGVkPzogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGNsYXNzIFdha2VBdWRpb0dhdGUge1xuICBwcml2YXRlIHdoaWxlU3BlYWtpbmcgPSBcInNlbmRcIjtcbiAgcHJpdmF0ZSBtdXRlZCA9IGZhbHNlO1xuICBwcml2YXRlIHNwZWVjaFVudGlsID0gMDtcbiAgcHJpdmF0ZSBkZWxpdmVyTWF4ID0gMzA7XG4gIHByaXZhdGUgYnJpZWZXYWl0ID0gMztcbiAgcHJpdmF0ZSBhY3RpdmVCcmllZjogeyBmcm9tOiBudW1iZXI7IHVudGlsOiBudW1iZXI7IGJyaWVmQXQ6IG51bWJlciB9IHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgcmVhZHlCcmllZnM6IG51bWJlcltdID0gW107XG4gIHByaXZhdGUgcmVxdWVzdGVkQnJpZWZzID0gbmV3IE1hcDxzdHJpbmcsIG51bWJlcj4oKTtcbiAgcHJpdmF0ZSBsYXN0RXZlbnRSYW5Bbm5vdW5jZSA9IGZhbHNlO1xuICBwcml2YXRlIGxhc3RDdXQ6IHsgYXQ6IG51bWJlcjsgYnJpZWZBdDogbnVtYmVyIH0gfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBsYXN0U3RvcHBlZEJyaWVmQXQ6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHJlcGxheUZsb29yU2VxID0gMDtcbiAgcHJpdmF0ZSBkZWZlcnJlZDogRGVmZXJyZWRNaWNGcmFtZVtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgbWF4RGVmZXJyZWQ6IG51bWJlcjtcblxuICBjb25zdHJ1Y3RvcihtYXhEZWZlcnJlZCA9IDYwKSB7XG4gICAgdGhpcy5tYXhEZWZlcnJlZCA9IG1heERlZmVycmVkO1xuICB9XG5cbiAgcmVzZXQod2hpbGVTcGVha2luZyA9IFwic2VuZFwiLCBmbG9vclNlcSA9IDAsIGxpbWl0czogV2FrZUF1ZGlvR2F0ZUxpbWl0cyA9IHt9KTogdm9pZCB7XG4gICAgdGhpcy53aGlsZVNwZWFraW5nID0gd2hpbGVTcGVha2luZztcbiAgICB0aGlzLm11dGVkID0gbGltaXRzLm11dGVkID09PSB0cnVlO1xuICAgIHRoaXMuc3BlZWNoVW50aWwgPSAwO1xuICAgIHRoaXMuZGVsaXZlck1heCA9IHR5cGVvZiBsaW1pdHMuZGVsaXZlck1heCA9PT0gXCJudW1iZXJcIiA/IGxpbWl0cy5kZWxpdmVyTWF4IDogMzA7XG4gICAgdGhpcy5icmllZldhaXQgPSB0eXBlb2YgbGltaXRzLmJyaWVmV2FpdCA9PT0gXCJudW1iZXJcIiA/IGxpbWl0cy5icmllZldhaXQgOiAzO1xuICAgIHRoaXMuYWN0aXZlQnJpZWYgPSBudWxsO1xuICAgIHRoaXMucmVhZHlCcmllZnMgPSBbXTtcbiAgICB0aGlzLnJlcXVlc3RlZEJyaWVmcy5jbGVhcigpO1xuICAgIHRoaXMubGFzdEV2ZW50UmFuQW5ub3VuY2UgPSBmYWxzZTtcbiAgICB0aGlzLmxhc3RDdXQgPSBudWxsO1xuICAgIHRoaXMubGFzdFN0b3BwZWRCcmllZkF0ID0gbnVsbDtcbiAgICB0aGlzLnJlcGxheUZsb29yU2VxID0gZmxvb3JTZXE7XG4gICAgdGhpcy5kZWZlcnJlZCA9IFtdO1xuICB9XG5cbiAgZ2V0IGhhc0RlZmVycmVkKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLmRlZmVycmVkLmxlbmd0aCA+IDA7XG4gIH1cblxuICBpc1N1cHByZXNzZWQodDogbnVtYmVyKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMud2hpbGVTcGVha2luZyAhPT0gXCJzZW5kXCIgJiYgdCA8IHRoaXMuc3BlZWNoVW50aWw7XG4gIH1cblxuICBvbkJyaWVmUmVxdWVzdChpZDogc3RyaW5nLCBldmVudFRpbWU6IG51bWJlcik6IHZvaWQge1xuICAgIGlmIChpZCkgdGhpcy5yZXF1ZXN0ZWRCcmllZnMuc2V0KGlkLCBldmVudFRpbWUpO1xuICB9XG5cbiAgb25QbGF5KHBjbUJhc2U2NDogc3RyaW5nLCBldmVudFRpbWU6IG51bWJlciwgc291cmNlPzogc3RyaW5nKTogdm9pZCB7XG4gICAgY29uc3QgcGFkID0gcGNtQmFzZTY0LmVuZHNXaXRoKFwiPT1cIikgPyAyIDogcGNtQmFzZTY0LmVuZHNXaXRoKFwiPVwiKSA/IDEgOiAwO1xuICAgIGNvbnN0IHBjbUJ5dGVzID0gTWF0aC5tYXgoMCwgTWF0aC5mbG9vcigocGNtQmFzZTY0Lmxlbmd0aCAqIDMpIC8gNCkgLSBwYWQpO1xuICAgIHRoaXMuc3BlZWNoVW50aWwgPSBNYXRoLm1heCh0aGlzLnNwZWVjaFVudGlsLCBldmVudFRpbWUpICsgcGNtQnl0ZXMgLyA0OF8wMDA7XG4gICAgaWYgKHNvdXJjZSA9PT0gXCJhbm5vdW5jZXJcIikge1xuICAgICAgY29uc3QgYnJpZWZBdCA9IHRoaXMucmVhZHlCcmllZnMuc2hpZnQoKSA/PyBldmVudFRpbWU7XG4gICAgICB0aGlzLmFjdGl2ZUJyaWVmID0geyBmcm9tOiBldmVudFRpbWUsIHVudGlsOiB0aGlzLnNwZWVjaFVudGlsLCBicmllZkF0IH07XG4gICAgICB0aGlzLmxhc3RTdG9wcGVkQnJpZWZBdCA9IG51bGw7XG4gICAgfVxuICB9XG5cbiAgb25GbHVzaChldmVudFRpbWU6IG51bWJlciwgaHVzaGVkID0gZmFsc2UpOiB2b2lkIHtcbiAgICB0aGlzLnNwZWVjaFVudGlsID0gTWF0aC5taW4odGhpcy5zcGVlY2hVbnRpbCwgZXZlbnRUaW1lKTtcbiAgICBpZiAodGhpcy5hY3RpdmVCcmllZiAmJiBldmVudFRpbWUgPj0gdGhpcy5hY3RpdmVCcmllZi51bnRpbCkge1xuICAgICAgdGhpcy5hY3RpdmVCcmllZiA9IG51bGw7XG4gICAgfVxuICAgIGlmICh0aGlzLmFjdGl2ZUJyaWVmKSB7XG4gICAgICBjb25zdCBhID0gdGhpcy5hY3RpdmVCcmllZjtcbiAgICAgIHRoaXMuYWN0aXZlQnJpZWYgPSBudWxsO1xuICAgICAgLy8gTWF0Y2ggY2FsbC50cyBjdXRBbm5vdW5jZW1lbnQoKSBhbmQgaHVzaFJlcGx5KCk6IGEgYnJpZWYgaHVzaGVkLCA+PSA4MCUgcGxheWVkLFxuICAgICAgLy8gb3IgcGFzdCBkZWxpdmVyTWF4IGlzIG5vdCByZS1xdWV1ZWQuXG4gICAgICBjb25zdCBwbGF5ZWQgPSAoZXZlbnRUaW1lIC0gYS5mcm9tKSAvIE1hdGgubWF4KDAuMSwgYS51bnRpbCAtIGEuZnJvbSk7XG4gICAgICBpZiAoaHVzaGVkKSB7XG4gICAgICAgIHRoaXMubGFzdFN0b3BwZWRCcmllZkF0ID0gYS5icmllZkF0O1xuICAgICAgICB0aGlzLmxhc3RDdXQgPSBudWxsO1xuICAgICAgfSBlbHNlIGlmIChwbGF5ZWQgPCAwLjggJiYgZXZlbnRUaW1lIC0gYS5icmllZkF0IDwgdGhpcy5kZWxpdmVyTWF4KSB7XG4gICAgICAgIHRoaXMucmVhZHlCcmllZnMucHVzaChhLmJyaWVmQXQpO1xuICAgICAgICB0aGlzLmxhc3RDdXQgPSB7IGF0OiBldmVudFRpbWUsIGJyaWVmQXQ6IGEuYnJpZWZBdCB9O1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICAvLyBTYXlpbmcgXCJzdG9wXCIgb3ZlciBhIGJyaWVmIGN1dHMgaXQgb24gQUNUSVZJVFlfU1RBUlQgYW5kIHRoZW4gaHVzaGVzIGxhc3RDdXQgd2l0aGluIDYgcy5cbiAgICBpZiAoaHVzaGVkICYmIHRoaXMubGFzdEN1dCAmJiBldmVudFRpbWUgLSB0aGlzLmxhc3RDdXQuYXQgPCA2KSB7XG4gICAgICBjb25zdCBpZHggPSB0aGlzLnJlYWR5QnJpZWZzLmxhc3RJbmRleE9mKHRoaXMubGFzdEN1dC5icmllZkF0KTtcbiAgICAgIGlmIChpZHggPj0gMCkge1xuICAgICAgICB0aGlzLnJlYWR5QnJpZWZzLnNwbGljZShpZHgsIDEpO1xuICAgICAgICB0aGlzLmxhc3RTdG9wcGVkQnJpZWZBdCA9IHRoaXMubGFzdEN1dC5icmllZkF0O1xuICAgICAgfVxuICAgICAgdGhpcy5sYXN0Q3V0ID0gbnVsbDtcbiAgICB9IGVsc2UgaWYgKGh1c2hlZCkge1xuICAgICAgdGhpcy5sYXN0Q3V0ID0gbnVsbDtcbiAgICB9XG4gIH1cblxuICAvKiogTWlycm9ycyBjb3JlIGNvbW1hbmQgc2lkZSBlZmZlY3RzIGZvciBwbGF5YmFjaywgZmx1c2hlcywgYnJpZWZzLCBhbmQgdm9pY2Ugc3RvcCBjb21tYW5kcy4gKi9cbiAgb2JzZXJ2ZUNvbW1hbmRzKFxuICAgIGNvbW1hbmRzOiByZWFkb25seSB7IHR5cGU6IHN0cmluZzsgcGNtPzogdW5rbm93bjsgc291cmNlPzogdW5rbm93bjsgaWQ/OiB1bmtub3duOyBjb21tYW5kPzogdW5rbm93bjsgbWVzc2FnZT86IHVua25vd24gfVtdLFxuICAgIGV2ZW50VGltZTogbnVtYmVyLFxuICAgIGV2ZW50VHlwZT86IHN0cmluZyxcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgaHVzaGVkID1cbiAgICAgIGV2ZW50VHlwZSA9PT0gXCJpbnRlcnJ1cHRcIiB8fFxuICAgICAgZXZlbnRUeXBlID09PSBcInN0b3BcIiB8fFxuICAgICAgY29tbWFuZHMuc29tZSgoYykgPT4gYy50eXBlID09PSBcInZvaWNlQ29tbWFuZFwiICYmIChjLmNvbW1hbmQgPT09IFwic3RvcFwiIHx8IGMuY29tbWFuZCA9PT0gXCJjYW5jZWxBbGxcIikpO1xuICAgIGZvciAoY29uc3QgYyBvZiBjb21tYW5kcykge1xuICAgICAgaWYgKGMudHlwZSA9PT0gXCJwbGF5XCIgJiYgdHlwZW9mIGMucGNtID09PSBcInN0cmluZ1wiKSB7XG4gICAgICAgIHRoaXMub25QbGF5KGMucGNtLCBldmVudFRpbWUsIHR5cGVvZiBjLnNvdXJjZSA9PT0gXCJzdHJpbmdcIiA/IGMuc291cmNlIDogdW5kZWZpbmVkKTtcbiAgICAgIH0gZWxzZSBpZiAoYy50eXBlID09PSBcImZsdXNoXCIpIHtcbiAgICAgICAgdGhpcy5vbkZsdXNoKGV2ZW50VGltZSwgaHVzaGVkKTtcbiAgICAgIH0gZWxzZSBpZiAoYy50eXBlID09PSBcImJyaWVmXCIgJiYgdHlwZW9mIGMuaWQgPT09IFwic3RyaW5nXCIpIHtcbiAgICAgICAgdGhpcy5vbkJyaWVmUmVxdWVzdChjLmlkLCBldmVudFRpbWUpO1xuICAgICAgfSBlbHNlIGlmIChcbiAgICAgICAgYy50eXBlID09PSBcImxvZ1wiICYmXG4gICAgICAgIHR5cGVvZiBjLm1lc3NhZ2UgPT09IFwic3RyaW5nXCIgJiZcbiAgICAgICAgYy5tZXNzYWdlLnN0YXJ0c1dpdGgoXCJub3QgYSBzdG9wIGFmdGVyIGFsbFwiKSAmJlxuICAgICAgICB0aGlzLmxhc3RTdG9wcGVkQnJpZWZBdCAhPSBudWxsXG4gICAgICApIHtcbiAgICAgICAgdGhpcy5yZWFkeUJyaWVmcy5wdXNoKHRoaXMubGFzdFN0b3BwZWRCcmllZkF0KTtcbiAgICAgICAgdGhpcy5sYXN0U3RvcHBlZEJyaWVmQXQgPSBudWxsO1xuICAgICAgfVxuICAgIH1cbiAgICAvLyBjYWxsLnRzIG9ubHkgZXhwaXJlcyBwZW5kaW5nIGJyaWVmIHJlcXVlc3RzIGluc2lkZSBhbm5vdW5jZSgpIG9uIHRpY2sgb3IgYW4gYWNjZXB0ZWQgYnJpZWYucmVhZHkuXG4gICAgaWYgKGV2ZW50VHlwZSAhPT0gXCJtaWNcIiAmJiB0aGlzLmxhc3RFdmVudFJhbkFubm91bmNlKSB7XG4gICAgICB0aGlzLmxhc3RFdmVudFJhbkFubm91bmNlID0gZmFsc2U7XG4gICAgICBmb3IgKGNvbnN0IFtpZCwgYXNrZWRBdF0gb2YgdGhpcy5yZXF1ZXN0ZWRCcmllZnMpIHtcbiAgICAgICAgaWYgKGV2ZW50VGltZSAtIGFza2VkQXQgPj0gdGhpcy5icmllZldhaXQpIHRoaXMucmVxdWVzdGVkQnJpZWZzLmRlbGV0ZShpZCk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgLyoqXG4gICAqIENhbGxlZCBpbW1lZGlhdGVseSBiZWZvcmUgcHVzaGluZyBhbiBldmVudCB0byB0aGUgY29yZS4gUmV0dXJucyBhbnkgZGVmZXJyZWQgdW5zdXBwcmVzc2VkXG4gICAqIGdhcCBmcmFtZXMgdGhhdCBtdXN0IHJlYWNoIHRoZSBjb3JlIGZpcnN0IHNvIG5ldyBwbGF5YmFjayBjYW5ub3Qgc2lsZW5jZSB0aGVtLlxuICAgKi9cbiAgYmVmb3JlUHVzaChcbiAgICBldmVudDogeyB0eXBlPzogdW5rbm93bjsgaWQ/OiB1bmtub3duOyBwY20/OiB1bmtub3duOyB0ZXh0PzogdW5rbm93bjsgZGF0YT86IHVua25vd24gfSxcbiAgICBldmVudFRpbWUgPSAwLFxuICApOiB7IHBjbTogc3RyaW5nOyB0OiBudW1iZXIgfVtdIHtcbiAgICBpZiAoZXZlbnQudHlwZSA9PT0gXCJtaWNcIikgcmV0dXJuIFtdO1xuICAgIGlmIChldmVudC50eXBlID09PSBcIm11dGVcIikge1xuICAgICAgdGhpcy5sYXN0RXZlbnRSYW5Bbm5vdW5jZSA9IGZhbHNlO1xuICAgICAgdGhpcy5tdXRlZCA9IHRydWU7XG4gICAgICByZXR1cm4gdGhpcy5mbHVzaERlZmVycmVkKCk7XG4gICAgfVxuICAgIGlmIChldmVudC50eXBlID09PSBcInVubXV0ZVwiKSB7XG4gICAgICB0aGlzLmxhc3RFdmVudFJhbkFubm91bmNlID0gZmFsc2U7XG4gICAgICB0aGlzLm11dGVkID0gZmFsc2U7XG4gICAgICByZXR1cm4gW107XG4gICAgfVxuICAgIGxldCBhY2NlcHRlZEJyaWVmID0gZmFsc2U7XG4gICAgaWYgKGV2ZW50LnR5cGUgPT09IFwiYnJpZWYuZmFpbGVkXCIgJiYgdHlwZW9mIGV2ZW50LmlkID09PSBcInN0cmluZ1wiKSB7XG4gICAgICB0aGlzLnJlcXVlc3RlZEJyaWVmcy5kZWxldGUoZXZlbnQuaWQpO1xuICAgIH0gZWxzZSBpZiAoZXZlbnQudHlwZSA9PT0gXCJicmllZi5yZWFkeVwiICYmIHR5cGVvZiBldmVudC5pZCA9PT0gXCJzdHJpbmdcIikge1xuICAgICAgaWYgKHRoaXMucmVxdWVzdGVkQnJpZWZzLmRlbGV0ZShldmVudC5pZCkpIHtcbiAgICAgICAgY29uc3QgdmFsaWQgPVxuICAgICAgICAgIHZhbGlkQnJpZWZQY21CeXRlcyhldmVudC5wY20pID4gMCAmJlxuICAgICAgICAgIHR5cGVvZiBldmVudC50ZXh0ID09PSBcInN0cmluZ1wiICYmXG4gICAgICAgICAgZXZlbnQudGV4dC50cmltKCkubGVuZ3RoID4gMDtcbiAgICAgICAgaWYgKHZhbGlkKSB7XG4gICAgICAgICAgdGhpcy5yZWFkeUJyaWVmcy5wdXNoKGV2ZW50VGltZSk7XG4gICAgICAgICAgYWNjZXB0ZWRCcmllZiA9IHRydWU7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgdGhpcy5sYXN0RXZlbnRSYW5Bbm5vdW5jZSA9IGV2ZW50LnR5cGUgPT09IFwidGlja1wiIHx8IGFjY2VwdGVkQnJpZWY7XG4gICAgaWYgKHRoaXMuZGVmZXJyZWQubGVuZ3RoID09PSAwKSByZXR1cm4gW107XG4gICAgY29uc3QgY2FuU3RhcnRQbGF5YmFjayA9XG4gICAgICBhY2NlcHRlZEJyaWVmIHx8XG4gICAgICAodGhpcy5yZWFkeUJyaWVmcy5sZW5ndGggPiAwICYmIGV2ZW50LnR5cGUgPT09IFwidGlja1wiKSB8fFxuICAgICAgKGV2ZW50LnR5cGUgPT09IFwid3MubWVzc2FnZVwiICYmIFN0cmluZyhldmVudC5kYXRhID8/IFwiXCIpLmluY2x1ZGVzKCdcImlubGluZURhdGFcIicpKTtcbiAgICByZXR1cm4gY2FuU3RhcnRQbGF5YmFjayA/IHRoaXMuZmx1c2hEZWZlcnJlZCgpIDogW107XG4gIH1cblxuICBmbHVzaERlZmVycmVkKCk6IHsgcGNtOiBzdHJpbmc7IHQ6IG51bWJlciB9W10ge1xuICAgIGlmICh0aGlzLmRlZmVycmVkLmxlbmd0aCA9PT0gMCkgcmV0dXJuIFtdO1xuICAgIGNvbnN0IGl0ZW1zID0gdGhpcy5kZWZlcnJlZC5zcGxpY2UoMCk7XG4gICAgZm9yIChjb25zdCBpdGVtIG9mIGl0ZW1zKSB7XG4gICAgICBpZiAoaXRlbS5mbG9vclNlcSA+IHRoaXMucmVwbGF5Rmxvb3JTZXEpIHRoaXMucmVwbGF5Rmxvb3JTZXEgPSBpdGVtLmZsb29yU2VxO1xuICAgIH1cbiAgICByZXR1cm4gaXRlbXMubWFwKCh7IHBjbSwgdCB9KSA9PiAoeyBwY20sIHQgfSkpO1xuICB9XG5cbiAgLyoqIERldGFjaGVzIGRlZmVycmVkIGZyYW1lcyBiZWZvcmUgYHB1c2goeyB0eXBlOiBcIndha2VcIiB9KWAgd2l0aG91dCBidW1waW5nIGByZXBsYXlGbG9vclNlcWAgeWV0LiAqL1xuICB0YWtlRGVmZXJyZWQoKTogRGVmZXJyZWRNaWNGcmFtZVtdIHtcbiAgICByZXR1cm4gdGhpcy5kZWZlcnJlZC5zcGxpY2UoMCk7XG4gIH1cblxuICBvbk1pY0ZyYW1lKHBhcmFtczoge1xuICAgIHBjbTogc3RyaW5nO1xuICAgIHQ6IG51bWJlcjtcbiAgICBzZXE6IG51bWJlcjtcbiAgICBsYXN0U2VxOiBudW1iZXI7XG4gICAgaW5GbGlnaHRTdXBwcmVzc2VkU2VxOiBudW1iZXI7XG4gICAgc3VwcHJlc3NlZDogYm9vbGVhbjtcbiAgfSk6IHsgcGNtOiBzdHJpbmc7IHQ6IG51bWJlciB9W10ge1xuICAgIC8vIE5ldmVyIGRlZmVyIGF1ZGlvIGNhcHR1cmVkIHdoaWxlIG11dGVkOiBwYXNzIHN0cmFpZ2h0IHRocm91Z2ggc28gdGhlIG11dGVkIGNvcmUgZHJvcHMgaXRcbiAgICAvLyBhbmQgaXQgY2FuIG5ldmVyIGxlYWsgYWZ0ZXIgYSBsYXRlciB1bm11dGUgKGUuZy4gcHVzaC10by10YWxrIHJlbGVhc2UvcmUtcHJlc3MpLlxuICAgIGlmICh0aGlzLm11dGVkKSB7XG4gICAgICByZXR1cm4gW3sgcGNtOiBwYXJhbXMucGNtLCB0OiBwYXJhbXMudCB9XTtcbiAgICB9XG4gICAgY29uc3QgZmxvb3JTZXEgPSBwYXJhbXMuc2VxID4gMCA/IHBhcmFtcy5zZXEgOiBwYXJhbXMubGFzdFNlcTtcbiAgICBpZiAoIXBhcmFtcy5zdXBwcmVzc2VkICYmIHRoaXMud2hpbGVTcGVha2luZyAhPT0gXCJzZW5kXCIgJiYgcGFyYW1zLmluRmxpZ2h0U3VwcHJlc3NlZFNlcSA+IHRoaXMucmVwbGF5Rmxvb3JTZXEpIHtcbiAgICAgIHRoaXMuZGVmZXJyZWQucHVzaCh7IHNlcTogcGFyYW1zLnNlcSwgZmxvb3JTZXEsIHBjbTogcGFyYW1zLnBjbSwgdDogcGFyYW1zLnQgfSk7XG4gICAgICBpZiAodGhpcy5kZWZlcnJlZC5sZW5ndGggPiB0aGlzLm1heERlZmVycmVkKSByZXR1cm4gdGhpcy5mbHVzaERlZmVycmVkKCk7XG4gICAgICByZXR1cm4gW107XG4gICAgfVxuICAgIGNvbnN0IG91dCA9IHRoaXMuZmx1c2hEZWZlcnJlZCgpO1xuICAgIGlmICghcGFyYW1zLnN1cHByZXNzZWQgJiYgZmxvb3JTZXEgPiB0aGlzLnJlcGxheUZsb29yU2VxKSB7XG4gICAgICB0aGlzLnJlcGxheUZsb29yU2VxID0gZmxvb3JTZXE7XG4gICAgfVxuICAgIG91dC5wdXNoKHsgcGNtOiBwYXJhbXMucGNtLCB0OiBwYXJhbXMudCB9KTtcbiAgICByZXR1cm4gb3V0O1xuICB9XG5cbiAgLyoqXG4gICAqIENvbXB1dGVzIHRoZSBvcmRlcmVkIG1pYyBmcmFtZXMgdG8gcmVwbGF5IGFmdGVyIGBwdXNoKHsgdHlwZTogXCJ3YWtlXCIgfSlgLCBza2lwcGluZyBhbnkgY2h1bmtcbiAgICogYXQgb3IgYmVsb3cgYHJlcGxheUZsb29yU2VxYCBzbyBhbHJlYWR5LWZvcndhcmRlZCBnYXAgZnJhbWVzIGFyZSBuZXZlciBmb2xsb3dlZCBieSBvbGRlciBhdWRpby5cbiAgICovXG4gIHBsYW5XYWtlUmVwbGF5KFxuICAgIGhpdDogV2FrZURldGVjdGlvbkV2ZW50LFxuICAgIGRlZmVycmVkOiBEZWZlcnJlZE1pY0ZyYW1lW10sXG4gICAgYnl0ZXNUb0Jhc2U2NDogKGJ5dGVzOiBVaW50OEFycmF5KSA9PiBzdHJpbmcsXG4gICk6IHsgcGNtOiBzdHJpbmc7IHQ/OiBudW1iZXIgfVtdIHtcbiAgICBjb25zdCBkZWZlcnJlZFNlcXMgPSBuZXcgU2V0KGRlZmVycmVkLm1hcCgoZCkgPT4gZC5zZXEpLmZpbHRlcigocykgPT4gcyA+IDApKTtcbiAgICBjb25zdCBvdXQ6IHsgcGNtOiBzdHJpbmc7IHQ/OiBudW1iZXIgfVtdID0gW107XG4gICAgY29uc3QgcmVwbGF5ZWRTZXFzID0gbmV3IFNldDxudW1iZXI+KCk7XG4gICAgbGV0IG1heEZsb29yID0gdGhpcy5yZXBsYXlGbG9vclNlcTtcbiAgICBmb3IgKGNvbnN0IGNodW5rIG9mIGhpdC50cmFpbGluZykge1xuICAgICAgaWYgKGNodW5rLmJ5dGVzLmJ5dGVMZW5ndGggPT09IDApIGNvbnRpbnVlO1xuICAgICAgaWYgKGNodW5rLnNlcSA8PSB0aGlzLnJlcGxheUZsb29yU2VxKSBjb250aW51ZTtcbiAgICAgIGlmICghY2h1bmsuc3VwcHJlc3NlZCAmJiAhZGVmZXJyZWRTZXFzLmhhcyhjaHVuay5zZXEpKSBjb250aW51ZTtcbiAgICAgIGlmIChjaHVuay5zZXEgPiAwKSB7XG4gICAgICAgIHJlcGxheWVkU2Vxcy5hZGQoY2h1bmsuc2VxKTtcbiAgICAgICAgaWYgKGNodW5rLnNlcSA+IG1heEZsb29yKSBtYXhGbG9vciA9IGNodW5rLnNlcTtcbiAgICAgIH1cbiAgICAgIG91dC5wdXNoKHsgcGNtOiBieXRlc1RvQmFzZTY0KGNodW5rLmJ5dGVzKSB9KTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBpdGVtIG9mIGRlZmVycmVkKSB7XG4gICAgICBpZiAoaXRlbS5mbG9vclNlcSA+IG1heEZsb29yKSBtYXhGbG9vciA9IGl0ZW0uZmxvb3JTZXE7XG4gICAgICBpZiAoaXRlbS5zZXEgPiAwICYmIHJlcGxheWVkU2Vxcy5oYXMoaXRlbS5zZXEpKSBjb250aW51ZTtcbiAgICAgIG91dC5wdXNoKHsgcGNtOiBpdGVtLnBjbSwgdDogaXRlbS50IH0pO1xuICAgIH1cbiAgICB0aGlzLnJlcGxheUZsb29yU2VxID0gbWF4Rmxvb3I7XG4gICAgcmV0dXJuIG91dDtcbiAgfVxufVxuIiwgIi8vIFRoZSB3ZWIgc3VyZmFjZTogYSBmb3VydGggaG9zdCBmb3IgdGhlIHZvaWNlIGNvcmUsIGFuZCBhIHBob25lLWZyaWVuZGx5IHdheSB0byB1c2UgaXQgZm9yIHdvcmsuXG4vLyBJdCBsb2FkcyB0aGUgZGV2IHNlcnZlcidzIGxhdGVzdCBidWlsZCBhdCBlYWNoIGNhbGwsIHNvIGFuIGVkaXQgaW4gc3JjLyBpcyBsaXZlIG9uIHRoZSBuZXh0XG4vLyBjYWxsLCBhbmQga2VlcHMgZXZlcnkgY2FsbCBhcyBhIHRyYWNlIHRoZSByZXBsYXkgdmlldyAoYW5kIGFueSBvdGhlciBob3N0KSBjYW4gcnVuIGFnYWluLlxuLy9cbi8vIFRoZSBob3N0J3MgcGFydCBpcyBzbWFsbDogdGhlIG1pY3JvcGhvbmUgYW5kIHNwZWFrZXIgKGF1ZGlvLnRzKSwgdGhlIG1vZGVsJ3Mgc29ja2V0IHRocm91Z2ggdGhlXG4vLyBzZXJ2ZXIncyByZWxheSwgSGVybWVzIGFuZCBUMyB0aHJvdWdoIHRoZSBzZXJ2ZXIsIGFuZCB0aGUgc2NyZWVuLiBUaGUgY29yZSBkZWNpZGVzIHRoZSByZXN0LlxuLy9cbi8vIFR5cGluZyB3aXRoIG5vIGNhbGwgb24gc3RhcnRzIGEgY2hhdCBpbnN0ZWFkOiB0aGUgc2FtZSBjb3JlIHdpdGggYG1lZGl1bTogXCJ0ZXh0XCJgLCB3aG9zZSByZXF1ZXN0c1xuLy8gdG8gdGhlIHRleHQgbW9kZWwgZ28gdGhyb3VnaCB0aGUgc2VydmVyJ3MgL2dlbmVyYXRlLiBUYXNrcywgZm9sbG93LXVwcyBhbmQgdGhlaXIgY2FyZHMgd29yayBhc1xuLy8gaW4gYSBjYWxsLiBQcmVzc2luZyBDYWxsIGVuZHMgdGhlIGNoYXQgYW5kIGNhcnJpZXMgaXRzIGNvbnZlcnNhdGlvbiBvbiBieSB2b2ljZS5cblxuaW1wb3J0IHsgY29tbWFuZEluIH0gZnJvbSBcIi4uL3NyYy9jb21tYW5kcy50c1wiO1xuaW1wb3J0IHsgQ2FsbEF1ZGlvLCBieXRlc1RvQmFzZTY0IH0gZnJvbSBcIi4vYXVkaW8udHNcIjtcbmltcG9ydCB7IFJlcGxheSB9IGZyb20gXCIuL3JlcGxheS50c1wiO1xuaW1wb3J0IHsgQXV0b1Njcm9sbGVyIH0gZnJvbSBcIi4vc2Nyb2xsLnRzXCI7XG5pbXBvcnQge1xuICBjYW5Gb2xsb3dVcFJlc3VsdCxcbiAgZm9ybWF0U2hvcnRUaW1lLFxuICBub3JtYWxpemVEZW5zaXR5LFxuICBub3JtYWxpemVTaWRlRmlsdGVyLFxuICBwYXJzZVByZWZpeCxcbiAgcGxhaW5QcmV2aWV3LFxuICByZXNvbHZlTW9iaWxlQmFubmVyRmlsdGVyLFxuICByZXNvbHZlU2lkZVNlY3Rpb25zLFxuICBzaG91bGRDbGVhclVucmVhZFJlc3VsdHMsXG4gIHR5cGUgU2lkZUZpbHRlcixcbn0gZnJvbSBcIi4vdWkudHNcIjtcbmltcG9ydCB7IFNjcmVlbldha2VMb2NrLCBXYWtlQXVkaW9HYXRlLCBXYWtlQ2xpZW50LCB0eXBlIFdha2VEZXRlY3Rpb25FdmVudCwgdHlwZSBXYWtlVGVsZW1ldHJ5IH0gZnJvbSBcIi4vd2FrZUNsaWVudC50c1wiO1xuXG5pbnRlcmZhY2UgQ29yZSB7XG4gIHZlcnNpb246IHN0cmluZztcbiAgZGVmYXVsdHMoKTogc3RyaW5nO1xuICBjcmVhdGUoY29uZmlnOiBzdHJpbmcsIHQ6IG51bWJlcik6IHN0cmluZztcbiAgcHVzaChpZDogbnVtYmVyLCBldmVudDogc3RyaW5nKTogc3RyaW5nO1xuICB0cmFjZShpZDogbnVtYmVyKTogc3RyaW5nO1xuICBkaXNwb3NlKGlkOiBudW1iZXIpOiB2b2lkO1xufVxudHlwZSBDb21tYW5kID0gUmVjb3JkPHN0cmluZywgYW55PiAmIHsgdHlwZTogc3RyaW5nIH07XG5pbnRlcmZhY2UgV2FrZU1vZGVsSW5mbyB7IGlkOiBzdHJpbmc7IGxhYmVsOiBzdHJpbmcgfVxuaW50ZXJmYWNlIEdwdExpdmVJbmZvIHsgbW9kZWw6IHN0cmluZzsgYmFja2VuZE1vZGVsOiBzdHJpbmcgfVxuaW50ZXJmYWNlIFNlcnZlckNvbmZpZyB7IHJvdXRlOiBzdHJpbmc7IG1vZGVsOiBzdHJpbmc7IGNhcHRpb25zTW9kZWw/OiBzdHJpbmc7IHRleHRNb2RlbD86IHN0cmluZzsgZ3B0TGl2ZT86IEdwdExpdmVJbmZvIHwgbnVsbDsgdmVyc2lvbjogc3RyaW5nOyBoZXJtZXM6IGJvb2xlYW47IHQzOiBzdHJpbmdbXSB8IG51bGw7IHdha2VNb2RlbHM/OiBXYWtlTW9kZWxJbmZvW10gfVxuXG5jb25zdCBHRU1JTklfVk9JQ0VTID0gW1wiQ2hhcm9uXCIsIFwiUHVja1wiLCBcIktvcmVcIiwgXCJGZW5yaXJcIiwgXCJBb2VkZVwiLCBcIk9ydXNcIiwgXCJMZWRhXCIsIFwiWmVwaHlyXCIsIFwiSWFwZXR1c1wiLCBcIkFsZ2VuaWJcIl07XG5jb25zdCBHUFRfTElWRV9WT0lDRVMgPSBbXCJjZWRhclwiLCBcIm1hcmluXCIsIFwiYWxsb3lcIiwgXCJhc2hcIiwgXCJiYWxsYWRcIiwgXCJjb3JhbFwiLCBcImVjaG9cIiwgXCJzYWdlXCIsIFwic2hpbW1lclwiLCBcInZlcnNlXCJdO1xuY29uc3QgU1dJVENIX1ZPSUNFX1RPT0wgPSB7XG4gIG5hbWU6IFwic3dpdGNoX3ZvaWNlX21vZGVsXCIsXG4gIGRlc2NyaXB0aW9uOiBcIlN3aXRjaGVzIHRoZSBhY3RpdmUgdm9pY2UgbW9kZWwgYmV0d2VlbiBHZW1pbmkgTGl2ZSBhbmQgQXp1cmUgR1BULUxpdmUgZm9yIHRoaXMgY29udmVyc2F0aW9uLiBVc2Ugd2hlbiB0aGUgdXNlciBhc2tzIHRvIHN3aXRjaCB0byBHUFQtTGl2ZSBvciBHZW1pbmkgTGl2ZS5cIixcbiAgcGFyYW1ldGVyczoge1xuICAgIHR5cGU6IFwiT0JKRUNUXCIsXG4gICAgcHJvcGVydGllczoge1xuICAgICAgcHJvdmlkZXI6IHsgdHlwZTogXCJTVFJJTkdcIiwgZW51bTogW1wiZ2VtaW5pXCIsIFwiZ3B0LWxpdmVcIl0sIGRlc2NyaXB0aW9uOiBcIlRhcmdldCB2b2ljZSBtb2RlbDogZ2VtaW5pIChHZW1pbmkgTGl2ZSkgb3IgZ3B0LWxpdmUgKEF6dXJlIEdQVC1MaXZlKS5cIiB9LFxuICAgIH0sXG4gICAgcmVxdWlyZWQ6IFtcInByb3ZpZGVyXCJdLFxuICB9LFxufTtcblxuY29uc3QgJCA9IDxUIGV4dGVuZHMgSFRNTEVsZW1lbnQgPSBIVE1MRWxlbWVudD4oaWQ6IHN0cmluZykgPT4gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoaWQpIGFzIFQ7XG5jb25zdCBub3cgPSAoKSA9PiBwZXJmb3JtYW5jZS5ub3coKSAvIDEwMDA7XG5jb25zdCBjaGVja2VkID0gKGlkOiBzdHJpbmcpID0+ICQ8SFRNTElucHV0RWxlbWVudD4oaWQpLmNoZWNrZWQ7XG5cbi8qKiBUaGUgbGF0ZXN0IGJ1aWxkIGZyb20gdGhlIGRldiBzZXJ2ZXIsIGV2YWx1YXRlZCBhZnJlc2g6IGFuIGVkaXQgaW4gc3JjLyBpcyBpbiB0aGUgbmV4dCBjYWxsLiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRDb3JlKHVybCA9IFwiL3ZvaWNlLWNvcmUuanNcIik6IFByb21pc2U8Q29yZT4ge1xuICBjb25zdCBzb3VyY2UgPSBhd2FpdCAoYXdhaXQgZmV0Y2godXJsLCB7IGNhY2hlOiBcIm5vLXN0b3JlXCIgfSkpLnRleHQoKTtcbiAgY29uc3Qgc2NvcGU6IHsgVm9pY2VDb3JlPzogQ29yZSB9ID0ge307XG4gIG5ldyBGdW5jdGlvbihcImdsb2JhbFRoaXNcIiwgc291cmNlKShzY29wZSk7XG4gIGlmICghc2NvcGUuVm9pY2VDb3JlKSB0aHJvdyBuZXcgRXJyb3IoXCJ0aGUgYnVuZGxlIGRpZG4ndCBkZWZpbmUgVm9pY2VDb3JlXCIpO1xuICByZXR1cm4gc2NvcGUuVm9pY2VDb3JlO1xufVxuXG4vLyBQcmVzZXRzOiBlYWNoIHN1cmZhY2UncyBzZXR0aW5ncyBhcyBpdHMgYXBwIHdvdWxkIHNldCB0aGVtLlxuXG5jb25zdCBGQUtFX1RWID0gW1xuICB7IG5hbWU6IFwidHZfdm9sdW1lXCIsIGRlc2NyaXB0aW9uOiBcIlNldHMgdGhlIGxpdmluZy1yb29tIFRWJ3Mgdm9sdW1lLCAwIHRvIDEwMC5cIiwgcGFyYW1ldGVyczogeyB0eXBlOiBcIk9CSkVDVFwiLCBwcm9wZXJ0aWVzOiB7IGxldmVsOiB7IHR5cGU6IFwiSU5URUdFUlwiIH0gfSwgcmVxdWlyZWQ6IFtcImxldmVsXCJdIH0gfSxcbiAgeyBuYW1lOiBcInR2X3BhdXNlXCIsIGRlc2NyaXB0aW9uOiBcIlBhdXNlcyBvciByZXN1bWVzIHdoYXQncyBwbGF5aW5nIG9uIHRoZSBUVi5cIiwgcGFyYW1ldGVyczogeyB0eXBlOiBcIk9CSkVDVFwiLCBwcm9wZXJ0aWVzOiB7IHBhdXNlOiB7IHR5cGU6IFwiQk9PTEVBTlwiIH0gfSB9IH0sXG5dO1xuXG5jb25zdCBQUkVTRVRTOiBSZWNvcmQ8c3RyaW5nLCBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPj4gPSB7XG4gIHdlYjogeyBwbGF0Zm9ybTogXCJ3ZWJcIiwgZGV2aWNlOiBcImJyb3dzZXJcIiwgc3RhbmRieUFmdGVyOiAzMCwgaGFuZE9mZjogXCJuYW1lZFwiLCBzdXBlcnZpc2U6IHRydWUsIHZvY2FidWxhcnk6IFtcIkhlcm1lc1wiLCBcIkJlbnRvXCIsIFwiV29vZGhvdXNlXCIsIFwiUGVubnl3b3J0aFwiLCBcIlQzXCJdIH0sXG4gIFwid2ViIHdha2Ugd29yZFwiOiB7XG4gICAgcGxhdGZvcm06IFwid2ViXCIsIGRldmljZTogXCJicm93c2VyXCIsIHN0YW5kYnlBZnRlcjogMjAsIGhhbmdVcEFmdGVyOiAxMjAsIGhhbmRPZmY6IFwibmFtZWRcIiwgc3VwZXJ2aXNlOiB0cnVlLFxuICAgIGF0dGVudGlvbjogeyBtb2RlOiBcIndpbmRvd1wiLCBhZnRlcldha2U6IDgsIHdpbmRvdzogNSwgYWZ0ZXJRdWVzdGlvbjogMTAsIGFmdGVySGFuZE9mZjogMywgYWZ0ZXJBbm5vdW5jZW1lbnQ6IDAgfSxcbiAgICB2b2NhYnVsYXJ5OiBbXCJIZXJtZXNcIiwgXCJCZW50b1wiLCBcIldvb2Rob3VzZVwiLCBcIlBlbm55d29ydGhcIiwgXCJUM1wiXSxcbiAgfSxcbiAgYW5kcm9pZDogeyBwbGF0Zm9ybTogXCJBbmRyb2lkXCIsIGRldmljZTogXCJwaG9uZVwiLCBzdGFuZGJ5QWZ0ZXI6IDIwIH0sXG4gIFwiYW5kcm9pZCB3YWtlIHdvcmRcIjogeyBwbGF0Zm9ybTogXCJBbmRyb2lkXCIsIGRldmljZTogXCJwaG9uZVwiLCBzdGFuZGJ5QWZ0ZXI6IDIwLCBoYW5nVXBBZnRlcjogMTUgfSxcbiAgbWFjb3M6IHsgcGxhdGZvcm06IFwibWFjT1NcIiwgZGV2aWNlOiBcIk1hY1wiLCBzdGFuZGJ5QWZ0ZXI6IDIwIH0sXG4gIGVjaG86IHtcbiAgICBwbGF0Zm9ybTogXCJFY2hvXCIsIGRldmljZTogXCJzcGVha2VyXCIsIGhhbmdVcEFmdGVyOiA2LCBzdGFuZGJ5QWZ0ZXI6IDgsIGVhcmNvbnM6IHRydWUsIHZvY2FidWxhcnk6IFtcIkhlcm1lc1wiLCBcIkJlbnRvXCIsIFwiV29vZGhvdXNlXCJdLFxuICAgIG1pYzogeyB3aGlsZVNwZWFraW5nOiBcIndha2VcIiwgZ2FpbkRiOiAwIH0sIGhvc3RUb29sczogRkFLRV9UVixcbiAgfSxcbn07XG5cbi8vIFN0YXRlLlxuXG5jb25zdCBhdWRpbyA9IG5ldyBDYWxsQXVkaW8oKTtcbmxldCBzZXJ2ZXI6IFNlcnZlckNvbmZpZztcbmxldCBjb3JlOiBDb3JlIHwgbnVsbCA9IG51bGw7XG5sZXQgY2FsbElkID0gMDtcbi8qKiBNb25vdG9uaWMgcGVyLXBhZ2Ugc2Vzc2lvbiBpZCAodW5saWtlIGNvcmUncyBjYWxsSWQvdGFza0lkLCB3aGljaCByZXN0YXJ0IGFmdGVyIGxvYWRDb3JlKCkpLiAqL1xubGV0IHNlc3Npb25TZXEgPSAwO1xubGV0IGFjdGl2ZVNlc3Npb24gPSAwO1xubGV0IGNhbGxOYW1lID0gXCJcIjtcbmxldCB0aWNrZXIgPSAwO1xubGV0IHRyYWNlVGltZXIgPSAwO1xubGV0IHN0YXJ0ZWRBdCA9IG5vdygpO1xuY29uc3Qgc29ja2V0cyA9IG5ldyBNYXA8bnVtYmVyLCBXZWJTb2NrZXQ+KCk7XG4vKiogVGhlIHNvY2tldHMgdG8gdGhlIHRyYW5zY3JpcHRpb24gbW9kZWw6IHRoZWlyIGF1ZGlvIGlzIHRoZSBtb2RlbCdzIGFnYWluLCBzbyBpdCBpc24ndCBjb3VudGVkIG9yIGxvZ2dlZCB0d2ljZS4gKi9cbmNvbnN0IGNhcHRpb25Tb2NrZXRzID0gbmV3IFNldDxudW1iZXI+KCk7XG5jb25zdCBydW5zID0gbmV3IE1hcDxzdHJpbmcsIHsgYWJvcnQ6IEFib3J0Q29udHJvbGxlcjsgYWdlbnQ6IHN0cmluZzsgdGFza0lkOiBzdHJpbmcgfT4oKTtcbmludGVyZmFjZSBUYXNrVmlldyB7IGM6IENvbW1hbmQ7IHNpbmNlOiBudW1iZXI7IGVuZGVkOiBudW1iZXIgfCBudWxsOyB0aHJlYWQ/OiBzdHJpbmc7IHJlc3VsdElkPzogc3RyaW5nOyBhcHByb3ZhbD86IHsgY29tbWFuZDogc3RyaW5nIH0gfVxuY29uc3QgdGFza3MgPSBuZXcgTWFwPHN0cmluZywgVGFza1ZpZXc+KCk7XG5pbnRlcmZhY2UgUmVzdWx0RW50cnkge1xuICBpZDogc3RyaW5nO1xuICBhZ2VudDogc3RyaW5nO1xuICBsYWJlbDogc3RyaW5nO1xuICB0ZXh0OiBzdHJpbmc7XG4gIGZhaWxlZDogYm9vbGVhbjtcbiAgdGFza0lkPzogc3RyaW5nO1xuICBzZXNzaW9uSWQ6IG51bWJlcjtcbiAgY2FyZDogSFRNTEVsZW1lbnQ7XG4gIGhlYWQ6IEhUTUxCdXR0b25FbGVtZW50O1xuICBib2R5OiBIVE1MRWxlbWVudDtcbiAgbW9yZUJ0bjogSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIGZvbGxvd0J0bj86IEhUTUxCdXR0b25FbGVtZW50O1xuICByZWZSb3c6IEhUTUxCdXR0b25FbGVtZW50O1xufVxuY29uc3QgcmVzdWx0cyA9IG5ldyBNYXA8c3RyaW5nLCBSZXN1bHRFbnRyeT4oKTtcbmxldCBuZXh0UmVzdWx0U2VxID0gMDtcbmxldCBzaWRlRmlsdGVyOiBTaWRlRmlsdGVyID0gXCJhbGxcIjtcbmxldCB1bnJlYWRNb2JpbGVSZXN1bHRzID0gMDtcbmxldCBmbGFzaFRpbWVyID0gMDtcbmxldCBlYXJsaWVyQWN0aXZlQ291bnQgPSAwO1xubGV0IGVhcmxpZXJXYWl0aW5nQ291bnQgPSAwO1xubGV0IGNvdW50cyA9IHsgbWljOiAwLCBwbGF5OiAwLCBzZW50OiAwIH07XG5sZXQgZmFrZVR2TGV2ZWwgPSAxNTtcbmxldCBjb3JlU3RhdHVzID0gXCJpZGxlXCI7XG5sZXQgbXV0ZWQgPSBmYWxzZTtcbmxldCBob2xkaW5nID0gZmFsc2U7XG5jb25zdCBzY3JlZW5XYWtlTG9jayA9IG5ldyBTY3JlZW5XYWtlTG9jaygpO1xuLyoqIFdha2Ugd29yZCBsb29wIHN0YXRlOiBhcm1lZCBiZXR3ZWVuIGNhbGxzLCByZXF1ZXN0ZWQgYnkgY29yZSB3aGlsZSBkb3JtYW50L3NwZWFraW5nLCBvciBtaWQtaGFuZG9mZi4gKi9cbmxldCB3YWtlQXJtZWQgPSBmYWxzZTtcbmxldCBhcm1HZW4gPSAwO1xubGV0IGNvcmVXYW50c1dha2UgPSBmYWxzZTtcbi8qKiBXaGljaCBjYWxsIChvciAwIGZvciBpZGxlKSBvd25zIHRoZSB3YWtlIHdvcmtlcidzIGN1cnJlbnQgbGlzdGVuaW5nIHBlcmlvZC4gKi9cbmxldCB3YWtlUGVyaW9kQ2FsbElkOiBudW1iZXIgfCBudWxsID0gbnVsbDtcbmNvbnN0IHdha2VHYXRlID0gbmV3IFdha2VBdWRpb0dhdGUoKTtcbmxldCB3YWtlTG9hZGluZyA9IGZhbHNlO1xubGV0IHdha2VTdGFydGluZyA9IGZhbHNlO1xubGV0IHN0YXJ0aW5nQ2FsbCA9IGZhbHNlO1xubGV0IG9wZW5pbmdDaHVua3M6IFVpbnQ4QXJyYXlbXSA9IFtdO1xubGV0IG9wZW5pbmdCeXRlcyA9IDA7XG5jb25zdCBPUEVOSU5HX01BWF9CWVRFUyA9IDEwICogMzJfMDAwO1xubGV0IHdha2VMYXN0VGVsOiBXYWtlVGVsZW1ldHJ5IHwgbnVsbCA9IG51bGw7XG4vKiogV2hhdCB0aGUgc2Vzc2lvbiBvbiBzY3JlZW4gaXM6IGEgdm9pY2UgY2FsbCwgb3IgYSB0eXBlZCBjaGF0ICh0aGUgY29yZSdzIG1lZGl1bSBcInRleHRcIikuICovXG5sZXQgbWVkaXVtOiBcInZvaWNlXCIgfCBcInRleHRcIiA9IFwidm9pY2VcIjtcbi8qKiBUaGUgYWN0aXZlIHZvaWNlIGNhbGwncyBBUEkgKGBcImdlbWluaVwiYCwgYFwidmVydGV4XCJgLCBvciBgXCJncHQtbGl2ZVwiYCkuICovXG5sZXQgYWN0aXZlQXBpOiBcImdlbWluaVwiIHwgXCJ2ZXJ0ZXhcIiB8IFwiZ3B0LWxpdmVcIiA9IFwiZ2VtaW5pXCI7XG4vKiogUGVuZGluZyB2b2ljZS10cmlnZ2VyZWQgc3dpdGNoIHRvIGFub3RoZXIgdm9pY2UgcHJvdmlkZXIgb25jZSB0aGUgYnJpZWYgYWNrbm93bGVkZ2VtZW50IGZpbmlzaGVzLiAqL1xubGV0IHBlbmRpbmdTd2l0Y2hUaW1lciA9IDA7XG5sZXQgcGVuZGluZ1N3aXRjaFRhcmdldDogXCJnZW1pbmlcIiB8IFwiZ3B0LWxpdmVcIiB8IG51bGwgPSBudWxsO1xuLyoqIEEgY2hhdCdzIG1vZGVsIGlzIHdyaXRpbmcgaXRzIGFuc3dlci4gKi9cbmxldCB0aGlua2luZyA9IGZhbHNlO1xuLyoqIEEgY2hhdCdzIHJlcXVlc3RzIHRvIHRoZSB0ZXh0IG1vZGVsIHRoYXQgYXJlIHVuZGVyIHdheS4gKi9cbmNvbnN0IHJlcXVlc3RzID0gbmV3IE1hcDxudW1iZXIsIEFib3J0Q29udHJvbGxlcj4oKTtcbi8qKiBUaGUgbGFzdCBzZXNzaW9uIHdpbmRpbmcgZG93biAoaXRzIHRyYWNlIHNhdmVkLCB0aGUgY29yZSdzIGNhbGwgZGlzcG9zZWQpOiB0aGUgbmV4dCBzdGFydHMgYWZ0ZXIgaXQuICovXG5sZXQgZW5kaW5nOiBQcm9taXNlPHZvaWQ+ID0gUHJvbWlzZS5yZXNvbHZlKCk7XG5cbi8vIFRoZSBjb252ZXJzYXRpb24sIGtlcHQgc28gYSBuZXcgY2FsbCBjYW4gY2Fycnkgb24gZnJvbSBpdCAodGhlIGNvcmUncyBgaGlzdG9yeWAsIHJlY2FwcGVkIHRvIHRoZSBtb2RlbCkuXG5pbnRlcmZhY2UgQ2hhdExpbmUgeyByb2xlOiBcInVzZXJcIiB8IFwiYXNzaXN0YW50XCI7IHNwZWFrZXI/OiBzdHJpbmc7IHRleHQ6IHN0cmluZyB9XG5jb25zdCBISVNUT1JZID0gXCJ2b2ljZS5oaXN0b3J5XCI7XG5jb25zdCBISVNUT1JZX01BWF9BR0UgPSAxMiAqIDM2MDAgKiAxMDAwO1xubGV0IGNoYXQ6IENoYXRMaW5lW10gPSBbXTtcbi8qKiBUaGUgY29yZSdzIG51bWJlciBmb3IgdGhlIGxpbmUgdGhlIGxhc3Qgd29yZHMgd2VyZSByZW1lbWJlcmVkIG9uLCB1bnRpbCBzb21ldGhpbmcgZWxzZSBpcy4gKi9cbmxldCBsYXN0TGluZTogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG5cbmZ1bmN0aW9uIHJlbWVtYmVyKHJvbGU6IFwidXNlclwiIHwgXCJhc3Npc3RhbnRcIiwgdGV4dDogc3RyaW5nLCBzcGVha2VyPzogc3RyaW5nLCBqb2luID0gZmFsc2UpIHtcbiAgY29uc3QgbGFzdCA9IGNoYXQuYXQoLTEpO1xuICBpZiAoam9pbiAmJiBsYXN0ICYmIGxhc3Qucm9sZSA9PT0gcm9sZSAmJiBsYXN0LnNwZWFrZXIgPT09IHNwZWFrZXIpIGxhc3QudGV4dCArPSB0ZXh0O1xuICBlbHNlIGNoYXQucHVzaChzcGVha2VyID8geyByb2xlLCBzcGVha2VyLCB0ZXh0IH0gOiB7IHJvbGUsIHRleHQgfSk7XG4gIGlmIChjaGF0Lmxlbmd0aCA+IDIwMCkgY2hhdC5zcGxpY2UoMCwgY2hhdC5sZW5ndGggLSAyMDApO1xuICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShISVNUT1JZLCBKU09OLnN0cmluZ2lmeSh7IGF0OiBEYXRlLm5vdygpLCBjaGF0IH0pKTtcbn1cblxuZnVuY3Rpb24gc2F2ZWRIaXN0b3J5KCk6IENoYXRMaW5lW10ge1xuICB0cnkge1xuICAgIGNvbnN0IHNhdmVkID0gSlNPTi5wYXJzZShsb2NhbFN0b3JhZ2UuZ2V0SXRlbShISVNUT1JZKSA/PyBcIm51bGxcIik7XG4gICAgcmV0dXJuIHNhdmVkICYmIERhdGUubm93KCkgLSBzYXZlZC5hdCA8IEhJU1RPUllfTUFYX0FHRSAmJiBBcnJheS5pc0FycmF5KHNhdmVkLmNoYXQpID8gc2F2ZWQuY2hhdCA6IFtdO1xuICB9IGNhdGNoIHtcbiAgICByZXR1cm4gW107XG4gIH1cbn1cblxuLyoqIFR3by1ub3RlIGNoaW1lLCBQQ00xNiBtb25vIGF0IDI0IGtIeiwgYmFzZTY0LiAqL1xuZnVuY3Rpb24gdHdvTm90ZVRvbmUoZjE6IG51bWJlciwgZjI6IG51bWJlciwgbm90ZVNlYzogbnVtYmVyLCBhbXA6IG51bWJlcik6IHN0cmluZyB7XG4gIGNvbnN0IHJhdGUgPSAyNDAwMCwgbiA9IE1hdGgucm91bmQocmF0ZSAqIG5vdGVTZWMgKiAyKSwgaGFsZiA9IE1hdGgucm91bmQocmF0ZSAqIG5vdGVTZWMpLCBvdXQgPSBuZXcgSW50MTZBcnJheShuKTtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBuOyBpKyspIHtcbiAgICBjb25zdCBmaXJzdCA9IGkgPCBoYWxmO1xuICAgIGNvbnN0IHQgPSBpIC8gcmF0ZSwgZiA9IGZpcnN0ID8gZjEgOiBmMiwgbG9jYWwgPSBmaXJzdCA/IHQgOiB0IC0gbm90ZVNlYztcbiAgICBjb25zdCBlbnYgPSBNYXRoLm1pbigxLCBsb2NhbCAqIDYwLCAobm90ZVNlYyAtIGxvY2FsKSAqIDYwKTtcbiAgICBvdXRbaV0gPSBNYXRoLnJvdW5kKE1hdGguc2luKDIgKiBNYXRoLlBJICogZiAqIHQpICogTWF0aC5tYXgoMCwgZW52KSAqIGFtcCk7XG4gIH1cbiAgcmV0dXJuIGJ5dGVzVG9CYXNlNjQobmV3IFVpbnQ4QXJyYXkob3V0LmJ1ZmZlcikpO1xufVxuXG4vKiogVHdvIHJpc2luZyBub3Rlczogc29tZXRoaW5nIG9uIHRoZSBzY3JlZW4gbmVlZHMgdGhlIHVzZXIuICovXG5jb25zdCBBUFBST1ZBTF9UT05FID0gdHdvTm90ZVRvbmUoNjYwLCA4ODAsIDAuMTYsIDYwMDApO1xuLyoqIENyaXNwIHJpc2luZyBjaGltZTogdGhlIHdha2Ugd29yZCBmaXJlZCAoc3RhcnQgc2lnbmFsKS4gKi9cbmNvbnN0IFdBS0VfVE9ORSA9IHR3b05vdGVUb25lKDU4Ny4zMywgODgwLCAwLjExLCA1NTAwKTtcbi8qKiBTb2Z0IGZhbGxpbmcgY2hpbWU6IHRoZSBhdHRlbnRpb24gd2luZG93IGNsb3NlZCBhbmQgdGhlIGNhbGwgd2VudCBkb3JtYW50IChlbmQgc2lnbmFsKS4gKi9cbmNvbnN0IFNMRUVQX1RPTkUgPSB0d29Ob3RlVG9uZSg2NTkuMjUsIDQ5My44OCwgMC4xMSwgMzQwMCk7XG5cbi8vIExhdGVuY3k6IHRoZSBuZXR3b3JrJ3Mgcm91bmQgdHJpcCwgYW5kIGhvdyBsb25nIGFmdGVyIHRoZSB1c2VyIHN0b3BzIHRhbGtpbmcgdGhlIHJlcGx5IHN0YXJ0cy5cbmNvbnN0IG1ldHJpY3MgPSB7IHJ0dDogW10gYXMgbnVtYmVyW10sIHJlcGx5OiBbXSBhcyBudW1iZXJbXSwgbGFzdFZvaWNlOiAwLCBsYXN0UGxheTogMCwgcmVwbGllZDogdHJ1ZSB9O1xuXG5mdW5jdGlvbiBtZWRpYW4oeHM6IG51bWJlcltdKTogbnVtYmVyIHwgbnVsbCB7XG4gIGlmICh4cy5sZW5ndGggPT09IDApIHJldHVybiBudWxsO1xuICBjb25zdCBzID0gWy4uLnhzXS5zb3J0KChhLCBiKSA9PiBhIC0gYik7XG4gIHJldHVybiBzW01hdGguZmxvb3Iocy5sZW5ndGggLyAyKV07XG59XG5cbmZ1bmN0aW9uIHNob3dNZXRyaWNzKCkge1xuICBjb25zdCBwYXJ0czogc3RyaW5nW10gPSBbXTtcbiAgY29uc3QgcnR0ID0gbWVkaWFuKG1ldHJpY3MucnR0KTtcbiAgaWYgKHJ0dCAhPSBudWxsKSBwYXJ0cy5wdXNoKGAke01hdGgucm91bmQocnR0ICogMTAwMCl9IG1zYCk7XG4gIGNvbnN0IHJlcGx5ID0gbWVkaWFuKG1ldHJpY3MucmVwbHkpO1xuICBpZiAocmVwbHkgIT0gbnVsbCkgcGFydHMucHVzaChgcmVwbHkgJHttZXRyaWNzLnJlcGx5LmF0KC0xKSEudG9GaXhlZCgxKX1zICgke3JlcGx5LnRvRml4ZWQoMSl9cyBtZWQpYCk7XG4gIGNvbnN0IG91dCA9IGF1ZGlvLm91dHB1dExhdGVuY3k7XG4gIGlmIChvdXQgIT0gbnVsbCkgcGFydHMucHVzaChgYXVkaW8gJHtNYXRoLnJvdW5kKG91dCAqIDEwMDApfSBtc2ApO1xuICBsZXQgYnVmZmVyZWQgPSAwO1xuICBmb3IgKGNvbnN0IHdzIG9mIHNvY2tldHMudmFsdWVzKCkpIGJ1ZmZlcmVkICs9IHdzLmJ1ZmZlcmVkQW1vdW50O1xuICBpZiAoYnVmZmVyZWQgPiAzMl8wMDApIHBhcnRzLnB1c2goYHVwbG9hZCArJHsoYnVmZmVyZWQgLyAzMl8wMDApLnRvRml4ZWQoMSl9c2ApO1xuICAkKFwibWV0cmljc1wiKS50ZXh0Q29udGVudCA9IHBhcnRzLmpvaW4oXCIgXHUwMEI3IFwiKTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcGluZygpIHtcbiAgY29uc3QgdCA9IG5vdygpO1xuICB0cnkge1xuICAgIGF3YWl0IGZldGNoKFwiL3BpbmdcIiwgeyBjYWNoZTogXCJuby1zdG9yZVwiIH0pO1xuICAgIG1ldHJpY3MucnR0LnB1c2gobm93KCkgLSB0KTtcbiAgICBpZiAobWV0cmljcy5ydHQubGVuZ3RoID4gMTIpIG1ldHJpY3MucnR0LnNoaWZ0KCk7XG4gIH0gY2F0Y2gge31cbiAgc2hvd01ldHJpY3MoKTtcbn1cblxuLy8gVGhlbWUgJiBkZW5zaXR5LlxuXG5mdW5jdGlvbiBhcHBseVRoZW1lKGNob2ljZTogc3RyaW5nKSB7XG4gIGNvbnN0IHJvb3QgPSBkb2N1bWVudC5kb2N1bWVudEVsZW1lbnQ7XG4gIGlmIChjaG9pY2UgPT09IFwiZGFya1wiIHx8IGNob2ljZSA9PT0gXCJsaWdodFwiKSByb290LmRhdGFzZXQudGhlbWUgPSBjaG9pY2U7XG4gIGVsc2UgZGVsZXRlIHJvb3QuZGF0YXNldC50aGVtZTtcbiAgY29uc3QgZGFyayA9IGNob2ljZSA9PT0gXCJkYXJrXCIgfHwgKGNob2ljZSAhPT0gXCJsaWdodFwiICYmIG1hdGNoTWVkaWEoXCIocHJlZmVycy1jb2xvci1zY2hlbWU6IGRhcmspXCIpLm1hdGNoZXMpO1xuICBjb25zdCBtZXRhID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoXCJ0aGVtZS1jb2xvclwiKTtcbiAgaWYgKG1ldGEpIG1ldGEuc2V0QXR0cmlidXRlKFwiY29udGVudFwiLCBkYXJrID8gXCIjMGUwZjBmXCIgOiBcIiNmNmY1ZjBcIik7XG4gIGZvciAoY29uc3QgYnRuIG9mIEFycmF5LmZyb20oZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oXCIjdGhlbWUtcGlja2VyIGJ1dHRvblwiKSkpIHtcbiAgICBidG4uY2xhc3NMaXN0LnRvZ2dsZShcIm9uXCIsIGJ0bi5kYXRhc2V0LnRoZW1lID09PSAoY2hvaWNlIHx8IFwic3lzdGVtXCIpKTtcbiAgfVxufVxuXG5mdW5jdGlvbiBhcHBseURlbnNpdHkoY2hvaWNlOiBzdHJpbmcgfCBudWxsKSB7XG4gIGNvbnN0IGRlbnNpdHkgPSBub3JtYWxpemVEZW5zaXR5KGNob2ljZSk7XG4gIGNvbnN0IHJvb3QgPSBkb2N1bWVudC5kb2N1bWVudEVsZW1lbnQ7XG4gIGlmIChkZW5zaXR5ID09PSBcImNvbWZvcnRhYmxlXCIpIHJvb3QuZGF0YXNldC5kZW5zaXR5ID0gXCJjb21mb3J0YWJsZVwiO1xuICBlbHNlIGRlbGV0ZSByb290LmRhdGFzZXQuZGVuc2l0eTtcbiAgZm9yIChjb25zdCBidG4gb2YgQXJyYXkuZnJvbShkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsPEhUTUxCdXR0b25FbGVtZW50PihcIiNkZW5zaXR5LXBpY2tlciBidXR0b25cIikpKSB7XG4gICAgYnRuLmNsYXNzTGlzdC50b2dnbGUoXCJvblwiLCBidG4uZGF0YXNldC5kZW5zaXR5ID09PSBkZW5zaXR5KTtcbiAgfVxuICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoKCkgPT4gdXBkYXRlQWxsUmVzdWx0Q2xhbXBpbmcoKSk7XG59XG5cbi8vIFRoZSBzY3JlZW4uXG5cbmZ1bmN0aW9uIHNldENhbGxCdXR0b24obGl2ZTogYm9vbGVhbikge1xuICBjb25zdCBidG4gPSAkPEhUTUxCdXR0b25FbGVtZW50PihcImNhbGxcIik7XG4gIGJ0bi5jbGFzc0xpc3QudG9nZ2xlKFwibGl2ZVwiLCBsaXZlKTtcbiAgY29uc3QgbGFiZWwgPSBidG4ucXVlcnlTZWxlY3RvcihcIi5jYWxsLWxhYmVsXCIpO1xuICBpZiAobGFiZWwpIGxhYmVsLnRleHRDb250ZW50ID0gbGl2ZSA/IFwiSGFuZyB1cFwiIDogXCJDYWxsXCI7XG59XG5cbmZ1bmN0aW9uIHN5bmNSZXN1bWVCdXR0b25zKHNob3c6IGJvb2xlYW4pIHtcbiAgJChcInJlc3VtZVwiKS5oaWRkZW4gPSAhc2hvdztcbiAgJChcImhlcm8tcmVzdW1lXCIpLmhpZGRlbiA9ICFzaG93O1xufVxuXG5mdW5jdGlvbiBzeW5jQ29tcG9zZXIoKSB7XG4gIGNvbnN0IGlucHV0ID0gJDxIVE1MSW5wdXRFbGVtZW50PihcInRleHRcIik7XG4gIGNvbnN0IHRyaW1tZWQgPSBpbnB1dC52YWx1ZS50cmltKCk7XG4gICQoXCJzZW5kYnRuXCIpLmNsYXNzTGlzdC50b2dnbGUoXCJyZWFkeVwiLCB0cmltbWVkLmxlbmd0aCA+IDApO1xuICBjb25zdCBwYXJzZWQgPSBwYXJzZVByZWZpeCh0cmltbWVkKTtcbiAgJChcIm1vZGUtd3JhcFwiKS5kYXRhc2V0Lm1vZGUgPSBwYXJzZWQubW9kZSA/PyAkPEhUTUxTZWxlY3RFbGVtZW50PihcIm1vZGVcIikudmFsdWU7XG59XG5cbmZ1bmN0aW9uIGZvcm1hdENsb2NrKHNlY29uZHM6IG51bWJlcik6IHN0cmluZyB7XG4gIGNvbnN0IHRvdGFsID0gTWF0aC5tYXgoMCwgTWF0aC5mbG9vcihzZWNvbmRzKSk7XG4gIGNvbnN0IGggPSBNYXRoLmZsb29yKHRvdGFsIC8gMzYwMCk7XG4gIGNvbnN0IG0gPSBNYXRoLmZsb29yKCh0b3RhbCAlIDM2MDApIC8gNjApO1xuICBjb25zdCBzID0gdG90YWwgJSA2MDtcbiAgY29uc3QgcGFkID0gKG46IG51bWJlcikgPT4gU3RyaW5nKG4pLnBhZFN0YXJ0KDIsIFwiMFwiKTtcbiAgcmV0dXJuIGggPiAwID8gYCR7aH06JHtwYWQobSl9OiR7cGFkKHMpfWAgOiBgJHtwYWQobSl9OiR7cGFkKHMpfWA7XG59XG5cbmNvbnN0IFZJWl9XRUlHSFRTID0gWzAuNDgsIDAuODYsIDEuMCwgMC43OCwgMC40NF07XG5mdW5jdGlvbiB1cGRhdGVWaXN1YWxpemVyKG1vZGU6IHN0cmluZywgbGV2ZWw6IG51bWJlcikge1xuICBjb25zdCB2aXogPSAkKFwidml6XCIpO1xuICB2aXouZGF0YXNldC5tb2RlID0gbW9kZTtcbiAgY29uc3QgYmFycyA9IHZpei5jaGlsZHJlbjtcbiAgaWYgKG1vZGUgPT09IFwibGlzdGVuaW5nXCIgfHwgbW9kZSA9PT0gXCJ3b3JraW5nXCIpIHtcbiAgICBjb25zdCBlbmVyZ3kgPSBNYXRoLm1pbigxLCBsZXZlbCAqIDE0KTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGJhcnMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGggPSAwLjI0ICsgZW5lcmd5ICogVklaX1dFSUdIVFNbaV0gKiAwLjc2O1xuICAgICAgKGJhcnNbaV0gYXMgSFRNTEVsZW1lbnQpLnN0eWxlLnRyYW5zZm9ybSA9IGBzY2FsZVkoJHtoLnRvRml4ZWQoMil9KWA7XG4gICAgfVxuICB9IGVsc2Uge1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgYmFycy5sZW5ndGg7IGkrKykgKGJhcnNbaV0gYXMgSFRNTEVsZW1lbnQpLnN0eWxlLnRyYW5zZm9ybSA9IFwiXCI7XG4gIH1cbn1cblxuLyoqIEEgc3lzdGVtIG5vdGlmaWNhdGlvbiB3aGlsZSB0aGUgcGFnZSBpcyBoaWRkZW46IGEgdGFzayBmaW5pc2hlZCwgb3Igb25lIG5lZWRzIHRoZSB1c2VyLiAqL1xuZnVuY3Rpb24gbm90aWZ5KHRpdGxlOiBzdHJpbmcsIGJvZHk6IHN0cmluZykge1xuICBpZiAoIWRvY3VtZW50LmhpZGRlbiB8fCAhKFwiTm90aWZpY2F0aW9uXCIgaW4gd2luZG93KSB8fCBOb3RpZmljYXRpb24ucGVybWlzc2lvbiAhPT0gXCJncmFudGVkXCIpIHJldHVybjtcbiAgdHJ5IHtcbiAgICBjb25zdCBuID0gbmV3IE5vdGlmaWNhdGlvbih0aXRsZSwgeyBib2R5OiBib2R5LnNsaWNlKDAsIDE4MCksIGljb246IFwiL3dlYi9pY29ucy9pY29uLTE5Mi5wbmdcIiwgdGFnOiB0aXRsZSB9KTtcbiAgICBuLm9uY2xpY2sgPSAoKSA9PiB7IHdpbmRvdy5mb2N1cygpOyBuLmNsb3NlKCk7IH07XG4gIH0gY2F0Y2gge1xuICAgIC8vIFBob25lcyB3YW50IG5vdGlmaWNhdGlvbnMgZnJvbSBhIHNlcnZpY2Ugd29ya2VyOyB0aGUgcGFnZSBoYXMgbm9uZS5cbiAgfVxufVxuXG5mdW5jdGlvbiB0b2FzdCh0ZXh0OiBzdHJpbmcpIHtcbiAgY29uc3QgdCA9ICQoXCJ0b2FzdFwiKTtcbiAgdC50ZXh0Q29udGVudCA9IHRleHQ7XG4gIHQuY2xhc3NMaXN0LmFkZChcIm9uXCIpO1xuICBjbGVhclRpbWVvdXQoKHRvYXN0IGFzIGFueSkudGltZXIpO1xuICAodG9hc3QgYXMgYW55KS50aW1lciA9IHNldFRpbWVvdXQoKCkgPT4gdC5jbGFzc0xpc3QucmVtb3ZlKFwib25cIiksIDE4MDApO1xufVxuXG5mdW5jdGlvbiBsb2coa2luZDogc3RyaW5nLCB0ZXh0OiBzdHJpbmcsIGNscyA9IFwiXCIpIHtcbiAgY29uc3QgcGFuZSA9ICQoXCJsb2dcIik7XG4gIGNvbnN0IHJvdyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJkaXZcIik7XG4gIHJvdy5jbGFzc05hbWUgPSBgcm93ICR7Y2xzfWA7XG4gIHJvdy5pbm5lckhUTUwgPSBgPHNwYW4gY2xhc3M9XCJ0XCI+JHsobm93KCkgLSBzdGFydGVkQXQpLnRvRml4ZWQoMil9PC9zcGFuPjxzcGFuIGNsYXNzPVwia1wiPiR7a2luZH08L3NwYW4+YDtcbiAgY29uc3QgYm9keSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJzcGFuXCIpO1xuICBib2R5LmNsYXNzTmFtZSA9IFwiYlwiO1xuICBib2R5LnRleHRDb250ZW50ID0gdGV4dDtcbiAgcm93LmFwcGVuZChib2R5KTtcbiAgY29uc3Qgc3RpY2sgPSBwYW5lLnNjcm9sbFRvcCArIHBhbmUuY2xpZW50SGVpZ2h0ID49IHBhbmUuc2Nyb2xsSGVpZ2h0IC0gMzA7XG4gIHBhbmUuYXBwZW5kKHJvdyk7XG4gIHdoaWxlIChwYW5lLmNoaWxkRWxlbWVudENvdW50ID4gMzAwMCkgcGFuZS5maXJzdEVsZW1lbnRDaGlsZCEucmVtb3ZlKCk7XG4gIGlmIChzdGljaykgcGFuZS5zY3JvbGxUb3AgPSBwYW5lLnNjcm9sbEhlaWdodDtcbn1cblxuLyoqIEEgZnJhbWUgZnJvbSBvciB0byB0aGUgdm9pY2UgbW9kZWwsIHdpdGggYXVkaW8gY3V0IG91dCwgc2hvcnQgZW5vdWdoIHRvIHJlYWQuICovXG5mdW5jdGlvbiBicmllZihkYXRhOiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gZGF0YS5yZXBsYWNlKC9cIihkYXRhfGF1ZGlvfGRlbHRhKVwiOlwiW0EtWmEtejAtOSsvPV17NDAsfVwiL2csIChtLCBrKSA9PiBgXCIke2t9XCI6XCJcdTIwMjYke01hdGgucm91bmQoKChtLmxlbmd0aCAtIGsubGVuZ3RoIC0gNSkgKiAzKSAvIDQpfSBieXRlc1wiYCkuc2xpY2UoMCwgNjAwKTtcbn1cblxuZnVuY3Rpb24gZXNjYXBlSHRtbCh0ZXh0OiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gdGV4dC5yZXBsYWNlKC9bJjw+XCInXS9nLCAoYykgPT4gKHsgXCImXCI6IFwiJmFtcDtcIiwgXCI8XCI6IFwiJmx0O1wiLCBcIj5cIjogXCImZ3Q7XCIsICdcIic6IFwiJnF1b3Q7XCIsIFwiJ1wiOiBcIiYjMzk7XCIgfSlbY10hKTtcbn1cblxuLyoqIEEgbGl0dGxlIE1hcmtkb3duLCBzYWZlbHk6IGNvZGUsIGJvbGQsIGxpbmtzLCBsaXN0cyBhbmQgaGVhZGluZ3MsIHRoZSByZXN0IGFzIHRleHQuICovXG5mdW5jdGlvbiBtYXJrZG93bih0ZXh0OiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCBibG9ja3MgPSBlc2NhcGVIdG1sKHRleHQudHJpbSgpKS5zcGxpdCgvYGBgKD86XFx3Kyk/XFxuPy8pO1xuICByZXR1cm4gYmxvY2tzLm1hcCgoYmxvY2ssIGkpID0+IHtcbiAgICBpZiAoaSAlIDIgPT09IDEpIHJldHVybiBgPHByZT48Y29kZT4ke2Jsb2NrLnJlcGxhY2UoL1xcbiQvLCBcIlwiKX08L2NvZGU+PC9wcmU+YDtcbiAgICBjb25zdCBpbmxpbmUgPSAoczogc3RyaW5nKSA9PiBzXG4gICAgICAucmVwbGFjZSgvYChbXmBcXG5dKylgL2csIFwiPGNvZGU+JDE8L2NvZGU+XCIpXG4gICAgICAucmVwbGFjZSgvXFwqXFwqKFteKlxcbl0rKVxcKlxcKi9nLCBcIjxiPiQxPC9iPlwiKVxuICAgICAgLnJlcGxhY2UoL1xcWyhbXlxcXVxcbl0rKVxcXVxcKChodHRwcz86XFwvXFwvW15cXHMpXSspXFwpL2csICc8YSBocmVmPVwiJDJcIiB0YXJnZXQ9XCJfYmxhbmtcIiByZWw9XCJub29wZW5lclwiPiQxPC9hPicpXG4gICAgICAucmVwbGFjZSgvKF58W1xccyhdKShodHRwcz86XFwvXFwvW15cXHM8KV0rKS9nLCAnJDE8YSBocmVmPVwiJDJcIiB0YXJnZXQ9XCJfYmxhbmtcIiByZWw9XCJub29wZW5lclwiPiQyPC9hPicpO1xuICAgIGxldCBodG1sID0gXCJcIjtcbiAgICBsZXQgbGlzdDogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gICAgZm9yIChjb25zdCByYXcgb2YgYmxvY2suc3BsaXQoXCJcXG5cIikpIHtcbiAgICAgIGNvbnN0IGl0ZW0gPSByYXcubWF0Y2goL15cXHMqKD86Wy0qXHUyMDIyXXwoXFxkKylbLildKVxccysoLiopJC8pO1xuICAgICAgaWYgKGl0ZW0pIHtcbiAgICAgICAgY29uc3Qga2luZCA9IGl0ZW1bMV0gPyBcIm9sXCIgOiBcInVsXCI7XG4gICAgICAgIGlmIChsaXN0ICE9PSBraW5kKSB7IGlmIChsaXN0KSBodG1sICs9IGA8LyR7bGlzdH0+YDsgaHRtbCArPSBgPCR7a2luZH0+YDsgbGlzdCA9IGtpbmQ7IH1cbiAgICAgICAgaHRtbCArPSBgPGxpPiR7aW5saW5lKGl0ZW1bMl0pfTwvbGk+YDtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICBpZiAobGlzdCkgeyBodG1sICs9IGA8LyR7bGlzdH0+YDsgbGlzdCA9IG51bGw7IH1cbiAgICAgIGNvbnN0IGhlYWRpbmcgPSByYXcubWF0Y2goL14jezEsNn1cXHMrKC4qKSQvKTtcbiAgICAgIGh0bWwgKz0gaGVhZGluZyA/IGA8ZGl2IGNsYXNzPVwibWQtaFwiPiR7aW5saW5lKGhlYWRpbmdbMV0pfTwvZGl2PmAgOiByYXcudHJpbSgpID09PSBcIlwiID8gXCI8YnI+XCIgOiBgJHtpbmxpbmUocmF3KX08YnI+YDtcbiAgICB9XG4gICAgaWYgKGxpc3QpIGh0bWwgKz0gYDwvJHtsaXN0fT5gO1xuICAgIHJldHVybiBodG1sLnJlcGxhY2UoLyg8YnI+KSskLywgXCJcIik7XG4gIH0pLmpvaW4oXCJcIik7XG59XG5cbmNvbnN0IHRyYW5zY3JpcHRTY3JvbGwgPSBuZXcgQXV0b1Njcm9sbGVyKCQoXCJ0cmFuc2NyaXB0XCIpLCB7XG4gIG9uSnVtcENoYW5nZTogKHNob3cpID0+IHsgJChcImp1bXBib3R0b21cIikuaGlkZGVuID0gIXNob3c7IH0sXG4gIGlzRW1wdHk6ICgpID0+ICEkKFwiZW1wdHlcIikuaGlkZGVuLFxufSk7XG5cbmZ1bmN0aW9uIHNjcm9sbERvd24oZm9yY2UgPSBmYWxzZSkge1xuICB0cmFuc2NyaXB0U2Nyb2xsLm9uQ29udGVudChmb3JjZSk7XG59XG5cbi8qKiBUaGUgY29yZSdzIG51bWJlciBmb3IgdGhlIGxpbmUgdGhlIGxhc3Qgcm93IHNob3dzLCB1bnRpbCBhbm90aGVyIHJvdyBmb2xsb3dzIGl0LiAqL1xubGV0IG9wZW5MaW5lOiBudW1iZXIgfCBudWxsID0gbnVsbDtcblxuZnVuY3Rpb24gYXNzaXN0YW50U3BlYWtlcigpOiBzdHJpbmcge1xuICByZXR1cm4gbWVkaXVtID09PSBcInZvaWNlXCIgJiYgYWN0aXZlQXBpID09PSBcImdwdC1saXZlXCIgPyBcIkdQVC1MaXZlXCIgOiBcIkdlbWluaVwiO1xufVxuXG4vKiogV29yZHMgZ28gb24gdGhlIHJvdyB0aGUgY29yZSBzYXlzIHRoZXkgYmVsb25nIHRvOiBpdCBzdGFydHMgYSBuZXcgbGluZSBmb3IgZWFjaCB0dXJuLCBob3dldmVyIGxvbmcgdGhlIGdhcC4gKi9cbmZ1bmN0aW9uIHRyYW5zY3JpcHQocm9sZTogXCJ1c2VyXCIgfCBcImFzc2lzdGFudFwiLCB0ZXh0OiBzdHJpbmcsIGxpbmU6IG51bWJlcikge1xuICAkKFwiZW1wdHlcIikuaGlkZGVuID0gdHJ1ZTtcbiAgY29uc3QgcGFuZSA9ICQoXCJ0cmFuc2NyaXB0XCIpO1xuICBjb25zdCBsYXN0ID0gcGFuZS5sYXN0RWxlbWVudENoaWxkIGFzIEhUTUxFbGVtZW50IHwgbnVsbDtcbiAgaWYgKG9wZW5MaW5lID09PSBsaW5lICYmIGxhc3QgJiYgbGFzdC5kYXRhc2V0LnJvbGUgPT09IHJvbGUpIGxhc3QucXVlcnlTZWxlY3RvcihcIi50ZXh0XCIpIS50ZXh0Q29udGVudCArPSB0ZXh0O1xuICBlbHNlIHtcbiAgICBjb25zdCByb3cgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICAgIHJvdy5jbGFzc05hbWUgPSBgbGluZSAke3JvbGV9YDtcbiAgICByb3cuZGF0YXNldC5yb2xlID0gcm9sZTtcbiAgICByb3cuaW5uZXJIVE1MID0gYDxzcGFuIGNsYXNzPVwid2hvXCI+JHtyb2xlID09PSBcInVzZXJcIiA/IFwiWW91XCIgOiBhc3Npc3RhbnRTcGVha2VyKCl9PC9zcGFuPjxzcGFuIGNsYXNzPVwidGV4dFwiPjwvc3Bhbj5gO1xuICAgIHJvdy5xdWVyeVNlbGVjdG9yKFwiLnRleHRcIikhLnRleHRDb250ZW50ID0gdGV4dC50cmltU3RhcnQoKTtcbiAgICBwYW5lLmFwcGVuZChyb3cpO1xuICAgIG9wZW5MaW5lID0gbGluZTtcbiAgfVxuICBzY3JvbGxEb3duKCk7XG59XG5cbi8qKlxuICogVGhlIHdvcmRzIHRoZSB1c2VyIGlzIHNheWluZywgYmVmb3JlIHRoZSBtb2RlbCBoYXMgdHJhbnNjcmliZWQgdGhlbTogYSBmYWludCByb3cgdGhhdCBzdGF5cyBsYXN0XG4gKiBvbiBzY3JlZW4gKGl0cyBDU1MgYG9yZGVyYCkgYW5kIGZpcnN0IGluIHRoZSBwYW5lLCBzbyB0aGUgbGluZXMgYWZ0ZXIgaXQgam9pbiB1cCBhcyBiZWZvcmUuXG4gKi9cbmZ1bmN0aW9uIGNhcHRpb24odGV4dDogc3RyaW5nIHwgbnVsbCkge1xuICBjb25zdCBwYW5lID0gJChcInRyYW5zY3JpcHRcIik7XG4gIGxldCByb3cgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChcImNhcHRpb25cIik7XG4gIGlmICh0ZXh0ID09IG51bGwpIHsgcm93Py5yZW1vdmUoKTsgc2Nyb2xsRG93bigpOyByZXR1cm47IH1cbiAgJChcImVtcHR5XCIpLmhpZGRlbiA9IHRydWU7XG4gIGlmICghcm93KSB7XG4gICAgcm93ID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImRpdlwiKTtcbiAgICByb3cuaWQgPSBcImNhcHRpb25cIjtcbiAgICByb3cuY2xhc3NOYW1lID0gXCJsaW5lIHVzZXIgY2FwdGlvblwiO1xuICAgIHJvdy5pbm5lckhUTUwgPSBgPHNwYW4gY2xhc3M9XCJ3aG9cIj5Zb3U8L3NwYW4+PHNwYW4gY2xhc3M9XCJ0ZXh0XCI+PC9zcGFuPmA7XG4gICAgcGFuZS5wcmVwZW5kKHJvdyk7XG4gIH1cbiAgcm93LnF1ZXJ5U2VsZWN0b3IoXCIudGV4dFwiKSEudGV4dENvbnRlbnQgPSB0ZXh0O1xuICBzY3JvbGxEb3duKCk7XG59XG5cbmZ1bmN0aW9uIG5vdGUodGV4dDogc3RyaW5nKSB7XG4gICQoXCJlbXB0eVwiKS5oaWRkZW4gPSB0cnVlO1xuICBjb25zdCByb3cgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICByb3cuY2xhc3NOYW1lID0gXCJsaW5lIG5vdGVcIjtcbiAgcm93LnRleHRDb250ZW50ID0gdGV4dDtcbiAgJChcInRyYW5zY3JpcHRcIikuYXBwZW5kKHJvdyk7XG4gIG9wZW5MaW5lID0gbnVsbDtcbiAgc2Nyb2xsRG93bigpO1xufVxuXG4vLyBBZ2VudCBoYW5kb2ZmIHJlc3VsdHM6IGNvbXBhY3QgMS1saW5lIHJlZmVyZW5jZSBpbiB0aGUgdm9pY2Ugc3RyZWFtICsgZnVsbCBjb2xsYXBzaWJsZSBjYXJkIGluIHRoZSByaWdodCBwYW5lLlxuXG5mdW5jdGlvbiByZXN1bHRDbGFtcFB4KGVsOiBIVE1MRWxlbWVudCk6IG51bWJlciB7XG4gIGNvbnN0IHJhdyA9IGdldENvbXB1dGVkU3R5bGUoZWwpLmdldFByb3BlcnR5VmFsdWUoXCItLXJlcy1jbGFtcC1tYXhcIikudHJpbSgpO1xuICBjb25zdCBuID0gTnVtYmVyLnBhcnNlRmxvYXQocmF3KTtcbiAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZShuKSAmJiBuID4gMCA/IG4gOiA2NDtcbn1cblxuZnVuY3Rpb24gc3luY0V4cGFuZEFsbEJ1dHRvbigpIHtcbiAgY29uc3QgY2xhbXBlZCA9IFsuLi5yZXN1bHRzLnZhbHVlcygpXS5maWx0ZXIoKHIpID0+IHIuY2FyZC5jbGFzc0xpc3QuY29udGFpbnMoXCJjbGFtcGVkXCIpKTtcbiAgY29uc3QgYnRuID0gJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJ0b2dnbGUtYWxsLXJlc3VsdHNcIik7XG4gIGJ0bi5oaWRkZW4gPSBjbGFtcGVkLmxlbmd0aCA9PT0gMDtcbiAgaWYgKGNsYW1wZWQubGVuZ3RoID09PSAwKSByZXR1cm47XG4gIGNvbnN0IGFueUNvbGxhcHNlZCA9IGNsYW1wZWQuc29tZSgocikgPT4gIXIuY2FyZC5jbGFzc0xpc3QuY29udGFpbnMoXCJvcGVuXCIpKTtcbiAgYnRuLnRleHRDb250ZW50ID0gYW55Q29sbGFwc2VkID8gXCJFeHBhbmQgYWxsXCIgOiBcIkNvbGxhcHNlIGFsbFwiO1xufVxuXG5mdW5jdGlvbiBzZXRSZXN1bHRPcGVuKGVudHJ5OiBSZXN1bHRFbnRyeSwgb3BlbjogYm9vbGVhbikge1xuICBjb25zdCBjbGFtcGVkID0gZW50cnkuY2FyZC5jbGFzc0xpc3QuY29udGFpbnMoXCJjbGFtcGVkXCIpO1xuICBjb25zdCBuZXh0ID0gY2xhbXBlZCAmJiBvcGVuO1xuICBlbnRyeS5jYXJkLmNsYXNzTGlzdC50b2dnbGUoXCJvcGVuXCIsIG5leHQpO1xuICBlbnRyeS5oZWFkLnNldEF0dHJpYnV0ZShcImFyaWEtZXhwYW5kZWRcIiwgU3RyaW5nKCFjbGFtcGVkIHx8IG5leHQpKTtcbiAgZW50cnkubW9yZUJ0bi50ZXh0Q29udGVudCA9IG5leHQgPyBcIlNob3cgbGVzc1wiIDogXCJTaG93IG1vcmVcIjtcbiAgc3luY0V4cGFuZEFsbEJ1dHRvbigpO1xufVxuXG5mdW5jdGlvbiB1cGRhdGVSZXN1bHRDbGFtcGluZyhlbnRyeTogUmVzdWx0RW50cnkpIHtcbiAgaWYgKGVudHJ5LmJvZHkub2Zmc2V0UGFyZW50ID09PSBudWxsKSByZXR1cm47XG4gIC8vIFVuY2xhbXBlZCBjYXJkcyBoYXZlIG5vIG1heC1oZWlnaHQsIHNvIHNjcm9sbEhlaWdodCBpcyBhbHdheXMgdGhlIGZ1bGwgbmF0dXJhbCBoZWlnaHQuXG4gIGNvbnN0IG92ZXJmbG93cyA9IGVudHJ5LmJvZHkuc2Nyb2xsSGVpZ2h0ID4gcmVzdWx0Q2xhbXBQeChlbnRyeS5jYXJkKSArIDQ7XG4gIGVudHJ5LmNhcmQuY2xhc3NMaXN0LnRvZ2dsZShcImNsYW1wZWRcIiwgb3ZlcmZsb3dzKTtcbiAgaWYgKCFvdmVyZmxvd3MpIGVudHJ5LmNhcmQuY2xhc3NMaXN0LnJlbW92ZShcIm9wZW5cIik7XG4gIGVudHJ5Lm1vcmVCdG4uaGlkZGVuID0gIW92ZXJmbG93cztcbiAgY29uc3QgaXNPcGVuID0gZW50cnkuY2FyZC5jbGFzc0xpc3QuY29udGFpbnMoXCJvcGVuXCIpO1xuICBlbnRyeS5tb3JlQnRuLnRleHRDb250ZW50ID0gaXNPcGVuID8gXCJTaG93IGxlc3NcIiA6IFwiU2hvdyBtb3JlXCI7XG4gIGVudHJ5LmhlYWQuc2V0QXR0cmlidXRlKFwiYXJpYS1leHBhbmRlZFwiLCBTdHJpbmcoIW92ZXJmbG93cyB8fCBpc09wZW4pKTtcbn1cblxuZnVuY3Rpb24gdXBkYXRlQWxsUmVzdWx0Q2xhbXBpbmcoKSB7XG4gIGZvciAoY29uc3QgZW50cnkgb2YgcmVzdWx0cy52YWx1ZXMoKSkgdXBkYXRlUmVzdWx0Q2xhbXBpbmcoZW50cnkpO1xuICBzeW5jRXhwYW5kQWxsQnV0dG9uKCk7XG59XG5cbmZ1bmN0aW9uIHN5bmNSZXN1bHRGb2xsb3dVcEJ1dHRvbnMoKSB7XG4gIGZvciAoY29uc3QgZW50cnkgb2YgcmVzdWx0cy52YWx1ZXMoKSkge1xuICAgIGlmICghZW50cnkuZm9sbG93QnRuKSBjb250aW51ZTtcbiAgICBjb25zdCBjYW5Gb2xsb3cgPSBjYW5Gb2xsb3dVcFJlc3VsdChlbnRyeS5zZXNzaW9uSWQsIGFjdGl2ZVNlc3Npb24sIEJvb2xlYW4oZW50cnkudGFza0lkICYmIHRhc2tzLmhhcyhlbnRyeS50YXNrSWQpKSk7XG4gICAgZW50cnkuZm9sbG93QnRuLmhpZGRlbiA9ICFjYW5Gb2xsb3c7XG4gICAgaWYgKCFjYW5Gb2xsb3cpIGVudHJ5LmNhcmQucXVlcnlTZWxlY3RvcihcImZvcm1cIik/LnJlbW92ZSgpO1xuICB9XG59XG5cbmZ1bmN0aW9uIGNsZWFyVW5yZWFkSWZSZXN1bHRzVmlzaWJsZSgpIHtcbiAgaWYgKHVucmVhZE1vYmlsZVJlc3VsdHMgPT09IDApIHJldHVybjtcbiAgY29uc3QgZHJhd2VyT3BlbiA9IGRvY3VtZW50LmJvZHkuY2xhc3NMaXN0LmNvbnRhaW5zKFwidGFza3Mtb3BlblwiKTtcbiAgaWYgKHNob3VsZENsZWFyVW5yZWFkUmVzdWx0cyhtb2JpbGVMYXlvdXQubWF0Y2hlcywgZHJhd2VyT3Blbiwgc2lkZUZpbHRlcikpIHtcbiAgICB1bnJlYWRNb2JpbGVSZXN1bHRzID0gMDtcbiAgICB1cGRhdGVUYXNrQ2hyb21lKCk7XG4gIH1cbn1cblxuZnVuY3Rpb24gZm9jdXNSZXN1bHQoaWQ6IHN0cmluZykge1xuICBjb25zdCBlbnRyeSA9IHJlc3VsdHMuZ2V0KGlkKTtcbiAgaWYgKCFlbnRyeSkgcmV0dXJuO1xuICBpZiAoc2lkZUZpbHRlciA9PT0gXCJhY3RpdmVcIikgc2V0U2lkZUZpbHRlcihcImFsbFwiKTtcbiAgaWYgKG1vYmlsZUxheW91dC5tYXRjaGVzKSBzZXRUYXNrc09wZW4odHJ1ZSk7XG4gIHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB7XG4gICAgdXBkYXRlUmVzdWx0Q2xhbXBpbmcoZW50cnkpO1xuICAgIGlmIChlbnRyeS5jYXJkLmNsYXNzTGlzdC5jb250YWlucyhcImNsYW1wZWRcIikpIHNldFJlc3VsdE9wZW4oZW50cnksIHRydWUpO1xuICAgIGZvciAoY29uc3QgciBvZiByZXN1bHRzLnZhbHVlcygpKSByLmNhcmQuY2xhc3NMaXN0LnJlbW92ZShcImZsYXNoXCIpO1xuICAgIHZvaWQgZW50cnkuY2FyZC5vZmZzZXRXaWR0aDtcbiAgICBlbnRyeS5jYXJkLmNsYXNzTGlzdC5hZGQoXCJmbGFzaFwiKTtcbiAgICBjbGVhclRpbWVvdXQoZmxhc2hUaW1lcik7XG4gICAgZmxhc2hUaW1lciA9IHdpbmRvdy5zZXRUaW1lb3V0KCgpID0+IGVudHJ5LmNhcmQuY2xhc3NMaXN0LnJlbW92ZShcImZsYXNoXCIpLCAxNDAwKTtcbiAgICBlbnRyeS5jYXJkLnNjcm9sbEludG9WaWV3KHsgYmVoYXZpb3I6IFwic21vb3RoXCIsIGJsb2NrOiBcIm5lYXJlc3RcIiB9KTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlc3VsdChhZ2VudDogc3RyaW5nLCBsYWJlbDogc3RyaW5nLCB0ZXh0OiBzdHJpbmcsIGZhaWxlZCA9IGZhbHNlLCB0YXNrSWQ/OiBzdHJpbmcsIHNlc3Npb25JZCA9IGFjdGl2ZVNlc3Npb24pOiBzdHJpbmcge1xuICAkKFwiZW1wdHlcIikuaGlkZGVuID0gdHJ1ZTtcbiAgY29uc3QgaWQgPSBgcmVzLSR7KytuZXh0UmVzdWx0U2VxfWA7XG4gIGNvbnN0IHdobyA9IGFnZW50ID09PSBcInQzXCIgPyBcIlQzXCIgOiBcIkhlcm1lc1wiO1xuICBjb25zdCBhZ2VudENscyA9IGFnZW50ID09PSBcInQzXCIgPyBcInQzXCIgOiBcIlwiO1xuICBjb25zdCBzbmlwcGV0ID0gcGxhaW5QcmV2aWV3KHRleHQsIDE2MCkgfHwgXCIoZW1wdHkgcmVzcG9uc2UpXCI7XG5cbiAgLy8gMS4gQ29tcGFjdCBpbmxpbmUgaGFuZG9mZiBtYXJrZXIgaW4gdGhlIHZvaWNlIHRyYW5zY3JpcHQgc28gY2hyb25vbG9naWNhbCBjb250ZXh0IHN0YXlzIGludGFjdFxuICAvLyB3aXRob3V0IG11bHRpLXBhcmFncmFwaCByZXNwb25zZXMgcHVzaGluZyB2b2ljZSB0dXJucyBvZmYgc2NyZWVuLlxuICBjb25zdCByZWZSb3cgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiYnV0dG9uXCIpO1xuICByZWZSb3cudHlwZSA9IFwiYnV0dG9uXCI7XG4gIHJlZlJvdy5jbGFzc05hbWUgPSBgbGluZSBoYW5kb2ZmICR7YWdlbnRDbHN9ICR7ZmFpbGVkID8gXCJmYWlsZWRcIiA6IFwiXCJ9YC50cmltKCk7XG4gIHJlZlJvdy5kYXRhc2V0LnJlc3VsdElkID0gaWQ7XG4gIHJlZlJvdy5pbm5lckhUTUwgPVxuICAgIGA8c3BhbiBjbGFzcz1cImJhZGdlICR7YWdlbnRDbHN9XCI+JHt3aG99PC9zcGFuPmAgK1xuICAgIGA8c3BhbiBjbGFzcz1cImhhbmRvZmYtbGFiZWxcIj4ke2VzY2FwZUh0bWwobGFiZWwpfTwvc3Bhbj5gICtcbiAgICBgPHNwYW4gY2xhc3M9XCJoYW5kb2ZmLXNuaXBwZXRcIj4ke2VzY2FwZUh0bWwoc25pcHBldCl9PC9zcGFuPmAgK1xuICAgIGA8c3BhbiBjbGFzcz1cImhhbmRvZmYtY3VlXCI+JHtmYWlsZWQgPyBcIkZhaWxlZFwiIDogXCJPcGVuIFx1MjE5N1wifTwvc3Bhbj5gO1xuICByZWZSb3cub25jbGljayA9ICgpID0+IGZvY3VzUmVzdWx0KGlkKTtcbiAgJChcInRyYW5zY3JpcHRcIikuYXBwZW5kKHJlZlJvdyk7XG4gIG9wZW5MaW5lID0gbnVsbDtcbiAgc2Nyb2xsRG93bigpO1xuXG4gIC8vIDIuIFRydW5jYXRlZCwgZXhwYW5kYWJsZSByZXN1bHQgY2FyZCBpbiB0aGUgcmlnaHQtaGFuZCBBZ2VudCBXb3Jrc3BhY2UgKG5ld2VzdCBmaXJzdCkuXG4gIGNvbnN0IGNhcmQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiYXJ0aWNsZVwiKTtcbiAgY2FyZC5jbGFzc05hbWUgPSBgcmVzLWNhcmQgJHthZ2VudENsc30gJHtmYWlsZWQgPyBcImZhaWxlZFwiIDogXCJcIn1gLnRyaW0oKTtcbiAgY2FyZC5kYXRhc2V0LnJlc3VsdElkID0gaWQ7XG5cbiAgY29uc3QgaGVhZCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJidXR0b25cIik7XG4gIGhlYWQudHlwZSA9IFwiYnV0dG9uXCI7XG4gIGhlYWQuY2xhc3NOYW1lID0gXCJyZXMtaGVhZFwiO1xuICBoZWFkLnNldEF0dHJpYnV0ZShcImFyaWEtZXhwYW5kZWRcIiwgXCJ0cnVlXCIpO1xuICBoZWFkLmlubmVySFRNTCA9XG4gICAgYDxzcGFuIGNsYXNzPVwiYmFkZ2UgJHthZ2VudENsc31cIj4ke3dob308L3NwYW4+YCArXG4gICAgYDxzcGFuIGNsYXNzPVwicmVzLWxhYmVsXCIgdGl0bGU9XCIke2VzY2FwZUh0bWwobGFiZWwpfVwiPiR7ZXNjYXBlSHRtbChsYWJlbCl9PC9zcGFuPmAgK1xuICAgIChmYWlsZWQgPyBgPHNwYW4gY2xhc3M9XCJyZXMtcGlsbFwiPkZhaWxlZDwvc3Bhbj5gIDogXCJcIikgK1xuICAgIGA8c3BhbiBjbGFzcz1cInJlcy10aW1lXCI+JHtmb3JtYXRTaG9ydFRpbWUobmV3IERhdGUoKSl9PC9zcGFuPmAgK1xuICAgIGA8c3BhbiBjbGFzcz1cInJlcy1jaGV2XCIgYXJpYS1oaWRkZW49XCJ0cnVlXCI+PC9zcGFuPmA7XG5cbiAgY29uc3QgYm9keSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJkaXZcIik7XG4gIGJvZHkuY2xhc3NOYW1lID0gXCJyZXMtYm9keVwiO1xuICBib2R5LmlubmVySFRNTCA9IG1hcmtkb3duKHRleHQpO1xuXG4gIGNvbnN0IGZvb3QgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICBmb290LmNsYXNzTmFtZSA9IFwicmVzLWZvb3RcIjtcblxuICBjb25zdCBtb3JlQnRuID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImJ1dHRvblwiKTtcbiAgbW9yZUJ0bi50eXBlID0gXCJidXR0b25cIjtcbiAgbW9yZUJ0bi5jbGFzc05hbWUgPSBcInJlcy1hY3QgcHJpbWFyeVwiO1xuICBtb3JlQnRuLnRleHRDb250ZW50ID0gXCJTaG93IG1vcmVcIjtcbiAgbW9yZUJ0bi5oaWRkZW4gPSB0cnVlO1xuXG4gIGNvbnN0IGNvcHlCdG4gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiYnV0dG9uXCIpO1xuICBjb3B5QnRuLnR5cGUgPSBcImJ1dHRvblwiO1xuICBjb3B5QnRuLmNsYXNzTmFtZSA9IFwicmVzLWFjdFwiO1xuICBjb3B5QnRuLnRleHRDb250ZW50ID0gXCJDb3B5XCI7XG4gIGNvcHlCdG4ub25jbGljayA9ICgpID0+IHtcbiAgICB2b2lkIG5hdmlnYXRvci5jbGlwYm9hcmQ/LndyaXRlVGV4dCh0ZXh0KTtcbiAgICB0b2FzdChcIlJlc3VsdCBjb3BpZWRcIik7XG4gIH07XG5cbiAgZm9vdC5hcHBlbmQobW9yZUJ0biwgY29weUJ0bik7XG5cbiAgbGV0IGZvbGxvd0J0bjogSFRNTEJ1dHRvbkVsZW1lbnQgfCB1bmRlZmluZWQ7XG4gIGlmICh0YXNrSWQpIHtcbiAgICBmb2xsb3dCdG4gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiYnV0dG9uXCIpO1xuICAgIGZvbGxvd0J0bi50eXBlID0gXCJidXR0b25cIjtcbiAgICBmb2xsb3dCdG4uY2xhc3NOYW1lID0gXCJyZXMtYWN0XCI7XG4gICAgZm9sbG93QnRuLnRleHRDb250ZW50ID0gXCJGb2xsb3cgdXBcIjtcbiAgICBmb2xsb3dCdG4ub25jbGljayA9ICgpID0+IHtcbiAgICAgIGlmICghY2FuRm9sbG93VXBSZXN1bHQoc2Vzc2lvbklkLCBhY3RpdmVTZXNzaW9uLCB0YXNrcy5oYXModGFza0lkKSkpIHtcbiAgICAgICAgc3luY1Jlc3VsdEZvbGxvd1VwQnV0dG9ucygpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCB2aWV3ID0gdGFza3MuZ2V0KHRhc2tJZCk7XG4gICAgICBpZiAodmlldykgZm9sbG93VXBGb3JtKGNhcmQsIHZpZXcuYywgc2Vzc2lvbklkKTtcbiAgICB9O1xuICAgIGZvb3QuYXBwZW5kKGZvbGxvd0J0bik7XG4gIH1cblxuICBjYXJkLmFwcGVuZChoZWFkLCBib2R5LCBmb290KTtcblxuICBjb25zdCBlbnRyeTogUmVzdWx0RW50cnkgPSB7IGlkLCBhZ2VudCwgbGFiZWwsIHRleHQsIGZhaWxlZCwgdGFza0lkLCBzZXNzaW9uSWQsIGNhcmQsIGhlYWQsIGJvZHksIG1vcmVCdG4sIGZvbGxvd0J0biwgcmVmUm93IH07XG4gIGNvbnN0IHRvZ2dsZSA9ICgpID0+IHtcbiAgICBpZiAoIWVudHJ5LmNhcmQuY2xhc3NMaXN0LmNvbnRhaW5zKFwiY2xhbXBlZFwiKSkgcmV0dXJuO1xuICAgIHNldFJlc3VsdE9wZW4oZW50cnksICFlbnRyeS5jYXJkLmNsYXNzTGlzdC5jb250YWlucyhcIm9wZW5cIikpO1xuICB9O1xuICBoZWFkLm9uY2xpY2sgPSB0b2dnbGU7XG4gIG1vcmVCdG4ub25jbGljayA9IHRvZ2dsZTtcblxuICByZXN1bHRzLnNldChpZCwgZW50cnkpO1xuICAkKFwicmVzdWx0c1wiKS5wcmVwZW5kKGNhcmQpO1xuICBjb25zdCBkcmF3ZXJPcGVuID0gZG9jdW1lbnQuYm9keS5jbGFzc0xpc3QuY29udGFpbnMoXCJ0YXNrcy1vcGVuXCIpO1xuICBpZiAoIXNob3VsZENsZWFyVW5yZWFkUmVzdWx0cyhtb2JpbGVMYXlvdXQubWF0Y2hlcywgZHJhd2VyT3Blbiwgc2lkZUZpbHRlcikpIHVucmVhZE1vYmlsZVJlc3VsdHMrKztcblxuICBzeW5jU2lkZUxheW91dCgpO1xuICB1cGRhdGVUYXNrQ2hyb21lKCk7XG4gIHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB7XG4gICAgdXBkYXRlUmVzdWx0Q2xhbXBpbmcoZW50cnkpO1xuICAgIHN5bmNFeHBhbmRBbGxCdXR0b24oKTtcbiAgfSk7XG4gIHJldHVybiBpZDtcbn1cblxuZnVuY3Rpb24gZWxhcHNlZChzZWNvbmRzOiBudW1iZXIpOiBzdHJpbmcge1xuICBpZiAoc2Vjb25kcyA8IDYwKSByZXR1cm4gYCR7TWF0aC5mbG9vcihzZWNvbmRzKX1zYDtcbiAgY29uc3QgbSA9IE1hdGguZmxvb3Ioc2Vjb25kcyAvIDYwKTtcbiAgcmV0dXJuIG0gPCA2MCA/IGAke219bSAke01hdGguZmxvb3Ioc2Vjb25kcyAlIDYwKX1zYCA6IGAke01hdGguZmxvb3IobSAvIDYwKX1oICR7bSAlIDYwfW1gO1xufVxuXG4vKiogVGhlIGVtcHR5IHRhc2sgbGlzdCdzIHdvcmRzLCBrZXB0IHRvIHB1dCBiYWNrLiAqL1xuY29uc3Qgbm9UYXNrcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKFwibm90YXNrc1wiKSE7XG5cbi8qKiBXaGV0aGVyIGEgdGFzayBzdGlsbCB3YW50cyB0aGUgc2NyZWVuOiBpdCdzIHdvcmtpbmcsIHdhaXRpbmcsIG9yIG5lZWRzIGFwcHJvdmFsLiBUaGUgcmVzdCBmb2xkIGF3YXkgdW5kZXIgRmluaXNoZWQuICovXG5jb25zdCBsaXZlID0gKHN0YXRlOiBzdHJpbmcpID0+IHN0YXRlID09PSBcInJ1bm5pbmdcIiB8fCBzdGF0ZS5zdGFydHNXaXRoKFwid2FpdGluZ1wiKTtcbmNvbnN0IGlzQWN0aXZlVGFzayA9ICh2aWV3OiBUYXNrVmlldykgPT4gbGl2ZSh2aWV3LmMuc3RhdGUpIHx8IEJvb2xlYW4odmlldy5hcHByb3ZhbCk7XG5cbmZ1bmN0aW9uIHNldFNpZGVGaWx0ZXIoZmlsdGVyOiBTaWRlRmlsdGVyKSB7XG4gIHNpZGVGaWx0ZXIgPSBub3JtYWxpemVTaWRlRmlsdGVyKGZpbHRlcik7XG4gIGZvciAoY29uc3QgYnRuIG9mIEFycmF5LmZyb20oZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oXCIjc2lkZS10YWJzIGJ1dHRvblwiKSkpIHtcbiAgICBjb25zdCBvbiA9IGJ0bi5kYXRhc2V0LmZpbHRlciA9PT0gc2lkZUZpbHRlcjtcbiAgICBidG4uY2xhc3NMaXN0LnRvZ2dsZShcIm9uXCIsIG9uKTtcbiAgICBidG4uc2V0QXR0cmlidXRlKFwiYXJpYS1wcmVzc2VkXCIsIFN0cmluZyhvbikpO1xuICB9XG4gIHN5bmNTaWRlTGF5b3V0KCk7XG4gIGNsZWFyVW5yZWFkSWZSZXN1bHRzVmlzaWJsZSgpO1xuICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoKCkgPT4gdXBkYXRlQWxsUmVzdWx0Q2xhbXBpbmcoKSk7XG59XG5cbmZ1bmN0aW9uIHN5bmNTaWRlTGF5b3V0KCkge1xuICBjb25zdCBhbGwgPSBbLi4udGFza3MudmFsdWVzKCldO1xuICBjb25zdCBhY3RpdmVDdXJyZW50ID0gYWxsLmZpbHRlcihpc0FjdGl2ZVRhc2spLmxlbmd0aDtcbiAgY29uc3QgYWN0aXZlVG90YWwgPSBhY3RpdmVDdXJyZW50ICsgZWFybGllckFjdGl2ZUNvdW50O1xuICBjb25zdCByZXN1bHRzVG90YWwgPSByZXN1bHRzLnNpemU7XG4gIGNvbnN0IGVhcmxpZXJTaG93biA9ICQoXCJlYXJsaWVyXCIpLmNoaWxkRWxlbWVudENvdW50O1xuICBjb25zdCBkb25lVG90YWwgPSAkKFwiZG9uZW5vd1wiKS5jaGlsZEVsZW1lbnRDb3VudCArICQoXCJkb25lZWFybGllclwiKS5jaGlsZEVsZW1lbnRDb3VudDtcblxuICBjb25zdCB2aXMgPSByZXNvbHZlU2lkZVNlY3Rpb25zKHNpZGVGaWx0ZXIsIHtcbiAgICBhY3RpdmU6IGFjdGl2ZUN1cnJlbnQsXG4gICAgcmVzdWx0czogcmVzdWx0c1RvdGFsLFxuICAgIGVhcmxpZXI6IGVhcmxpZXJTaG93bixcbiAgICBkb25lOiBkb25lVG90YWwsXG4gIH0pO1xuXG4gICQoXCJ0YXNrcy1zZWN0aW9uXCIpLmhpZGRlbiA9ICF2aXMuc2hvd1Rhc2tzU2VjdGlvbjtcbiAgbm9UYXNrcy5oaWRkZW4gPSAhdmlzLnNob3dFbXB0eVRhc2tzO1xuICAkKFwicmVzdWx0cy1zZWN0aW9uXCIpLmhpZGRlbiA9ICF2aXMuc2hvd1Jlc3VsdHNTZWN0aW9uO1xuICAkKFwibm9yZXN1bHRzXCIpLmhpZGRlbiA9ICF2aXMuc2hvd0VtcHR5UmVzdWx0cztcbiAgJChcImVhcmxpZXJib3hcIikuaGlkZGVuID0gIXZpcy5zaG93RWFybGllclNlY3Rpb247XG4gICQoXCJkb25lYm94XCIpLmhpZGRlbiA9ICF2aXMuc2hvd0RvbmVTZWN0aW9uO1xuXG4gICQoXCJzaWRlLWFjdGl2ZS1uXCIpLnRleHRDb250ZW50ID0gYWN0aXZlVG90YWwgPiAwID8gU3RyaW5nKGFjdGl2ZVRvdGFsKSA6IFwiXCI7XG4gICQoXCJzaWRlLXJlc3VsdHMtblwiKS50ZXh0Q29udGVudCA9IHJlc3VsdHNUb3RhbCA+IDAgPyBTdHJpbmcocmVzdWx0c1RvdGFsKSA6IFwiXCI7XG4gICQoXCJyZXN1bHRzY291bnRcIikudGV4dENvbnRlbnQgPSByZXN1bHRzVG90YWwgPiAwID8gYFx1MDBCNyAke3Jlc3VsdHNUb3RhbH1gIDogXCJcIjtcbiAgJChcImRvbmVjb3VudFwiKS50ZXh0Q29udGVudCA9IGRvbmVUb3RhbCA+IDAgPyBgXHUwMEI3ICR7ZG9uZVRvdGFsfWAgOiBcIlwiO1xuICBzeW5jUmVzdWx0Rm9sbG93VXBCdXR0b25zKCk7XG59XG5cbmZ1bmN0aW9uIHVwZGF0ZVRhc2tDaHJvbWUoKSB7XG4gIGNvbnN0IGFsbCA9IFsuLi50YXNrcy52YWx1ZXMoKV07XG4gIGNvbnN0IGFjdGl2ZUN1cnJlbnQgPSBhbGwuZmlsdGVyKGlzQWN0aXZlVGFzaykubGVuZ3RoO1xuICBjb25zdCB3YWl0aW5nID0gYWxsLmZpbHRlcigodCkgPT4gdC5jLnN0YXRlLnN0YXJ0c1dpdGgoXCJ3YWl0aW5nXCIpIHx8IEJvb2xlYW4odC5hcHByb3ZhbCkpLmxlbmd0aDtcbiAgY29uc3QgYWN0aXZlVG90YWwgPSBhY3RpdmVDdXJyZW50ICsgZWFybGllckFjdGl2ZUNvdW50O1xuICBjb25zdCBhdHRlbnRpb25Ub3RhbCA9IHdhaXRpbmcgKyBlYXJsaWVyV2FpdGluZ0NvdW50O1xuICBjb25zdCBiYWRnZUNvdW50ID0gYWN0aXZlVG90YWwgPiAwID8gYWN0aXZlVG90YWwgOiB1bnJlYWRNb2JpbGVSZXN1bHRzO1xuXG4gIGNvbnN0IGJhZGdlID0gJChcInRhc2tzLWJhZGdlXCIpO1xuICBiYWRnZS5oaWRkZW4gPSBiYWRnZUNvdW50ID09PSAwO1xuICBiYWRnZS50ZXh0Q29udGVudCA9IFN0cmluZyhiYWRnZUNvdW50KTtcbiAgYmFkZ2UuY2xhc3NMaXN0LnRvZ2dsZShcIndhcm5cIiwgYXR0ZW50aW9uVG90YWwgPiAwKTtcblxuICBjb25zdCBiYXIgPSAkKFwibW9iaWxlLXRhc2tzLWJhclwiKTtcbiAgY29uc3Qgc2hvd0JhciA9IGFjdGl2ZVRvdGFsID4gMCB8fCB1bnJlYWRNb2JpbGVSZXN1bHRzID4gMDtcbiAgYmFyLmhpZGRlbiA9ICFzaG93QmFyO1xuICBiYXIuY2xhc3NMaXN0LnRvZ2dsZShcInZpc2libGVcIiwgc2hvd0Jhcik7XG4gIGJhci5jbGFzc0xpc3QudG9nZ2xlKFwid2FyblwiLCBhdHRlbnRpb25Ub3RhbCA+IDApO1xuICBpZiAoc2hvd0Jhcikge1xuICAgIGNvbnN0IGFwcHJvdmFsID0gYWxsLmZpbmQoKHQpID0+IHQuYXBwcm92YWwpO1xuICAgIGNvbnN0IGxhYmVsID0gYXBwcm92YWxcbiAgICAgID8gYEFwcHJvdmFsIG5lZWRlZDogJHthcHByb3ZhbC5jLmxhYmVsfWBcbiAgICAgIDogYXR0ZW50aW9uVG90YWwgPiAwXG4gICAgICAgID8gYCR7YXR0ZW50aW9uVG90YWx9IHRhc2ske2F0dGVudGlvblRvdGFsID4gMSA/IFwic1wiIDogXCJcIn0gd2FpdGluZyBmb3IgeW91YFxuICAgICAgICA6IGFjdGl2ZVRvdGFsID4gMFxuICAgICAgICAgID8gYCR7YWN0aXZlVG90YWx9IGFjdGl2ZSB0YXNrJHthY3RpdmVUb3RhbCA+IDEgPyBcInNcIiA6IFwiXCJ9YFxuICAgICAgICAgIDogYCR7dW5yZWFkTW9iaWxlUmVzdWx0c30gbmV3IGFnZW50IHJlc3VsdCR7dW5yZWFkTW9iaWxlUmVzdWx0cyA+IDEgPyBcInNcIiA6IFwiXCJ9YDtcbiAgICAkKFwibXRiLXRleHRcIikudGV4dENvbnRlbnQgPSBsYWJlbDtcbiAgfVxufVxuXG5mdW5jdGlvbiBzaG93VGFza3MoZm9yY2UgPSBmYWxzZSkge1xuICBjb25zdCBwYW5lID0gJChcInRhc2tzXCIpO1xuICBjb25zdCBkb25lID0gJChcImRvbmVub3dcIik7XG4gIGNvbnN0IG9wZW4gPSBkb2N1bWVudC5hY3RpdmVFbGVtZW50Py5jbG9zZXN0Py4oXCIudGFza1wiKSBhcyBIVE1MRWxlbWVudCB8IG51bGw7XG4gIGlmICghZm9yY2UgJiYgb3BlbiAmJiAocGFuZS5jb250YWlucyhvcGVuKSB8fCBkb25lLmNvbnRhaW5zKG9wZW4pKSAmJiBvcGVuLnF1ZXJ5U2VsZWN0b3IoXCJmb3JtXCIpKSByZXR1cm47IC8vIGRvbid0IHJlZHJhdyB1bmRlciBzb21lb25lIHR5cGluZyBhIGZvbGxvdy11cFxuICBwYW5lLmlubmVySFRNTCA9IFwiXCI7XG4gIGRvbmUuaW5uZXJIVE1MID0gXCJcIjtcbiAgY29uc3QgYWxsID0gWy4uLnRhc2tzLnZhbHVlcygpXS5yZXZlcnNlKCk7XG4gIGlmIChhbGwubGVuZ3RoID09PSAwKSB7XG4gICAgcGFuZS5hcHBlbmQobm9UYXNrcyk7XG4gICAgJChcInRhc2tjb3VudFwiKS50ZXh0Q29udGVudCA9IFwiXCI7XG4gICAgJChcImNhbmNlbGFsbFwiKS5oaWRkZW4gPSB0cnVlO1xuICAgIHN5bmNTaWRlTGF5b3V0KCk7XG4gICAgdXBkYXRlVGFza0Nocm9tZSgpO1xuICAgIHJldHVybjtcbiAgfVxuICBjb25zdCBydW5uaW5nID0gYWxsLmZpbHRlcigodCkgPT4gdC5jLnN0YXRlID09PSBcInJ1bm5pbmdcIikubGVuZ3RoO1xuICBjb25zdCBhY3RpdmVDb3VudCA9IGFsbC5maWx0ZXIoaXNBY3RpdmVUYXNrKS5sZW5ndGg7XG4gICQoXCJ0YXNrY291bnRcIikudGV4dENvbnRlbnQgPSBydW5uaW5nID4gMCA/IGAke3J1bm5pbmd9IHJ1bm5pbmdgIDogYWN0aXZlQ291bnQgPiAwID8gYCR7YWN0aXZlQ291bnR9IHdhaXRpbmdgIDogXCJcIjtcbiAgJChcImNhbmNlbGFsbFwiKS5oaWRkZW4gPSAhY2FsbElkIHx8IHJ1bm5pbmcgPCAyO1xuICBmb3IgKGNvbnN0IHZpZXcgb2YgYWxsKSB7XG4gICAgY29uc3QgdCA9IHZpZXcuYztcbiAgICBjb25zdCB3YWl0aW5nID0gdC5zdGF0ZS5zdGFydHNXaXRoKFwid2FpdGluZ1wiKTtcbiAgICBjb25zdCBjYXJkID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImRpdlwiKTtcbiAgICBjYXJkLmNsYXNzTmFtZSA9IGB0YXNrICR7d2FpdGluZyA/IFwid2FpdGluZ1wiIDogdC5zdGF0ZX1gO1xuICAgIGNvbnN0IGFnZSA9ICh2aWV3LmVuZGVkID8/IG5vdygpKSAtIHZpZXcuc2luY2U7XG4gICAgY2FyZC5pbm5lckhUTUwgPVxuICAgICAgYDxkaXYgY2xhc3M9XCJtZXRhLXJvd1wiPmAgK1xuICAgICAgICBgPHNwYW4gY2xhc3M9XCJiYWRnZSAke3QuYWdlbnQgPT09IFwidDNcIiA/IFwidDNcIiA6IFwiXCJ9XCI+JHt0LmFnZW50ID09PSBcInQzXCIgPyBcIlQzXCIgOiBcIkhlcm1lc1wifTwvc3Bhbj5gICtcbiAgICAgICAgYDxzcGFuIGNsYXNzPVwibGFiZWxcIj48L3NwYW4+YCArXG4gICAgICAgIGA8c3BhbiBjbGFzcz1cInN0YXRlXCI+JHt0LnN0YXRlID09PSBcInJ1bm5pbmdcIiA/ICc8c3BhbiBjbGFzcz1cInNwaW5cIj48L3NwYW4+JyA6IFwiXCJ9JHtlc2NhcGVIdG1sKHQuc3RhdGUpfTwvc3Bhbj5gICtcbiAgICAgICAgYDxzcGFuIGNsYXNzPVwiYWdlXCI+JHtlbGFwc2VkKGFnZSl9PC9zcGFuPmAgK1xuICAgICAgYDwvZGl2PmAgK1xuICAgICAgYDxkaXYgY2xhc3M9XCJwXCI+PC9kaXY+YDtcbiAgICBjb25zdCBsYWJlbEVsID0gY2FyZC5xdWVyeVNlbGVjdG9yKFwiLmxhYmVsXCIpIGFzIEhUTUxFbGVtZW50O1xuICAgIGxhYmVsRWwudGV4dENvbnRlbnQgPSB0LmxhYmVsO1xuICAgIGxhYmVsRWwudGl0bGUgPSB0LmxhYmVsO1xuICAgIGNhcmQucXVlcnlTZWxlY3RvcihcIi5wXCIpIS50ZXh0Q29udGVudCA9IHQucHJvZ3Jlc3MgPz8gdC5yZXF1ZXN0O1xuICAgIGlmICh0LnF1ZXN0aW9uKSB7XG4gICAgICBjb25zdCBxID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImRpdlwiKTtcbiAgICAgIHEuY2xhc3NOYW1lID0gXCJxXCI7XG4gICAgICBxLnRleHRDb250ZW50ID0gYEFza3M6ICR7dC5xdWVzdGlvbn1gO1xuICAgICAgY2FyZC5hcHBlbmQocSk7XG4gICAgfVxuICAgIGlmICh2aWV3LmFwcHJvdmFsICYmIHQuc3RhdGUgPT09IFwicnVubmluZ1wiKSB7XG4gICAgICBjb25zdCBib3ggPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICAgICAgYm94LmNsYXNzTmFtZSA9IFwiYXBwcm92YWxcIjtcbiAgICAgIGJveC5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz1cImFwcHJvdmFsLWhlYWRcIj5IZXJtZXMgYXNrcyB0byBydW48L2Rpdj48Y29kZT48L2NvZGU+PGRpdiBjbGFzcz1cImFjdHNcIj48L2Rpdj5gO1xuICAgICAgYm94LnF1ZXJ5U2VsZWN0b3IoXCJjb2RlXCIpIS50ZXh0Q29udGVudCA9IHZpZXcuYXBwcm92YWwuY29tbWFuZDtcbiAgICAgIGNvbnN0IGFuc3dlciA9IChjaG9pY2U6IFwib25jZVwiIHwgXCJkZW55XCIpID0+IHtcbiAgICAgICAgdmlldy5hcHByb3ZhbCA9IHVuZGVmaW5lZDtcbiAgICAgICAgc2hvd1Rhc2tzKHRydWUpO1xuICAgICAgICB2b2lkIGZldGNoKFwiL2hlcm1lcy9hcHByb3ZhbFwiLCB7IG1ldGhvZDogXCJQT1NUXCIsIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsgY2FsbDogY2FsbE5hbWUsIHRhc2tJZDogdC5pZCwgY2hvaWNlIH0pIH0pXG4gICAgICAgICAgLnRoZW4oKHIpID0+IHRvYXN0KHIub2sgPyAoY2hvaWNlID09PSBcIm9uY2VcIiA/IFwiQXBwcm92ZWRcIiA6IFwiRGVuaWVkXCIpIDogXCJUaGF0IGFwcHJvdmFsIGhhZCBhbHJlYWR5IGxhcHNlZFwiKSk7XG4gICAgICB9O1xuICAgICAgZm9yIChjb25zdCBbbGFiZWwsIGNob2ljZV0gb2YgW1tcIkFwcHJvdmUgb25jZVwiLCBcIm9uY2VcIl0sIFtcIkRlbnlcIiwgXCJkZW55XCJdXSBhcyBjb25zdCkge1xuICAgICAgICBjb25zdCBiID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImJ1dHRvblwiKTtcbiAgICAgICAgYi50eXBlID0gXCJidXR0b25cIjtcbiAgICAgICAgYi50ZXh0Q29udGVudCA9IGxhYmVsO1xuICAgICAgICBpZiAoY2hvaWNlID09PSBcIm9uY2VcIikgYi5jbGFzc05hbWUgPSBcImdvXCI7XG4gICAgICAgIGVsc2UgYi5jbGFzc05hbWUgPSBcImRhbmdlclwiO1xuICAgICAgICBiLm9uY2xpY2sgPSAoKSA9PiBhbnN3ZXIoY2hvaWNlKTtcbiAgICAgICAgYm94LnF1ZXJ5U2VsZWN0b3IoXCIuYWN0c1wiKSEuYXBwZW5kKGIpO1xuICAgICAgfVxuICAgICAgY2FyZC5hcHBlbmQoYm94KTtcbiAgICB9XG4gICAgaWYgKHQuc3RhdGUgIT09IFwicnVubmluZ1wiKSB2aWV3LmFwcHJvdmFsID0gdW5kZWZpbmVkO1xuICAgIGNvbnN0IGFjdHMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICAgIGFjdHMuY2xhc3NOYW1lID0gXCJhY3RzXCI7XG4gICAgY29uc3QgYnV0dG9uID0gKHRleHQ6IHN0cmluZywgZm46ICgpID0+IHZvaWQsIGNscyA9IFwiXCIpID0+IHtcbiAgICAgIGNvbnN0IGIgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiYnV0dG9uXCIpO1xuICAgICAgYi50eXBlID0gXCJidXR0b25cIjtcbiAgICAgIGIudGV4dENvbnRlbnQgPSB0ZXh0O1xuICAgICAgaWYgKGNscykgYi5jbGFzc05hbWUgPSBjbHM7XG4gICAgICBiLm9uY2xpY2sgPSBmbjtcbiAgICAgIGFjdHMuYXBwZW5kKGIpO1xuICAgICAgcmV0dXJuIGI7XG4gICAgfTtcbiAgICBpZiAoY2FsbElkICYmIGFjdGl2ZVNlc3Npb24gPiAwKSB7XG4gICAgICBjb25zdCBvcmlnaW5TZXNzaW9uID0gYWN0aXZlU2Vzc2lvbjtcbiAgICAgIGJ1dHRvbih3YWl0aW5nID8gXCJBbnN3ZXJcIiA6IFwiRm9sbG93IHVwXCIsICgpID0+IGZvbGxvd1VwRm9ybShjYXJkLCB0LCBvcmlnaW5TZXNzaW9uKSk7XG4gICAgICBpZiAodC5zdGF0ZSA9PT0gXCJydW5uaW5nXCIpIGJ1dHRvbihcIkNhbmNlbFwiLCAoKSA9PiBwdXNoKHsgdHlwZTogXCJjYW5jZWxUYXNrXCIsIHRhc2s6IHQuaWQgfSksIFwiZGFuZ2VyXCIpO1xuICAgIH1cbiAgICBpZiAodmlldy5yZXN1bHRJZCkgYnV0dG9uKFwiUmVzdWx0XCIsICgpID0+IGZvY3VzUmVzdWx0KHZpZXcucmVzdWx0SWQhKSk7XG4gICAgaWYgKHZpZXcudGhyZWFkKSBidXR0b24oXCJDb3B5IGlkXCIsICgpID0+IHsgdm9pZCBuYXZpZ2F0b3IuY2xpcGJvYXJkPy53cml0ZVRleHQodmlldy50aHJlYWQhKTsgdG9hc3QoXCJUaHJlYWQgaWQgY29waWVkXCIpOyB9KTtcbiAgICBpZiAoYWN0cy5jaGlsZEVsZW1lbnRDb3VudCkgY2FyZC5hcHBlbmQoYWN0cyk7XG4gICAgKGlzQWN0aXZlVGFzayh2aWV3KSA/IHBhbmUgOiBkb25lKS5hcHBlbmQoY2FyZCk7XG4gIH1cbiAgaWYgKHBhbmUuY2hpbGRFbGVtZW50Q291bnQgPT09IDApIHBhbmUuYXBwZW5kKG5vVGFza3MpO1xuICBzeW5jU2lkZUxheW91dCgpO1xuICB1cGRhdGVUYXNrQ2hyb21lKCk7XG59XG5cbmZ1bmN0aW9uIGZvbGxvd1VwRm9ybShjYXJkOiBIVE1MRWxlbWVudCwgdDogQ29tbWFuZCwgb3JpZ2luU2Vzc2lvbjogbnVtYmVyKSB7XG4gIGNvbnN0IGV4aXN0aW5nID0gY2FyZC5xdWVyeVNlbGVjdG9yKFwiZm9ybVwiKTtcbiAgaWYgKGV4aXN0aW5nKSB7IGV4aXN0aW5nLnF1ZXJ5U2VsZWN0b3IoXCJpbnB1dFwiKT8uZm9jdXMoKTsgcmV0dXJuOyB9XG4gIGNvbnN0IGZvcm0gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZm9ybVwiKTtcbiAgZm9ybS5jbGFzc05hbWUgPSBcImZvbGxvd3VwLWZvcm1cIjtcbiAgZm9ybS5pbm5lckhUTUwgPSBgPGlucHV0IHR5cGU9XCJ0ZXh0XCIgcGxhY2Vob2xkZXI9XCJUZWxsIFx1MjAxQyR7ZXNjYXBlSHRtbCh0LmxhYmVsKX1cdTIwMURcdTIwMjZcIiBlbnRlcmtleWhpbnQ9XCJzZW5kXCI+PGJ1dHRvbiB0eXBlPVwic3VibWl0XCI+U2VuZDwvYnV0dG9uPmA7XG4gIGNvbnN0IGlucHV0ID0gZm9ybS5xdWVyeVNlbGVjdG9yKFwiaW5wdXRcIikhO1xuICBmb3JtLm9uc3VibWl0ID0gKGUpID0+IHtcbiAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgY29uc3QgdGV4dCA9IGlucHV0LnZhbHVlLnRyaW0oKTtcbiAgICBpZiAodGV4dCkge1xuICAgICAgaWYgKCFjYW5Gb2xsb3dVcFJlc3VsdChvcmlnaW5TZXNzaW9uLCBhY3RpdmVTZXNzaW9uLCB0YXNrcy5oYXModC5pZCkpKSB7XG4gICAgICAgIHRvYXN0KFwiVGhhdCB0YXNrJ3MgY2FsbCBoYXMgZW5kZWRcIik7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBwdXNoKHsgdHlwZTogXCJzdGVlclwiLCB0YXNrOiB0LmlkLCB0ZXh0IH0pO1xuICAgICAgICBub3RlKGBZb3UgXHUyMTkyICR7dC5sYWJlbH06ICR7dGV4dH1gKTtcbiAgICAgICAgc2Nyb2xsRG93bih0cnVlKTtcbiAgICAgIH1cbiAgICB9XG4gICAgaW5wdXQuYmx1cigpO1xuICAgIGZvcm0ucmVtb3ZlKCk7XG4gICAgc2hvd1Rhc2tzKCk7XG4gIH07XG4gIGlucHV0Lm9ua2V5ZG93biA9IChlKSA9PiB7IGlmIChlLmtleSA9PT0gXCJFc2NhcGVcIikgeyBlLnN0b3BQcm9wYWdhdGlvbigpOyBpbnB1dC5ibHVyKCk7IGZvcm0ucmVtb3ZlKCk7IHNob3dUYXNrcygpOyB9IH07XG4gIGNhcmQuYXBwZW5kKGZvcm0pO1xuICBpbnB1dC5mb2N1cygpO1xufVxuXG4vKiogVDMgdGhyZWFkcyBlYXJsaWVyIGNhbGxzIHN0YXJ0ZWQ6IHRoZXkgY2Fycnkgb24gYWZ0ZXIgYSBjYWxsLCBzbyB0aGUgcGFuZWwgc2F5cyBob3cgdGhleSdyZSBkb2luZy4gKi9cbmFzeW5jIGZ1bmN0aW9uIHNob3dFYXJsaWVyKCkge1xuICBsZXQgbGlzdDogeyB0aHJlYWQ6IHN0cmluZzsgdGl0bGU6IHN0cmluZzsgc3RhdHVzOiBzdHJpbmc7IGJyYW5jaDogc3RyaW5nIHwgbnVsbDsgcHI6IHN0cmluZyB8IG51bGw7IHVwZGF0ZWQ6IHN0cmluZzsgbGFzdDogc3RyaW5nOyB3YWl0aW5nOiBib29sZWFuIH1bXSA9IFtdO1xuICB0cnkgeyBsaXN0ID0gYXdhaXQgKGF3YWl0IGZldGNoKFwiL2FnZW50L3JlY2VudFwiLCB7IGNhY2hlOiBcIm5vLXN0b3JlXCIgfSkpLmpzb24oKTsgfSBjYXRjaCB7fVxuICBjb25zdCBjdXJyZW50ID0gbmV3IFNldChbLi4udGFza3MudmFsdWVzKCldLm1hcCgodikgPT4gdi50aHJlYWQpLmZpbHRlcihCb29sZWFuKSk7XG4gIGxpc3QgPSBsaXN0LmZpbHRlcigodCkgPT4gIWN1cnJlbnQuaGFzKHQudGhyZWFkKSk7XG4gIGNvbnN0IHBhbmUgPSAkKFwiZWFybGllclwiKTtcbiAgY29uc3QgZG9uZSA9ICQoXCJkb25lZWFybGllclwiKTtcbiAgcGFuZS5pbm5lckhUTUwgPSBcIlwiO1xuICBkb25lLmlubmVySFRNTCA9IFwiXCI7XG4gIGVhcmxpZXJBY3RpdmVDb3VudCA9IDA7XG4gIGVhcmxpZXJXYWl0aW5nQ291bnQgPSAwO1xuICBmb3IgKGNvbnN0IHQgb2YgbGlzdCkge1xuICAgIGNvbnN0IGNhcmQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICAgIGNvbnN0IHN0YXRlID0gdC53YWl0aW5nID8gXCJ3YWl0aW5nIGZvciBhcHByb3ZhbCBpbiBUM1wiIDogdC5zdGF0dXM7XG4gICAgY2FyZC5jbGFzc05hbWUgPSBgdGFzayAke3Quc3RhdHVzID09PSBcInJ1bm5pbmdcIiA/IFwicnVubmluZ1wiIDogdC53YWl0aW5nID8gXCJ3YWl0aW5nXCIgOiBcImZpbmlzaGVkXCJ9YDtcbiAgICBjb25zdCBhZ28gPSBNYXRoLm1heCgwLCAoRGF0ZS5ub3coKSAtIERhdGUucGFyc2UodC51cGRhdGVkKSkgLyAxMDAwKTtcbiAgICBjYXJkLmlubmVySFRNTCA9XG4gICAgICBgPGRpdiBjbGFzcz1cIm1ldGEtcm93XCI+YCArXG4gICAgICAgIGA8c3BhbiBjbGFzcz1cImJhZGdlIHQzXCI+VDM8L3NwYW4+YCArXG4gICAgICAgIGA8c3BhbiBjbGFzcz1cImxhYmVsXCI+PC9zcGFuPmAgK1xuICAgICAgICBgPHNwYW4gY2xhc3M9XCJzdGF0ZVwiPiR7dC5zdGF0dXMgPT09IFwicnVubmluZ1wiID8gJzxzcGFuIGNsYXNzPVwic3BpblwiPjwvc3Bhbj4nIDogXCJcIn0ke2VzY2FwZUh0bWwoc3RhdGUpfTwvc3Bhbj5gICtcbiAgICAgICAgYDxzcGFuIGNsYXNzPVwiYWdlXCI+JHtlbGFwc2VkKGFnbyl9IGFnbzwvc3Bhbj5gICtcbiAgICAgIGA8L2Rpdj5gICtcbiAgICAgIGA8ZGl2IGNsYXNzPVwicFwiPjwvZGl2PmA7XG4gICAgY29uc3QgbGFiZWxFbCA9IGNhcmQucXVlcnlTZWxlY3RvcihcIi5sYWJlbFwiKSBhcyBIVE1MRWxlbWVudDtcbiAgICBsYWJlbEVsLnRleHRDb250ZW50ID0gdC50aXRsZTtcbiAgICBsYWJlbEVsLnRpdGxlID0gdC50aXRsZTtcbiAgICBjYXJkLnF1ZXJ5U2VsZWN0b3IoXCIucFwiKSEudGV4dENvbnRlbnQgPSB0Lmxhc3QgfHwgKHQuYnJhbmNoID8gYE9uICR7dC5icmFuY2h9YCA6IFwiXCIpO1xuICAgIGNvbnN0IGFjdHMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KFwiZGl2XCIpO1xuICAgIGFjdHMuY2xhc3NOYW1lID0gXCJhY3RzXCI7XG4gICAgaWYgKHQucHIpIHsgY29uc3QgYSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoXCJhXCIpOyBhLmhyZWYgPSB0LnByOyBhLnRhcmdldCA9IFwiX2JsYW5rXCI7IGEucmVsID0gXCJub29wZW5lclwiOyBhLnRleHRDb250ZW50ID0gXCJQUiBcdTIxOTdcIjsgYWN0cy5hcHBlbmQoYSk7IH1cbiAgICBjb25zdCBjb3B5ID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudChcImJ1dHRvblwiKTtcbiAgICBjb3B5LnR5cGUgPSBcImJ1dHRvblwiO1xuICAgIGNvcHkudGV4dENvbnRlbnQgPSBcIkNvcHkgaWRcIjtcbiAgICBjb3B5Lm9uY2xpY2sgPSAoKSA9PiB7IHZvaWQgbmF2aWdhdG9yLmNsaXBib2FyZD8ud3JpdGVUZXh0KHQudGhyZWFkKTsgdG9hc3QoXCJUaHJlYWQgaWQgY29waWVkXCIpOyB9O1xuICAgIGFjdHMuYXBwZW5kKGNvcHkpO1xuICAgIGNhcmQuYXBwZW5kKGFjdHMpO1xuICAgIGNvbnN0IGFjdGl2ZSA9IHQuc3RhdHVzID09PSBcInJ1bm5pbmdcIiB8fCB0LndhaXRpbmc7XG4gICAgaWYgKGFjdGl2ZSkgZWFybGllckFjdGl2ZUNvdW50Kys7XG4gICAgaWYgKHQud2FpdGluZykgZWFybGllcldhaXRpbmdDb3VudCsrO1xuICAgIChhY3RpdmUgPyBwYW5lIDogZG9uZSkuYXBwZW5kKGNhcmQpO1xuICB9XG4gIHN5bmNTaWRlTGF5b3V0KCk7XG4gIHVwZGF0ZVRhc2tDaHJvbWUoKTtcbn1cblxuY29uc3QgU1RBVFVTX1RFWFQ6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7XG4gIGlkbGU6IFwiSWRsZVwiLCBjb25uZWN0aW5nOiBcIkNvbm5lY3RpbmdcdTIwMjZcIiwgbGlzdGVuaW5nOiBcIkxpc3RlbmluZ1wiLCB3b3JraW5nOiBcIkxpc3RlbmluZyBcdTAwQjcgdGFza3MgcnVubmluZ1wiLFxuICBkb3JtYW50OiBcIkRvcm1hbnQgXHUwMEI3IHdhaXRpbmcgZm9yIHdha2Ugd29yZFwiLFxuICBzdGFuZGJ5OiBcIlBhdXNlZCB3aGlsZSB0YXNrcyBydW4gXHUwMEI3IHNwZWFrIHRvIHJlc3VtZVwiLCB3YWtpbmc6IFwiUmVzdW1pbmdcdTIwMjZcIiwgZW5kZWQ6IFwiRW5kZWRcIixcbn07XG5cbmZ1bmN0aW9uIHNob3dTdGF0dXMobWVzc2FnZT86IHN0cmluZykge1xuICBjb25zdCB0eXBlZCA9IEJvb2xlYW4oY2FsbElkKSAmJiBtZWRpdW0gPT09IFwidGV4dFwiO1xuICBjb25zdCBzcGVha2luZyA9IEJvb2xlYW4oY2FsbElkKSAmJiAhdHlwZWQgJiYgY29yZVN0YXR1cyAhPT0gXCJzdGFuZGJ5XCIgJiYgY29yZVN0YXR1cyAhPT0gXCJkb3JtYW50XCIgJiYgYXVkaW8ucXVldWVkID4gMC4wNTtcbiAgY29uc3QgYXJtZWRJZGxlID0gIWNhbGxJZCAmJiB3YWtlQXJtZWQ7XG4gIGNvbnN0IHNob3duID0gY2FsbElkXG4gICAgPyAoc3BlYWtpbmcgfHwgKHR5cGVkICYmIHRoaW5raW5nKSA/IFwic3BlYWtpbmdcIiA6IGNvcmVTdGF0dXMpXG4gICAgOiBhcm1lZElkbGUgPyBcImFybWVkXCIgOiBjb3JlU3RhdHVzO1xuICAkKFwic3RhdHVzXCIpLmNsYXNzTmFtZSA9IHNob3duO1xuICBkb2N1bWVudC5ib2R5LmRhdGFzZXQuc3RhdGUgPSBjYWxsSWQgPyBzaG93biA6IGFybWVkSWRsZSA/IFwiYXJtZWRcIiA6IFwiaWRsZVwiO1xuICBkb2N1bWVudC5ib2R5LmNsYXNzTGlzdC50b2dnbGUoXCJpbi1zZXNzaW9uXCIsIEJvb2xlYW4oY2FsbElkKSk7XG4gIGNvbnN0IHdha2VMYWJlbCA9IHNlbGVjdGVkV2FrZU1vZGVsKCk/LmxhYmVsID8/IFwid2FrZSB3b3JkXCI7XG4gIGxldCB0ZXh0ID0gYXJtZWRJZGxlXG4gICAgPyAod2FrZUxvYWRpbmcgPyBgTG9hZGluZyBcdTIwMUMke3dha2VMYWJlbH1cdTIwMURcdTIwMjZgXG4gICAgICA6IGF1ZGlvLmF1ZGlvU3VzcGVuZGVkID8gYFRhcCBhbnl3aGVyZSB0byBhY3RpdmF0ZSBcdTIwMUMke3dha2VMYWJlbH1cdTIwMURgXG4gICAgICA6IGBXYWl0aW5nIGZvciBcdTIwMUMke3dha2VMYWJlbH1cdTIwMURgKVxuICAgIDogc3BlYWtpbmcgPyBcIlNwZWFraW5nXCJcbiAgICA6IGNvcmVTdGF0dXMgPT09IFwiZG9ybWFudFwiID8gYERvcm1hbnQgXHUwMEI3IHNheSBcdTIwMUMke3dha2VMYWJlbH1cdTIwMURgXG4gICAgOiBTVEFUVVNfVEVYVFtjb3JlU3RhdHVzXSA/PyBjb3JlU3RhdHVzO1xuICBpZiAodHlwZWQgJiYgY29yZVN0YXR1cyAhPT0gXCJlbmRlZFwiKSB0ZXh0ID0gdGhpbmtpbmcgPyBcIldyaXRpbmdcdTIwMjZcIiA6IGNvcmVTdGF0dXMgPT09IFwid29ya2luZ1wiID8gXCJDaGF0IFx1MDBCNyB0YXNrcyBydW5uaW5nXCIgOiBcIkNoYXRcIjtcbiAgaWYgKGNhbGxJZCAmJiAhdHlwZWQgJiYgbXV0ZWQgJiYgIWhvbGRpbmcgJiYgIXNwZWFraW5nKSB0ZXh0ICs9IFwiIFx1MDBCNyBtdXRlZFwiO1xuICBpZiAoaG9sZGluZykgdGV4dCA9IFwiVGFsa2luZyAoaG9sZClcIjtcbiAgaWYgKG1lc3NhZ2UpIHRleHQgPSBgJHt0ZXh0fTogJHttZXNzYWdlfWA7XG4gIGlmIChjb3JlU3RhdHVzICE9PSBcImVuZGVkXCIgfHwgbWVzc2FnZSB8fCBhcm1lZElkbGUpICQoXCJzdGF0dXN0ZXh0XCIpLnRleHRDb250ZW50ID0gdGV4dDtcbiAgJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJodXNoXCIpLmNsYXNzTGlzdC50b2dnbGUoXCJsaXZlXCIsIHNwZWFraW5nIHx8ICh0eXBlZCAmJiB0aGlua2luZykpO1xuXG4gIGNvbnN0IGJhciA9ICQoXCJjYWxsYmFyXCIpO1xuICBiYXIuaGlkZGVuID0gIWNhbGxJZDtcbiAgJChcIndha2Utbm93XCIpLmhpZGRlbiA9ICEoY2FsbElkICYmICF0eXBlZCAmJiAoY29yZVN0YXR1cyA9PT0gXCJkb3JtYW50XCIgfHwgY29yZVN0YXR1cyA9PT0gXCJzdGFuZGJ5XCIpKTtcbiAgaWYgKGNhbGxJZCkge1xuICAgICQoXCJjYWxsYmFyLXN0YXRlXCIpLnRleHRDb250ZW50ID0gdGV4dDtcbiAgICAkKFwiY2FsbHRpbWVyXCIpLmhpZGRlbiA9IHR5cGVkO1xuICAgIGlmICghdHlwZWQpICQoXCJjYWxsdGltZXJcIikudGV4dENvbnRlbnQgPSBmb3JtYXRDbG9jayhub3coKSAtIHN0YXJ0ZWRBdCk7XG4gICAgY29uc3Qgdml6TW9kZSA9IHR5cGVkID8gKHRoaW5raW5nID8gXCJ0aGlua2luZ1wiIDogXCJpZGxlXCIpXG4gICAgICA6IHNwZWFraW5nID8gXCJzcGVha2luZ1wiXG4gICAgICA6IG11dGVkICYmICFob2xkaW5nID8gXCJtdXRlZFwiXG4gICAgICA6IHNob3duO1xuICAgIHVwZGF0ZVZpc3VhbGl6ZXIodml6TW9kZSwgbXV0ZWQgJiYgIWhvbGRpbmcgPyAwIDogYXVkaW8ubGV2ZWwpO1xuICB9XG59XG5cbi8vIFRoZSBjYWxsLlxuXG5mdW5jdGlvbiBwdXNoKGV2ZW50OiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiwgdCA9IG5vdygpKTogQ29tbWFuZFtdIHtcbiAgaWYgKCFjb3JlIHx8ICFjYWxsSWQpIHJldHVybiBbXTtcbiAgLy8gRmx1c2ggZGVmZXJyZWQgdW5zdXBwcmVzc2VkIGdhcCBmcmFtZXMgYmVmb3JlIGFueSBldmVudCB0aGF0IGNhbiBzdGFydCBuZXcgcGxheWJhY2tcbiAgLy8gKGFkdmFuY2luZyByZXBsYXlGbG9vclNlcSB3aXRob3V0IHJlc2V0dGluZyB3YWtlQ2xpZW50LCBzbyBhIHZhbGlkIHdha2UgaGl0IHN0aWxsIGxhbmRzKS5cbiAgY29uc3QgZmx1c2hlZCA9IHdha2VHYXRlLmJlZm9yZVB1c2goZXZlbnQsIHQpO1xuICBpZiAobWVkaXVtID09PSBcInZvaWNlXCIpIHtcbiAgICBmb3IgKGNvbnN0IGl0ZW0gb2YgZmx1c2hlZCkge1xuICAgICAgaWYgKCFjYWxsSWQpIGJyZWFrO1xuICAgICAgY291bnRzLm1pYysrO1xuICAgICAgcHVzaCh7IHR5cGU6IFwibWljXCIsIHBjbTogaXRlbS5wY20gfSwgaXRlbS50KTtcbiAgICB9XG4gIH1cbiAgY29uc3QgZTogUmVjb3JkPHN0cmluZywgdW5rbm93bj4gPSB7IC4uLmV2ZW50LCB0IH07XG4gIGNvbnN0IHF1aWV0ID0gZS50eXBlID09PSBcIm1pY1wiIHx8IGUudHlwZSA9PT0gXCJ0aWNrXCI7XG4gIGlmICghcXVpZXQpIGxvZyhcImluXCIsIGUudHlwZSA9PT0gXCJ3cy5tZXNzYWdlXCIgPyBgd3MgJHtlLnNpZH0gXHUyMTkwICR7YnJpZWYoU3RyaW5nKGUuZGF0YSkpfWAgOiBKU09OLnN0cmluZ2lmeShlKS5zbGljZSgwLCA0MDApLCBcImluXCIpO1xuICBjb25zdCBjb21tYW5kcyA9IEpTT04ucGFyc2UoY29yZS5wdXNoKGNhbGxJZCwgSlNPTi5zdHJpbmdpZnkoZSkpKSBhcyBDb21tYW5kW107XG4gIHJ1bihjb21tYW5kcywgdCwgdHlwZW9mIGV2ZW50LnR5cGUgPT09IFwic3RyaW5nXCIgPyBldmVudC50eXBlIDogdW5kZWZpbmVkKTtcbiAgcmV0dXJuIGNvbW1hbmRzO1xufVxuXG5mdW5jdGlvbiBydW4oY29tbWFuZHM6IENvbW1hbmRbXSwgZXZlbnRUaW1lID0gbm93KCksIGV2ZW50VHlwZT86IHN0cmluZykge1xuICB3YWtlR2F0ZS5vYnNlcnZlQ29tbWFuZHMoY29tbWFuZHMsIGV2ZW50VGltZSwgZXZlbnRUeXBlKTtcbiAgZm9yIChjb25zdCBjIG9mIGNvbW1hbmRzKSB7XG4gICAgc3dpdGNoIChjLnR5cGUpIHtcbiAgICAgIGNhc2UgXCJ3cy5jb25uZWN0XCI6IGNvbm5lY3QoYy5zaWQsIGMucHVycG9zZSA9PT0gXCJjYXB0aW9uc1wiLCBjLmFwaSk7IGJyZWFrO1xuICAgICAgY2FzZSBcIndzLnNlbmRcIjoge1xuICAgICAgICBzb2NrZXRzLmdldChjLnNpZCk/LnNlbmQoYy5kYXRhKTtcbiAgICAgICAgY29uc3QgaXNBdWRpbyA9IGMuZGF0YS5zdGFydHNXaXRoKCd7XCJyZWFsdGltZUlucHV0XCI6e1wiYXVkaW9cIicpIHx8IGMuZGF0YS5zdGFydHNXaXRoKCd7XCJ0eXBlXCI6XCJzZXNzaW9uLmlucHV0X2F1ZGlvLmFwcGVuZFwiJyk7XG4gICAgICAgIGlmICghaXNBdWRpbykgbG9nKFwib3V0XCIsIGB3cyAke2Muc2lkfSBcdTIxOTIgJHticmllZihjLmRhdGEpfWAsIFwib3V0XCIpO1xuICAgICAgICBlbHNlIGlmICghY2FwdGlvblNvY2tldHMuaGFzKGMuc2lkKSkgY291bnRzLnNlbnQrKztcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgICBjYXNlIFwid3MuY2xvc2VcIjogc29ja2V0cy5nZXQoYy5zaWQpPy5jbG9zZSgpOyBzb2NrZXRzLmRlbGV0ZShjLnNpZCk7IGxvZyhcIm91dFwiLCBgd3MgJHtjLnNpZH0gY2xvc2VgLCBcIm91dFwiKTsgYnJlYWs7XG4gICAgICBjYXNlIFwibWljLnN0YXJ0XCI6IHtcbiAgICAgICAgbG9nKFwib3V0XCIsIGMudHlwZSwgXCJvdXRcIik7XG4gICAgICAgIGNvbnN0IHBlbmRpbmdPcGVuaW5nID0gd2FrZVN0YXJ0aW5nID8gb3BlbmluZ0NodW5rcy5zcGxpY2UoMCkgOiBbXTtcbiAgICAgICAgb3BlbmluZ0J5dGVzID0gMDtcbiAgICAgICAgd2FrZVN0YXJ0aW5nID0gZmFsc2U7XG4gICAgICAgIHZvaWQgYXVkaW8uZW5zdXJlTWljKG9uTWljLCBtaWNPcHRpb25zKCkpLmNhdGNoKChlcnIpID0+IHsgbG9nKFwiZXJyb3JcIiwgYG1pY3JvcGhvbmU6ICR7ZXJyLm1lc3NhZ2V9YCwgXCJlcnJcIik7IHRvYXN0KGBNaWNyb3Bob25lOiAke2Vyci5tZXNzYWdlfWApOyB9KTtcbiAgICAgICAgaWYgKHBlbmRpbmdPcGVuaW5nLmxlbmd0aCA+IDApIHtcbiAgICAgICAgICBjb25zdCB0b3RhbE1zID0gTWF0aC5yb3VuZChwZW5kaW5nT3BlbmluZy5yZWR1Y2UoKHMsIGIpID0+IHMgKyBiLmJ5dGVMZW5ndGgsIDApIC8gMzIpO1xuICAgICAgICAgIGxvZyhcIm91dFwiLCBgZmx1c2hpbmcgJHt0b3RhbE1zfSBtcyBzcG9rZW4gYWZ0ZXIgd2FrZSB3b3JkYCwgXCJvdXRcIik7XG4gICAgICAgICAgcXVldWVNaWNyb3Rhc2soKCkgPT4ge1xuICAgICAgICAgICAgaWYgKCFjYWxsSWQpIHJldHVybjtcbiAgICAgICAgICAgIGZvciAoY29uc3QgY2h1bmsgb2YgcGVuZGluZ09wZW5pbmcpIHtcbiAgICAgICAgICAgICAgaWYgKCFjYWxsSWQpIGJyZWFrO1xuICAgICAgICAgICAgICBjb3VudHMubWljKys7XG4gICAgICAgICAgICAgIHB1c2goeyB0eXBlOiBcIm1pY1wiLCBwY206IGJ5dGVzVG9CYXNlNjQoY2h1bmspIH0pO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0pO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgICAgY2FzZSBcIm1pYy5yZXN0YXJ0XCI6XG4gICAgICAgIGxvZyhcIm91dFwiLCBjLnR5cGUsIFwib3V0XCIpO1xuICAgICAgICB2b2lkIGF1ZGlvLnN0YXJ0TWljKG9uTWljLCBtaWNPcHRpb25zKCkpLmNhdGNoKChlcnIpID0+IHsgbG9nKFwiZXJyb3JcIiwgYG1pY3JvcGhvbmU6ICR7ZXJyLm1lc3NhZ2V9YCwgXCJlcnJcIik7IHRvYXN0KGBNaWNyb3Bob25lOiAke2Vyci5tZXNzYWdlfWApOyB9KTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlIFwibWljLnN0b3BcIjpcbiAgICAgICAgaWYgKCF3YWtlQXJtZWQpIGF1ZGlvLnN0b3BNaWMoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlIFwicGxheVwiOiB7XG4gICAgICAgIGNvbnN0IHQgPSBub3coKTtcbiAgICAgICAgLy8gQSByZXBseSBzdGFydGluZzogZnJvbSB0aGUgZW5kIG9mIHRoZSB1c2VyJ3Mgc3BlZWNoIHRvIGl0cyBmaXJzdCBzb3VuZC5cbiAgICAgICAgaWYgKCFtZXRyaWNzLnJlcGxpZWQgJiYgYXVkaW8ucXVldWVkIDwgMC4wNSAmJiB0IC0gbWV0cmljcy5sYXN0UGxheSA+IDAuNiAmJiBtZXRyaWNzLmxhc3RWb2ljZSA+IDAgJiYgdCAtIG1ldHJpY3MubGFzdFZvaWNlIDwgMTApIHtcbiAgICAgICAgICBtZXRyaWNzLnJlcGx5LnB1c2godCAtIG1ldHJpY3MubGFzdFZvaWNlKTtcbiAgICAgICAgICBpZiAobWV0cmljcy5yZXBseS5sZW5ndGggPiAyMCkgbWV0cmljcy5yZXBseS5zaGlmdCgpO1xuICAgICAgICAgIG1ldHJpY3MucmVwbGllZCA9IHRydWU7XG4gICAgICAgICAgc2hvd01ldHJpY3MoKTtcbiAgICAgICAgfVxuICAgICAgICBtZXRyaWNzLmxhc3RQbGF5ID0gdDtcbiAgICAgICAgYXVkaW8ucGxheShjLnBjbSk7XG4gICAgICAgIGNvdW50cy5wbGF5Kys7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgICAgY2FzZSBcImZsdXNoXCI6XG4gICAgICAgIGF1ZGlvLmZsdXNoKCk7XG4gICAgICAgIGxvZyhcIm91dFwiLCBcImZsdXNoXCIsIFwib3V0XCIpO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgXCJjdWVcIjpcbiAgICAgICAgYXVkaW8uY3VlKGMucGNtKTtcbiAgICAgICAgbG9nKFwib3V0XCIsIGBjdWUgJHtjLmVhcmNvbn1gLCBcIm91dFwiKTtcbiAgICAgICAgLy8gQSByZXF1ZXN0IHRoYXQgYmVjYW1lIGEgdGFzayBnZXRzIGEgdG9uZSwgbm90IGEgc3Bva2VuIHJlcGx5OiBub3RoaW5nIHRvIHRpbWUuXG4gICAgICAgIGlmIChjLmVhcmNvbiA9PT0gXCJ0YXNrU3RhcnRlZFwiKSBtZXRyaWNzLnJlcGxpZWQgPSB0cnVlO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgXCJ3YWtld29yZFwiOiBlbnN1cmVDb3JlV2FrZShCb29sZWFuKGMub24pKTsgYnJlYWs7XG4gICAgICBjYXNlIFwidG9vbC5jYWxsXCI6IHZvaWQgdG9vbChjKTsgYnJlYWs7XG4gICAgICBjYXNlIFwidG9vbC5jYW5jZWxcIjogY2FuY2VsUnVuKGMucnVuLCBjLnJlYXNvbik7IGJyZWFrO1xuICAgICAgY2FzZSBcInRvb2wuc3RlZXJcIjogdm9pZCBzdGVlclJ1bihjKTsgYnJlYWs7XG4gICAgICBjYXNlIFwic3RhdHVzXCI6IHtcbiAgICAgICAgY29uc3QgcHJldiA9IGNvcmVTdGF0dXM7XG4gICAgICAgIGNvcmVTdGF0dXMgPSBjLnN0YXR1cztcbiAgICAgICAgaWYgKGMuc3RhdHVzID09PSBcImRvcm1hbnRcIiAmJiBwcmV2ICE9PSBcImRvcm1hbnRcIiAmJiBjaGVja2VkKFwid2FrZS1jdWVcIikpIGF1ZGlvLmN1ZShTTEVFUF9UT05FKTtcbiAgICAgICAgc2hvd1N0YXR1cyhjLnN0YXR1cyA9PT0gXCJlbmRlZFwiID8gYy5tZXNzYWdlID8/IHVuZGVmaW5lZCA6IHVuZGVmaW5lZCk7XG4gICAgICAgIGxvZyhcInN0YXR1c1wiLCBjLnN0YXR1cyArIChjLm1lc3NhZ2UgPyBgOiAke2MubWVzc2FnZX1gIDogXCJcIiksIFwic3RhdHVzXCIpO1xuICAgICAgICBpZiAoYy5zdGF0dXMgPT09IFwiZW5kZWRcIikgeyBpZiAoYy5tZXNzYWdlKSBub3RlKGMubWVzc2FnZSk7IGVuZCgpOyB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgICAgY2FzZSBcImxsbS5yZXF1ZXN0XCI6IHZvaWQgZ2VuZXJhdGUoYy5pZCwgYy5ib2R5KTsgYnJlYWs7XG4gICAgICBjYXNlIFwibGxtLmNhbmNlbFwiOiByZXF1ZXN0cy5nZXQoYy5pZCk/LmFib3J0KCk7IHJlcXVlc3RzLmRlbGV0ZShjLmlkKTsgbG9nKFwib3V0XCIsIGByZXF1ZXN0ICR7Yy5pZH0gZHJvcHBlZGAsIFwib3V0XCIpOyBicmVhaztcbiAgICAgIGNhc2UgXCJ0aGlua2luZ1wiOiB0aGlua2luZyA9IGMub247IHNob3dTdGF0dXMoKTsgYnJlYWs7XG4gICAgICBjYXNlIFwiZXJyb3JcIjogbm90ZShjLm1lc3NhZ2UpOyBsb2coXCJlcnJvclwiLCBjLm1lc3NhZ2UsIFwiZXJyXCIpOyBicmVhaztcbiAgICAgIGNhc2UgXCJjYXB0aW9uXCI6IGNhcHRpb24oYy50ZXh0KTsgYnJlYWs7XG4gICAgICBjYXNlIFwidHJhbnNjcmlwdFwiOlxuICAgICAgICB0cmFuc2NyaXB0KGMucm9sZSwgYy50ZXh0LCBjLmxpbmUpO1xuICAgICAgICByZW1lbWJlcihjLnJvbGUsIGMudGV4dCwgYy5yb2xlID09PSBcImFzc2lzdGFudFwiID8gYXNzaXN0YW50U3BlYWtlcigpIDogdW5kZWZpbmVkLCBsYXN0TGluZSA9PT0gYy5saW5lKTtcbiAgICAgICAgbGFzdExpbmUgPSBjLmxpbmU7XG4gICAgICAgIGJyZWFrO1xuICAgICAgY2FzZSBcInRhc2tcIjoge1xuICAgICAgICBjb25zdCB2aWV3ID0gdGFza3MuZ2V0KGMuaWQpID8/IHsgYywgc2luY2U6IG5vdygpLCBlbmRlZDogbnVsbCB9O1xuICAgICAgICBpZiAoYy5zdGF0ZSA9PT0gXCJydW5uaW5nXCIgJiYgdmlldy5jLnN0YXRlICE9PSBcInJ1bm5pbmdcIikgeyB2aWV3LnNpbmNlID0gbm93KCk7IHZpZXcuZW5kZWQgPSBudWxsOyB9XG4gICAgICAgIGlmIChjLnN0YXRlICE9PSBcInJ1bm5pbmdcIiAmJiB2aWV3LmVuZGVkID09IG51bGwpIHZpZXcuZW5kZWQgPSBub3coKTtcbiAgICAgICAgdmlldy5jID0gYztcbiAgICAgICAgdGFza3Muc2V0KGMuaWQsIHZpZXcpO1xuICAgICAgICBzaG93VGFza3MoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgICBjYXNlIFwicXVlc3Rpb25zXCI6IGJyZWFrO1xuICAgICAgY2FzZSBcIm1pY1NpbGVudFwiOiAkKFwibWljd2FyblwiKS5oaWRkZW4gPSAhYy5zaWxlbnQ7IGJyZWFrO1xuICAgICAgY2FzZSBcInZvaWNlQ29tbWFuZFwiOlxuICAgICAgICB0b2FzdChgSGVhcmQgXHUyMDFDJHtjLmhlYXJkfVx1MjAxRDogJHtjLmNvbW1hbmQgPT09IFwic3RvcFwiID8gXCJzdG9wcGVkXCIgOiBjLmNvbW1hbmQgPT09IFwiY2FuY2VsQWxsXCIgPyBcImNhbmNlbGxpbmcgZXZlcnkgdGFza1wiIDogXCJoYW5naW5nIHVwXCJ9YCk7XG4gICAgICAgIGxvZyhcIm91dFwiLCBgdm9pY2UgY29tbWFuZCAke2MuY29tbWFuZH06ICR7Yy5oZWFyZH1gLCBcIm91dFwiKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlIFwibG9nXCI6IGxvZyhjLmxldmVsLCBjLm1lc3NhZ2UsIGMubGV2ZWwgPT09IFwid2FyblwiID8gXCJ3YXJuXCIgOiBcIlwiKTsgYnJlYWs7XG4gICAgICBkZWZhdWx0OiBsb2coXCJvdXRcIiwgSlNPTi5zdHJpbmdpZnkoYykuc2xpY2UoMCwgMzAwKSwgXCJvdXRcIik7XG4gICAgfVxuICB9XG59XG5cbmZ1bmN0aW9uIGZsdXNoRGVmZXJyZWRNaWMoKSB7XG4gIGNvbnN0IGl0ZW1zID0gd2FrZUdhdGUuZmx1c2hEZWZlcnJlZCgpO1xuICBpZiAoIWNhbGxJZCB8fCBtZWRpdW0gIT09IFwidm9pY2VcIikgcmV0dXJuO1xuICBmb3IgKGNvbnN0IGl0ZW0gb2YgaXRlbXMpIHtcbiAgICBpZiAoIWNhbGxJZCkgYnJlYWs7XG4gICAgY291bnRzLm1pYysrO1xuICAgIHB1c2goeyB0eXBlOiBcIm1pY1wiLCBwY206IGl0ZW0ucGNtIH0sIGl0ZW0udCk7XG4gIH1cbn1cblxuZnVuY3Rpb24gb25NaWMoc2FtcGxlczogSW50MTZBcnJheSwgbGV2ZWw6IG51bWJlcikge1xuICBjb25zdCB0ID0gbm93KCk7XG4gIGNvbnN0IHN1cHByZXNzZWQgPSBjYWxsSWQgIT09IDAgJiYgbWVkaXVtID09PSBcInZvaWNlXCIgJiYgd2FrZUdhdGUuaXNTdXBwcmVzc2VkKHQpO1xuICBjb25zdCBzZXEgPSBzaG91bGRGZWVkV2FrZSgpID8gd2FrZUNsaWVudC5mZWVkKHNhbXBsZXMsIHN1cHByZXNzZWQpIDogMDtcbiAgaWYgKHdha2VTdGFydGluZykge1xuICAgIGNvbnN0IGNvcHkgPSBuZXcgVWludDhBcnJheShzYW1wbGVzLmJ5dGVMZW5ndGgpO1xuICAgIGNvcHkuc2V0KG5ldyBVaW50OEFycmF5KHNhbXBsZXMuYnVmZmVyLCBzYW1wbGVzLmJ5dGVPZmZzZXQsIHNhbXBsZXMuYnl0ZUxlbmd0aCkpO1xuICAgIG9wZW5pbmdDaHVua3MucHVzaChjb3B5KTtcbiAgICBvcGVuaW5nQnl0ZXMgKz0gY29weS5ieXRlTGVuZ3RoO1xuICAgIHdoaWxlIChvcGVuaW5nQnl0ZXMgPiBPUEVOSU5HX01BWF9CWVRFUyAmJiBvcGVuaW5nQ2h1bmtzLmxlbmd0aCA+IDEpIHtcbiAgICAgIG9wZW5pbmdCeXRlcyAtPSBvcGVuaW5nQ2h1bmtzLnNoaWZ0KCkhLmJ5dGVMZW5ndGg7XG4gICAgfVxuICAgIHJldHVybjtcbiAgfVxuICBpZiAoIWNhbGxJZCB8fCBtZWRpdW0gIT09IFwidm9pY2VcIikgcmV0dXJuO1xuICBpZiAobGV2ZWwgPiAwLjAzICYmICEobXV0ZWQgJiYgIWhvbGRpbmcpKSB7XG4gICAgbWV0cmljcy5sYXN0Vm9pY2UgPSB0O1xuICAgIGlmIChhdWRpby5xdWV1ZWQgPCAwLjA1KSBtZXRyaWNzLnJlcGxpZWQgPSBmYWxzZTtcbiAgfVxuICBjb25zdCBwY20gPSBieXRlc1RvQmFzZTY0KG5ldyBVaW50OEFycmF5KHNhbXBsZXMuYnVmZmVyLCBzYW1wbGVzLmJ5dGVPZmZzZXQsIHNhbXBsZXMuYnl0ZUxlbmd0aCkpO1xuICBjb25zdCB0b1NlbmQgPSB3YWtlR2F0ZS5vbk1pY0ZyYW1lKHtcbiAgICBwY20sXG4gICAgdCxcbiAgICBzZXEsXG4gICAgbGFzdFNlcTogd2FrZUNsaWVudC5sYXN0U2VxLFxuICAgIGluRmxpZ2h0U3VwcHJlc3NlZFNlcTogd2FrZUNsaWVudC5pbkZsaWdodFN1cHByZXNzZWRTZXEsXG4gICAgc3VwcHJlc3NlZCxcbiAgfSk7XG4gIGZvciAoY29uc3QgaXRlbSBvZiB0b1NlbmQpIHtcbiAgICBpZiAoIWNhbGxJZCkgYnJlYWs7XG4gICAgY291bnRzLm1pYysrO1xuICAgIHB1c2goeyB0eXBlOiBcIm1pY1wiLCBwY206IGl0ZW0ucGNtIH0sIGl0ZW0udCk7XG4gIH1cbn1cblxuZnVuY3Rpb24gY29ubmVjdChzaWQ6IG51bWJlciwgY2FwdGlvbnM6IGJvb2xlYW4sIGFwaT86IHN0cmluZykge1xuICBjb25zdCBxdWVyeSA9IGNhcHRpb25zID8gXCI/Zm9yPWNhcHRpb25zXCIgOiBhcGkgPT09IFwiZ3B0LWxpdmVcIiA/IFwiP2FwaT1ncHQtbGl2ZVwiIDogXCJcIjtcbiAgY29uc3Qgd3MgPSBuZXcgV2ViU29ja2V0KGAke2xvY2F0aW9uLnByb3RvY29sID09PSBcImh0dHBzOlwiID8gXCJ3c3NcIiA6IFwid3NcIn06Ly8ke2xvY2F0aW9uLmhvc3R9L2xpdmUke3F1ZXJ5fWApO1xuICBzb2NrZXRzLnNldChzaWQsIHdzKTtcbiAgaWYgKGNhcHRpb25zKSBjYXB0aW9uU29ja2V0cy5hZGQoc2lkKTtcbiAgY29uc3QgbGFiZWwgPSBhcGkgPT09IFwiZ3B0LWxpdmVcIiA/IFwiYXp1cmUgZ3B0LWxpdmVcIiA6IHNlcnZlci5yb3V0ZTtcbiAgbG9nKFwib3V0XCIsIGB3cyAke3NpZH0gY29ubmVjdCAoJHtsYWJlbH0ke2NhcHRpb25zID8gXCIsIGNhcHRpb25zXCIgOiBcIlwifSlgLCBcIm91dFwiKTtcbiAgd3Mub25vcGVuID0gKCkgPT4gcHVzaCh7IHR5cGU6IFwid3Mub3BlblwiLCBzaWQgfSk7XG4gIHdzLm9ubWVzc2FnZSA9IChtKSA9PiBwdXNoKHsgdHlwZTogXCJ3cy5tZXNzYWdlXCIsIHNpZCwgZGF0YTogdHlwZW9mIG0uZGF0YSA9PT0gXCJzdHJpbmdcIiA/IG0uZGF0YSA6IFwiXCIgfSk7XG4gIHdzLm9uY2xvc2UgPSAoZSkgPT4ge1xuICAgIGlmIChzb2NrZXRzLmdldChzaWQpICE9PSB3cyAmJiBzb2NrZXRzLmhhcyhzaWQpKSByZXR1cm47XG4gICAgY29uc3QgaHR0cFN0YXR1cyA9IGUuY29kZSA+PSA0MTAwICYmIGUuY29kZSA8IDQ2MDAgPyBlLmNvZGUgLSA0MDAwIDogdW5kZWZpbmVkO1xuICAgIHB1c2goeyB0eXBlOiBcIndzLmNsb3NlZFwiLCBzaWQsIGNvZGU6IGh0dHBTdGF0dXMgPyB1bmRlZmluZWQgOiBlLmNvZGUsIHJlYXNvbjogZS5yZWFzb24sIGh0dHBTdGF0dXMgfSk7XG4gIH07XG59XG5cbi8qKiBBIGNoYXQncyByZXF1ZXN0IHRvIHRoZSB0ZXh0IG1vZGVsLCB0aHJvdWdoIHRoZSBzZXJ2ZXI6IGVhY2ggYGRhdGE6YCBsaW5lIG9mIHRoZSBtb2RlbCdzIHN0cmVhbSBnb2VzIHRvIHRoZSBjb3JlIGFzIGl0IGNvbWVzLiAqL1xuYXN5bmMgZnVuY3Rpb24gZ2VuZXJhdGUoaWQ6IG51bWJlciwgYm9keTogc3RyaW5nKSB7XG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICByZXF1ZXN0cy5zZXQoaWQsIGFib3J0KTtcbiAgbG9nKFwib3V0XCIsIGByZXF1ZXN0ICR7aWR9IFx1MjE5MiAke3NlcnZlci50ZXh0TW9kZWx9ICgke01hdGgucm91bmQoYm9keS5sZW5ndGggLyAxMDI0KX0gS0IpYCwgXCJvdXRcIik7XG4gIHRyeSB7XG4gICAgY29uc3QgcmVzcG9uc2UgPSBhd2FpdCBmZXRjaChcIi9nZW5lcmF0ZVwiLCB7IG1ldGhvZDogXCJQT1NUXCIsIHNpZ25hbDogYWJvcnQuc2lnbmFsLCBoZWFkZXJzOiB7IFwiY29udGVudC10eXBlXCI6IFwiYXBwbGljYXRpb24vanNvblwiIH0sIGJvZHkgfSk7XG4gICAgaWYgKCFyZXNwb25zZS5vayB8fCAhcmVzcG9uc2UuYm9keSkge1xuICAgICAgY29uc3QgdGV4dCA9IGF3YWl0IHJlc3BvbnNlLnRleHQoKS5jYXRjaCgoKSA9PiBcIlwiKTtcbiAgICAgIHB1c2goeyB0eXBlOiBcImxsbS5lbmRcIiwgaWQsIHN0YXR1czogcmVzcG9uc2Uuc3RhdHVzLCBlcnJvcjogYEhUVFAgJHtyZXNwb25zZS5zdGF0dXN9JHt0ZXh0ID8gXCI6IFwiICsgdGV4dC5yZXBsYWNlKC9cXHMrL2csIFwiIFwiKS5zbGljZSgwLCAyMDApIDogXCJcIn1gIH0pO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBjb25zdCByZWFkZXIgPSByZXNwb25zZS5ib2R5LnBpcGVUaHJvdWdoKG5ldyBUZXh0RGVjb2RlclN0cmVhbSgpKS5nZXRSZWFkZXIoKTtcbiAgICBsZXQgYnVmZmVyID0gXCJcIjtcbiAgICBmb3IgKDs7KSB7XG4gICAgICBjb25zdCB7IHZhbHVlLCBkb25lIH0gPSBhd2FpdCByZWFkZXIucmVhZCgpO1xuICAgICAgaWYgKGRvbmUpIGJyZWFrO1xuICAgICAgYnVmZmVyICs9IHZhbHVlO1xuICAgICAgbGV0IGN1dDtcbiAgICAgIHdoaWxlICgoY3V0ID0gYnVmZmVyLmluZGV4T2YoXCJcXG5cIikpID49IDApIHtcbiAgICAgICAgY29uc3QgbGluZSA9IGJ1ZmZlci5zbGljZSgwLCBjdXQpLnJlcGxhY2UoL1xcciQvLCBcIlwiKTtcbiAgICAgICAgYnVmZmVyID0gYnVmZmVyLnNsaWNlKGN1dCArIDEpO1xuICAgICAgICBpZiAobGluZS5zdGFydHNXaXRoKFwiZGF0YTpcIikpIHB1c2goeyB0eXBlOiBcImxsbS5kYXRhXCIsIGlkLCBkYXRhOiBsaW5lLnNsaWNlKDUpLnRyaW0oKSB9KTtcbiAgICAgIH1cbiAgICB9XG4gICAgcHVzaCh7IHR5cGU6IFwibGxtLmVuZFwiLCBpZCB9KTtcbiAgfSBjYXRjaCAoZXJyKSB7XG4gICAgaWYgKCFhYm9ydC5zaWduYWwuYWJvcnRlZCkgcHVzaCh7IHR5cGU6IFwibGxtLmVuZFwiLCBpZCwgZXJyb3I6IChlcnIgYXMgRXJyb3IpLm1lc3NhZ2UgfSk7XG4gIH0gZmluYWxseSB7XG4gICAgcmVxdWVzdHMuZGVsZXRlKGlkKTtcbiAgfVxufVxuXG5mdW5jdGlvbiBjYW5jZWxSdW4oa2V5OiBzdHJpbmcsIHJlYXNvbjogc3RyaW5nKSB7XG4gIGNvbnN0IHIgPSBydW5zLmdldChrZXkpO1xuICBsb2coXCJvdXRcIiwgYGNhbmNlbCAke2tleX0gKCR7cmVhc29ufSlgLCBcIm91dFwiKTtcbiAgaWYgKCFyKSByZXR1cm47XG4gIHJ1bnMuZGVsZXRlKGtleSk7XG4gIHIuYWJvcnQuYWJvcnQoKTtcbiAgLy8gQ2FuY2VsbGVkIG9uIHB1cnBvc2U6IHRoZSBhZ2VudCBzdG9wcyB0b28uIEEgY2FsbCB0aGF0IGVuZGVkIGxlYXZlcyBhIGNvZGluZyBhZ2VudCB3b3JraW5nIGluIFQzLlxuICBpZiAocmVhc29uID09PSBcImNhbmNlbGxlZFwiICYmICFjaGVja2VkKFwiZmFrZWhlcm1lc1wiKSkge1xuICAgIHZvaWQgZmV0Y2goci5hZ2VudCA9PT0gXCJ0M1wiID8gXCIvYWdlbnQvY2FuY2VsXCIgOiBcIi9oZXJtZXMvc3RvcFwiLCB7IG1ldGhvZDogXCJQT1NUXCIsIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsgY2FsbDogY2FsbE5hbWUsIHRhc2tJZDogci50YXNrSWQgfSkgfSk7XG4gIH1cbn1cblxuLyoqIE1vcmUgZm9yIGEgcnVubmluZyB0YXNrLCBpbnRvIGl0cyBjdXJyZW50IHJ1bjsgaWYgdGhlIGFnZW50IHdvbid0IHRha2UgaXQsIHRoZSBjb3JlIHF1ZXVlcyBpdCBpbnN0ZWFkLiAqL1xuYXN5bmMgZnVuY3Rpb24gc3RlZXJSdW4oYzogQ29tbWFuZCkge1xuICBjb25zdCByID0gcnVucy5nZXQoYy5ydW4pO1xuICBsb2coXCJvdXRcIiwgYHN0ZWVyICR7Yy5ydW59OiAke2MudGV4dH1gLCBcIm91dFwiKTtcbiAgaWYgKGNoZWNrZWQoXCJmYWtlaGVybWVzXCIpKSByZXR1cm47XG4gIGNvbnN0IG9rID0gciAhPSBudWxsICYmXG4gICAgKGF3YWl0IGZldGNoKGMuYWdlbnQgPT09IFwidDNcIiA/IFwiL2FnZW50L3N0ZWVyXCIgOiBcIi9oZXJtZXMvc3RlZXJcIiwgeyBtZXRob2Q6IFwiUE9TVFwiLCBib2R5OiBKU09OLnN0cmluZ2lmeSh7IGNhbGw6IGNhbGxOYW1lLCB0YXNrSWQ6IHIudGFza0lkLCB0ZXh0OiBjLm1lc3NhZ2UgfSkgfSkudGhlbigoeCkgPT4geC5vaywgKCkgPT4gZmFsc2UpKTtcbiAgaWYgKCFvaykgcHVzaCh7IHR5cGU6IFwidG9vbC5zdGVlckZhaWxlZFwiLCBydW46IGMucnVuLCB0ZXh0OiBjLnRleHQgfSk7XG4gIGVsc2UgdG9hc3QoYCR7Yy5hZ2VudCA9PT0gXCJ0M1wiID8gXCJUaGUgY29kaW5nIGFnZW50XCIgOiBcIkhlcm1lc1wifSB0b29rIHRoZSBmb2xsb3ctdXAgd2hpbGUgaXQgd29ya3NgKTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gdG9vbChjOiBDb21tYW5kKSB7XG4gIGlmIChjLmtpbmQgPT09IFwiaG9zdFwiKSB7XG4gICAgbG9nKFwib3V0XCIsIGBob3N0IHRvb2wgJHtjLm5hbWV9ICR7SlNPTi5zdHJpbmdpZnkoYy5hcmdzKX1gLCBcIm91dFwiKTtcbiAgICBpZiAoYy5uYW1lID09PSBcInN3aXRjaF92b2ljZV9tb2RlbFwiKSB7XG4gICAgICBjb25zdCB0YXJnZXQgPSBjLmFyZ3M/LnByb3ZpZGVyID09PSBcImdwdC1saXZlXCIgPyBcImdwdC1saXZlXCIgOiBcImdlbWluaVwiO1xuICAgICAgY29uc3QgbGFiZWwgPSB0YXJnZXQgPT09IFwiZ3B0LWxpdmVcIiA/IFwiQXp1cmUgR1BULUxpdmVcIiA6IFwiR2VtaW5pIExpdmVcIjtcbiAgICAgIGNvbnN0IGN1cnJlbnQgPSBhY3RpdmVBcGkgPT09IFwiZ3B0LWxpdmVcIiA/IFwiZ3B0LWxpdmVcIiA6IFwiZ2VtaW5pXCI7XG4gICAgICBpZiAodGFyZ2V0ID09PSBcImdwdC1saXZlXCIgJiYgIXNlcnZlci5ncHRMaXZlKSB7XG4gICAgICAgIHB1c2goeyB0eXBlOiBcInRvb2wucmVzdWx0XCIsIHJ1bjogYy5ydW4sIHRleHQ6IFwiQXp1cmUgR1BULUxpdmUgaXMgbm90IGNvbmZpZ3VyZWQgb24gdGhpcyBzZXJ2ZXIuXCIgfSk7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChkZXZlbG9wZXJPdmVycmlkZXMoKS5oYXNBcGkpIHtcbiAgICAgICAgcHVzaCh7IHR5cGU6IFwidG9vbC5yZXN1bHRcIiwgcnVuOiBjLnJ1biwgdGV4dDogXCJDYW5ub3Qgc3dpdGNoIHZvaWNlIG1vZGVscyBiZWNhdXNlIERldmVsb3BlciBjb25maWcgSlNPTiBleHBsaWNpdGx5IHNldHMgXFxcImFwaVxcXCIuXCIgfSk7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmICh0YXJnZXQgPT09IGN1cnJlbnQpIHtcbiAgICAgICAgcHVzaCh7IHR5cGU6IFwidG9vbC5yZXN1bHRcIiwgcnVuOiBjLnJ1biwgdGV4dDogYEFscmVhZHkgdXNpbmcgJHtsYWJlbH0uYCB9KTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKGhhc0FjdGl2ZVRhc2tzKCkpIHtcbiAgICAgICAgcHVzaCh7IHR5cGU6IFwidG9vbC5yZXN1bHRcIiwgcnVuOiBjLnJ1biwgdGV4dDogXCJDYW5ub3Qgc3dpdGNoIHZvaWNlIG1vZGVscyB3aGlsZSB0YXNrcyBhcmUgYWN0aXZlIG9yIHdhaXRpbmcuIFdhaXQgZm9yIHRoZW0gdG8gZmluaXNoIG9yIGNhbmNlbCB0aGVtIGZpcnN0LlwiIH0pO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBwdXNoKHsgdHlwZTogXCJ0b29sLnJlc3VsdFwiLCBydW46IGMucnVuLCB0ZXh0OiBgU3dpdGNoaW5nIHRvICR7bGFiZWx9IG5vdy4gU2F5IGEgc2hvcnQgaGFuZG92ZXIgbGlrZSBcIlN3aXRjaGluZyB0byAke2xhYmVsfVwiLmAgfSk7XG4gICAgICBzY2hlZHVsZVByb3ZpZGVyU3dpdGNoKHRhcmdldCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IGFuc3dlciA9IGMubmFtZSA9PT0gXCJ0dl92b2x1bWVcIiA/IGBUaGUgVFYgaXMgYXQgJHsoZmFrZVR2TGV2ZWwgPSBOdW1iZXIoYy5hcmdzPy5sZXZlbCA/PyBmYWtlVHZMZXZlbCkpfS5gXG4gICAgICA6IGMubmFtZSA9PT0gXCJ0dl9wYXVzZVwiID8gKGMuYXJncz8ucGF1c2UgPT09IGZhbHNlID8gXCJQbGF5aW5nLlwiIDogXCJQYXVzZWQuXCIpIDogXCJEb25lLlwiO1xuICAgIHNldFRpbWVvdXQoKCkgPT4gcHVzaCh7IHR5cGU6IFwidG9vbC5yZXN1bHRcIiwgcnVuOiBjLnJ1biwgdGV4dDogYW5zd2VyIH0pLCAzMDApO1xuICAgIHJldHVybjtcbiAgfVxuICBjb25zdCBhZ2VudCA9IGMuYWdlbnQgPT09IFwidDNcIiA/IFwidDNcIiA6IFwiaGVybWVzXCI7XG4gIGNvbnN0IG9yaWdpblNlc3Npb24gPSBhY3RpdmVTZXNzaW9uO1xuICBsb2coXCJvdXRcIiwgYCR7YWdlbnR9ICR7Yy5mb2xsb3dVcCA/IFwiZm9sbG93LXVwXCIgOiBcInRhc2tcIn0gXCIke2MubGFiZWx9XCIke2MucHJvamVjdCA/IGAgaW4gJHtjLnByb2plY3R9YCA6IFwiXCJ9OiAke2MucmVxdWVzdH1gLCBcIm91dFwiKTtcbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIHJ1bnMuc2V0KGMucnVuLCB7IGFib3J0LCBhZ2VudCwgdGFza0lkOiBjLnRhc2tJZCB9KTtcbiAgY29uc3QgZG9uZSA9ICh0ZXh0OiBzdHJpbmcsIGZhaWxlZCA9IGZhbHNlKSA9PiB7XG4gICAgaWYgKCFydW5zLmhhcyhjLnJ1bikpIHJldHVybjtcbiAgICBydW5zLmRlbGV0ZShjLnJ1bik7XG4gICAgY29uc3QgdmlldyA9IHRhc2tzLmdldChjLnRhc2tJZCk7XG4gICAgY29uc3QgcmVzSWQgPSByZXN1bHQoYWdlbnQsIGMubGFiZWwsIHRleHQsIGZhaWxlZCwgYy50YXNrSWQsIG9yaWdpblNlc3Npb24pO1xuICAgIG5vdGlmeShgJHthZ2VudCA9PT0gXCJ0M1wiID8gXCJUM1wiIDogXCJIZXJtZXNcIn0gXHUwMEI3ICR7Yy5sYWJlbH1gLCB0ZXh0KTtcbiAgICBpZiAoIWZhaWxlZCkgeyByZW1lbWJlcihcImFzc2lzdGFudFwiLCB0ZXh0LCBgJHthZ2VudCA9PT0gXCJ0M1wiID8gXCJUM1wiIDogXCJIZXJtZXNcIn0gXHUwMEI3ICR7Yy5sYWJlbH1gKTsgbGFzdExpbmUgPSBudWxsOyB9XG4gICAgaWYgKHZpZXcpIHsgdmlldy5yZXN1bHRJZCA9IHJlc0lkOyBzaG93VGFza3MoKTsgfVxuICAgIHB1c2goeyB0eXBlOiBcInRvb2wucmVzdWx0XCIsIHJ1bjogYy5ydW4sIHRleHQsIGZhaWxlZCB9KTtcbiAgfTtcbiAgaWYgKGNoZWNrZWQoXCJmYWtlaGVybWVzXCIpKSB7XG4gICAgY29uc3QgdGltZXIgPSBzZXRUaW1lb3V0KCgpID0+IGRvbmUoYChGYWtlICR7YWdlbnQgPT09IFwidDNcIiA/IFwiVDNcIiA6IFwiSGVybWVzXCJ9KSBEb25lOiBcdTIwMUMke2MucmVxdWVzdH1cdTIwMUQuIE5vdGhpbmcgd2FzIGFjdHVhbGx5IHJ1bi5gKSwgTnVtYmVyKCQ8SFRNTElucHV0RWxlbWVudD4oXCJmYWtlZGVsYXlcIikudmFsdWUpICogMTAwMCk7XG4gICAgYWJvcnQuc2lnbmFsLm9uYWJvcnQgPSAoKSA9PiBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgIHJldHVybjtcbiAgfVxuICB0cnkge1xuICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgZmV0Y2goYWdlbnQgPT09IFwidDNcIiA/IFwiL2FnZW50XCIgOiBcIi9oZXJtZXNcIiwge1xuICAgICAgbWV0aG9kOiBcIlBPU1RcIiwgc2lnbmFsOiBhYm9ydC5zaWduYWwsIGhlYWRlcnM6IHsgXCJjb250ZW50LXR5cGVcIjogXCJhcHBsaWNhdGlvbi9qc29uXCIgfSxcbiAgICAgIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsgY2FsbDogY2FsbE5hbWUsIHRhc2tJZDogYy50YXNrSWQsIGZvbGxvd1VwOiBjLmZvbGxvd1VwLCBtZXNzYWdlOiBjLm1lc3NhZ2UsIGxhYmVsOiBjLmxhYmVsLCByZXF1ZXN0OiBjLnJlcXVlc3QsIHByb2plY3Q6IGMucHJvamVjdCwgYXBwcm92YWxzOiBcInNjcmVlblwiIH0pLFxuICAgIH0pO1xuICAgIGlmICghcmVzcG9uc2Uub2sgfHwgIXJlc3BvbnNlLmJvZHkpIHRocm93IG5ldyBFcnJvcihgSFRUUCAke3Jlc3BvbnNlLnN0YXR1c31gKTtcbiAgICBjb25zdCByZWFkZXIgPSByZXNwb25zZS5ib2R5LnBpcGVUaHJvdWdoKG5ldyBUZXh0RGVjb2RlclN0cmVhbSgpKS5nZXRSZWFkZXIoKTtcbiAgICBsZXQgYnVmZmVyID0gXCJcIjtcbiAgICBmb3IgKDs7KSB7XG4gICAgICBjb25zdCB7IHZhbHVlLCBkb25lOiBmaW5pc2hlZCB9ID0gYXdhaXQgcmVhZGVyLnJlYWQoKTtcbiAgICAgIGlmIChmaW5pc2hlZCkgYnJlYWs7XG4gICAgICBidWZmZXIgKz0gdmFsdWU7XG4gICAgICBsZXQgY3V0O1xuICAgICAgd2hpbGUgKChjdXQgPSBidWZmZXIuaW5kZXhPZihcIlxcblxcblwiKSkgPj0gMCkge1xuICAgICAgICBjb25zdCBibG9jayA9IGJ1ZmZlci5zbGljZSgwLCBjdXQpO1xuICAgICAgICBidWZmZXIgPSBidWZmZXIuc2xpY2UoY3V0ICsgMik7XG4gICAgICAgIGNvbnN0IGV2ZW50ID0gYmxvY2subWF0Y2goL15ldmVudDogKC4qKSQvbSk/LlsxXTtcbiAgICAgICAgaWYgKCFldmVudCkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGRhdGEgPSBKU09OLnBhcnNlKGJsb2NrLm1hdGNoKC9eZGF0YTogKC4qKSQvbSk/LlsxXSA/PyBcInt9XCIpO1xuICAgICAgICBpZiAoZXZlbnQgPT09IFwicHJvZ3Jlc3NcIikgcHVzaCh7IHR5cGU6IFwidGFzay5wcm9ncmVzc1wiLCB0YXNrOiBjLnRhc2tJZCwgdGV4dDogZGF0YS50ZXh0IH0pO1xuICAgICAgICBlbHNlIGlmIChldmVudCA9PT0gXCJ0aHJlYWRcIikgeyBjb25zdCB2aWV3ID0gdGFza3MuZ2V0KGMudGFza0lkKTsgaWYgKHZpZXcpIHsgdmlldy50aHJlYWQgPSBkYXRhLnRocmVhZDsgc2hvd1Rhc2tzKCk7IH0gfVxuICAgICAgICBlbHNlIGlmIChldmVudCA9PT0gXCJhcHByb3ZhbFwiKSB7XG4gICAgICAgICAgY29uc3QgdmlldyA9IHRhc2tzLmdldChjLnRhc2tJZCk7XG4gICAgICAgICAgaWYgKHZpZXcpIHsgdmlldy5hcHByb3ZhbCA9IHsgY29tbWFuZDogZGF0YS5jb21tYW5kIH07IHNob3dUYXNrcyh0cnVlKTsgfVxuICAgICAgICAgIHRvYXN0KGBIZXJtZXMgYXNrcyB0byBydW46ICR7ZGF0YS5jb21tYW5kLnNsaWNlKDAsIDgwKX1gKTtcbiAgICAgICAgICBub3RpZnkoYEhlcm1lcyBcdTAwQjcgJHtjLmxhYmVsfSBuZWVkcyB5b3VyIGFwcHJvdmFsYCwgZGF0YS5jb21tYW5kKTtcbiAgICAgICAgICBhdWRpby5jdWUoQVBQUk9WQUxfVE9ORSk7XG4gICAgICAgIH1cbiAgICAgICAgZWxzZSBpZiAoZXZlbnQgPT09IFwicmVzdWx0XCIpIGRvbmUoZGF0YS50ZXh0LCBkYXRhLmZhaWxlZCk7XG4gICAgICAgIGVsc2UgaWYgKGV2ZW50ID09PSBcImVycm9yXCIpIHsgcnVucy5kZWxldGUoYy5ydW4pOyBwdXNoKHsgdHlwZTogXCJ0b29sLmVycm9yXCIsIHJ1bjogYy5ydW4sIG1lc3NhZ2U6IGRhdGEubWVzc2FnZSB9KTsgfVxuICAgICAgfVxuICAgIH1cbiAgICBpZiAocnVucy5oYXMoYy5ydW4pKSB7IHJ1bnMuZGVsZXRlKGMucnVuKTsgcHVzaCh7IHR5cGU6IFwidG9vbC5lcnJvclwiLCBydW46IGMucnVuLCBtZXNzYWdlOiBcInRoZSBzZXJ2ZXIgY2xvc2VkIHRoZSBzdHJlYW0gd2l0aG91dCBhIHJlc3VsdFwiIH0pOyB9XG4gIH0gY2F0Y2ggKGVycikge1xuICAgIGlmICghYWJvcnQuc2lnbmFsLmFib3J0ZWQgJiYgcnVucy5oYXMoYy5ydW4pKSB7IHJ1bnMuZGVsZXRlKGMucnVuKTsgcHVzaCh7IHR5cGU6IFwidG9vbC5lcnJvclwiLCBydW46IGMucnVuLCBtZXNzYWdlOiAoZXJyIGFzIEVycm9yKS5tZXNzYWdlIH0pOyB9XG4gIH1cbn1cblxuZnVuY3Rpb24gbWljT3B0aW9ucygpIHtcbiAgY29uc3QgYWVjID0gY2hlY2tlZChcImFlY1wiKTtcbiAgcmV0dXJuIHsgZWNob0NhbmNlbGxhdGlvbjogYWVjLCBub2lzZVN1cHByZXNzaW9uOiBhZWMsIGF1dG9HYWluQ29udHJvbDogYWVjIH07XG59XG5cbmZ1bmN0aW9uIG51bWJlclNldHRpbmcoaWQ6IHN0cmluZywgZmFsbGJhY2s6IG51bWJlciwgbWluID0gMCwgbWF4ID0gMzYwMCk6IG51bWJlciB7XG4gIGNvbnN0IG4gPSBOdW1iZXIoJDxIVE1MSW5wdXRFbGVtZW50PihpZCkudmFsdWUpO1xuICByZXR1cm4gTnVtYmVyLmlzRmluaXRlKG4pID8gTWF0aC5tYXgobWluLCBNYXRoLm1pbihtYXgsIG4pKSA6IGZhbGxiYWNrO1xufVxuXG5mdW5jdGlvbiBkZXZlbG9wZXJPdmVycmlkZXMoKSB7XG4gIHRyeSB7XG4gICAgY29uc3QgZ2l2ZW4gPSBKU09OLnBhcnNlKCQ8SFRNTFRleHRBcmVhRWxlbWVudD4oXCJjb25maWdcIikudmFsdWUpO1xuICAgIGlmICghZ2l2ZW4gfHwgdHlwZW9mIGdpdmVuICE9PSBcIm9iamVjdFwiKSB7XG4gICAgICByZXR1cm4geyBub25XZWJQbGF0Zm9ybTogbnVsbCBhcyBzdHJpbmcgfCBudWxsLCBoYXNBcGk6IGZhbHNlLCBoYXNBdHRlbnRpb246IGZhbHNlLCBoYXNIYW5nVXA6IGZhbHNlLCBoYXNTdGFuZGJ5OiBmYWxzZSwgaGFzTWljV2hpbGVTcGVha2luZzogZmFsc2UgfTtcbiAgICB9XG4gICAgY29uc3Qgbm9uV2ViUGxhdGZvcm0gPSB0eXBlb2YgZ2l2ZW4ucGxhdGZvcm0gPT09IFwic3RyaW5nXCIgJiYgZ2l2ZW4ucGxhdGZvcm0gIT09IFwid2ViXCIgPyBnaXZlbi5wbGF0Zm9ybSA6IG51bGw7XG4gICAgY29uc3QgbWljID0gZ2l2ZW4ubWljICYmIHR5cGVvZiBnaXZlbi5taWMgPT09IFwib2JqZWN0XCIgPyBnaXZlbi5taWMgOiBudWxsO1xuICAgIHJldHVybiB7XG4gICAgICBub25XZWJQbGF0Zm9ybSxcbiAgICAgIGhhc0FwaTogZ2l2ZW4uYXBpICE9PSB1bmRlZmluZWQsXG4gICAgICBoYXNBdHRlbnRpb246IGdpdmVuLmF0dGVudGlvbiAhPT0gdW5kZWZpbmVkLFxuICAgICAgaGFzSGFuZ1VwOiBnaXZlbi5oYW5nVXBBZnRlciAhPT0gdW5kZWZpbmVkLFxuICAgICAgaGFzU3RhbmRieTogZ2l2ZW4uc3RhbmRieUFmdGVyICE9PSB1bmRlZmluZWQsXG4gICAgICBoYXNNaWNXaGlsZVNwZWFraW5nOiBtaWMgIT0gbnVsbCAmJiBtaWMud2hpbGVTcGVha2luZyAhPT0gdW5kZWZpbmVkLFxuICAgIH07XG4gIH0gY2F0Y2gge1xuICAgIHJldHVybiB7IG5vbldlYlBsYXRmb3JtOiBudWxsIGFzIHN0cmluZyB8IG51bGwsIGhhc0FwaTogZmFsc2UsIGhhc0F0dGVudGlvbjogZmFsc2UsIGhhc0hhbmdVcDogZmFsc2UsIGhhc1N0YW5kYnk6IGZhbHNlLCBoYXNNaWNXaGlsZVNwZWFraW5nOiBmYWxzZSB9O1xuICB9XG59XG5cbmZ1bmN0aW9uIGhhc0FjdGl2ZVRhc2tzKCk6IGJvb2xlYW4ge1xuICByZXR1cm4gWy4uLnRhc2tzLnZhbHVlcygpXS5zb21lKGlzQWN0aXZlVGFzayk7XG59XG5cbmZ1bmN0aW9uIHNlbGVjdGVkUHJvdmlkZXIoKTogXCJnZW1pbmlcIiB8IFwiZ3B0LWxpdmVcIiB7XG4gIGNvbnN0IGVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoXCJwcm92aWRlclwiKSBhcyBIVE1MU2VsZWN0RWxlbWVudCB8IG51bGw7XG4gIGlmIChlbD8udmFsdWUgPT09IFwiZ3B0LWxpdmVcIiAmJiBzZXJ2ZXI/LmdwdExpdmUpIHJldHVybiBcImdwdC1saXZlXCI7XG4gIHJldHVybiBcImdlbWluaVwiO1xufVxuXG5mdW5jdGlvbiB1cGRhdGVSb3V0ZUJhZGdlKGFwaT86IHN0cmluZykge1xuICBpZiAoIXNlcnZlcikgcmV0dXJuO1xuICBjb25zdCBlZmYgPSBhcGkgPz8gKHNlbGVjdGVkUHJvdmlkZXIoKSA9PT0gXCJncHQtbGl2ZVwiID8gXCJncHQtbGl2ZVwiIDogc2VydmVyLnJvdXRlKTtcbiAgaWYgKGVmZiA9PT0gXCJncHQtbGl2ZVwiICYmIHNlcnZlci5ncHRMaXZlKSB7XG4gICAgJChcInJvdXRlXCIpLnRleHRDb250ZW50ID0gYEF6dXJlIFx1MDBCNyAke3NlcnZlci5ncHRMaXZlLm1vZGVsfWA7XG4gIH0gZWxzZSB7XG4gICAgJChcInJvdXRlXCIpLnRleHRDb250ZW50ID0gYCR7c2VydmVyLnJvdXRlID09PSBcInZlcnRleFwiID8gXCJWZXJ0ZXhcIiA6IFwiR2VtaW5pIEFQSVwifSBcdTAwQjcgJHtzZXJ2ZXIubW9kZWwuc3BsaXQoXCIvXCIpLnBvcCgpfWA7XG4gIH1cbn1cblxuZnVuY3Rpb24gc3luY1ZvaWNlT3B0aW9ucyhwcm92aWRlcjogXCJnZW1pbmlcIiB8IFwiZ3B0LWxpdmVcIikge1xuICBjb25zdCBzZWxlY3QgPSAkPEhUTUxTZWxlY3RFbGVtZW50PihcInZvaWNlXCIpO1xuICBjb25zdCB2b2ljZXMgPSBwcm92aWRlciA9PT0gXCJncHQtbGl2ZVwiID8gR1BUX0xJVkVfVk9JQ0VTIDogR0VNSU5JX1ZPSUNFUztcbiAgY29uc3Qgc3RvcmFnZUtleSA9IHByb3ZpZGVyID09PSBcImdwdC1saXZlXCIgPyBcInZvaWNlLmdwdC1saXZlLXZvaWNlXCIgOiBcInZvaWNlLnZvaWNlXCI7XG4gIGNvbnN0IHNhdmVkID0gbG9jYWxTdG9yYWdlLmdldEl0ZW0oc3RvcmFnZUtleSk7XG4gIHNlbGVjdC5pbm5lckhUTUwgPSBcIlwiO1xuICBmb3IgKGNvbnN0IHYgb2Ygdm9pY2VzKSBzZWxlY3QuYWRkKG5ldyBPcHRpb24odiwgdikpO1xuICBzZWxlY3QudmFsdWUgPSBzYXZlZCAmJiB2b2ljZXMuaW5jbHVkZXMoc2F2ZWQpID8gc2F2ZWQgOiB2b2ljZXNbMF07XG59XG5cbmZ1bmN0aW9uIHNldFByb3ZpZGVyKHByb3ZpZGVyOiBcImdlbWluaVwiIHwgXCJncHQtbGl2ZVwiKSB7XG4gIGNvbnN0IG5leHQgPSBwcm92aWRlciA9PT0gXCJncHQtbGl2ZVwiICYmIHNlcnZlcj8uZ3B0TGl2ZSA/IFwiZ3B0LWxpdmVcIiA6IFwiZ2VtaW5pXCI7XG4gICQ8SFRNTFNlbGVjdEVsZW1lbnQ+KFwicHJvdmlkZXJcIikudmFsdWUgPSBuZXh0O1xuICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShcInZvaWNlLnByb3ZpZGVyXCIsIG5leHQpO1xuICBzeW5jVm9pY2VPcHRpb25zKG5leHQpO1xuICB1cGRhdGVSb3V0ZUJhZGdlKCk7XG59XG5cbmZ1bmN0aW9uIGNhbmNlbFByb3ZpZGVyU3dpdGNoKCkge1xuICB3aW5kb3cuY2xlYXJJbnRlcnZhbChwZW5kaW5nU3dpdGNoVGltZXIpO1xuICBwZW5kaW5nU3dpdGNoVGltZXIgPSAwO1xuICBwZW5kaW5nU3dpdGNoVGFyZ2V0ID0gbnVsbDtcbn1cblxuZnVuY3Rpb24gc2NoZWR1bGVQcm92aWRlclN3aXRjaCh0YXJnZXQ6IFwiZ2VtaW5pXCIgfCBcImdwdC1saXZlXCIpIHtcbiAgY2FuY2VsUHJvdmlkZXJTd2l0Y2goKTtcbiAgcGVuZGluZ1N3aXRjaFRhcmdldCA9IHRhcmdldDtcbiAgY29uc3Qgc2NoZWR1bGVkQXQgPSBub3coKTtcbiAgbGV0IGhlYXJkQXVkaW8gPSBmYWxzZTtcbiAgcGVuZGluZ1N3aXRjaFRpbWVyID0gd2luZG93LnNldEludGVydmFsKCgpID0+IHtcbiAgICBpZiAoIWNhbGxJZCB8fCBwZW5kaW5nU3dpdGNoVGFyZ2V0ICE9PSB0YXJnZXQpIHsgY2FuY2VsUHJvdmlkZXJTd2l0Y2goKTsgcmV0dXJuOyB9XG4gICAgaWYgKGF1ZGlvLnF1ZXVlZCA+IDAuMDUpIGhlYXJkQXVkaW8gPSB0cnVlO1xuICAgIGNvbnN0IGVsYXBzZWRTID0gbm93KCkgLSBzY2hlZHVsZWRBdDtcbiAgICBjb25zdCBkb25lID0gKGhlYXJkQXVkaW8gJiYgYXVkaW8ucXVldWVkIDwgMC4wNSAmJiBlbGFwc2VkUyA+PSAwLjgpIHx8IGVsYXBzZWRTID49IDMuMDtcbiAgICBpZiAoIWRvbmUpIHJldHVybjtcbiAgICBjYW5jZWxQcm92aWRlclN3aXRjaCgpO1xuICAgIGlmIChoYXNBY3RpdmVUYXNrcygpKSB7XG4gICAgICB0b2FzdChcIktlcHQgY3VycmVudCB2b2ljZSBtb2RlbCB3aGlsZSB0YXNrcyBhcmUgYWN0aXZlXCIpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBpZiAoZGV2ZWxvcGVyT3ZlcnJpZGVzKCkuaGFzQXBpKSB7XG4gICAgICB0b2FzdChcIlZvaWNlIG1vZGVsIGlzIGxvY2tlZCBieSBEZXZlbG9wZXIgY29uZmlnIEpTT05cIik7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHNldFByb3ZpZGVyKHRhcmdldCk7XG4gICAgbm90ZShgU3dpdGNoaW5nIHRvICR7dGFyZ2V0ID09PSBcImdwdC1saXZlXCIgPyBcIkF6dXJlIEdQVC1MaXZlXCIgOiBcIkdlbWluaSBMaXZlXCJ9XHUyMDI2YCk7XG4gICAgcHVzaCh7IHR5cGU6IFwic3RvcFwiIH0pO1xuICAgIHZvaWQgc3RhcnQodHJ1ZSkuY2F0Y2goKGVycikgPT4geyB0b2FzdChlcnIubWVzc2FnZSk7IGxvZyhcImVycm9yXCIsIGVyci5tZXNzYWdlLCBcImVyclwiKTsgfSk7XG4gIH0sIDE1MCk7XG59XG5cbmZ1bmN0aW9uIHJlYWRDb25maWcodHlwZWQgPSBmYWxzZSk6IFJlY29yZDxzdHJpbmcsIHVua25vd24+IHtcbiAgY29uc3QgZ2l2ZW4gPSBKU09OLnBhcnNlKCQ8SFRNTFRleHRBcmVhRWxlbWVudD4oXCJjb25maWdcIikudmFsdWUpO1xuICBjb25zdCBwcm92aWRlciA9IHNlbGVjdGVkUHJvdmlkZXIoKTtcbiAgY29uc3QgdXNlR3B0TGl2ZSA9IGdpdmVuLmFwaSA9PT0gXCJncHQtbGl2ZVwiIHx8IChnaXZlbi5hcGkgPT09IHVuZGVmaW5lZCAmJiBwcm92aWRlciA9PT0gXCJncHQtbGl2ZVwiKTtcbiAgY29uc3QgY29uZmlnOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiA9IHtcbiAgICBtb2RlbDogdXNlR3B0TGl2ZSA/IChzZXJ2ZXIuZ3B0TGl2ZT8ubW9kZWwgPz8gXCJncHQtbGl2ZS0xXCIpIDogc2VydmVyLm1vZGVsLFxuICAgIGFwaTogdXNlR3B0TGl2ZSA/IFwiZ3B0LWxpdmVcIiA6IChzZXJ2ZXIucm91dGUgPT09IFwidmVydGV4XCIgPyBcInZlcnRleFwiIDogXCJnZW1pbmlcIiksXG4gICAgdG9kYXk6IG5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5zbGljZSgwLCAxMCksXG4gICAgLi4uZ2l2ZW4sIHRyYWNlOiBjaGVja2VkKFwidHJhY2VcIiksXG4gIH07XG4gIGlmICh1c2VHcHRMaXZlICYmIGNvbmZpZy5ncHRMaXZlID09PSB1bmRlZmluZWQgJiYgc2VydmVyLmdwdExpdmU/LmJhY2tlbmRNb2RlbCkge1xuICAgIGNvbmZpZy5ncHRMaXZlID0geyBiYWNrZW5kTW9kZWw6IHNlcnZlci5ncHRMaXZlLmJhY2tlbmRNb2RlbCB9O1xuICB9XG4gIGlmIChjaGVja2VkKFwicHR0XCIpKSBjb25maWcubXV0ZWQgPSB0cnVlO1xuICBpZiAoZ2l2ZW4udm9pY2UgPT09IHVuZGVmaW5lZCkge1xuICAgIGlmICh1c2VHcHRMaXZlICYmIHByb3ZpZGVyICE9PSBcImdwdC1saXZlXCIpIHtcbiAgICAgIGNvbmZpZy52b2ljZSA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKFwidm9pY2UuZ3B0LWxpdmUtdm9pY2VcIikgfHwgR1BUX0xJVkVfVk9JQ0VTWzBdO1xuICAgIH0gZWxzZSBpZiAoIXVzZUdwdExpdmUgJiYgcHJvdmlkZXIgPT09IFwiZ3B0LWxpdmVcIikge1xuICAgICAgY29uZmlnLnZvaWNlID0gbG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS52b2ljZVwiKSB8fCBHRU1JTklfVk9JQ0VTWzBdO1xuICAgIH0gZWxzZSB7XG4gICAgICBjb25maWcudm9pY2UgPSAkPEhUTUxTZWxlY3RFbGVtZW50PihcInZvaWNlXCIpLnZhbHVlO1xuICAgIH1cbiAgfVxuICBpZiAoY29uZmlnLnN0ZWVyaW5nID09PSB1bmRlZmluZWQpIGNvbmZpZy5zdGVlcmluZyA9IFtcImhlcm1lc1wiLCBcInQzXCJdO1xuICAvLyBBIHdlYiBjb25maWcgc2F2ZWQgYmVmb3JlIGhhbmQtb2ZmcyB3ZXJlIG5hbWVkIGluIHdvcmRzIGdldHMgdGhhdCB0b28uXG4gIGlmIChjb25maWcuaGFuZE9mZiA9PT0gdW5kZWZpbmVkICYmIGNvbmZpZy5wbGF0Zm9ybSA9PT0gXCJ3ZWJcIikgY29uZmlnLmhhbmRPZmYgPSBcIm5hbWVkXCI7XG4gIC8vIEFuZCBvbmUgc2F2ZWQgYmVmb3JlIHRoZSBwYWdlIGZvbGxvd2VkIHRoZSB1c2VyJ3MgbGVhZCAoc3VwZXJ2aXNlKSBnZXRzIHRoYXQuXG4gIGlmIChjb25maWcuc3VwZXJ2aXNlID09PSB1bmRlZmluZWQgJiYgY29uZmlnLnBsYXRmb3JtID09PSBcIndlYlwiKSBjb25maWcuc3VwZXJ2aXNlID0gdHJ1ZTtcbiAgaWYgKGNoZWNrZWQoXCJjb2RpbmdcIikgJiYgKHNlcnZlci50MyB8fCBjaGVja2VkKFwiZmFrZWhlcm1lc1wiKSkgJiYgY29uZmlnLmNvZGluZ0FnZW50ID09PSB1bmRlZmluZWQpIGNvbmZpZy5jb2RpbmdBZ2VudCA9IHsgcHJvamVjdHM6IHNlcnZlci50MyA/PyBbXSB9O1xuICBpZiAoIXVzZUdwdExpdmUgJiYgY2hlY2tlZChcImNhcHRpb25zXCIpICYmIHNlcnZlci5jYXB0aW9uc01vZGVsICYmIGNvbmZpZy5jYXB0aW9ucyA9PT0gdW5kZWZpbmVkKSBjb25maWcuY2FwdGlvbnMgPSB7IG1vZGVsOiBzZXJ2ZXIuY2FwdGlvbnNNb2RlbCB9O1xuICAvLyBBcHBseSBlYWNoIFNldHRpbmdzIHNpZ25hbGluZyBmaWVsZCBpbmRlcGVuZGVudGx5IGZvciB3ZWIgY29uZmlncyB1bmxlc3Mgc2V0IGluIERldmVsb3BlciBKU09OIC8gcHJlc2V0LlxuICBjb25zdCBub25XZWIgPSB0eXBlb2YgZ2l2ZW4ucGxhdGZvcm0gPT09IFwic3RyaW5nXCIgJiYgZ2l2ZW4ucGxhdGZvcm0gIT09IFwid2ViXCI7XG4gIGlmICghdHlwZWQgJiYgIW5vbldlYiAmJiBzZXJ2ZXIuZ3B0TGl2ZSAmJiBnaXZlbi5ob3N0VG9vbHMgPT09IHVuZGVmaW5lZCAmJiBnaXZlbi5hcGkgPT09IHVuZGVmaW5lZCkge1xuICAgIGNvbmZpZy5ob3N0VG9vbHMgPSBbU1dJVENIX1ZPSUNFX1RPT0xdO1xuICB9XG4gIGlmICghbm9uV2ViKSB7XG4gICAgY29uc3Qgc2lnbmFsaW5nID0gJDxIVE1MU2VsZWN0RWxlbWVudD4oXCJzaWduYWxpbmdcIikudmFsdWU7XG4gICAgaWYgKGdpdmVuLmF0dGVudGlvbiA9PT0gdW5kZWZpbmVkICYmIChzaWduYWxpbmcgPT09IFwid2luZG93XCIgfHwgc2lnbmFsaW5nID09PSBcImVjaG9cIikpIHtcbiAgICAgIGNvbmZpZy5hdHRlbnRpb24gPSB7XG4gICAgICAgIG1vZGU6IFwid2luZG93XCIsXG4gICAgICAgIGFmdGVyV2FrZTogbnVtYmVyU2V0dGluZyhcImF0dG4tYWZ0ZXItd2FrZVwiLCA4LCAxLCA2MCksXG4gICAgICAgIHdpbmRvdzogbnVtYmVyU2V0dGluZyhcImF0dG4td2luZG93XCIsIDUsIDAsIDYwKSxcbiAgICAgICAgYWZ0ZXJRdWVzdGlvbjogbnVtYmVyU2V0dGluZyhcImF0dG4tYWZ0ZXItcXVlc3Rpb25cIiwgMTAsIDAsIDYwKSxcbiAgICAgICAgYWZ0ZXJIYW5kT2ZmOiAzLFxuICAgICAgICBhZnRlckFubm91bmNlbWVudDogMCxcbiAgICAgIH07XG4gICAgfVxuICAgIGlmIChnaXZlbi5oYW5nVXBBZnRlciA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICBjb25maWcuaGFuZ1VwQWZ0ZXIgPSBudW1iZXJTZXR0aW5nKFwiaGFuZ3VwLWFmdGVyXCIsIHNpZ25hbGluZyA9PT0gXCJlY2hvXCIgPyAxNSA6IDMwMCwgMCwgMzYwMCk7XG4gICAgfVxuICAgIGlmIChzaWduYWxpbmcgPT09IFwiZWNob1wiICYmIGdpdmVuLnN0YW5kYnlBZnRlciA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICBjb25maWcuc3RhbmRieUFmdGVyID0gODtcbiAgICB9XG4gICAgY29uc3QgZ2l2ZW5NaWMgPSBnaXZlbi5taWMgJiYgdHlwZW9mIGdpdmVuLm1pYyA9PT0gXCJvYmplY3RcIiA/IChnaXZlbi5taWMgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pIDogbnVsbDtcbiAgICBpZiAoKCFnaXZlbk1pYyB8fCBnaXZlbk1pYy53aGlsZVNwZWFraW5nID09PSB1bmRlZmluZWQpICYmIChjaGVja2VkKFwid2FrZS1iYXJnZVwiKSB8fCBzaWduYWxpbmcgPT09IFwiZWNob1wiKSkge1xuICAgICAgY29uZmlnLm1pYyA9IHsgZ2FpbkRiOiAwLCAuLi4oZ2l2ZW5NaWMgPz8ge30pLCB3aGlsZVNwZWFraW5nOiBcIndha2VcIiB9O1xuICAgIH1cbiAgfVxuICByZXR1cm4gY29uZmlnO1xufVxuXG4vKiogU3RhcnRzIGEgdm9pY2UgY2FsbCwgb3Igd2l0aCBbdHlwZWRdIGEgY2hhdCAodGhlIGNvcmUncyBtZWRpdW0gXCJ0ZXh0XCI6IG5vIGF1ZGlvLCBhIHRleHQgbW9kZWwpLiAqL1xuYXN5bmMgZnVuY3Rpb24gc3RhcnQoY2FycnlPbiA9IGZhbHNlLCB0eXBlZCA9IGZhbHNlKTogUHJvbWlzZTxib29sZWFuPiB7XG4gIGlmIChzdGFydGluZ0NhbGwgfHwgY2FsbElkKSByZXR1cm4gZmFsc2U7XG4gIHN0YXJ0aW5nQ2FsbCA9IHRydWU7XG4gIHRyeSB7XG4gICAgYXdhaXQgZW5kaW5nO1xuICAgIGlmIChjYWxsSWQpIHJldHVybiBmYWxzZTtcbiAgICBsZXQgZ2l2ZW46IFJlY29yZDxzdHJpbmcsIHVua25vd24+O1xuICAgIHRyeSB7XG4gICAgICBnaXZlbiA9IHJlYWRDb25maWcodHlwZWQpO1xuICAgIH0gY2F0Y2ggKGVycikge1xuICAgICAgdG9hc3QoYFRoZSBkZXZlbG9wZXIgc2V0dGluZ3MgYXJlbid0IHZhbGlkIEpTT046ICR7KGVyciBhcyBFcnJvcikubWVzc2FnZX1gKTtcbiAgICAgIHJldHVybiBmYWxzZTtcbiAgICB9XG4gICAgaWYgKHR5cGVkKSB7XG4gICAgICBpZiAoIXNlcnZlci50ZXh0TW9kZWwpIHsgdG9hc3QoXCJUaGlzIHNlcnZlciBoYXMgbm8gdGV4dCBtb2RlbCBmb3IgYSBjaGF0OiBzdGFydCBhIGNhbGwgdG8gdHlwZSB0byBpdFwiKTsgcmV0dXJuIGZhbHNlOyB9XG4gICAgICBnaXZlbiA9IHsgLi4uZ2l2ZW4sIG1lZGl1bTogXCJ0ZXh0XCIsIG11dGVkOiBmYWxzZSB9O1xuICAgICAgZGVsZXRlIGdpdmVuLmNhcHRpb25zO1xuICAgIH1cbiAgICAkPEhUTUxCdXR0b25FbGVtZW50PihcImNhbGxcIikuZGlzYWJsZWQgPSB0cnVlO1xuICAgICQ8SFRNTEJ1dHRvbkVsZW1lbnQ+KFwiaGVyby1jYWxsXCIpLmRpc2FibGVkID0gdHJ1ZTtcbiAgICBpZiAoXCJOb3RpZmljYXRpb25cIiBpbiB3aW5kb3cgJiYgTm90aWZpY2F0aW9uLnBlcm1pc3Npb24gPT09IFwiZGVmYXVsdFwiKSB2b2lkIE5vdGlmaWNhdGlvbi5yZXF1ZXN0UGVybWlzc2lvbigpLmNhdGNoKCgpID0+IHt9KTtcbiAgICBsZXQgbG9hZGVkQ29yZTogQ29yZTtcbiAgICB0cnkge1xuICAgICAgaWYgKCF0eXBlZCkgYXdhaXQgYXVkaW8ub3BlbigpO1xuICAgICAgbG9hZGVkQ29yZSA9IGF3YWl0IGxvYWRDb3JlKCk7XG4gICAgfSBmaW5hbGx5IHtcbiAgICAgICQ8SFRNTEJ1dHRvbkVsZW1lbnQ+KFwiY2FsbFwiKS5kaXNhYmxlZCA9IGZhbHNlO1xuICAgICAgJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJoZXJvLWNhbGxcIikuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICB9XG4gICAgaWYgKGNhbGxJZCkgcmV0dXJuIGZhbHNlO1xuICAgIGNvcmUgPSBsb2FkZWRDb3JlO1xuICAgIGlmICh0eXBlZCkge1xuICAgICAgd2FrZVN0YXJ0aW5nID0gZmFsc2U7XG4gICAgICBvcGVuaW5nQ2h1bmtzID0gW107XG4gICAgICBvcGVuaW5nQnl0ZXMgPSAwO1xuICAgICAgaWYgKHdha2VBcm1lZCkgYXVkaW8uc3RvcE1pYygpO1xuICAgIH1cbiAgICBtZWRpdW0gPSB0eXBlZCA/IFwidGV4dFwiIDogXCJ2b2ljZVwiO1xuICAgIGFjdGl2ZUFwaSA9IGdpdmVuLmFwaSA9PT0gXCJncHQtbGl2ZVwiID8gXCJncHQtbGl2ZVwiIDogZ2l2ZW4uYXBpID09PSBcInZlcnRleFwiID8gXCJ2ZXJ0ZXhcIiA6IFwiZ2VtaW5pXCI7XG4gICAgaWYgKCF0eXBlZCkgdXBkYXRlUm91dGVCYWRnZShhY3RpdmVBcGkpO1xuICAgIHRoaW5raW5nID0gZmFsc2U7XG4gICAgJChcInZlcnNpb25cIikudGV4dENvbnRlbnQgPSBjb3JlLnZlcnNpb247XG4gICAgJChcImxvZ1wiKS5pbm5lckhUTUwgPSBcIlwiO1xuICAgIGlmICghdHlwZWQgJiYgKHRhc2tzLnNpemUgPiAwIHx8ICQoXCJ0cmFuc2NyaXB0XCIpLmNoaWxkRWxlbWVudENvdW50ID4gMSkpIG5vdGUoYE5ldyBjYWxsIFx1MDBCNyAke25ldyBEYXRlKCkudG9Mb2NhbGVUaW1lU3RyaW5nKCl9YCk7XG4gICAgc2Nyb2xsRG93bih0cnVlKTtcbiAgICB0YXNrcy5jbGVhcigpO1xuICAgIGFjdGl2ZVNlc3Npb24gPSArK3Nlc3Npb25TZXE7XG4gICAgc2hvd1Rhc2tzKCk7XG4gICAgY291bnRzID0geyBtaWM6IDAsIHBsYXk6IDAsIHNlbnQ6IDAgfTtcbiAgICBtZXRyaWNzLnJlcGx5ID0gW107XG4gICAgc3RhcnRlZEF0ID0gbm93KCk7XG4gICAgbXV0ZWQgPSBnaXZlbi5tdXRlZCA9PT0gdHJ1ZTtcbiAgICBjb25zdCBtaWNDZmcgPSBnaXZlbi5taWMgJiYgdHlwZW9mIGdpdmVuLm1pYyA9PT0gXCJvYmplY3RcIiA/IChnaXZlbi5taWMgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pIDogbnVsbDtcbiAgICBjb25zdCBsaW1pdHNDZmcgPSBnaXZlbi5saW1pdHMgJiYgdHlwZW9mIGdpdmVuLmxpbWl0cyA9PT0gXCJvYmplY3RcIiA/IChnaXZlbi5saW1pdHMgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pIDogbnVsbDtcbiAgICBjb25zdCBhbm5vdW5jZUNmZyA9IGdpdmVuLmFubm91bmNlICYmIHR5cGVvZiBnaXZlbi5hbm5vdW5jZSA9PT0gXCJvYmplY3RcIiA/IChnaXZlbi5hbm5vdW5jZSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPikgOiBudWxsO1xuICAgIHdha2VHYXRlLnJlc2V0KHR5cGVvZiBtaWNDZmc/LndoaWxlU3BlYWtpbmcgPT09IFwic3RyaW5nXCIgPyBtaWNDZmcud2hpbGVTcGVha2luZyA6IFwic2VuZFwiLCB3YWtlQ2xpZW50Lmxhc3RTZXEsIHtcbiAgICAgIGRlbGl2ZXJNYXg6IHR5cGVvZiBsaW1pdHNDZmc/LmRlbGl2ZXJNYXggPT09IFwibnVtYmVyXCIgPyBsaW1pdHNDZmcuZGVsaXZlck1heCA6IDMwLFxuICAgICAgYnJpZWZXYWl0OiB0eXBlb2YgYW5ub3VuY2VDZmc/LmJyaWVmV2FpdCA9PT0gXCJudW1iZXJcIiA/IGFubm91bmNlQ2ZnLmJyaWVmV2FpdCA6IDMsXG4gICAgICBtdXRlZCxcbiAgICB9KTtcbiAgICB3YWtlUGVyaW9kQ2FsbElkID0gbnVsbDtcbiAgICB3YWtlQ2xpZW50LnJlc2V0KCk7XG4gICAgLy8gQ2Fycnlpbmcgb246IHRoZSBtb2RlbCBnZXRzIHRoZSBsYXN0IGNvbnZlcnNhdGlvbiBhcyBhIHJlY2FwLiBUaGUgY29yZSBjYXBzIGl0LCBsYXRlc3QgbGluZXMgZmlyc3QuXG4gICAgLy8gQSBjaGF0IGFsd2F5cyBjYXJyaWVzIG9uIGZyb20gd2hhdCdzIG9uIHRoZSBzY3JlZW4gKGFuIGVhcmxpZXIgY2FsbCBvciBjaGF0IG9uIHRoaXMgcGFnZSkuXG4gICAgaWYgKHR5cGVkKSB7IGlmIChjaGF0Lmxlbmd0aCA+IDAgJiYgZ2l2ZW4uaGlzdG9yeSA9PT0gdW5kZWZpbmVkKSBnaXZlbi5oaXN0b3J5ID0gY2hhdDsgfVxuICAgIGVsc2UgaWYgKGNhcnJ5T24gJiYgZ2l2ZW4uaGlzdG9yeSA9PT0gdW5kZWZpbmVkKSBnaXZlbi5oaXN0b3J5ID0gc2F2ZWRIaXN0b3J5KCk7XG4gICAgZWxzZSBpZiAoIWNhcnJ5T24pIGNoYXQgPSBbXTtcbiAgICBpZiAoY2FycnlPbiAmJiAhdHlwZWQpIGNoYXQgPSBzYXZlZEhpc3RvcnkoKTtcbiAgICBsYXN0TGluZSA9IG51bGw7XG4gICAgb3BlbkxpbmUgPSBudWxsO1xuICAgIHN5bmNSZXN1bWVCdXR0b25zKGZhbHNlKTtcbiAgICBjYWxsTmFtZSA9IGAke25ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5yZXBsYWNlKC9bOi5dL2csIFwiLVwiKX0tJHt0eXBlZCA/IFwiY2hhdFwiIDogXCJ3ZWJcIn0tJHtjb3JlLnZlcnNpb259YDtcbiAgICBjb25zdCBjcmVhdGVkID0gSlNPTi5wYXJzZShjb3JlLmNyZWF0ZShKU09OLnN0cmluZ2lmeShnaXZlbiksIG5vdygpKSk7XG4gICAgY2FsbElkID0gY3JlYXRlZC5pZDtcbiAgICBpZiAoIXR5cGVkKSB7XG4gICAgICBzZXRDYWxsQnV0dG9uKHRydWUpO1xuICAgICAgJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJtaWNcIikuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICB9XG4gICAgJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJodXNoXCIpLmRpc2FibGVkID0gZmFsc2U7XG4gICAgJChcIm1pY1wiKS5jbGFzc0xpc3QudG9nZ2xlKFwibXV0ZWRcIiwgbXV0ZWQpO1xuICAgIHJ1bihjcmVhdGVkLmNvbW1hbmRzKTtcbiAgICBzaG93U3RhdHVzKCk7XG4gICAgdGlja2VyID0gd2luZG93LnNldEludGVydmFsKCgpID0+IHtcbiAgICAgIHB1c2goeyB0eXBlOiBcInRpY2tcIiB9KTtcbiAgICAgIGNvbnN0IGxldmVsID0gbXV0ZWQgJiYgIWhvbGRpbmcgPyAwIDogYXVkaW8ubGV2ZWw7XG4gICAgICBjb25zdCBzdHJlbmd0aCA9IE1hdGgubWluKDEsIGxldmVsICogMTIpO1xuICAgICAgJChcInJpbmdcIikuc3R5bGUub3BhY2l0eSA9IFN0cmluZyhzdHJlbmd0aCk7XG4gICAgICAkKFwicmluZ1wiKS5zdHlsZS50cmFuc2Zvcm0gPSBgc2NhbGUoJHsoMSArIHN0cmVuZ3RoICogMC4xMikudG9GaXhlZCgzKX0pYDtcbiAgICAgICQoXCJjb3VudHNcIikudGV4dENvbnRlbnQgPSBgbWljICR7Y291bnRzLm1pY30gXHUwMEI3IHNlbnQgJHtjb3VudHMuc2VudH0gXHUwMEI3IHBsYXllZCAke2NvdW50cy5wbGF5fSBcdTAwQjcgcXVldWVkICR7YXVkaW8ucXVldWVkLnRvRml4ZWQoMSl9IHNgO1xuICAgICAgc2hvd1N0YXR1cygpO1xuICAgIH0sIDEwMCk7XG4gICAgdHJhY2VUaW1lciA9IHdpbmRvdy5zZXRJbnRlcnZhbCgoKSA9PiB7IHZvaWQgc2F2ZVRyYWNlKCk7IHZvaWQgcGluZygpOyBzaG93VGFza3MoKTsgfSwgNTAwMCk7XG4gICAgdm9pZCBwaW5nKCk7XG4gICAgaWYgKCF0eXBlZCkge1xuICAgICAgc3RvcFdvcmRzLnN0YXJ0KCk7XG4gICAgICBhd2FpdCBhY3F1aXJlV2FrZUxvY2soKTtcbiAgICB9XG4gICAgcmV0dXJuIHRydWU7XG4gIH0gZmluYWxseSB7XG4gICAgc3RhcnRpbmdDYWxsID0gZmFsc2U7XG4gIH1cbn1cblxuLyoqIFRoZSBDYWxsIGJ1dHRvbjogaGFuZ3MgdXAgYSBjYWxsOyBzdGFydHMgb25lOyBvciwgd2l0aCBhIGNoYXQgb24sIGVuZHMgdGhlIGNoYXQgYW5kIGNhcnJpZXMgaXRzIGNvbnZlcnNhdGlvbiBvbiBieSB2b2ljZS4gKi9cbmFzeW5jIGZ1bmN0aW9uIGNhbGxCdXR0b24oKSB7XG4gIGlmIChjYWxsSWQgJiYgbWVkaXVtID09PSBcInZvaWNlXCIpIHsgaGFuZ1VwKCk7IHJldHVybjsgfVxuICBpZiAoY2FsbElkKSB7XG4gICAgLy8gQSBjYWxsIGNhbid0IHRha2Ugb3ZlciB0aGUgY2hhdCdzIHRhc2tzLCBhbmQgZW5kaW5nIHRoZSBjaGF0IHdvdWxkIHN0b3AgdGhlbS5cbiAgICBpZiAoWy4uLnRhc2tzLnZhbHVlcygpXS5zb21lKCh2KSA9PiB2LmMuc3RhdGUgPT09IFwicnVubmluZ1wiKSkgeyB0b2FzdChcIlRoZSBjaGF0J3MgdGFza3MgYXJlIHN0aWxsIHJ1bm5pbmc6IHdhaXQgZm9yIHRoZW0gb3IgY2FuY2VsIHRoZW0sIHRoZW4gY2FsbFwiKTsgcmV0dXJuOyB9XG4gICAgcHVzaCh7IHR5cGU6IFwic3RvcFwiIH0pO1xuICAgIGF3YWl0IHN0YXJ0KHRydWUpO1xuICAgIHJldHVybjtcbiAgfVxuICBhd2FpdCBzdGFydCgpO1xufVxuXG5mdW5jdGlvbiBoYW5nVXAoKSB7XG4gIGNhbmNlbFByb3ZpZGVyU3dpdGNoKCk7XG4gIGlmIChjYWxsSWQpIHB1c2goeyB0eXBlOiBcInN0b3BcIiwgbWVzc2FnZTogXCJZb3UgaHVuZyB1cC5cIiB9KTtcbn1cblxuZnVuY3Rpb24gZW5kKCkge1xuICBjYW5jZWxQcm92aWRlclN3aXRjaCgpO1xuICB3aW5kb3cuY2xlYXJJbnRlcnZhbCh0aWNrZXIpO1xuICB3aW5kb3cuY2xlYXJJbnRlcnZhbCh0cmFjZVRpbWVyKTtcbiAgc3RvcFdvcmRzLnN0b3AoKTtcbiAgYWN0aXZlU2Vzc2lvbiA9IDA7XG4gIHN5bmNSZXN1bHRGb2xsb3dVcEJ1dHRvbnMoKTtcbiAgY29yZVdhbnRzV2FrZSA9IGZhbHNlO1xuICB3YWtlR2F0ZS5yZXNldChcInNlbmRcIiwgd2FrZUNsaWVudC5sYXN0U2VxKTtcbiAgd2FrZVBlcmlvZENhbGxJZCA9IHdha2VBcm1lZCA/IDAgOiBudWxsO1xuICB3YWtlU3RhcnRpbmcgPSBmYWxzZTtcbiAgb3BlbmluZ0NodW5rcyA9IFtdO1xuICBvcGVuaW5nQnl0ZXMgPSAwO1xuICBjb25zdCBmaW5pc2hlZElkID0gY2FsbElkO1xuICBjb25zdCBmaW5pc2hlZENvcmUgPSBjb3JlO1xuICBjYWxsSWQgPSAwO1xuICBlbmRpbmcgPSBzYXZlVHJhY2UoZmluaXNoZWRJZCwgZmluaXNoZWRDb3JlKS50aGVuKCgpID0+IHsgaWYgKGZpbmlzaGVkQ29yZSAmJiBmaW5pc2hlZElkKSBmaW5pc2hlZENvcmUuZGlzcG9zZShmaW5pc2hlZElkKTsgc2hvd1Rhc2tzKCk7IHN5bmNXYWtlVWkoKTsgfSk7XG4gIGlmICh3YWtlQXJtZWQpIHtcbiAgICBhdWRpby5zdG9wUGxheWJhY2soKTtcbiAgICB3YWtlQ2xpZW50LnJlc2V0KCk7XG4gICAgdm9pZCBhdWRpby5lbnN1cmVNaWMob25NaWMsIG1pY09wdGlvbnMoKSkuY2F0Y2goKGVycikgPT4ge1xuICAgICAgbG9nKFwiZXJyb3JcIiwgYHdha2UgbWljcm9waG9uZTogJHtlcnIubWVzc2FnZX1gLCBcImVyclwiKTtcbiAgICAgIHRvYXN0KGBXYWtlIG1pY3JvcGhvbmU6ICR7ZXJyLm1lc3NhZ2V9YCk7XG4gICAgICB2b2lkIGFybVdha2UoZmFsc2UpO1xuICAgIH0pO1xuICB9IGVsc2Uge1xuICAgIGF1ZGlvLnN0b3AoKTtcbiAgICByZWxlYXNlV2FrZUxvY2soKTtcbiAgfVxuICBmb3IgKGNvbnN0IHdzIG9mIHNvY2tldHMudmFsdWVzKCkpIHdzLmNsb3NlKCk7XG4gIHNvY2tldHMuY2xlYXIoKTtcbiAgZm9yIChjb25zdCByIG9mIHJ1bnMudmFsdWVzKCkpIHIuYWJvcnQuYWJvcnQoKTtcbiAgcnVucy5jbGVhcigpO1xuICBmb3IgKGNvbnN0IHIgb2YgcmVxdWVzdHMudmFsdWVzKCkpIHIuYWJvcnQoKTtcbiAgcmVxdWVzdHMuY2xlYXIoKTtcbiAgdGhpbmtpbmcgPSBmYWxzZTtcbiAgc2V0Q2FsbEJ1dHRvbihmYWxzZSk7XG4gIGZvciAoY29uc3QgaWQgb2YgW1wibWljXCIsIFwiaHVzaFwiXSkgJDxIVE1MQnV0dG9uRWxlbWVudD4oaWQpLmRpc2FibGVkID0gdHJ1ZTtcbiAgJChcInJpbmdcIikuc3R5bGUub3BhY2l0eSA9IFwiMFwiO1xuICAkKFwicmluZ1wiKS5zdHlsZS50cmFuc2Zvcm0gPSBcIlwiO1xuICAkKFwiY2FsbGJhclwiKS5oaWRkZW4gPSB0cnVlO1xuICAkKFwibWljd2FyblwiKS5oaWRkZW4gPSB0cnVlO1xuICBkb2N1bWVudC5ib2R5LmRhdGFzZXQuc3RhdGUgPSB3YWtlQXJtZWQgPyBcImFybWVkXCIgOiBcImlkbGVcIjtcbiAgZG9jdW1lbnQuYm9keS5jbGFzc0xpc3QucmVtb3ZlKFwiaW4tc2Vzc2lvblwiKTtcbiAgc3luY1Jlc3VtZUJ1dHRvbnMoY2hhdC5sZW5ndGggPiAwKTtcbiAgdm9pZCBzaG93RWFybGllcigpO1xuICBzeW5jV2FrZVVpKCk7XG59XG5cbmZ1bmN0aW9uIHNldE11dGVkKHZhbHVlOiBib29sZWFuKSB7XG4gIGlmICghY2FsbElkIHx8IG11dGVkID09PSB2YWx1ZSkgcmV0dXJuO1xuICBtdXRlZCA9IHZhbHVlO1xuICBpZiAobXV0ZWQpIHtcbiAgICBmbHVzaERlZmVycmVkTWljKCk7XG4gICAgd2FrZUNsaWVudC5yZXNldCgpO1xuICB9XG4gICQoXCJtaWNcIikuY2xhc3NMaXN0LnRvZ2dsZShcIm11dGVkXCIsIG11dGVkKTtcbiAgcHVzaCh7IHR5cGU6IG11dGVkID8gXCJtdXRlXCIgOiBcInVubXV0ZVwiIH0pO1xuICBzaG93U3RhdHVzKCk7XG59XG5cbi8qKiBTZW5kcyB3aGF0IHRoZSB0cmFjZSBrZXB0IHNpbmNlIGxhc3QgdGltZSB0byB0aGUgZGV2IHNlcnZlciwgYXMgSlNPTiBsaW5lczogYSBoZWFkZXIsIHRoZW4gZXZlbnRzLiAqL1xuYXN5bmMgZnVuY3Rpb24gc2F2ZVRyYWNlKGlkID0gY2FsbElkLCB0YXJnZXRDb3JlID0gY29yZSkge1xuICBpZiAoIXRhcmdldENvcmUgfHwgIWlkIHx8ICFjaGVja2VkKFwidHJhY2VcIikpIHJldHVybjtcbiAgY29uc3Qga2VwdCA9IEpTT04ucGFyc2UodGFyZ2V0Q29yZS50cmFjZShpZCkpO1xuICBpZiAoIWtlcHQpIHJldHVybjtcbiAgY29uc3QgbGluZXM6IHN0cmluZ1tdID0gW107XG4gIGlmIChrZXB0LmNvbmZpZykgbGluZXMucHVzaChKU09OLnN0cmluZ2lmeSh7IHZlcnNpb246IGtlcHQudmVyc2lvbiwgY29uZmlnOiBrZXB0LmNvbmZpZywgc3RhcnQ6IGtlcHQuc3RhcnQgfSkpO1xuICBmb3IgKGNvbnN0IGUgb2Yga2VwdC5ldmVudHMpIGxpbmVzLnB1c2goSlNPTi5zdHJpbmdpZnkoZSkpO1xuICBpZiAobGluZXMubGVuZ3RoID09PSAwKSByZXR1cm47XG4gIGF3YWl0IGZldGNoKGAvdHJhY2VzP25hbWU9JHtlbmNvZGVVUklDb21wb25lbnQoY2FsbE5hbWUpfS5qc29ubGAsIHsgbWV0aG9kOiBcIlBPU1RcIiwgYm9keTogbGluZXMuam9pbihcIlxcblwiKSArIFwiXFxuXCIgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAkKFwidHJhY2VuYW1lXCIpLnRleHRDb250ZW50ID0gYHRyYWNlICR7Y2FsbE5hbWV9Lmpzb25sYDtcbn1cblxuLy8gXCJTdG9wXCIgYW5kIFwiZ29vZGJ5ZVwiIGhlYXJkIGJ5IHRoZSBicm93c2VyJ3Mgb3duIHJlY29nbml6ZXI6IHF1aWNrZXIgdGhhbiB0aGUgbW9kZWwncyB0cmFuc2NyaXB0LFxuLy8gYW5kIGl0IHdvcmtzIHdoaWxlIHRoZSBtb2RlbCdzIHJlcGx5IHBsYXlzIGV2ZW4gd2hlbiB0aGUgbW9kZWwgaXNuJ3QgaGVhcmluZyB0aGUgbWljcm9waG9uZS5cblxuY2xhc3MgU3RvcFdvcmRzIHtcbiAgcHJpdmF0ZSByZWM6IGFueSA9IG51bGw7XG4gIHByaXZhdGUgb24gPSBmYWxzZTtcbiAgcHJpdmF0ZSBjb21tYW5kcyA9IHsgc3RvcDogW10gYXMgc3RyaW5nW10sIGhhbmdVcDogW10gYXMgc3RyaW5nW10sIGNhbmNlbEFsbDogW10gYXMgc3RyaW5nW10gfTtcblxuICBnZXQgc3VwcG9ydGVkKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiBcIndlYmtpdFNwZWVjaFJlY29nbml0aW9uXCIgaW4gd2luZG93IHx8IFwiU3BlZWNoUmVjb2duaXRpb25cIiBpbiB3aW5kb3c7XG4gIH1cblxuICBzdGFydCgpIHtcbiAgICBpZiAoIWNoZWNrZWQoXCJzdG9wd29yZFwiKSB8fCAhdGhpcy5zdXBwb3J0ZWQgfHwgIWNvcmUpIHJldHVybjtcbiAgICB0aGlzLmNvbW1hbmRzID0gSlNPTi5wYXJzZShjb3JlLmRlZmF1bHRzKCkpLnZvaWNlQ29tbWFuZHM7XG4gICAgY29uc3QgUmVjb2duaXRpb24gPSAod2luZG93IGFzIGFueSkuU3BlZWNoUmVjb2duaXRpb24gPz8gKHdpbmRvdyBhcyBhbnkpLndlYmtpdFNwZWVjaFJlY29nbml0aW9uO1xuICAgIHRoaXMucmVjID0gbmV3IFJlY29nbml0aW9uKCk7XG4gICAgdGhpcy5yZWMuY29udGludW91cyA9IHRydWU7XG4gICAgdGhpcy5yZWMuaW50ZXJpbVJlc3VsdHMgPSB0cnVlO1xuICAgIHRoaXMucmVjLmxhbmcgPSBuYXZpZ2F0b3IubGFuZ3VhZ2UgfHwgXCJlbi1HQlwiO1xuICAgIHRoaXMucmVjLm9ucmVzdWx0ID0gKGU6IGFueSkgPT4ge1xuICAgICAgZm9yIChsZXQgaSA9IGUucmVzdWx0SW5kZXg7IGkgPCBlLnJlc3VsdHMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3QgdGV4dCA9IGUucmVzdWx0c1tpXVswXS50cmFuc2NyaXB0IGFzIHN0cmluZztcbiAgICAgICAgY29uc3QgY29tbWFuZCA9IGNvbW1hbmRJbih0ZXh0LCB0aGlzLmNvbW1hbmRzLCBbXCJXb29kaG91c2VcIiwgXCJIZXJtZXNcIiwgXCJCZW50b1wiXSk7XG4gICAgICAgIGlmIChjb21tYW5kID09PSBcInN0b3BcIiAmJiBhdWRpby5xdWV1ZWQgPiAwLjA1KSB7XG4gICAgICAgICAgbG9nKFwib3V0XCIsIGBsb2NhbCBzdG9wIHdvcmQ6ICR7dGV4dH1gLCBcIm91dFwiKTtcbiAgICAgICAgICB0b2FzdChgSGVhcmQgXHUyMDFDJHt0ZXh0LnRyaW0oKX1cdTIwMUQ6IHN0b3BwZWRgKTtcbiAgICAgICAgICBwdXNoKHsgdHlwZTogXCJpbnRlcnJ1cHRcIiB9KTtcbiAgICAgICAgfSBlbHNlIGlmIChjb21tYW5kID09PSBcImNhbmNlbEFsbFwiICYmIGUucmVzdWx0c1tpXS5pc0ZpbmFsKSB7XG4gICAgICAgICAgbG9nKFwib3V0XCIsIGBsb2NhbCBjYW5jZWwtYWxsOiAke3RleHR9YCwgXCJvdXRcIik7XG4gICAgICAgICAgcHVzaCh7IHR5cGU6IFwiY2FuY2VsQWxsXCIgfSk7XG4gICAgICAgICAgcHVzaCh7IHR5cGU6IFwiaW50ZXJydXB0XCIgfSk7XG4gICAgICAgIH0gZWxzZSBpZiAoY29tbWFuZCA9PT0gXCJoYW5nVXBcIiAmJiBlLnJlc3VsdHNbaV0uaXNGaW5hbCkge1xuICAgICAgICAgIGxvZyhcIm91dFwiLCBgbG9jYWwgaGFuZy11cDogJHt0ZXh0fWAsIFwib3V0XCIpO1xuICAgICAgICAgIGhhbmdVcCgpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfTtcbiAgICB0aGlzLnJlYy5vbmVuZCA9ICgpID0+IHsgaWYgKHRoaXMub24pIHNldFRpbWVvdXQoKCkgPT4geyB0cnkgeyB0aGlzLnJlYz8uc3RhcnQoKTsgfSBjYXRjaCB7fSB9LCAyNTApOyB9O1xuICAgIHRoaXMucmVjLm9uZXJyb3IgPSAoZTogYW55KSA9PiB7IGlmIChlLmVycm9yID09PSBcIm5vdC1hbGxvd2VkXCIpIHRoaXMub24gPSBmYWxzZTsgfTtcbiAgICB0aGlzLm9uID0gdHJ1ZTtcbiAgICB0cnkgeyB0aGlzLnJlYy5zdGFydCgpOyB9IGNhdGNoIHt9XG4gIH1cblxuICBzdG9wKCkge1xuICAgIHRoaXMub24gPSBmYWxzZTtcbiAgICB0cnkgeyB0aGlzLnJlYz8uc3RvcCgpOyB9IGNhdGNoIHt9XG4gICAgdGhpcy5yZWMgPSBudWxsO1xuICB9XG59XG5jb25zdCBzdG9wV29yZHMgPSBuZXcgU3RvcFdvcmRzKCk7XG5cbi8vIExvY2FsIHdha2Ugd29yZCBsb29wIChMaXZlS2l0IFdha2VXb3JkIE9OTlggaW4gYSBXZWIgV29ya2VyKTogbGlzdGVucyBiZXR3ZWVuIGNhbGxzIHdoZW4gYXJtZWQsXG4vLyBhbmQgaW5zaWRlIGFuIGFjdGl2ZSBjYWxsIHdoZW5ldmVyIHRoZSBjb3JlIGFza3MgKGB3YWtld29yZDogb25gOiBkb3JtYW50IG9yIHdoaWxlU3BlYWtpbmcgXCJ3YWtlXCIpLlxuXG5hc3luYyBmdW5jdGlvbiBhY3F1aXJlV2FrZUxvY2soKSB7XG4gIGF3YWl0IHNjcmVlbldha2VMb2NrLmFjcXVpcmUoKCkgPT4gIWRvY3VtZW50LmhpZGRlbiAmJiAoY2FsbElkICE9PSAwIHx8IHdha2VBcm1lZCkpO1xufVxuXG5mdW5jdGlvbiByZWxlYXNlV2FrZUxvY2soKSB7XG4gIHNjcmVlbldha2VMb2NrLnJlbGVhc2UoKTtcbn1cblxuZnVuY3Rpb24gc2VsZWN0ZWRXYWtlTW9kZWwoKTogV2FrZU1vZGVsSW5mbyB8IG51bGwge1xuICBjb25zdCBtb2RlbHMgPSBzZXJ2ZXI/Lndha2VNb2RlbHMgPz8gW107XG4gIGlmIChtb2RlbHMubGVuZ3RoID09PSAwKSByZXR1cm4gbnVsbDtcbiAgY29uc3QgcGljayA9ICQ8SFRNTFNlbGVjdEVsZW1lbnQ+KFwid2FrZS1tb2RlbFwiKS52YWx1ZTtcbiAgcmV0dXJuIG1vZGVscy5maW5kKChtKSA9PiBtLmlkID09PSBwaWNrKSA/PyBtb2RlbHMuZmluZCgobSkgPT4gbS5pZCA9PT0gXCJwZW5ueXdvcnRoXCIpID8/IG1vZGVsc1swXTtcbn1cblxuZnVuY3Rpb24gd2FrZVRocmVzaG9sZCgpOiBudW1iZXIge1xuICBjb25zdCBuID0gTnVtYmVyKCQ8SFRNTElucHV0RWxlbWVudD4oXCJ3YWtlLXRocmVzaG9sZFwiKS52YWx1ZSk7XG4gIHJldHVybiBOdW1iZXIuaXNGaW5pdGUobikgPyBNYXRoLm1heCgwLjEsIE1hdGgubWluKDAuOTksIG4pKSA6IDAuNztcbn1cblxuZnVuY3Rpb24gc2hvdWxkRmVlZFdha2UoKTogYm9vbGVhbiB7XG4gIGlmICh3YWtlU3RhcnRpbmcgfHwgc3RhcnRpbmdDYWxsKSByZXR1cm4gZmFsc2U7XG4gIGlmIChjYWxsSWQgPT09IDApIHJldHVybiB3YWtlQXJtZWQ7XG4gIHJldHVybiBtZWRpdW0gPT09IFwidm9pY2VcIiAmJiBjb3JlV2FudHNXYWtlICYmICEobXV0ZWQgJiYgIWhvbGRpbmcpO1xufVxuXG4vKipcbiAqIFdoZXRoZXIgYSB3YWtlIGRldGVjdGlvbiByZXR1cm5pbmcgYXN5bmNocm9ub3VzbHkgZnJvbSB0aGUgd29ya2VyIHN0aWxsIGJlbG9uZ3MgdG8gdGhlIGFjdGl2ZVxuICogbGlzdGVuaW5nIHBlcmlvZC4gVW5saWtlIGBzaG91bGRGZWVkV2FrZSgpYCwgdGhpcyBzdGF5cyB0cnVlIGZvciBhbiBhY3RpdmUgdm9pY2UgY2FsbCBldmVuIGlmXG4gKiBgY29yZVdhbnRzV2FrZWAganVzdCBmbGlwcGVkIG9mZiBhcyBwbGF5YmFjayBlbmRlZCB3aGlsZSB0aGUgd29ya2VyIHdhcyBzY29yaW5nIHRoZSBsYXN0IGZyYW1lLlxuICovXG5mdW5jdGlvbiBjYW5BY2NlcHRXYWtlSGl0KCk6IGJvb2xlYW4ge1xuICBpZiAod2FrZVN0YXJ0aW5nIHx8IHN0YXJ0aW5nQ2FsbCkgcmV0dXJuIGZhbHNlO1xuICBpZiAoY2FsbElkID09PSAwKSByZXR1cm4gd2FrZUFybWVkICYmIHdha2VQZXJpb2RDYWxsSWQgPT09IDA7XG4gIHJldHVybiBtZWRpdW0gPT09IFwidm9pY2VcIiAmJiAhKG11dGVkICYmICFob2xkaW5nKSAmJiB3YWtlUGVyaW9kQ2FsbElkID09PSBjYWxsSWQ7XG59XG5cbmZ1bmN0aW9uIHJlbmRlcldha2VUZWxlbWV0cnkoKSB7XG4gIGNvbnN0IGFjdGl2ZSA9IChjYWxsSWQgPT09IDAgJiYgd2FrZUFybWVkKSB8fCAoY2FsbElkICE9PSAwICYmIG1lZGl1bSA9PT0gXCJ2b2ljZVwiICYmIGNvcmVXYW50c1dha2UpO1xuICBpZiAoIWFjdGl2ZSkgeyAkKFwiaGVhcmRcIikudGV4dENvbnRlbnQgPSBcIlwiOyByZXR1cm47IH1cbiAgY29uc3QgbGFiZWwgPSBzZWxlY3RlZFdha2VNb2RlbCgpPy5sYWJlbCA/PyBcIndha2Ugd29yZFwiO1xuICBpZiAod2FrZUxvYWRpbmcpIHsgJChcImhlYXJkXCIpLnRleHRDb250ZW50ID0gYExvYWRpbmcgd2FrZSB3b3JkIFx1MjAxQyR7bGFiZWx9XHUyMDFEXHUyMDI2YDsgcmV0dXJuOyB9XG4gIGlmIChjYWxsSWQgPT09IDAgJiYgYXVkaW8uYXVkaW9TdXNwZW5kZWQpIHsgJChcImhlYXJkXCIpLnRleHRDb250ZW50ID0gYEF1ZGlvIHBhdXNlZCBieSBicm93c2VyIFx1MDBCNyB0YXAgb3IgcHJlc3MgYSBrZXkgdG8gcmVzdW1lIFx1MjAxQyR7bGFiZWx9XHUyMDFEYDsgcmV0dXJuOyB9XG4gIGlmICghd2FrZUxhc3RUZWwpIHsgJChcImhlYXJkXCIpLnRleHRDb250ZW50ID0gYFdha2UgXHUyMDFDJHtsYWJlbH1cdTIwMUQgcmVhZHkgKHRocmVzaG9sZCAke3dha2VUaHJlc2hvbGQoKS50b0ZpeGVkKDIpfSlgOyByZXR1cm47IH1cbiAgY29uc3Qgc3RhdGUgPSB3YWtlTGFzdFRlbC5nYXRlT3BlbiA/IGBzY29yaW5nICR7d2FrZUxhc3RUZWwuc2NvcmUudG9GaXhlZCgyKX1gIDogXCJxdWlldFwiO1xuICBjb25zdCBzcGVlZCA9IHdha2VMYXN0VGVsLmluZmVyTXMgPiAwID8gYCBcdTAwQjcgJHt3YWtlTGFzdFRlbC5pbmZlck1zLnRvRml4ZWQoMSl9IG1zYCA6IFwiXCI7XG4gICQoXCJoZWFyZFwiKS50ZXh0Q29udGVudCA9IGBXYWtlIFx1MjAxQyR7bGFiZWx9XHUyMDFEIFx1MDBCNyAke3N0YXRlfSBcdTAwQjcgcGVhayAke3dha2VMYXN0VGVsLnBlYWsudG9GaXhlZCgyKX0ke3NwZWVkfWA7XG59XG5cbmZ1bmN0aW9uIHN5bmNXYWtlVWkoKSB7XG4gIGNvbnN0IG1vZGVsID0gc2VsZWN0ZWRXYWtlTW9kZWwoKTtcbiAgY29uc3QgaGFzTW9kZWxzID0gbW9kZWwgIT0gbnVsbDtcbiAgY29uc3QgbGFiZWwgPSBtb2RlbD8ubGFiZWwgPz8gXCJ3YWtlIHdvcmRcIjtcbiAgY29uc3QgYnRuID0gJDxIVE1MQnV0dG9uRWxlbWVudD4oXCJ3YWtlYnRuXCIpO1xuICBidG4uaGlkZGVuID0gIWhhc01vZGVscztcbiAgYnRuLmNsYXNzTGlzdC50b2dnbGUoXCJvblwiLCB3YWtlQXJtZWQpO1xuICBidG4uY2xhc3NMaXN0LnRvZ2dsZShcImxvYWRpbmdcIiwgd2FrZUxvYWRpbmcgJiYgKHdha2VBcm1lZCB8fCBjb3JlV2FudHNXYWtlKSk7XG4gIGJ0bi5zZXRBdHRyaWJ1dGUoXCJhcmlhLXByZXNzZWRcIiwgU3RyaW5nKHdha2VBcm1lZCkpO1xuICBidG4udGl0bGUgPSB3YWtlQXJtZWQgPyBgU3RvcCB3YWtlIHdvcmQgXHUyMDFDJHtsYWJlbH1cdTIwMUQgKFcpYCA6IGBMaXN0ZW4gZm9yIFx1MjAxQyR7bGFiZWx9XHUyMDFEIChXKWA7XG4gIGNvbnN0IGhlcm8gPSAkPEhUTUxCdXR0b25FbGVtZW50PihcImhlcm8td2FrZVwiKTtcbiAgaGVyby5oaWRkZW4gPSAhaGFzTW9kZWxzO1xuICBoZXJvLmNsYXNzTGlzdC50b2dnbGUoXCJvblwiLCB3YWtlQXJtZWQpO1xuICBoZXJvLnRleHRDb250ZW50ID0gd2FrZUFybWVkXG4gICAgPyAod2FrZUxvYWRpbmcgPyBgTG9hZGluZyBcdTIwMUMke2xhYmVsfVx1MjAxRFx1MjAyNmAgOiBhdWRpby5hdWRpb1N1c3BlbmRlZCA/IGBBY3RpdmF0ZSBcdTIwMUMke2xhYmVsfVx1MjAxRGAgOiBgTGlzdGVuaW5nIGZvciBcdTIwMUMke2xhYmVsfVx1MjAxRGApXG4gICAgOiBgTGlzdGVuIGZvciBcdTIwMUMke2xhYmVsfVx1MjAxRGA7XG4gICQ8SFRNTElucHV0RWxlbWVudD4oXCJ3YWtlLWVuYWJsZWRcIikuY2hlY2tlZCA9IHdha2VBcm1lZDtcbiAgcmVuZGVyV2FrZVRlbGVtZXRyeSgpO1xuICBzaG93U3RhdHVzKCk7XG59XG5cbmZ1bmN0aW9uIHN5bmNTaWduYWxpbmdVaSgpIHtcbiAgY29uc3Qgb3YgPSBkZXZlbG9wZXJPdmVycmlkZXMoKTtcbiAgY29uc3Qgc2lnbmFsaW5nRWwgPSAkPEhUTUxTZWxlY3RFbGVtZW50PihcInNpZ25hbGluZ1wiKTtcbiAgY29uc3Qgc2lnbmFsaW5nID0gc2lnbmFsaW5nRWwudmFsdWU7XG4gIGNvbnN0IG5vbldlYiA9IG92Lm5vbldlYlBsYXRmb3JtICE9IG51bGw7XG4gIHNpZ25hbGluZ0VsLmRpc2FibGVkID0gbm9uV2ViIHx8IG92Lmhhc0F0dGVudGlvbjtcbiAgY29uc3Qgd2luZG93Q29udHJvbHMgPSAhbm9uV2ViICYmICFvdi5oYXNBdHRlbnRpb24gJiYgKHNpZ25hbGluZyA9PT0gXCJ3aW5kb3dcIiB8fCBzaWduYWxpbmcgPT09IFwiZWNob1wiKTtcbiAgZm9yIChjb25zdCBpZCBvZiBbXCJhdHRuLWFmdGVyLXdha2VcIiwgXCJhdHRuLXdpbmRvd1wiLCBcImF0dG4tYWZ0ZXItcXVlc3Rpb25cIl0pIHtcbiAgICAkPEhUTUxJbnB1dEVsZW1lbnQ+KGlkKS5kaXNhYmxlZCA9ICF3aW5kb3dDb250cm9scztcbiAgfVxuICAkPEhUTUxJbnB1dEVsZW1lbnQ+KFwiaGFuZ3VwLWFmdGVyXCIpLmRpc2FibGVkID0gbm9uV2ViIHx8IG92Lmhhc0hhbmdVcDtcbiAgY29uc3QgYmFyZ2UgPSAkPEhUTUxJbnB1dEVsZW1lbnQ+KFwid2FrZS1iYXJnZVwiKTtcbiAgaWYgKG5vbldlYiB8fCBvdi5oYXNNaWNXaGlsZVNwZWFraW5nKSB7XG4gICAgYmFyZ2UuZGlzYWJsZWQgPSB0cnVlO1xuICB9IGVsc2UgaWYgKHNpZ25hbGluZyA9PT0gXCJlY2hvXCIpIHtcbiAgICBiYXJnZS5jaGVja2VkID0gdHJ1ZTtcbiAgICBiYXJnZS5kaXNhYmxlZCA9IHRydWU7XG4gIH0gZWxzZSB7XG4gICAgYmFyZ2UuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICBiYXJnZS5jaGVja2VkID0gbG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS53YWtlLWJhcmdlXCIpID09PSBcIjFcIjtcbiAgfVxuICBjb25zdCBvdmVycmlkZGVuOiBzdHJpbmdbXSA9IFtdO1xuICBpZiAob3YuaGFzQXR0ZW50aW9uKSBvdmVycmlkZGVuLnB1c2goXCJhdHRlbnRpb25cIik7XG4gIGlmIChvdi5oYXNIYW5nVXApIG92ZXJyaWRkZW4ucHVzaChcImhhbmdVcEFmdGVyXCIpO1xuICBpZiAob3YuaGFzTWljV2hpbGVTcGVha2luZykgb3ZlcnJpZGRlbi5wdXNoKFwibWljLndoaWxlU3BlYWtpbmdcIik7XG4gIGNvbnN0IGhhc01vZGVscyA9IChzZXJ2ZXI/Lndha2VNb2RlbHM/Lmxlbmd0aCA/PyAwKSA+IDA7XG4gICQoXCJzaWduYWxpbmctaGVscFwiKS50ZXh0Q29udGVudCA9IG5vbldlYlxuICAgID8gYERldmVsb3BlciBwcmVzZXQgKCR7b3Yubm9uV2ViUGxhdGZvcm19KSBjb250cm9scyBzaWduYWxpbmcuYFxuICAgIDogb3ZlcnJpZGRlbi5sZW5ndGggPiAwXG4gICAgICA/IGBEZXZlbG9wZXIgY29uZmlnIHNldHMgJHtvdmVycmlkZGVuLmpvaW4oXCIsIFwiKX0uYFxuICAgICAgOiAhaGFzTW9kZWxzICYmIHNpZ25hbGluZyAhPT0gXCJvcGVuXCJcbiAgICAgICAgPyBcIk5vIHdha2UgbW9kZWxzIG9uIHNlcnZlcjogdXNlIHRoZSBXYWtlIGJ1dHRvbiB3aGVuIGRvcm1hbnQuXCJcbiAgICAgICAgOiBcIkFwcGxpZWQgb24gdGhlIG5leHQgY2FsbCB1bmxlc3Mgb3ZlcnJpZGRlbiBpbiBEZXZlbG9wZXIgSlNPTi5cIjtcbn1cblxuY29uc3Qgd2FrZUNsaWVudCA9IG5ldyBXYWtlQ2xpZW50KHtcbiAgb25SZWFkeShtb2RlbElkLCB3YXJtdXBNcykge1xuICAgIHdha2VMb2FkaW5nID0gZmFsc2U7XG4gICAgbG9nKFwib3V0XCIsIGB3YWtlIHdvcmQgcmVhZHk6ICR7bW9kZWxJZH0ke3dhcm11cE1zID4gMCA/IGAgKCR7d2FybXVwTXN9IG1zKWAgOiBcIlwifWAsIFwib3V0XCIpO1xuICAgIHN5bmNXYWtlVWkoKTtcbiAgfSxcbiAgb25EZXRlY3RlZChoaXQpIHtcbiAgICBvbldha2VEZXRlY3RlZChoaXQpO1xuICB9LFxuICBvblRlbGVtZXRyeSh0ZWwpIHtcbiAgICB3YWtlTGFzdFRlbCA9IHRlbDtcbiAgICByZW5kZXJXYWtlVGVsZW1ldHJ5KCk7XG4gIH0sXG4gIG9uU3VwcHJlc3NlZFNldHRsZWQoKSB7XG4gICAgZmx1c2hEZWZlcnJlZE1pYygpO1xuICB9LFxuICBvbkVycm9yKG1lc3NhZ2UpIHtcbiAgICB3YWtlTG9hZGluZyA9IGZhbHNlO1xuICAgIGZsdXNoRGVmZXJyZWRNaWMoKTtcbiAgICBsb2coXCJlcnJvclwiLCBgd2FrZSB3b3JkOiAke21lc3NhZ2V9YCwgXCJlcnJcIik7XG4gICAgdG9hc3QoYFdha2Ugd29yZCBlcnJvcjogJHttZXNzYWdlfWApO1xuICAgIGlmICh3YWtlQXJtZWQpIHZvaWQgYXJtV2FrZShmYWxzZSk7XG4gICAgZWxzZSBzeW5jV2FrZVVpKCk7XG4gIH0sXG59KTtcblxuYXN5bmMgZnVuY3Rpb24gYXJtV2FrZShvbjogYm9vbGVhbiwgcGVyc2lzdCA9IHRydWUpIHtcbiAgY29uc3QgbW9kZWwgPSBzZWxlY3RlZFdha2VNb2RlbCgpO1xuICBpZiAob24gJiYgIW1vZGVsKSB7XG4gICAgdG9hc3QoXCJObyB3YWtlIHdvcmQgbW9kZWxzIGZvdW5kIG9uIHRoZSBzZXJ2ZXJcIik7XG4gICAgJDxIVE1MSW5wdXRFbGVtZW50PihcIndha2UtZW5hYmxlZFwiKS5jaGVja2VkID0gZmFsc2U7XG4gICAgcmV0dXJuO1xuICB9XG4gIGNvbnN0IGdlbiA9ICsrYXJtR2VuO1xuICB3YWtlQXJtZWQgPSBvbjtcbiAgaWYgKHBlcnNpc3QpIGxvY2FsU3RvcmFnZS5zZXRJdGVtKFwidm9pY2Uud2FrZS1lbmFibGVkXCIsIG9uID8gXCIxXCIgOiBcIjBcIik7XG4gIGlmIChvbiAmJiBtb2RlbCkge1xuICAgIHdha2VMYXN0VGVsID0gbnVsbDtcbiAgICBpZiAoIXdha2VDbGllbnQucmVhZHkgfHwgd2FrZUNsaWVudC5tb2RlbElkICE9PSBtb2RlbC5pZCkgd2FrZUxvYWRpbmcgPSB0cnVlO1xuICAgIHdha2VDbGllbnQubG9hZChtb2RlbC5pZCwgd2FrZVRocmVzaG9sZCgpKTtcbiAgICBpZiAoIWNhbGxJZCkge1xuICAgICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgYXVkaW8uZW5zdXJlTWljKG9uTWljLCBtaWNPcHRpb25zKCkpO1xuICAgICAgICBpZiAoZ2VuICE9PSBhcm1HZW4gfHwgIXdha2VBcm1lZCkgcmV0dXJuO1xuICAgICAgICB3YWtlUGVyaW9kQ2FsbElkID0gMDtcbiAgICAgICAgd2FrZUNsaWVudC5yZXNldCgpO1xuICAgICAgICBhd2FpdCBhY3F1aXJlV2FrZUxvY2soKTtcbiAgICAgIH0gY2F0Y2ggKGVycikge1xuICAgICAgICBpZiAoZ2VuICE9PSBhcm1HZW4pIHJldHVybjtcbiAgICAgICAgd2FrZUFybWVkID0gZmFsc2U7XG4gICAgICAgIHdha2VMb2FkaW5nID0gZmFsc2U7XG4gICAgICAgIGlmICghY2FsbElkKSB7XG4gICAgICAgICAgYXVkaW8uc3RvcE1pYygpO1xuICAgICAgICAgIHJlbGVhc2VXYWtlTG9jaygpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChwZXJzaXN0KSBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShcInZvaWNlLndha2UtZW5hYmxlZFwiLCBcIjBcIik7XG4gICAgICAgIHRvYXN0KGBNaWNyb3Bob25lOiAkeyhlcnIgYXMgRXJyb3IpLm1lc3NhZ2V9YCk7XG4gICAgICAgIGxvZyhcImVycm9yXCIsIGB3YWtlIG1pY3JvcGhvbmU6ICR7KGVyciBhcyBFcnJvcikubWVzc2FnZX1gLCBcImVyclwiKTtcbiAgICAgIH1cbiAgICB9XG4gIH0gZWxzZSB7XG4gICAgd2FrZUxvYWRpbmcgPSBmYWxzZTtcbiAgICB3YWtlTGFzdFRlbCA9IG51bGw7XG4gICAgaWYgKCFjYWxsSWQpIHtcbiAgICAgIHdha2VQZXJpb2RDYWxsSWQgPSBudWxsO1xuICAgICAgYXVkaW8uc3RvcE1pYygpO1xuICAgICAgcmVsZWFzZVdha2VMb2NrKCk7XG4gICAgICB3YWtlQ2xpZW50LnJlc2V0KCk7XG4gICAgfVxuICB9XG4gIHN5bmNXYWtlVWkoKTtcbn1cblxuZnVuY3Rpb24gZW5zdXJlQ29yZVdha2Uob246IGJvb2xlYW4pIHtcbiAgY29yZVdhbnRzV2FrZSA9IG9uO1xuICBjb25zdCBtb2RlbCA9IHNlbGVjdGVkV2FrZU1vZGVsKCk7XG4gIGlmIChvbikge1xuICAgIGlmICghbW9kZWwpIHtcbiAgICAgIGxvZyhcIndhcm5cIiwgXCJjb3JlIGFza2VkIGZvciB3YWtlIHdvcmQsIGJ1dCBubyBtb2RlbHMgYXJlIGF2YWlsYWJsZVwiLCBcIndhcm5cIik7XG4gICAgfSBlbHNlIHtcbiAgICAgIHdha2VMYXN0VGVsID0gbnVsbDtcbiAgICAgIGNvbnN0IHByZXNlcnZlSW5GbGlnaHQgPSB3YWtlUGVyaW9kQ2FsbElkID09PSBjYWxsSWQgJiYgd2FrZUNsaWVudC5tb2RlbElkID09PSBtb2RlbC5pZCAmJiB3YWtlQ2xpZW50LnN1cHByZXNzZWRJbkZsaWdodDtcbiAgICAgIHdha2VQZXJpb2RDYWxsSWQgPSBjYWxsSWQ7XG4gICAgICBpZiAoIXdha2VDbGllbnQucmVhZHkgfHwgd2FrZUNsaWVudC5tb2RlbElkICE9PSBtb2RlbC5pZCkgd2FrZUxvYWRpbmcgPSB0cnVlO1xuICAgICAgd2FrZUNsaWVudC5sb2FkKG1vZGVsLmlkLCB3YWtlVGhyZXNob2xkKCkpO1xuICAgICAgaWYgKCFwcmVzZXJ2ZUluRmxpZ2h0KSB3YWtlQ2xpZW50LnJlc2V0KCk7XG4gICAgICBsb2coXCJvdXRcIiwgYHdha2Ugd29yZCBsaXN0ZW5pbmcgKCR7bW9kZWwubGFiZWx9KWAsIFwib3V0XCIpO1xuICAgIH1cbiAgfSBlbHNlIHtcbiAgICBpZiAoIXdha2VBcm1lZCkgd2FrZUxhc3RUZWwgPSBudWxsO1xuICAgIGxvZyhcIm91dFwiLCBcIndha2Ugd29yZCBvZmZcIiwgXCJvdXRcIik7XG4gIH1cbiAgc3luY1dha2VVaSgpO1xufVxuXG5mdW5jdGlvbiBvbldha2VEZXRlY3RlZChoaXQ6IFdha2VEZXRlY3Rpb25FdmVudCkge1xuICBpZiAoIWNhbkFjY2VwdFdha2VIaXQoKSkgcmV0dXJuO1xuICBjb25zdCBsYWJlbCA9IHNlbGVjdGVkV2FrZU1vZGVsKCk/LmxhYmVsID8/IFwid2FrZSB3b3JkXCI7XG4gIGxvZyhcIm91dFwiLCBgd2FrZSBkZXRlY3RlZCBcdTIwMUMke2xhYmVsfVx1MjAxRCAoc2NvcmUgJHtoaXQuc2NvcmUudG9GaXhlZCgyKX0sICR7aGl0LmluZmVyTXMudG9GaXhlZCgxKX0gbXMpYCwgXCJvdXRcIik7XG4gIGlmIChjaGVja2VkKFwid2FrZS1jdWVcIikpIHZvaWQgYXVkaW8ub3BlbigpLnRoZW4oKCkgPT4gYXVkaW8uY3VlKFdBS0VfVE9ORSkpLmNhdGNoKCgpID0+IHt9KTtcbiAgdG9hc3QoYEhlYXJkIFx1MjAxQyR7bGFiZWx9XHUyMDFEICgke2hpdC5zY29yZS50b0ZpeGVkKDIpfSlgKTtcbiAgaWYgKGNhbGxJZCAhPT0gMCkge1xuICAgIGNvbnN0IGRlZmVycmVkID0gd2FrZUdhdGUudGFrZURlZmVycmVkKCk7XG4gICAgcHVzaCh7IHR5cGU6IFwid2FrZVwiIH0pO1xuICAgIC8vIFJlcGxheSBzdXBwcmVzc2VkIGNodW5rcyBhbmQgYW55IGRlZmVycmVkIHBvc3QtcGxheWJhY2sgY2h1bmtzIGluIGV4YWN0IGNocm9ub2xvZ2ljYWwgb3JkZXIsXG4gICAgLy8gc2tpcHBpbmcgYW55dGhpbmcgb2xkZXIgdGhhbiBhbHJlYWR5LWZvcndhcmRlZCBnYXAgYXVkaW8uXG4gICAgZm9yIChjb25zdCBpdGVtIG9mIHdha2VHYXRlLnBsYW5XYWtlUmVwbGF5KGhpdCwgZGVmZXJyZWQsIGJ5dGVzVG9CYXNlNjQpKSB7XG4gICAgICBpZiAoIWNhbGxJZCkgYnJlYWs7XG4gICAgICBjb3VudHMubWljKys7XG4gICAgICBpZiAoaXRlbS50ICE9PSB1bmRlZmluZWQpIHB1c2goeyB0eXBlOiBcIm1pY1wiLCBwY206IGl0ZW0ucGNtIH0sIGl0ZW0udCk7XG4gICAgICBlbHNlIHB1c2goeyB0eXBlOiBcIm1pY1wiLCBwY206IGl0ZW0ucGNtIH0pO1xuICAgIH1cbiAgICByZXR1cm47XG4gIH1cbiAgd2FrZVN0YXJ0aW5nID0gdHJ1ZTtcbiAgb3BlbmluZ0NodW5rcyA9IFtdO1xuICBvcGVuaW5nQnl0ZXMgPSAwO1xuICBmb3IgKGNvbnN0IGNodW5rIG9mIGhpdC50cmFpbGluZykge1xuICAgIGlmIChjaHVuay5ieXRlcy5ieXRlTGVuZ3RoID09PSAwKSBjb250aW51ZTtcbiAgICBvcGVuaW5nQ2h1bmtzLnB1c2goY2h1bmsuYnl0ZXMpO1xuICAgIG9wZW5pbmdCeXRlcyArPSBjaHVuay5ieXRlcy5ieXRlTGVuZ3RoO1xuICAgIHdoaWxlIChvcGVuaW5nQnl0ZXMgPiBPUEVOSU5HX01BWF9CWVRFUyAmJiBvcGVuaW5nQ2h1bmtzLmxlbmd0aCA+IDEpIHtcbiAgICAgIG9wZW5pbmdCeXRlcyAtPSBvcGVuaW5nQ2h1bmtzLnNoaWZ0KCkhLmJ5dGVMZW5ndGg7XG4gICAgfVxuICB9XG4gIHZvaWQgc3RhcnQoY2hhdC5sZW5ndGggPiAwKS50aGVuKChzdGFydGVkKSA9PiB7XG4gICAgaWYgKCFzdGFydGVkICYmIHdha2VTdGFydGluZykge1xuICAgICAgd2FrZVN0YXJ0aW5nID0gZmFsc2U7XG4gICAgICBvcGVuaW5nQ2h1bmtzID0gW107XG4gICAgICBvcGVuaW5nQnl0ZXMgPSAwO1xuICAgICAgc3luY1dha2VVaSgpO1xuICAgIH1cbiAgfSkuY2F0Y2goKGVycikgPT4ge1xuICAgIHdha2VTdGFydGluZyA9IGZhbHNlO1xuICAgIG9wZW5pbmdDaHVua3MgPSBbXTtcbiAgICBvcGVuaW5nQnl0ZXMgPSAwO1xuICAgIHRvYXN0KChlcnIgYXMgRXJyb3IpLm1lc3NhZ2UpO1xuICAgIGxvZyhcImVycm9yXCIsIChlcnIgYXMgRXJyb3IpLm1lc3NhZ2UsIFwiZXJyXCIpO1xuICAgIHN5bmNXYWtlVWkoKTtcbiAgfSk7XG59XG5cbi8vIFdpcmluZy5cblxuZnVuY3Rpb24gc2V0dGluZ3NGcm9tU3RvcmFnZSgpIHtcbiAgZm9yIChjb25zdCBpZCBvZiBbXCJhZWNcIiwgXCJzdG9wd29yZFwiLCBcInB0dFwiLCBcImNhcHRpb25zXCIsIFwiY29kaW5nXCIsIFwiZmFrZWhlcm1lc1wiLCBcInRyYWNlXCIsIFwid2FrZS1jdWVcIiwgXCJ3YWtlLWJhcmdlXCJdKSB7XG4gICAgY29uc3QgdiA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKGB2b2ljZS4ke2lkfWApO1xuICAgIGlmICh2ICE9IG51bGwpICQ8SFRNTElucHV0RWxlbWVudD4oaWQpLmNoZWNrZWQgPSB2ID09PSBcIjFcIjtcbiAgICAkKGlkKS5hZGRFdmVudExpc3RlbmVyKFwiY2hhbmdlXCIsICgpID0+IHtcbiAgICAgIGxvY2FsU3RvcmFnZS5zZXRJdGVtKGB2b2ljZS4ke2lkfWAsIGNoZWNrZWQoaWQpID8gXCIxXCIgOiBcIjBcIik7XG4gICAgICBpZiAoaWQgPT09IFwiYWVjXCIgJiYgd2FrZUFybWVkICYmICFjYWxsSWQpIHtcbiAgICAgICAgdm9pZCBhdWRpby5zdGFydE1pYyhvbk1pYywgbWljT3B0aW9ucygpKS5jYXRjaCgoZXJyKSA9PiB0b2FzdChgTWljcm9waG9uZTogJHtlcnIubWVzc2FnZX1gKSk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cbiAgZm9yIChjb25zdCBbaWQsIGtleV0gb2YgW1xuICAgIFtcImZha2VkZWxheVwiLCBcInZvaWNlLmZha2VkZWxheVwiXSxcbiAgICBbXCJhdHRuLWFmdGVyLXdha2VcIiwgXCJ2b2ljZS5hdHRuLWFmdGVyLXdha2VcIl0sXG4gICAgW1wiYXR0bi13aW5kb3dcIiwgXCJ2b2ljZS5hdHRuLXdpbmRvd1wiXSxcbiAgICBbXCJhdHRuLWFmdGVyLXF1ZXN0aW9uXCIsIFwidm9pY2UuYXR0bi1hZnRlci1xdWVzdGlvblwiXSxcbiAgICBbXCJoYW5ndXAtYWZ0ZXJcIiwgXCJ2b2ljZS5oYW5ndXAtYWZ0ZXJcIl0sXG4gIF0gYXMgY29uc3QpIHtcbiAgICBjb25zdCBzYXZlZCA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKGtleSk7XG4gICAgaWYgKHNhdmVkICE9IG51bGwpICQ8SFRNTElucHV0RWxlbWVudD4oaWQpLnZhbHVlID0gc2F2ZWQ7XG4gICAgJChpZCkuYWRkRXZlbnRMaXN0ZW5lcihcImNoYW5nZVwiLCAoKSA9PiB7XG4gICAgICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShrZXksICQ8SFRNTElucHV0RWxlbWVudD4oaWQpLnZhbHVlKTtcbiAgICAgIGlmIChpZCA9PT0gXCJoYW5ndXAtYWZ0ZXJcIikgbG9jYWxTdG9yYWdlLnNldEl0ZW0oXCJ2b2ljZS5oYW5ndXAtY3VzdG9tXCIsIFwiMVwiKTtcbiAgICB9KTtcbiAgfVxuICBjb25zdCB0aHJlc2ggPSBsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLndha2UtdGhyZXNob2xkXCIpO1xuICBpZiAodGhyZXNoICE9IG51bGwpICQ8SFRNTElucHV0RWxlbWVudD4oXCJ3YWtlLXRocmVzaG9sZFwiKS52YWx1ZSA9IHRocmVzaDtcbiAgJChcIndha2UtdGhyZXNob2xkLXZhbFwiKS50ZXh0Q29udGVudCA9IHdha2VUaHJlc2hvbGQoKS50b0ZpeGVkKDIpO1xuICAkKFwid2FrZS10aHJlc2hvbGRcIikuYWRkRXZlbnRMaXN0ZW5lcihcImlucHV0XCIsICgpID0+IHtcbiAgICBjb25zdCB2ID0gd2FrZVRocmVzaG9sZCgpO1xuICAgICQoXCJ3YWtlLXRocmVzaG9sZC12YWxcIikudGV4dENvbnRlbnQgPSB2LnRvRml4ZWQoMik7XG4gICAgbG9jYWxTdG9yYWdlLnNldEl0ZW0oXCJ2b2ljZS53YWtlLXRocmVzaG9sZFwiLCB2LnRvRml4ZWQoMikpO1xuICAgIHdha2VDbGllbnQuc2V0VGhyZXNob2xkKHYpO1xuICAgIHJlbmRlcldha2VUZWxlbWV0cnkoKTtcbiAgfSk7XG4gIGNvbnN0IHNpZ25hbGluZyA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKFwidm9pY2Uuc2lnbmFsaW5nXCIpO1xuICBpZiAoc2lnbmFsaW5nKSAkPEhUTUxTZWxlY3RFbGVtZW50PihcInNpZ25hbGluZ1wiKS52YWx1ZSA9IHNpZ25hbGluZztcbiAgJChcInNpZ25hbGluZ1wiKS5hZGRFdmVudExpc3RlbmVyKFwiY2hhbmdlXCIsICgpID0+IHtcbiAgICBjb25zdCBtb2RlID0gJDxIVE1MU2VsZWN0RWxlbWVudD4oXCJzaWduYWxpbmdcIikudmFsdWU7XG4gICAgbG9jYWxTdG9yYWdlLnNldEl0ZW0oXCJ2b2ljZS5zaWduYWxpbmdcIiwgbW9kZSk7XG4gICAgaWYgKGxvY2FsU3RvcmFnZS5nZXRJdGVtKFwidm9pY2UuaGFuZ3VwLWN1c3RvbVwiKSAhPT0gXCIxXCIpIHtcbiAgICAgIGNvbnN0IGRlZiA9IG1vZGUgPT09IFwiZWNob1wiID8gXCIxNVwiIDogXCIzMDBcIjtcbiAgICAgICQ8SFRNTElucHV0RWxlbWVudD4oXCJoYW5ndXAtYWZ0ZXJcIikudmFsdWUgPSBkZWY7XG4gICAgICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShcInZvaWNlLmhhbmd1cC1hZnRlclwiLCBkZWYpO1xuICAgIH1cbiAgICBzeW5jU2lnbmFsaW5nVWkoKTtcbiAgfSk7XG4gICQoXCJ3YWtlLWVuYWJsZWRcIikuYWRkRXZlbnRMaXN0ZW5lcihcImNoYW5nZVwiLCAoKSA9PiB2b2lkIGFybVdha2UoY2hlY2tlZChcIndha2UtZW5hYmxlZFwiKSkpO1xuICAkKFwid2FrZS1tb2RlbFwiKS5hZGRFdmVudExpc3RlbmVyKFwiY2hhbmdlXCIsICgpID0+IHtcbiAgICBjb25zdCBpZCA9ICQ8SFRNTFNlbGVjdEVsZW1lbnQ+KFwid2FrZS1tb2RlbFwiKS52YWx1ZTtcbiAgICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShcInZvaWNlLndha2UtbW9kZWxcIiwgaWQpO1xuICAgIGlmICh3YWtlQXJtZWQgfHwgY29yZVdhbnRzV2FrZSkge1xuICAgICAgd2FrZUxvYWRpbmcgPSB0cnVlO1xuICAgICAgd2FrZUxhc3RUZWwgPSBudWxsO1xuICAgICAgd2FrZUNsaWVudC5sb2FkKGlkLCB3YWtlVGhyZXNob2xkKCkpO1xuICAgICAgc3luY1dha2VVaSgpO1xuICAgIH0gZWxzZSB7XG4gICAgICBzeW5jV2FrZVVpKCk7XG4gICAgfVxuICB9KTtcbiAgY29uc3Qgc2F2ZWRQcm92aWRlciA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKFwidm9pY2UucHJvdmlkZXJcIik7XG4gIGNvbnN0IGluaXRpYWxQcm92aWRlciA9IHNhdmVkUHJvdmlkZXIgPT09IFwiZ3B0LWxpdmVcIiAmJiBzZXJ2ZXIuZ3B0TGl2ZSA/IFwiZ3B0LWxpdmVcIiA6IFwiZ2VtaW5pXCI7XG4gICQ8SFRNTFNlbGVjdEVsZW1lbnQ+KFwicHJvdmlkZXJcIikudmFsdWUgPSBpbml0aWFsUHJvdmlkZXI7XG4gIHN5bmNWb2ljZU9wdGlvbnMoaW5pdGlhbFByb3ZpZGVyKTtcbiAgdXBkYXRlUm91dGVCYWRnZSgpO1xuICAkKFwicHJvdmlkZXJcIikuYWRkRXZlbnRMaXN0ZW5lcihcImNoYW5nZVwiLCAoKSA9PiB7XG4gICAgY29uc3QgcCA9ICQ8SFRNTFNlbGVjdEVsZW1lbnQ+KFwicHJvdmlkZXJcIikudmFsdWUgPT09IFwiZ3B0LWxpdmVcIiA/IFwiZ3B0LWxpdmVcIiA6IFwiZ2VtaW5pXCI7XG4gICAgc2V0UHJvdmlkZXIocCk7XG4gIH0pO1xuICAkKFwidm9pY2VcIikuYWRkRXZlbnRMaXN0ZW5lcihcImNoYW5nZVwiLCAoKSA9PiB7XG4gICAgY29uc3Qga2V5ID0gc2VsZWN0ZWRQcm92aWRlcigpID09PSBcImdwdC1saXZlXCIgPyBcInZvaWNlLmdwdC1saXZlLXZvaWNlXCIgOiBcInZvaWNlLnZvaWNlXCI7XG4gICAgbG9jYWxTdG9yYWdlLnNldEl0ZW0oa2V5LCAkPEhUTUxTZWxlY3RFbGVtZW50PihcInZvaWNlXCIpLnZhbHVlKTtcbiAgfSk7XG4gIGNvbnN0IG1vZGUgPSBsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLm1vZGVcIik7XG4gIGlmIChtb2RlKSAkPEhUTUxTZWxlY3RFbGVtZW50PihcIm1vZGVcIikudmFsdWUgPSBtb2RlO1xuICAkKFwibW9kZVwiKS5hZGRFdmVudExpc3RlbmVyKFwiY2hhbmdlXCIsICgpID0+IHtcbiAgICBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShcInZvaWNlLm1vZGVcIiwgJDxIVE1MU2VsZWN0RWxlbWVudD4oXCJtb2RlXCIpLnZhbHVlKTtcbiAgICBzeW5jQ29tcG9zZXIoKTtcbiAgfSk7XG4gIGNvbnN0IHRoZW1lID0gbG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS50aGVtZVwiKSA/PyBcInN5c3RlbVwiO1xuICBhcHBseVRoZW1lKHRoZW1lKTtcbiAgZm9yIChjb25zdCBidG4gb2YgQXJyYXkuZnJvbShkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsPEhUTUxCdXR0b25FbGVtZW50PihcIiN0aGVtZS1waWNrZXIgYnV0dG9uXCIpKSkge1xuICAgIGJ0bi5vbmNsaWNrID0gKCkgPT4ge1xuICAgICAgY29uc3QgY2hvaWNlID0gYnRuLmRhdGFzZXQudGhlbWUgPz8gXCJzeXN0ZW1cIjtcbiAgICAgIGxvY2FsU3RvcmFnZS5zZXRJdGVtKFwidm9pY2UudGhlbWVcIiwgY2hvaWNlKTtcbiAgICAgIGFwcGx5VGhlbWUoY2hvaWNlKTtcbiAgICB9O1xuICB9XG4gIGNvbnN0IGRlbnNpdHkgPSBsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLmRlbnNpdHlcIik7XG4gIGFwcGx5RGVuc2l0eShkZW5zaXR5KTtcbiAgZm9yIChjb25zdCBidG4gb2YgQXJyYXkuZnJvbShkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsPEhUTUxCdXR0b25FbGVtZW50PihcIiNkZW5zaXR5LXBpY2tlciBidXR0b25cIikpKSB7XG4gICAgYnRuLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICBjb25zdCBjaG9pY2UgPSBub3JtYWxpemVEZW5zaXR5KGJ0bi5kYXRhc2V0LmRlbnNpdHkpO1xuICAgICAgbG9jYWxTdG9yYWdlLnNldEl0ZW0oXCJ2b2ljZS5kZW5zaXR5XCIsIGNob2ljZSk7XG4gICAgICBhcHBseURlbnNpdHkoY2hvaWNlKTtcbiAgICB9O1xuICB9XG4gIG1hdGNoTWVkaWEoXCIocHJlZmVycy1jb2xvci1zY2hlbWU6IGRhcmspXCIpLmFkZEV2ZW50TGlzdGVuZXIoXCJjaGFuZ2VcIiwgKCkgPT4ge1xuICAgIGlmICgobG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS50aGVtZVwiKSA/PyBcInN5c3RlbVwiKSA9PT0gXCJzeXN0ZW1cIikgYXBwbHlUaGVtZShcInN5c3RlbVwiKTtcbiAgfSk7XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXCJ2aXNpYmlsaXR5Y2hhbmdlXCIsICgpID0+IHtcbiAgICBpZiAoIWRvY3VtZW50LmhpZGRlbiAmJiAoY2FsbElkIHx8IHdha2VBcm1lZCkpIHZvaWQgYWNxdWlyZVdha2VMb2NrKCk7XG4gIH0pO1xuICBhdWRpby5vbkF1ZGlvU3RhdGVDaGFuZ2UoKCkgPT4gc3luY1dha2VVaSgpKTtcbiAgY29uc3QgcmVzdW1lSWZTdXNwZW5kZWQgPSAoKSA9PiB7XG4gICAgaWYgKGF1ZGlvLmF1ZGlvU3VzcGVuZGVkICYmICh3YWtlQXJtZWQgfHwgY2FsbElkKSkge1xuICAgICAgdm9pZCBhdWRpby5yZXN1bWVBdWRpbygpLnRoZW4oKCkgPT4gc3luY1dha2VVaSgpKTtcbiAgICB9XG4gIH07XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXCJwb2ludGVyZG93blwiLCByZXN1bWVJZlN1c3BlbmRlZCwgeyBwYXNzaXZlOiB0cnVlIH0pO1xuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKFwicG9pbnRlcnVwXCIsIHJlc3VtZUlmU3VzcGVuZGVkLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXCJjbGlja1wiLCByZXN1bWVJZlN1c3BlbmRlZCwgeyBwYXNzaXZlOiB0cnVlIH0pO1xuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKFwia2V5ZG93blwiLCByZXN1bWVJZlN1c3BlbmRlZCwgeyBwYXNzaXZlOiB0cnVlIH0pO1xuICBzeW5jU2lnbmFsaW5nVWkoKTtcbn1cblxuY29uc3QgbW9iaWxlTGF5b3V0ID0gbWF0Y2hNZWRpYShcIihtYXgtd2lkdGg6IDkyMHB4KVwiKTtcbmxldCBkcmF3ZXJPcGVuZXI6IEhUTUxFbGVtZW50IHwgbnVsbCA9IG51bGw7XG5cbmZ1bmN0aW9uIHNldFRhc2tzT3BlbihvcGVuOiBib29sZWFuLCBvcGVuZXI/OiBIVE1MRWxlbWVudCB8IG51bGwpIHtcbiAgY29uc3QgY2FuT3BlbiA9IG1vYmlsZUxheW91dC5tYXRjaGVzICYmICEkKFwidGFsa1wiKS5oaWRkZW47XG4gIGNvbnN0IG5leHQgPSBvcGVuICYmIGNhbk9wZW47XG4gIGNvbnN0IHdhc09wZW4gPSBkb2N1bWVudC5ib2R5LmNsYXNzTGlzdC5jb250YWlucyhcInRhc2tzLW9wZW5cIik7XG4gIGRvY3VtZW50LmJvZHkuY2xhc3NMaXN0LnRvZ2dsZShcInRhc2tzLW9wZW5cIiwgbmV4dCk7XG4gIGNvbnN0IGhlYWRlciA9IGRvY3VtZW50LnF1ZXJ5U2VsZWN0b3IoXCJoZWFkZXJcIikgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICBpZiAoaGVhZGVyKSBoZWFkZXIuaW5lcnQgPSBuZXh0O1xuICAkKFwiY29udm9cIikuaW5lcnQgPSBuZXh0O1xuICAkKFwic2lkZVwiKS5pbmVydCA9IG1vYmlsZUxheW91dC5tYXRjaGVzICYmICFuZXh0O1xuICAkKFwidGFza3MtdG9nZ2xlXCIpLnNldEF0dHJpYnV0ZShcImFyaWEtZXhwYW5kZWRcIiwgU3RyaW5nKG5leHQpKTtcbiAgJChcIm1vYmlsZS10YXNrcy1iYXJcIikuc2V0QXR0cmlidXRlKFwiYXJpYS1leHBhbmRlZFwiLCBTdHJpbmcobmV4dCkpO1xuICBpZiAobmV4dCAmJiAhd2FzT3Blbikge1xuICAgIGRyYXdlck9wZW5lciA9IG9wZW5lciA/PyAoZG9jdW1lbnQuYWN0aXZlRWxlbWVudCBhcyBIVE1MRWxlbWVudCB8IG51bGwpO1xuICAgIGNsZWFyVW5yZWFkSWZSZXN1bHRzVmlzaWJsZSgpO1xuICAgICQoXCJ0YXNrcy1jbG9zZVwiKS5mb2N1cygpO1xuICAgIHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB1cGRhdGVBbGxSZXN1bHRDbGFtcGluZygpKTtcbiAgfSBlbHNlIGlmICghbmV4dCAmJiB3YXNPcGVuKSB7XG4gICAgY29uc3QgdGFyZ2V0ID0gZHJhd2VyT3BlbmVyO1xuICAgIGRyYXdlck9wZW5lciA9IG51bGw7XG4gICAgaWYgKHRhcmdldCAmJiB0YXJnZXQuaXNDb25uZWN0ZWQgJiYgIXRhcmdldC5oaWRkZW4gJiYgdGFyZ2V0Lm9mZnNldFBhcmVudCAhPT0gbnVsbCkge1xuICAgICAgdGFyZ2V0LmZvY3VzKCk7XG4gICAgfSBlbHNlIGlmICh0YXJnZXQgPT09ICQoXCJtb2JpbGUtdGFza3MtYmFyXCIpKSB7XG4gICAgICBjb25zdCBmYWxsYmFjayA9ICQoXCJ0YXNrcy10b2dnbGVcIik7XG4gICAgICBpZiAoIWZhbGxiYWNrLmhpZGRlbiAmJiBmYWxsYmFjay5vZmZzZXRQYXJlbnQgIT09IG51bGwpIGZhbGxiYWNrLmZvY3VzKCk7XG4gICAgfVxuICB9XG59XG5cbmZ1bmN0aW9uIHRhYnMoKSB7XG4gIGNvbnN0IHZpZXdzOiBSZWNvcmQ8c3RyaW5nLCBIVE1MRWxlbWVudD4gPSB7IHRhbGs6ICQoXCJ0YWxrXCIpLCBkZXY6ICQoXCJkZXZcIiksIHJlcGxheTogJChcInJlcGxheW1haW5cIikgfTtcbiAgZm9yIChjb25zdCBuYW1lIG9mIE9iamVjdC5rZXlzKHZpZXdzKSkge1xuICAgICQoYHRhYi0ke25hbWV9YCkub25jbGljayA9ICgpID0+IHtcbiAgICAgIGZvciAoY29uc3QgW290aGVyLCBlbF0gb2YgT2JqZWN0LmVudHJpZXModmlld3MpKSB7XG4gICAgICAgIGVsLmhpZGRlbiA9IG90aGVyICE9PSBuYW1lO1xuICAgICAgICAkKGB0YWItJHtvdGhlcn1gKS5jbGFzc0xpc3QudG9nZ2xlKFwib25cIiwgb3RoZXIgPT09IG5hbWUpO1xuICAgICAgfVxuICAgICAgJChcInRhc2tzLXRvZ2dsZVwiKS5oaWRkZW4gPSBuYW1lICE9PSBcInRhbGtcIjtcbiAgICAgIHNldFRhc2tzT3BlbihmYWxzZSk7XG4gICAgICBpZiAobmFtZSA9PT0gXCJ0YWxrXCIpIHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB1cGRhdGVBbGxSZXN1bHRDbGFtcGluZygpKTtcbiAgICB9O1xuICB9XG4gIGZvciAoY29uc3QgYnRuIG9mIEFycmF5LmZyb20oZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oXCIjc2lkZS10YWJzIGJ1dHRvblwiKSkpIHtcbiAgICBidG4ub25jbGljayA9ICgpID0+IHNldFNpZGVGaWx0ZXIobm9ybWFsaXplU2lkZUZpbHRlcihidG4uZGF0YXNldC5maWx0ZXIpKTtcbiAgfVxuICAkKFwidG9nZ2xlLWFsbC1yZXN1bHRzXCIpLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgY29uc3QgY2xhbXBlZCA9IFsuLi5yZXN1bHRzLnZhbHVlcygpXS5maWx0ZXIoKHIpID0+IHIuY2FyZC5jbGFzc0xpc3QuY29udGFpbnMoXCJjbGFtcGVkXCIpKTtcbiAgICBjb25zdCBvcGVuQWxsID0gY2xhbXBlZC5zb21lKChyKSA9PiAhci5jYXJkLmNsYXNzTGlzdC5jb250YWlucyhcIm9wZW5cIikpO1xuICAgIGZvciAoY29uc3QgZW50cnkgb2YgY2xhbXBlZCkgc2V0UmVzdWx0T3BlbihlbnRyeSwgb3BlbkFsbCk7XG4gIH07XG4gICQoXCJnZWFyXCIpLm9uY2xpY2sgPSAoKSA9PiB7ICQoXCJzZXR0aW5nc1wiKS5oaWRkZW4gPSBmYWxzZTsgfTtcbiAgJChcImNsb3Nlc2V0dGluZ3NcIikub25jbGljayA9ICgpID0+IHsgJChcInNldHRpbmdzXCIpLmhpZGRlbiA9IHRydWU7IH07XG4gICQoXCJjbG9zZXNldHRpbmdzLXhcIikub25jbGljayA9ICgpID0+IHsgJChcInNldHRpbmdzXCIpLmhpZGRlbiA9IHRydWU7IH07XG4gICQoXCJzZXR0aW5nc1wiKS5vbmNsaWNrID0gKGUpID0+IHsgaWYgKGUudGFyZ2V0ID09PSAkKFwic2V0dGluZ3NcIikpICQoXCJzZXR0aW5nc1wiKS5oaWRkZW4gPSB0cnVlOyB9O1xuICBjb25zdCBvcGVuTW9iaWxlVGFza3NEcmF3ZXIgPSAob3BlbmVyOiBIVE1MRWxlbWVudCkgPT4ge1xuICAgIGNvbnN0IGFjdGl2ZVRvdGFsID0gWy4uLnRhc2tzLnZhbHVlcygpXS5maWx0ZXIoaXNBY3RpdmVUYXNrKS5sZW5ndGggKyBlYXJsaWVyQWN0aXZlQ291bnQ7XG4gICAgY29uc3QgbmV4dEZpbHRlciA9IHJlc29sdmVNb2JpbGVCYW5uZXJGaWx0ZXIoc2lkZUZpbHRlciwgYWN0aXZlVG90YWwsIHVucmVhZE1vYmlsZVJlc3VsdHMpO1xuICAgIGlmIChuZXh0RmlsdGVyICE9PSBzaWRlRmlsdGVyKSBzZXRTaWRlRmlsdGVyKG5leHRGaWx0ZXIpO1xuICAgIHNldFRhc2tzT3Blbih0cnVlLCBvcGVuZXIpO1xuICB9O1xuICAkKFwidGFza3MtdG9nZ2xlXCIpLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgaWYgKGRvY3VtZW50LmJvZHkuY2xhc3NMaXN0LmNvbnRhaW5zKFwidGFza3Mtb3BlblwiKSkgc2V0VGFza3NPcGVuKGZhbHNlKTtcbiAgICBlbHNlIG9wZW5Nb2JpbGVUYXNrc0RyYXdlcigkKFwidGFza3MtdG9nZ2xlXCIpKTtcbiAgfTtcbiAgJChcIm1vYmlsZS10YXNrcy1iYXJcIikub25jbGljayA9ICgpID0+IG9wZW5Nb2JpbGVUYXNrc0RyYXdlcigkKFwibW9iaWxlLXRhc2tzLWJhclwiKSk7XG4gICQoXCJ0YXNrcy1jbG9zZVwiKS5vbmNsaWNrID0gKCkgPT4gc2V0VGFza3NPcGVuKGZhbHNlKTtcbiAgJChcInNpZGUtYmFja2Ryb3BcIikub25jbGljayA9ICgpID0+IHNldFRhc2tzT3BlbihmYWxzZSk7XG4gIG1vYmlsZUxheW91dC5hZGRFdmVudExpc3RlbmVyKFwiY2hhbmdlXCIsICgpID0+IHtcbiAgICBzZXRUYXNrc09wZW4oZmFsc2UpO1xuICAgIGNsZWFyVW5yZWFkSWZSZXN1bHRzVmlzaWJsZSgpO1xuICAgIHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB1cGRhdGVBbGxSZXN1bHRDbGFtcGluZygpKTtcbiAgfSk7XG4gIHNldFRhc2tzT3BlbihmYWxzZSk7XG59XG5cbmZ1bmN0aW9uIHR5cGluZygpOiBib29sZWFuIHtcbiAgY29uc3QgZWwgPSBkb2N1bWVudC5hY3RpdmVFbGVtZW50IGFzIEhUTUxFbGVtZW50IHwgbnVsbDtcbiAgcmV0dXJuICEhZWwgJiYgKGVsLnRhZ05hbWUgPT09IFwiSU5QVVRcIiB8fCBlbC50YWdOYW1lID09PSBcIlRFWFRBUkVBXCIgfHwgZWwudGFnTmFtZSA9PT0gXCJTRUxFQ1RcIiB8fCBlbC5pc0NvbnRlbnRFZGl0YWJsZSk7XG59XG5cbmZ1bmN0aW9uIGtleXMoKSB7XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXCJrZXlkb3duXCIsIChlKSA9PiB7XG4gICAgaWYgKGUua2V5ID09PSBcIkVzY2FwZVwiKSB7XG4gICAgICBpZiAoISQoXCJzZXR0aW5nc1wiKS5oaWRkZW4pIHsgJChcInNldHRpbmdzXCIpLmhpZGRlbiA9IHRydWU7IHJldHVybjsgfVxuICAgICAgaWYgKGRvY3VtZW50LmJvZHkuY2xhc3NMaXN0LmNvbnRhaW5zKFwidGFza3Mtb3BlblwiKSAmJiBtb2JpbGVMYXlvdXQubWF0Y2hlcyAmJiAhJChcInRhbGtcIikuaGlkZGVuKSB7IHNldFRhc2tzT3BlbihmYWxzZSk7IHJldHVybjsgfVxuICAgICAgaWYgKGNhbGxJZCkgeyBwdXNoKHsgdHlwZTogXCJpbnRlcnJ1cHRcIiB9KTsgYXVkaW8uZmx1c2goKTsgcmV0dXJuOyB9XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmICh0eXBpbmcoKSB8fCAhJChcInNldHRpbmdzXCIpLmhpZGRlbiB8fCBkb2N1bWVudC5ib2R5LmNsYXNzTGlzdC5jb250YWlucyhcInRhc2tzLW9wZW5cIikgfHwgZS5tZXRhS2V5IHx8IGUuY3RybEtleSB8fCBlLmFsdEtleSkgcmV0dXJuO1xuICAgIGlmIChlLmtleSA9PT0gXCJtXCIgfHwgZS5rZXkgPT09IFwiTVwiKSB7IHNldE11dGVkKCFtdXRlZCk7IGUucHJldmVudERlZmF1bHQoKTsgfVxuICAgIGVsc2UgaWYgKGUua2V5ID09PSBcIndcIiB8fCBlLmtleSA9PT0gXCJXXCIpIHsgdm9pZCBhcm1XYWtlKCF3YWtlQXJtZWQpOyBlLnByZXZlbnREZWZhdWx0KCk7IH1cbiAgICBlbHNlIGlmIChlLmtleSA9PT0gXCIvXCIpIHsgJChcInRleHRcIikuZm9jdXMoKTsgZS5wcmV2ZW50RGVmYXVsdCgpOyB9XG4gICAgZWxzZSBpZiAoZS5jb2RlID09PSBcIlNwYWNlXCIgJiYgY2FsbElkICYmIG11dGVkICYmICFlLnJlcGVhdCkgeyBob2xkaW5nID0gdHJ1ZTsgcHVzaCh7IHR5cGU6IFwidW5tdXRlXCIgfSk7IHNob3dTdGF0dXMoKTsgZS5wcmV2ZW50RGVmYXVsdCgpOyB9XG4gIH0pO1xuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKFwia2V5dXBcIiwgKGUpID0+IHtcbiAgICBpZiAoZS5jb2RlID09PSBcIlNwYWNlXCIgJiYgaG9sZGluZykge1xuICAgICAgaG9sZGluZyA9IGZhbHNlO1xuICAgICAgZmx1c2hEZWZlcnJlZE1pYygpO1xuICAgICAgd2FrZUNsaWVudC5yZXNldCgpO1xuICAgICAgcHVzaCh7IHR5cGU6IFwibXV0ZVwiIH0pO1xuICAgICAgc2hvd1N0YXR1cygpO1xuICAgIH1cbiAgfSk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHN1Ym1pdFRleHQoZTogRXZlbnQpIHtcbiAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICBjb25zdCBpbnB1dCA9ICQ8SFRNTElucHV0RWxlbWVudD4oXCJ0ZXh0XCIpO1xuICBsZXQgdGV4dCA9IGlucHV0LnZhbHVlLnRyaW0oKTtcbiAgaWYgKCF0ZXh0KSByZXR1cm47XG4gIC8vIFdpdGggbm8gY2FsbCBvbiwgdHlwaW5nIHN0YXJ0cyBhIGNoYXQ6IHRoZSBzYW1lIG1haW4gdGhyZWFkLCBpbiB0ZXh0LlxuICBpZiAoIWNhbGxJZCkge1xuICAgIGlucHV0LnZhbHVlID0gXCJcIjtcbiAgICBzeW5jQ29tcG9zZXIoKTtcbiAgICB0cnkgeyBhd2FpdCBzdGFydChmYWxzZSwgdHJ1ZSk7IH0gY2F0Y2ggKGVycikgeyB0b2FzdCgoZXJyIGFzIEVycm9yKS5tZXNzYWdlKTsgbG9nKFwiZXJyb3JcIiwgKGVyciBhcyBFcnJvcikubWVzc2FnZSwgXCJlcnJcIik7IH1cbiAgICBpZiAoIWNhbGxJZCkgeyBpbnB1dC52YWx1ZSA9IHRleHQ7IHN5bmNDb21wb3NlcigpOyByZXR1cm47IH1cbiAgfVxuICAvLyBcIi90MyBcdTIwMjZcIiBhbmQgXCIvaCBcdTIwMjZcIiBwaWNrIHRoZSBhZ2VudCB3aGF0ZXZlciB0aGUgc2VsZWN0b3Igc2F5cy5cbiAgY29uc3QgcGFyc2VkID0gcGFyc2VQcmVmaXgodGV4dCk7XG4gIGNvbnN0IG1vZGUgPSBwYXJzZWQubW9kZSA/PyAkPEhUTUxTZWxlY3RFbGVtZW50PihcIm1vZGVcIikudmFsdWU7XG4gIHRleHQgPSBwYXJzZWQucmVzdDtcbiAgaWYgKCF0ZXh0KSByZXR1cm47XG4gIGlmIChtb2RlID09PSBcInNheVwiKSB7XG4gICAgcHVzaCh7IHR5cGU6IFwic2F5XCIsIHRleHQgfSk7XG4gICAgc2Nyb2xsRG93bih0cnVlKTtcbiAgfSBlbHNlIHtcbiAgICBwdXNoKHsgdHlwZTogXCJhc2tcIiwgdGV4dCwgYWdlbnQ6IG1vZGUgfSk7XG4gICAgbm90ZShgWW91IFx1MjE5MiBuZXcgJHttb2RlID09PSBcInQzXCIgPyBcImNvZGluZ1wiIDogXCJIZXJtZXNcIn0gdGFzazogJHt0ZXh0fWApO1xuICAgIHNjcm9sbERvd24odHJ1ZSk7XG4gIH1cbiAgaW5wdXQudmFsdWUgPSBcIlwiO1xuICBzeW5jQ29tcG9zZXIoKTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gbWFpbigpIHtcbiAgYXBwbHlUaGVtZShsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLnRoZW1lXCIpID8/IFwic3lzdGVtXCIpO1xuICBhcHBseURlbnNpdHkobG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS5kZW5zaXR5XCIpKTtcbiAgc2VydmVyID0gYXdhaXQgKGF3YWl0IGZldGNoKFwiL2NvbmZpZ1wiKSkuanNvbigpO1xuICBpZiAoIXNlcnZlci5ncHRMaXZlKSB7XG4gICAgY29uc3Qgb3B0ID0gJDxIVE1MU2VsZWN0RWxlbWVudD4oXCJwcm92aWRlclwiKS5xdWVyeVNlbGVjdG9yPEhUTUxPcHRpb25FbGVtZW50Pignb3B0aW9uW3ZhbHVlPVwiZ3B0LWxpdmVcIl0nKTtcbiAgICBpZiAob3B0KSBvcHQuZGlzYWJsZWQgPSB0cnVlO1xuICAgICQoXCJwcm92aWRlci1oZWxwXCIpLnRleHRDb250ZW50ID0gXCJBenVyZSBHUFQtTGl2ZSBpcyBub3QgY29uZmlndXJlZCBvbiB0aGlzIHNlcnZlci5cIjtcbiAgfVxuICB1cGRhdGVSb3V0ZUJhZGdlKCk7XG4gICQoXCJ2ZXJzaW9uXCIpLnRleHRDb250ZW50ID0gc2VydmVyLnZlcnNpb247XG4gICQoXCJidWlsZFwiKS50ZXh0Q29udGVudCA9IGBjb3JlICR7c2VydmVyLnZlcnNpb259YDtcbiAgc2V0dGluZ3NGcm9tU3RvcmFnZSgpO1xuICBjb25zdCB3YWtlU2VsZWN0ID0gJDxIVE1MU2VsZWN0RWxlbWVudD4oXCJ3YWtlLW1vZGVsXCIpO1xuICBjb25zdCB3YWtlTGlzdCA9IHNlcnZlci53YWtlTW9kZWxzID8/IFtdO1xuICBmb3IgKGNvbnN0IG0gb2Ygd2FrZUxpc3QpIHdha2VTZWxlY3QuYWRkKG5ldyBPcHRpb24obS5sYWJlbCwgbS5pZCkpO1xuICBjb25zdCBzYXZlZFdha2VNb2RlbCA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKFwidm9pY2Uud2FrZS1tb2RlbFwiKTtcbiAgaWYgKHNhdmVkV2FrZU1vZGVsICYmIHdha2VMaXN0LnNvbWUoKG0pID0+IG0uaWQgPT09IHNhdmVkV2FrZU1vZGVsKSkgd2FrZVNlbGVjdC52YWx1ZSA9IHNhdmVkV2FrZU1vZGVsO1xuICBlbHNlIGlmICh3YWtlTGlzdC5zb21lKChtKSA9PiBtLmlkID09PSBcInBlbm55d29ydGhcIikpIHdha2VTZWxlY3QudmFsdWUgPSBcInBlbm55d29ydGhcIjtcbiAgaWYgKHdha2VMaXN0Lmxlbmd0aCA9PT0gMCkge1xuICAgICQ8SFRNTElucHV0RWxlbWVudD4oXCJ3YWtlLWVuYWJsZWRcIikuZGlzYWJsZWQgPSB0cnVlO1xuICAgIHdha2VTZWxlY3QuZGlzYWJsZWQgPSB0cnVlO1xuICAgICQoXCJ3YWtlLWhlbHBcIikudGV4dENvbnRlbnQgPSBcIk5vIC5vbm54IHdha2Ugd29yZCBtb2RlbHMgZm91bmQgb24gdGhlIHNlcnZlci5cIjtcbiAgfVxuICBpZiAoIXNlcnZlci5oZXJtZXMpIHsgJDxIVE1MSW5wdXRFbGVtZW50PihcImZha2VoZXJtZXNcIikuY2hlY2tlZCA9IHRydWU7ICQ8SFRNTElucHV0RWxlbWVudD4oXCJmYWtlaGVybWVzXCIpLmRpc2FibGVkID0gdHJ1ZTsgfVxuICBpZiAoIXNlcnZlci50MykgJChcImNvZGluZ2hlbHBcIikudGV4dENvbnRlbnQgPSBcIlQzIGlzbid0IGF2YWlsYWJsZSBvbiB0aGUgc2VydmVyOiBvbmx5IHdpdGggZmFrZSBhbnN3ZXJzLlwiO1xuICBlbHNlICQoXCJjb2RpbmdoZWxwXCIpLnRleHRDb250ZW50ID0gYENvZGUgY2hhbmdlcyBnbyB0byBhIFQzIENvZGUgdGhyZWFkIGluIG9uZSBvZjogJHtzZXJ2ZXIudDMuam9pbihcIiwgXCIpfS5gO1xuICBpZiAoIXN0b3BXb3Jkcy5zdXBwb3J0ZWQpIHsgJDxIVE1MSW5wdXRFbGVtZW50PihcInN0b3B3b3JkXCIpLmNoZWNrZWQgPSBmYWxzZTsgJDxIVE1MSW5wdXRFbGVtZW50PihcInN0b3B3b3JkXCIpLmRpc2FibGVkID0gdHJ1ZTsgfVxuICBjb25zdCBwcmVzZXQgPSAkPEhUTUxTZWxlY3RFbGVtZW50PihcInByZXNldFwiKTtcbiAgZm9yIChjb25zdCBuYW1lIG9mIE9iamVjdC5rZXlzKFBSRVNFVFMpKSBwcmVzZXQuYWRkKG5ldyBPcHRpb24obmFtZSwgbmFtZSkpO1xuICBwcmVzZXQudmFsdWUgPSBsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLWNvcmUucHJlc2V0XCIpID8/IFwid2ViXCI7XG4gIGlmICghUFJFU0VUU1twcmVzZXQudmFsdWVdKSBwcmVzZXQudmFsdWUgPSBcIndlYlwiO1xuICAkPEhUTUxUZXh0QXJlYUVsZW1lbnQ+KFwiY29uZmlnXCIpLnZhbHVlID0gbG9jYWxTdG9yYWdlLmdldEl0ZW0oXCJ2b2ljZS1jb3JlLmNvbmZpZ1wiKSA/PyBKU09OLnN0cmluZ2lmeShQUkVTRVRTW3ByZXNldC52YWx1ZV0sIG51bGwsIDIpO1xuICBzeW5jU2lnbmFsaW5nVWkoKTtcbiAgcHJlc2V0Lm9uY2hhbmdlID0gKCkgPT4ge1xuICAgICQ8SFRNTFRleHRBcmVhRWxlbWVudD4oXCJjb25maWdcIikudmFsdWUgPSBKU09OLnN0cmluZ2lmeShQUkVTRVRTW3ByZXNldC52YWx1ZV0sIG51bGwsIDIpO1xuICAgIGxvY2FsU3RvcmFnZS5zZXRJdGVtKFwidm9pY2UtY29yZS5wcmVzZXRcIiwgcHJlc2V0LnZhbHVlKTtcbiAgICBsb2NhbFN0b3JhZ2UucmVtb3ZlSXRlbShcInZvaWNlLWNvcmUuY29uZmlnXCIpO1xuICAgIHN5bmNTaWduYWxpbmdVaSgpO1xuICB9O1xuICAkKFwiY29uZmlnXCIpLm9uaW5wdXQgPSAoKSA9PiB7IGxvY2FsU3RvcmFnZS5zZXRJdGVtKFwidm9pY2UtY29yZS5jb25maWdcIiwgJDxIVE1MVGV4dEFyZWFFbGVtZW50PihcImNvbmZpZ1wiKS52YWx1ZSk7IHN5bmNTaWduYWxpbmdVaSgpOyB9O1xuICAkKFwiZGVmYXVsdHNcIikub25jbGljayA9IGFzeW5jICgpID0+IHtcbiAgICBjb25zdCBjID0gY29yZSA/PyAoYXdhaXQgbG9hZENvcmUoKSk7XG4gICAgJChcImRlZmF1bHRzdmlld1wiKS50ZXh0Q29udGVudCA9IEpTT04uc3RyaW5naWZ5KEpTT04ucGFyc2UoYy5kZWZhdWx0cygpKSwgbnVsbCwgMik7XG4gICAgJChcImRlZmF1bHRzdmlld1wiKS5oaWRkZW4gPSAhJChcImRlZmF1bHRzdmlld1wiKS5oaWRkZW47XG4gIH07XG4gIGNvbnN0IG9uQ2FsbENsaWNrID0gKCkgPT4gdm9pZCBjYWxsQnV0dG9uKCkuY2F0Y2goKGVycikgPT4geyB0b2FzdChlcnIubWVzc2FnZSk7IGxvZyhcImVycm9yXCIsIGVyci5tZXNzYWdlLCBcImVyclwiKTsgfSk7XG4gIGNvbnN0IG9uSGVyb0NhbGxDbGljayA9ICgpID0+IHsgaWYgKCFjYWxsSWQpIHZvaWQgc3RhcnQoKS5jYXRjaCgoZXJyKSA9PiB7IHRvYXN0KGVyci5tZXNzYWdlKTsgbG9nKFwiZXJyb3JcIiwgZXJyLm1lc3NhZ2UsIFwiZXJyXCIpOyB9KTsgfTtcbiAgY29uc3Qgb25SZXN1bWVDbGljayA9ICgpID0+IHZvaWQgc3RhcnQodHJ1ZSkuY2F0Y2goKGVycikgPT4geyB0b2FzdChlcnIubWVzc2FnZSk7IGxvZyhcImVycm9yXCIsIGVyci5tZXNzYWdlLCBcImVyclwiKTsgfSk7XG4gICQoXCJjYWxsXCIpLm9uY2xpY2sgPSBvbkNhbGxDbGljaztcbiAgJChcImhlcm8tY2FsbFwiKS5vbmNsaWNrID0gb25IZXJvQ2FsbENsaWNrO1xuICAkKFwiaGVyby13YWtlXCIpLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgaWYgKHdha2VBcm1lZCAmJiBhdWRpby5hdWRpb1N1c3BlbmRlZCkgeyB2b2lkIGF1ZGlvLnJlc3VtZUF1ZGlvKCkudGhlbigoKSA9PiBzeW5jV2FrZVVpKCkpOyByZXR1cm47IH1cbiAgICB2b2lkIGFybVdha2UoIXdha2VBcm1lZCk7XG4gIH07XG4gICQoXCJ3YWtlYnRuXCIpLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgaWYgKHdha2VBcm1lZCAmJiBhdWRpby5hdWRpb1N1c3BlbmRlZCkgeyB2b2lkIGF1ZGlvLnJlc3VtZUF1ZGlvKCkudGhlbigoKSA9PiBzeW5jV2FrZVVpKCkpOyByZXR1cm47IH1cbiAgICB2b2lkIGFybVdha2UoIXdha2VBcm1lZCk7XG4gIH07XG4gICQoXCJ3YWtlLW5vd1wiKS5vbmNsaWNrID0gKCkgPT4ge1xuICAgIGlmIChjYWxsSWQpIHtcbiAgICAgIGZsdXNoRGVmZXJyZWRNaWMoKTtcbiAgICAgIHdha2VDbGllbnQucmVzZXQoKTtcbiAgICAgIHB1c2goeyB0eXBlOiBcInJlc3VtZVwiIH0pO1xuICAgIH1cbiAgfTtcbiAgJChcInJlc3VtZVwiKS5vbmNsaWNrID0gb25SZXN1bWVDbGljaztcbiAgJChcImhlcm8tcmVzdW1lXCIpLm9uY2xpY2sgPSBvblJlc3VtZUNsaWNrO1xuICBzeW5jV2FrZVVpKCk7XG4gIGlmIChsb2NhbFN0b3JhZ2UuZ2V0SXRlbShcInZvaWNlLndha2UtZW5hYmxlZFwiKSA9PT0gXCIxXCIgJiYgd2FrZUxpc3QubGVuZ3RoID4gMCkge1xuICAgIC8vIFJlLWFybSBhdXRvbWF0aWNhbGx5IG9uIHJlbG9hZCBvbmx5IHdoZW4gbWljcm9waG9uZSBwZXJtaXNzaW9uIGlzIGFscmVhZHkgZ3JhbnRlZC5cbiAgICB2b2lkIG5hdmlnYXRvci5wZXJtaXNzaW9ucz8ucXVlcnkoeyBuYW1lOiBcIm1pY3JvcGhvbmVcIiBhcyBQZXJtaXNzaW9uTmFtZSB9KVxuICAgICAgLnRoZW4oKHApID0+IHsgaWYgKHAuc3RhdGUgPT09IFwiZ3JhbnRlZFwiKSB2b2lkIGFybVdha2UodHJ1ZSwgZmFsc2UpOyB9KVxuICAgICAgLmNhdGNoKCgpID0+IHt9KTtcbiAgfVxuICBpZiAoc2F2ZWRIaXN0b3J5KCkubGVuZ3RoID4gMCkge1xuICAgIHN5bmNSZXN1bWVCdXR0b25zKHRydWUpO1xuICAgICQoXCJyZXN1bWVcIikudGl0bGUgPSBcIkNhbGwgYWdhaW4sIGNhcnJ5aW5nIG9uIGZyb20gdGhlIGxhc3QgY29udmVyc2F0aW9uXCI7XG4gIH1cbiAgJChcIm1pY1wiKS5vbmNsaWNrID0gKCkgPT4gc2V0TXV0ZWQoIW11dGVkKTtcbiAgJChcImh1c2hcIikub25jbGljayA9ICgpID0+IHsgcHVzaCh7IHR5cGU6IFwiaW50ZXJydXB0XCIgfSk7IGF1ZGlvLmZsdXNoKCk7IH07XG4gICQoXCJjYW5jZWxhbGxcIikub25jbGljayA9ICgpID0+IHB1c2goeyB0eXBlOiBcImNhbmNlbEFsbFwiIH0pO1xuICAkKFwiZG9uZWJveFwiKS5hZGRFdmVudExpc3RlbmVyKFwidG9nZ2xlXCIsICgpID0+IHsgaWYgKCQ8SFRNTERldGFpbHNFbGVtZW50PihcImRvbmVib3hcIikub3BlbikgJChcImRvbmVib3hcIikuc2Nyb2xsSW50b1ZpZXcoeyBibG9jazogXCJuZWFyZXN0XCIgfSk7IH0pO1xuICAkKFwic2F5XCIpLm9uc3VibWl0ID0gKGUpID0+IHZvaWQgc3VibWl0VGV4dChlKTtcbiAgJChcInRleHRcIikuYWRkRXZlbnRMaXN0ZW5lcihcImlucHV0XCIsIHN5bmNDb21wb3Nlcik7XG4gIGNvbnN0IHRyYW5zY3JpcHRQYW5lID0gJChcInRyYW5zY3JpcHRcIik7XG4gIHRyYW5zY3JpcHRQYW5lLmFkZEV2ZW50TGlzdGVuZXIoXCJzY3JvbGxcIiwgKCkgPT4gdHJhbnNjcmlwdFNjcm9sbC5vblNjcm9sbCgpLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gIHRyYW5zY3JpcHRQYW5lLmFkZEV2ZW50TGlzdGVuZXIoXCJzY3JvbGxlbmRcIiwgKCkgPT4gdHJhbnNjcmlwdFNjcm9sbC5vblNjcm9sbEVuZCgpLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gIHRyYW5zY3JpcHRQYW5lLmFkZEV2ZW50TGlzdGVuZXIoXCJ3aGVlbFwiLCAoZSkgPT4geyBpZiAoZS5kZWx0YVkgPCAwKSB0cmFuc2NyaXB0U2Nyb2xsLmNhbmNlbEp1bXAoKTsgfSwgeyBwYXNzaXZlOiB0cnVlIH0pO1xuICB0cmFuc2NyaXB0UGFuZS5hZGRFdmVudExpc3RlbmVyKFwidG91Y2hzdGFydFwiLCAoKSA9PiB0cmFuc2NyaXB0U2Nyb2xsLmNhbmNlbEp1bXAoKSwgeyBwYXNzaXZlOiB0cnVlIH0pO1xuICBpZiAodHlwZW9mIFJlc2l6ZU9ic2VydmVyICE9PSBcInVuZGVmaW5lZFwiKSB7XG4gICAgbmV3IFJlc2l6ZU9ic2VydmVyKCgpID0+IHRyYW5zY3JpcHRTY3JvbGwub25SZXNpemUoKSkub2JzZXJ2ZSh0cmFuc2NyaXB0UGFuZSk7XG4gICAgbmV3IFJlc2l6ZU9ic2VydmVyKCgpID0+IHVwZGF0ZUFsbFJlc3VsdENsYW1waW5nKCkpLm9ic2VydmUoJChcInJlc3VsdHNcIikpO1xuICB9XG4gICQoXCJqdW1wYm90dG9tXCIpLm9uY2xpY2sgPSAoKSA9PiB0cmFuc2NyaXB0U2Nyb2xsLmp1bXBUb0JvdHRvbSgpO1xuICBzeW5jQ29tcG9zZXIoKTtcbiAgc3luY1NpZGVMYXlvdXQoKTtcbiAgdGFicygpO1xuICBrZXlzKCk7XG4gIGNvbnN0IGV2ZW50cyA9IG5ldyBFdmVudFNvdXJjZShcIi9ldmVudHNcIik7XG4gIGV2ZW50cy5hZGRFdmVudExpc3RlbmVyKFwiY29yZVwiLCAoZSkgPT4ge1xuICAgIGNvbnN0IHsgdmVyc2lvbiB9ID0gSlNPTi5wYXJzZSgoZSBhcyBNZXNzYWdlRXZlbnQpLmRhdGEpO1xuICAgICQoXCJ2ZXJzaW9uXCIpLnRleHRDb250ZW50ID0gdmVyc2lvbiArIChjYWxsSWQgJiYgY29yZSAmJiBjb3JlLnZlcnNpb24gIT09IHZlcnNpb24gPyBgIChuZXh0IGNhbGw7IHRoaXMgb25lIHJ1bnMgJHtjb3JlLnZlcnNpb259KWAgOiBcIlwiKTtcbiAgICAkKFwiYnVpbGRcIikudGV4dENvbnRlbnQgPSBgY29yZSAke3ZlcnNpb259YDtcbiAgfSk7XG4gIGV2ZW50cy5hZGRFdmVudExpc3RlbmVyKFwiYXBwXCIsICgpID0+IHsgaWYgKCFjYWxsSWQpIGxvY2F0aW9uLnJlbG9hZCgpOyBlbHNlIHRvYXN0KFwiVGhlIHBhZ2UgY2hhbmdlZDogcmVsb2FkIGFmdGVyIHRoaXMgY2FsbFwiKTsgfSk7XG4gIGV2ZW50cy5hZGRFdmVudExpc3RlbmVyKFwiZXJyb3JcIiwgKGUpID0+IHtcbiAgICBjb25zdCBkYXRhID0gKGUgYXMgTWVzc2FnZUV2ZW50KS5kYXRhO1xuICAgIGlmIChkYXRhKSB0b2FzdChgQnVpbGQgZmFpbGVkOiAke0pTT04ucGFyc2UoZGF0YSkubWVzc2FnZX1gKTtcbiAgfSk7XG4gIG5ldyBSZXBsYXkoJChcInJlcGxheVwiKSwgbG9hZENvcmUpO1xuICB2b2lkIHBpbmcoKTtcbiAgdm9pZCBzaG93RWFybGllcigpO1xuICB3aW5kb3cuc2V0SW50ZXJ2YWwoKCkgPT4gdm9pZCBzaG93RWFybGllcigpLCAzMF8wMDApO1xufVxuXG52b2lkIG1haW4oKTtcbiJdLAogICJtYXBwaW5ncyI6ICI7QUFTQSxJQUFNLFNBQVMsb0JBQUksSUFBSTtBQUFBLEVBQ3JCO0FBQUEsRUFBTztBQUFBLEVBQU07QUFBQSxFQUFRO0FBQUEsRUFBVTtBQUFBLEVBQU87QUFBQSxFQUFRO0FBQUEsRUFBTTtBQUFBLEVBQU07QUFBQSxFQUFNO0FBQUEsRUFBTTtBQUFBLEVBQVc7QUFBQSxFQUFTO0FBQUEsRUFBUTtBQUFBLEVBQU87QUFBQSxFQUFVO0FBQUEsRUFBUztBQUFBLEVBQzVIO0FBQ0YsQ0FBQztBQUdNLFNBQVMsTUFBTSxNQUF3QjtBQUM1QyxTQUFPLEtBQUssWUFBWSxFQUFFLFFBQVEsVUFBVSxFQUFFLEVBQUUsUUFBUSxxQkFBcUIsR0FBRyxFQUFFLEtBQUssRUFBRSxNQUFNLEdBQUcsRUFBRSxPQUFPLENBQUMsTUFBTSxFQUFFLFNBQVMsQ0FBQztBQUNoSTtBQUdPLFNBQVMsVUFBVSxXQUFtQixVQUF5QixRQUFrQixDQUFDLEdBQXdCO0FBQy9HLFFBQU0sVUFBVSxvQkFBSSxJQUFJLENBQUMsR0FBRyxRQUFRLEdBQUcsTUFBTSxRQUFRLEtBQUssQ0FBQyxDQUFDO0FBQzVELFFBQU0sT0FBTyxNQUFNLFNBQVM7QUFDNUIsTUFBSSxPQUFPO0FBQ1gsTUFBSSxLQUFLLEtBQUs7QUFDZCxTQUFPLE9BQU8sTUFBTSxRQUFRLElBQUksS0FBSyxJQUFJLENBQUMsRUFBRztBQUM3QyxTQUFPLEtBQUssUUFBUSxRQUFRLElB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LEVBQUUsUUFBUSxFQUFFLFNBQVMsQ0FBQztBQUFBLEVBQzFFO0FBQ0EsSUFBRSxZQUFZLEVBQUUsVUFBVSxNQUFNLGlCQUFpQixhQUFhO0FBQzlELGVBQWE7QUFDYixpQkFBZTtBQUNmLE9BQUs7QUFDTCxPQUFLO0FBQ0wsUUFBTSxTQUFTLElBQUksWUFBWSxTQUFTO0FBQ3hDLFNBQU8saUJBQWlCLFFBQVEsQ0FBQyxNQUFNO0FBQ3JDLFVBQU0sRUFBRSxRQUFRLElBQUksS0FBSyxNQUFPLEVBQW1CLElBQUk7QUFDdkQsTUFBRSxTQUFTLEVBQUUsY0FBYyxXQUFXLFVBQVUsUUFBUSxLQUFLLFlBQVksVUFBVSw4QkFBOEIsS0FBSyxPQUFPLE1BQU07QUFDbkksTUFBRSxPQUFPLEVBQUUsY0FBYyxRQUFRLE9BQU87QUFBQSxFQUMxQyxDQUFDO0FBQ0QsU0FBTyxpQkFBaUIsT0FBTyxNQUFNO0FBQUUsUUFBSSxDQUFDLE9BQVEsVUFBUyxPQUFPO0FBQUEsUUFBUSxPQUFNLDBDQUEwQztBQUFBLEVBQUcsQ0FBQztBQUNoSSxTQUFPLGlCQUFpQixTQUFTLENBQUMsTUFBTTtBQUN0QyxVQUFNLE9BQVEsRUFBbUI7QUFDakMsUUFBSSxLQUFNLE9BQU0saUJBQWlCLEtBQUssTUFBTSxJQUFJLEVBQUUsT0FBTyxFQUFFO0FBQUEsRUFDN0QsQ0FBQztBQUNELE1BQUksT0FBTyxFQUFFLFFBQVEsR0FBRyxRQUFRO0FBQ2hDLE9BQUssS0FBSztBQUNWLE9BQUssWUFBWTtBQUNqQixTQUFPLFlBQVksTUFBTSxLQUFLLFlBQVksR0FBRyxHQUFNO0FBQ3JEO0FBRUEsS0FBSyxLQUFLOyIsCiAgIm5hbWVzIjogWyJjb3JlIiwgImNvcmUiLCAibm93IiwgImFjdGl2ZVNlc3Npb24iLCAiY291bnRzIiwgImJ5dGVzVG9CYXNlNjQiLCAibGl2ZSIsICJsaW5lIiwgInJ1biIsICJtb2RlIl0KfQo=
