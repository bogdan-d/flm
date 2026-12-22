import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboard } from "../src/server/dashboard.ts";
import { Dictation, SAMPLE_RATE, Utterances, type DictationEvent } from "../src/server/dictation.ts";
import { FlmServer, portIsOccupied } from "../src/server/flm.ts";
import { FRAME, silero, type Detector } from "../src/server/silero.ts";
import { SpeechServer } from "../src/server/speech.ts";

const dashboards: ReturnType<typeof startDashboard>[] = [];
const temp = mkdtempSync(join(tmpdir(), "flm-dictation-test-"));
afterEach(async () => { await Promise.all(dashboards.splice(0).map(dashboard => dashboard.close())); });
afterAll(() => rmSync(temp, { recursive: true, force: true }));

function freePort() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}

// Takes anything loud for speech, for tests of the timing alone.
const loud: Detector = frame => ({ speech: frame.some(sample => Math.abs(sample) > 1000) ? 1 : 0, bands: [] });

// Noise at the given peak amplitude: 300 reads as a quiet background.
function sound(seconds: number, amplitude: number) {
  return new Int16Array(Math.round(seconds * SAMPLE_RATE)).map(() => Math.round((Math.random() * 2 - 1) * amplitude));
}
// Loud noise with a short quiet gap every 320 ms, like the gaps between words.
function words(seconds: number) {
  return new Int16Array(Math.round(seconds * SAMPLE_RATE)).map((_, i) => Math.round((Math.random() * 2 - 1) * (i % 5120 < 4096 ? 8000 : 100)));
}
// "Ask what you can do for your country", 2.4 s of John F. Kennedy's inaugural address (public domain).
const sentence = new Int16Array((await Bun.file(`${import.meta.dir}/fixtures/speech.wav`).arrayBuffer()).slice(44));

test("the speech detector returns the official model's probabilities and starts fresh for each recording", async () => {
  const weights = Bun.file(`${import.meta.dir}/../assets/silero-vad/silero_vad_16k.safetensors`);
  expect(new Bun.CryptoHasher("sha256").update(await weights.arrayBuffer()).digest("hex")).toBe("64cf7fecff23d5f1c4053940a94290b21959efae78b32b6e535f69758591797d");
  // From silero_vad_16k_op15.onnx of Silero VAD v6.3 with ONNX Runtime 1.32.0.
  const official: number[] = await Bun.file(`${import.meta.dir}/fixtures/speech-silero.json`).json();
  expect(official.length).toBe(75);
  for (let recording = 0; recording < 2; recording++) {
    const detect = await silero();
    const differences = official.map((expected, i) => Math.abs(detect(sentence.subarray(i * FRAME, (i + 1) * FRAME)).speech - expected));
    expect(Math.max(...differences)).toBeLessThan(1e-5);
  }
});

test("loudness bands tell low sounds from high ones", async () => {
  const tone = (hz: number) => new Int16Array(FRAME).map((_, i) => 16384 * Math.sin(2 * Math.PI * hz * i / SAMPLE_RATE));
  const bands = async (hz: number) => (await silero())(tone(hz)).bands;
  // A sine at half scale is -9 dB; its band holds nearly all of it.
  for (const [band, hz] of [200, 450, 900, 1800, 3500, 6500].entries()) {
    const levels = await bands(hz);
    expect(levels.indexOf(Math.max(...levels))).toBe(band);
    expect(Math.abs(levels[band]! + 9)).toBeLessThan(1);
  }
});

test("hiss, clicks and digital silence are not speech at any loudness, but a sentence cut up by digital silence is", async () => {
  const clicks = sound(6, 20).map((sample, i) => i % 3200 < 160 ? Math.round((Math.random() * 2 - 1) * 20000 * Math.exp(-(i % 3200) / 30)) : sample);
  for (const noise of [sound(6, 320), sound(6, 10000), clicks]) {
    const utterances = new Utterances(await silero());
    // Room noise right after digital silence once counted as speech.
    expect([sound(0.5, 0), noise, sound(1, 0)].flatMap(part => utterances.push(part).ended)).toEqual([]);
    expect(utterances.flush()).toBeNull();
  }
  // Exact zeros for 100 ms in every 400 ms, like a microphone that mutes itself between words.
  const gated = sentence.map((sample, i) => i % 6400 < 1600 ? 0 : sample);
  const utterances = new Utterances(await silero());
  const ended = [sound(1, 0), gated, sound(1, 0)].flatMap(part => utterances.push(part).ended);
  expect(ended.length).toBe(1);
  expect(ended[0]!.audio.length / SAMPLE_RATE).toBeGreaterThan(2.4);
});

test("speech starts at a high probability and lasts until a clearly lower one", () => {
  const probabilities = [0.45, 0.5, ...Array(20).fill(0.36), ...Array(18).fill(0.34), 0.45, 0.34];
  const utterances = new Utterances(() => ({ speech: probabilities.shift() ?? 0, bands: [] }));
  const next = (count: number) => utterances.push(new Int16Array(count * FRAME)).levels.map(level => level.speech);
  expect(next(2)).toEqual([false, true]);
  expect(next(38)).toEqual(Array(38).fill(true));
  // A probability between the thresholds does not interrupt a pause.
  expect(next(1)).toEqual([false]);
});

test("an utterance ends at a pause, keeps the audio just before speech, and ignores very short sounds", () => {
  const utterances = new Utterances(loud);
  expect(utterances.push(sound(2.048, 300)).ended).toEqual([]);
  expect(utterances.push(words(0.128)).ended).toEqual([]);
  expect(utterances.push(sound(0.96, 300)).ended).toEqual([]);
  expect(utterances.push(words(1.6)).levels.at(-1)).toMatchObject({ speech: true });
  expect(utterances.current()?.length).toBe((10 + 50) * FRAME);
  const [utterance, ...rest] = utterances.push(sound(0.96, 300)).ended;
  expect(rest).toEqual([]);
  // 10 frames (320 ms) before speech, 48 of speech up to its last gap, and the pause of 19 (608 ms) that ended it.
  expect(utterance?.audio.length).toBe((10 + 48 + 19) * FRAME);
  expect(utterance?.sinceSpeechMs).toBe(608);
  expect(utterances.current()).toBeNull();
  expect(utterances.flush()).toBeNull();
});

test("speech without pauses is cut at its quietest moment near the length limit, and Stop ends the rest", () => {
  const utterances = new Utterances(loud);
  const ended = [words(18.56), sound(0.096, 0), words(5.12)].flatMap(part => utterances.push(part).ended);
  expect(ended.length).toBe(1);
  expect(Math.abs(ended[0]!.audio.length / SAMPLE_RATE - 18.56)).toBeLessThan(0.1);
  expect(utterances.flush()?.audio.length).toBeCloseTo((23.776 - ended[0]!.audio.length / SAMPLE_RATE) * SAMPLE_RATE, -2);
});

test("Stop keeps the audio up to the last sample", () => {
  const utterances = new Utterances(loud);
  utterances.push(new Int16Array(10 * FRAME + 100).fill(8000));
  expect(utterances.flush()?.audio.length).toBe(10 * FRAME + 100);
});

test("a short last word after a cut is kept", () => {
  const utterances = new Utterances(loud);
  const ended = [words(19.84), sound(0.096, 0), words(0.128), sound(1, 100)].flatMap(part => utterances.push(part).ended);
  expect(ended.length).toBe(2);
  expect(ended[1]!.sinceSpeechMs).toBe(608);
});

function dashboard(loadMs = 80, detector: () => Promise<Detector> = silero) {
  process.env.TEST_LOAD_MS = String(loadMs);
  const flm = new FlmServer({ port: freePort(), executable: [process.execPath, `${import.meta.dir}/fixtures/process.ts`], stopTimeout: 100 });
  delete process.env.TEST_LOAD_MS;
  const pids = join(temp, `capture-${crypto.randomUUID()}`);
  let pattern = "1";
  const speech = new SpeechServer(flm.catalog, flm.cli, freePort());
  const dictation = new Dictation(speech, () => [process.execPath, `${import.meta.dir}/fixtures/capture.ts`, pids, pattern],
    async () => ({ microphones: [{ name: "test-mic", label: "Test" }], defaultName: null }), detector, 300);
  const started = startDashboard(flm, 0, dictation);
  dashboards.push(started);
  const url = started.server.url;
  const open = (query = "model=whisper-v3:turbo") => {
    const events: DictationEvent[] = [];
    // Bun's client sends no Origin of its own; the project's DOM typings do not know its headers option.
    const socket = new WebSocket(`ws://${url.host}/api/dictation?${query}`, { headers: { Origin: url.origin } } as unknown as string[]);
    const closed = new Promise<void>(resolve => socket.addEventListener("close", () => resolve()));
    socket.addEventListener("message", event => events.push(JSON.parse(String(event.data))));
    const until = async (done: (event: DictationEvent) => boolean) => {
      for (let i = 0; i < 300; i++) { if (events.some(done)) return; await Bun.sleep(20); }
      throw new Error(`Timed out; received ${JSON.stringify(events.filter(event => event.type !== "level"))}`);
    };
    return { socket, events, closed, until };
  };
  const capturePid = async () => Number(await Bun.file(pids).text());
  return { started, flm, speech, url, open, capturePid, pids, setPattern: (value: string) => { pattern = value; } };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20);
  return !alive(pid);
}

test("no other website or host can start the microphone", async () => {
  const { url, pids } = dashboard();
  const handshake = (headers: Record<string, string>) => fetch(new URL("/api/dictation?model=whisper-v3:turbo", url), { headers: {
    Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } });
  expect((await handshake({ Origin: "https://example.com" })).status).toBe(403);
  expect((await handshake({})).status).toBe(403);
  expect((await handshake({ Origin: url.origin, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  expect((await handshake({ Origin: "http://evil.example", Host: "evil.example" })).status).toBe(403);
  expect((await fetch(new URL("/api/speech/stop", url), { method: "POST", headers: { Origin: "https://example.com" } })).status).toBe(403);
  expect(await Bun.file(pids).exists()).toBe(false);
});

test("live text arrives provisional then final, and Stop turns the microphone off before finishing the last words", async () => {
  const { open, capturePid, setPattern, speech } = dashboard();
  setPattern("0.5,speech,1,speech");
  const session = open();
  await session.until(event => event.type === "final");
  expect(session.events.find(event => event.type === "status")).toEqual({ type: "status", status: "loading" });
  expect(session.events).toContainEqual({ type: "status", status: "listening" });
  expect(session.events.some(event => event.type === "level" && event.speech)).toBe(true);
  expect(session.events.some(event => event.type === "partial")).toBe(true);
  // About 0.3 s before speech, 2.3 s of speech and the 0.6 s pause.
  expect(session.events.find(event => event.type === "final")).toMatchObject({ text: "3.2 s auto" });
  // The capture keeps sending speech, so Stop cuts the next utterance short once it has provisional text.
  await session.until(event => event.type === "partial" && session.events.indexOf(event) > session.events.findIndex(item => item.type === "final"));
  const pid = await capturePid();
  const recordingWhileFinishing: boolean[] = [];
  session.socket.addEventListener("message", ({ data }) => { if (String(data).includes('"finishing"')) recordingWhileFinishing.push(alive(pid)); });
  session.socket.send("stop");
  await session.closed;
  expect(recordingWhileFinishing).toEqual([false]);
  const types = session.events.map(event => event.type);
  const finishing = session.events.findIndex(event => event.type === "status" && event.status === "finishing");
  expect(types.slice(finishing)).toContain("final");
  expect(types.indexOf("done")).toBe(types.length - 1);
  expect(speech.state(false).pid).not.toBeNull();
});

test("a chosen language reaches FLM with provisional and final text", async () => {
  const { open, setPattern } = dashboard();
  setPattern("0.5,speech,1");
  const session = open("model=whisper-v3:turbo&language=ro");
  await session.until(event => event.type === "final");
  const texts = session.events.flatMap(event => event.type === "partial" || event.type === "final" ? [event.text] : []);
  expect(texts.length).toBeGreaterThan(1);
  expect(texts.every(text => text.endsWith(" ro"))).toBe(true);
});

test("a stuck model is restarted while the microphone keeps running, and the utterance is retried without the hint", async () => {
  const { open, capturePid, setPattern, speech } = dashboard();
  setPattern("0.5,speech,1");
  const session = open("model=whisper-v3:turbo&language=stuck");
  await session.until(event => event.type === "status" && event.status === "listening");
  const server = speech.state(true).pid;
  await session.until(event => event.type === "final");
  expect(session.events.find(event => event.type === "final")).toMatchObject({ text: "3.2 s auto" });
  const told = session.events.filter(event => event.type === "notice" || event.type === "status").map(event => event.type === "status" ? event.status : "restarted");
  expect(told).toEqual(["loading", "listening", "restarted", "listening", "restarted", "listening"]);
  expect(session.events.some(event => event.type === "error")).toBe(false);
  expect(speech.state(true).pid).not.toBe(server);
  expect(alive(await capturePid())).toBe(true);
  // The new server is watched like the first one.
  process.kill(speech.state(true).pid!, "SIGKILL");
  await session.closed;
  expect(session.events.filter(event => event.type === "error").length).toBe(1);
});

test("closing the page stops the microphone, one page dictates at a time, and shutdown stops the speech server", async () => {
  const { open, capturePid, pids, speech, started } = dashboard();
  const first = open();
  await first.until(event => event.type === "status" && event.status === "listening");
  const second = open();
  await second.closed;
  expect(second.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("already running") }));
  const pid = await capturePid();
  expect(alive(pid)).toBe(true);
  first.socket.close();
  expect(await gone(pid)).toBe(true);
  rmSync(pids);

  const third = open("model=whisper-v3:turbo&microphone=test-mic");
  await third.until(event => event.type === "status" && event.status === "listening");
  for (let i = 0; i < 100 && !await Bun.file(pids).exists(); i++) await Bun.sleep(20);
  const next = await capturePid();
  const server = speech.state(true).pid;
  await started.close();
  dashboards.splice(0);
  expect(await gone(next)).toBe(true);
  expect(server !== null && await gone(server)).toBe(true);
  expect(portIsOccupied(speech.port)).toBe(false);
});

test("Stop or a closed page during a model load ends the session at once, without recording", async () => {
  const { open, pids, url } = dashboard(1_000);
  const first = open();
  await first.until(event => event.type === "status");
  first.socket.send("stop");
  await first.closed;
  expect(first.events.at(-1)).toEqual({ type: "done" });
  const second = open();
  await second.until(event => event.type === "status");
  second.socket.close();
  await second.closed;
  await Bun.sleep(50);
  // The desktop app reads this to decide whether another page still dictates.
  expect(await (await fetch(new URL("/api/speech", url))).json()).toMatchObject({ dictating: false, phase: "starting" });
  expect(await Bun.file(pids).exists()).toBe(false);
  const third = open();
  await third.until(event => event.type === "status" && event.status === "listening");
});

test("a speech server crash turns the microphone off even while nobody speaks", async () => {
  const { open, capturePid, speech } = dashboard();
  const session = open();
  await session.until(event => event.type === "status" && event.status === "listening");
  await session.until(event => event.type === "level");
  const pid = await capturePid();
  process.kill(speech.state(true).pid!, "SIGKILL");
  await session.closed;
  expect(await gone(pid)).toBe(true);
  expect(session.events.filter(event => event.type === "error").length).toBe(1);
});

test("shutdown while a start is being prepared launches no speech server", async () => {
  const { open, flm, speech, started } = dashboard();
  const list = flm.catalog.list.bind(flm.catalog);
  const gate = Promise.withResolvers<void>();
  flm.catalog.list = async () => { await gate.promise; return list(); };
  await open().until(event => event.type === "status");
  await Bun.sleep(50);
  const closing = started.close();
  dashboards.splice(0);
  gate.resolve();
  await closing;
  expect(speech.state(false)).toMatchObject({ pid: null, command: [] });
});

test("an unknown model or microphone is refused before recording", async () => {
  const { open, pids } = dashboard();
  const model = open("model=not-a-speech-model");
  await model.closed;
  expect(model.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("speech model") }));
  const microphone = open("model=whisper-v3:turbo&microphone=gone");
  await microphone.closed;
  expect(microphone.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("microphone") }));
  expect(await Bun.file(pids).exists()).toBe(false);
});

test("a failure of the speech detector turns the microphone off, or keeps it off, with an error", async () => {
  const missing = dashboard(80, async () => { throw new Error("no such file"); });
  const first = missing.open();
  await first.closed;
  expect(first.events).toContainEqual({ type: "error", message: "Cannot load the speech detector: no such file" });
  expect(await Bun.file(missing.pids).exists()).toBe(false);

  let frames = 0;
  const broken = dashboard(80, async () => () => ({ speech: ++frames > 20 ? NaN : 0, bands: [] }));
  const second = broken.open();
  const recordingAtTheEnd: Promise<boolean>[] = [];
  second.socket.addEventListener("message", ({ data }) => { if (/"(finishing|done)"/.test(String(data))) recordingAtTheEnd.push(broken.capturePid().then(alive)); });
  await second.closed;
  expect(await Promise.all(recordingAtTheEnd)).toEqual([false, false]);
  expect(second.events.filter(event => event.type === "error")).toEqual([{ type: "error", message: "Speech detection failed." }]);
  expect(await gone(await broken.capturePid())).toBe(true);
});
