import type { ServerWebSocket } from "bun";
import { FRAME, silero, toDecibels, type Detector } from "./silero.ts";
import type { SpeechServer } from "./speech.ts";

export const SAMPLE_RATE = 16_000;
const FRAME_MS = FRAME / SAMPLE_RATE * 1000;
const frames = (ms: number) => Math.ceil(ms / FRAME_MS);
// Silero's recommended thresholds: speech starts at 0.5 and lasts until the probability falls below 0.35.
const SPEECH_START = 0.5;
const SPEECH_END = 0.35;
// An utterance ends after this much silence; it is cut at its quietest moment when it grows too long for a quick re-transcription.
const PAUSE = frames(600);
// Short enough to keep a lone "no": 200 ms dropped twice as many such words and little more noise.
const MIN_SPEECH = frames(160);
const PREROLL = frames(300);
const MAX_LENGTH = frames(20_000);
const CUT_SEARCH = frames(3_000);
// Provisional text is requested again once this much new audio has arrived, with at most one request in flight.
const PARTIAL_STEP = SAMPLE_RATE * 0.3;

// Whisper can loop on repeated words, and FLM then decodes the same audio again and again for 10 to 30 s. Normal requests took
// up to 2.3 s for 20 s of audio, so past this limit the speech server is restarted, which takes under a second with Whisper.
const STUCK_MS = 4_000;

export type Microphone = { name: string; label: string };
export type DictationEvent =
  | { type: "status"; status: "loading" | "listening" | "finishing" }
  // One for each 32 ms of audio. `speech` covers a whole utterance with its short pauses, `probability` only this moment;
  // `bands` are loudness in dB from low to high frequencies.
  | { type: "level"; db: number; speech: boolean; probability: number; bands: number[] }
  | { type: "partial"; text: string; ms: number }
  // `ms` is the FLM request alone; `lagMs` runs from the last voiced audio to this message, pause detection included.
  | { type: "final"; text: string; ms: number; lagMs: number }
  | { type: "notice"; message: string }
  | { type: "error"; message: string }
  | { type: "done" };

type Frame = { samples: Int16Array; db: number; voiced: boolean };
type Level = Extract<DictationEvent, { type: "level" }>;
// `sinceSpeechMs` runs from its last speech to the newest audio, so the time since the speaker said it is known.
export type Utterance = { audio: Int16Array; sinceSpeechMs: number };

function loudness(samples: Int16Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return toDecibels(sum / samples.length / 32768 ** 2);
}

function join(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

// Splits 16 kHz mono audio into utterances at pauses. The detector alone decides what is speech, so noise of any loudness is not.
export class Utterances {
  private rest = new Int16Array(0);
  private frames: Frame[] = [];
  private voiced = false;
  private speaking = false;
  private silence = 0;
  // The utterance in progress is the rest of one that was cut, so even a short last word belongs to it.
  private continued = false;

  constructor(private readonly detect: Detector) {}

  push(samples: Int16Array): { ended: Utterance[]; levels: Level[] } {
    const audio = join([this.rest, samples]);
    const ended: Utterance[] = [];
    const levels: Level[] = [];
    let offset = 0;
    for (; offset + FRAME <= audio.length; offset += FRAME) {
      const frame = audio.slice(offset, offset + FRAME);
      const db = loudness(frame);
      const { speech, bands } = this.detect(frame);
      if (Number.isNaN(speech)) throw new Error("Speech detection failed.");
      this.voiced = speech >= (this.voiced ? SPEECH_END : SPEECH_START);
      this.frames.push({ samples: frame, db, voiced: this.voiced });
      const utterance = this.advance();
      if (utterance) ended.push(utterance);
      levels.push({ type: "level", db: Math.round(db), speech: this.speaking, probability: Math.round(speech * 100) / 100, bands: bands.map(Math.round) });
    }
    this.rest = audio.slice(offset);
    return { ended, levels };
  }

  // Takes in the newest frame and returns the utterance it ends, if any.
  private advance(): Utterance | null {
    if (!this.speaking) {
      if (this.voiced) { this.speaking = true; this.silence = 0; this.continued = false; }
      else if (this.frames.length > PREROLL) this.frames.shift();
      return null;
    }
    this.silence = this.voiced ? 0 : this.silence + 1;
    if (this.silence >= PAUSE) {
      const preroll = this.frames.slice(-PREROLL);
      const utterance = this.end(this.frames.length);
      this.speaking = false;
      this.frames = preroll;
      return utterance;
    }
    if (this.frames.length < MAX_LENGTH) return null;
    let cut = this.frames.length - CUT_SEARCH;
    for (let i = cut; i < this.frames.length; i++) if (this.frames[i]!.db < this.frames[cut]!.db) cut = i;
    const utterance = this.end(cut);
    this.continued = true;
    return utterance;
  }

  // Removes the first `count` frames and returns their audio, unless they hold too little speech to transcribe.
  private end(count: number): Utterance | null {
    const taken = this.frames.splice(0, count);
    if (taken.filter(frame => frame.voiced).length < (this.continued ? 1 : MIN_SPEECH)) return null;
    const lastVoiced = taken.findLastIndex(frame => frame.voiced);
    return { audio: join(taken.map(frame => frame.samples)), sinceSpeechMs: (taken.length - 1 - lastVoiced + this.frames.length) * FRAME_MS };
  }

  // The utterance in progress, once it holds enough speech to transcribe.
  current(): Int16Array | null {
    return this.speaking && this.frames.filter(frame => frame.voiced).length >= MIN_SPEECH ? join(this.frames.map(frame => frame.samples)) : null;
  }

  // Ends the utterance in progress, for when capture stops.
  flush(): Utterance | null {
    if (!this.speaking) return null;
    this.speaking = false;
    const utterance = this.end(this.frames.length);
    return utterance && { ...utterance, audio: join([utterance.audio, this.rest]) };
  }
}

export function wav(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + samples.byteLength);
  const view = new DataView(out.buffer);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + samples.byteLength, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true); view.setUint32(28, SAMPLE_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, samples.byteLength, true);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);
  return out;
}

// Raw 16 kHz mono PCM on stdout, so audio never touches the disk. A chosen microphone never falls back to another one.
// Without stdbuf, pw-record holds audio back until it has 128 ms of it, whatever latency it is asked for.
export function pwRecord(microphone: string | null): string[] {
  const properties = { "application.name": "FLM dashboard", "node.description": "FLM dictation",
    ...(microphone ? { "node.dont-fallback": true, "node.dont-reconnect": true } : {}) };
  return ["stdbuf", "-o0", "pw-record", "--raw", "--latency", `${FRAME_MS}ms`, "--rate", String(SAMPLE_RATE), "--channels", "1", "--format", "s16",
    "--properties", JSON.stringify(properties), ...(microphone ? ["--target", microphone] : []), "-"];
}

export function parseMicrophones(dump: unknown): { microphones: Microphone[]; defaultName: string | null } {
  const microphones: Microphone[] = [];
  let defaultName: string | null = null;
  for (const item of Array.isArray(dump) ? dump : []) {
    const props: Record<string, unknown> = item?.info?.props ?? {};
    if ((props["media.class"] === "Audio/Source" || props["media.class"] === "Audio/Source/Virtual") && typeof props["node.name"] === "string") {
      const label = [props["node.description"], props["node.nick"], props["node.name"]].find(value => typeof value === "string" && value);
      microphones.push({ name: props["node.name"], label: String(label) });
    }
    if (item?.type === "PipeWire:Interface:Metadata" && item?.props?.["metadata.name"] === "default" && Array.isArray(item.metadata)) {
      const entry = item.metadata.find((value: { key?: unknown }) => value?.key === "default.audio.source");
      if (typeof entry?.value?.name === "string") defaultName = entry.value.name;
    }
  }
  return { microphones, defaultName };
}

export async function listMicrophones() {
  const child = Bun.spawn(["pw-dump"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("Cannot list microphones: pw-dump failed. Is PipeWire running?");
  return parseMicrophones(JSON.parse(output));
}

export type DictationSocket = ServerWebSocket<{ model: string; microphone: string; language: string; session?: Session }>;

// One microphone capture tied to one WebSocket. The microphone runs from Start until Stop, a capture failure,
// or the socket closing, whichever comes first.
class Session {
  private capture: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  // Exists once the microphone has been on.
  private utterances: Utterances | null = null;
  // Finished utterances waiting for their final text, with the time their last speech was heard.
  private readonly finals: { audio: Int16Array; spokenAt: number }[] = [];
  // Audio length of the last provisional request; infinite while one is running or after one got stuck, until the next utterance.
  private partialLength = 0;
  private restarting = false;
  private pumping: Promise<void> | null = null;
  private stopping = false;
  private readonly stopped = Promise.withResolvers<void>();
  private failed = false;
  closed = false;
  readonly finished: Promise<void>;

  constructor(private readonly socket: DictationSocket, private readonly speech: SpeechServer, private readonly command: string[],
    private readonly microphones: () => Promise<{ microphones: Microphone[] }>, private readonly detector: () => Promise<Detector>,
    private readonly stuckMs: number, onExit: () => void) {
    this.finished = this.run().finally(onExit);
  }

  private send(event: DictationEvent) {
    if (!this.closed) this.socket.send(JSON.stringify(event));
  }

  private async run() {
    try {
      this.send({ type: "status", status: "loading" });
      const { model, microphone } = this.socket.data;
      if (microphone && !(await this.microphones()).microphones.some(item => item.name === microphone)) {
        throw new Error("That microphone is no longer available. Refresh the list.");
      }
      const detect = await this.detector().catch((cause: Error) => { throw new Error(`Cannot load the speech detector: ${cause.message}`); });
      // Stop does not wait for a load in progress; the model stays loaded for the next Start.
      await Promise.race([this.speech.ensure(model), this.stopped.promise]);
      if (!this.stopping && !this.closed) {
        this.utterances = new Utterances(detect);
        await this.record(this.utterances);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.stop();
      // Nothing may say the microphone is off while it is still closing.
      await this.capture?.exited;
    }
    if (this.utterances && !this.closed) {
      // The microphone is off; finish transcribing what was said before closing.
      this.send({ type: "status", status: "finishing" });
      const rest = this.utterances.flush();
      this.queue(rest ? [rest] : []);
      do await this.pump(); while (this.finals.length);
    }
    // The speech server's exit watcher keeps this session reachable; let go of the detector and the audio.
    this.utterances = null;
    this.send({ type: "done" });
    if (!this.closed) this.socket.close(1000);
  }

  // Runs the microphone until Stop, a failure or the socket closing ends it.
  private async record(utterances: Utterances) {
    const capture = Bun.spawn(this.command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    this.capture = capture;
    this.send({ type: "status", status: "listening" });
    this.watchServer();
    const errors = new Response(capture.stderr).text();
    let odd: number | null = null;
    for await (const chunk of capture.stdout) {
      if (this.closed) break;
      // Samples can straddle chunks; copy into an aligned buffer of whole samples.
      const bytes: Uint8Array = odd === null ? chunk : new Uint8Array([odd, ...chunk]);
      odd = bytes.length % 2 ? bytes[bytes.length - 1]! : null;
      const samples = new Int16Array(bytes.slice(0, bytes.length - (bytes.length % 2)).buffer);
      const { ended, levels } = utterances.push(samples);
      for (const level of levels) this.send(level);
      this.queue(ended);
      void this.pump();
    }
    const code = await capture.exited;
    if (!this.stopping && !this.closed) {
      const detail = (await errors).trim().split("\n").slice(-3).join("\n");
      throw new Error(`The microphone stopped unexpectedly (pw-record exit ${capture.signalCode ?? code}).${detail ? `\n${detail}` : ""}`);
    }
  }

  // Without a speech server the microphone has no purpose, even while nobody speaks.
  private watchServer() {
    void this.speech.exited.then(() => {
      if (!this.stopping && !this.restarting) this.fail(new Error("The speech server stopped unexpectedly. Its log has the details."));
    });
  }

  // Transcribes within a time limit. A stuck request returns null once the speech server runs again.
  private async request(audio: Int16Array): Promise<string | null> {
    try {
      return await this.speech.transcribe(wav(audio), this.socket.data.language, this.stuckMs);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
    }
    if (this.closed) return null;
    this.send({ type: "notice", message: "The model got stuck and was restarted. No finished speech is lost." });
    this.restarting = true;
    try { await this.speech.restart(); } finally { this.restarting = false; }
    this.watchServer();
    if (!this.stopping) this.send({ type: "status", status: "listening" });
    return null;
  }

  // Reports the first failure only; one cause can surface in several places.
  private fail(error: unknown) {
    if (!this.failed) this.send({ type: "error", message: error instanceof Error ? error.message : String(error) });
    this.failed = true;
    this.stop();
  }

  private queue(ended: Utterance[]) {
    const now = performance.now();
    for (const { audio, sinceSpeechMs } of ended) this.finals.push({ audio, spokenAt: now - sinceSpeechMs });
    if (ended.length) this.partialLength = 0;
  }

  // Starts transcribing unless a request is already in flight.
  private pump(): Promise<void> {
    this.pumping ??= this.transcribe().finally(() => { this.pumping = null; });
    return this.pumping;
  }

  // Transcribes pending utterances first, then the utterance in progress.
  private async transcribe() {
    try {
      while (!this.closed) {
        const final = this.finals.shift();
        if (final) {
          const started = performance.now();
          // A language hint makes Whisper's loops more likely, so a stuck utterance is retried without it. The last try has no
          // limit: late text is better than lost text.
          const text = (this.socket.data.language ? await this.request(final.audio) : null)
            ?? (this.closed ? "" : await this.speech.transcribe(wav(final.audio), ""));
          const now = performance.now();
          this.send({ type: "final", text, ms: Math.round(now - started), lagMs: Math.round(now - final.spokenAt) });
          continue;
        }
        const audio = this.stopping ? null : this.utterances?.current();
        if (!audio || audio.length - this.partialLength < PARTIAL_STEP) break;
        this.partialLength = Infinity;
        const started = performance.now();
        const text = await this.request(audio);
        if (text === null) continue;
        // Unchanged unless the utterance ended meanwhile.
        if (this.partialLength === Infinity) this.partialLength = audio.length;
        this.send({ type: "partial", text, ms: Math.round(performance.now() - started) });
      }
    } catch (error) {
      this.finals.length = 0;
      this.fail(error);
    }
  }

  private kill() {
    const capture = this.capture;
    if (!capture || capture.exitCode !== null || capture.signalCode !== null) return;
    capture.kill("SIGTERM");
    const force = setTimeout(() => { if (capture.exitCode === null && capture.signalCode === null) capture.kill("SIGKILL"); }, 1_000);
    void capture.exited.finally(() => clearTimeout(force));
  }

  // Stop: the microphone turns off at once and the rest is still transcribed.
  stop() {
    this.stopping = true;
    this.stopped.resolve();
    this.kill();
  }

  // The socket is gone: turn off the microphone and drop pending work.
  close() {
    this.closed = true;
    this.finals.length = 0;
    this.stop();
  }
}

// Live dictation for one page at a time: the browser holds a WebSocket, and the dashboard records the microphone itself,
// so the browser and the desktop window behave the same.
export class Dictation {
  // Includes closed sessions whose capture or model load has not ended yet.
  private readonly sessions = new Set<Session>();

  constructor(readonly speech: SpeechServer, private readonly capture: (microphone: string | null) => string[] = pwRecord,
    readonly microphones: () => Promise<{ microphones: Microphone[]; defaultName: string | null }> = listMicrophones,
    private readonly detector: () => Promise<Detector> = silero, private readonly stuckMs = STUCK_MS) {}

  /** Whether a connected page is dictating. */
  get active(): boolean { return [...this.sessions].some(session => !session.closed); }

  open(socket: DictationSocket) {
    if (this.active) {
      socket.send(JSON.stringify({ type: "error", message: "Dictation is already running in another tab or window. Stop it there first." } satisfies DictationEvent));
      socket.close(1000);
      return;
    }
    const session = new Session(socket, this.speech, this.capture(socket.data.microphone || null), this.microphones, this.detector,
      this.stuckMs, () => this.sessions.delete(session));
    this.sessions.add(session);
    socket.data.session = session;
  }

  message(socket: DictationSocket, message: string | Buffer) {
    if (message === "stop") socket.data.session?.stop();
  }

  close(socket: DictationSocket) {
    socket.data.session?.close();
  }

  // Turns off the microphone and waits for the capture to end.
  async shutdown() {
    const sessions = [...this.sessions];
    for (const session of sessions) session.close();
    await Promise.all(sessions.map(session => session.finished));
  }
}
