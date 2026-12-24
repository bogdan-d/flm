import { FlmProcess, type ProcessPhase } from "./flm-process.ts";
import { ControlError, portIsOccupied } from "./flm.ts";
import type { CliOptions, ModelCatalog } from "./model-catalog.ts";

export type SpeechState = {
  phase: ProcessPhase | "external";
  model: string | null;
  pid: number | null;
  command: string[];
  logs: string;
  apiUrl: string;
  dictating: boolean;
};

// A second FLM server that only transcribes, so trying a speech model never reloads the chat model or touches Pi.
// Every FLM speech model is served with `-a` and answers POST /v1/audio/transcriptions, whatever model a request names.
export class SpeechServer {
  private readonly process: FlmProcess;
  private model: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;

  constructor(private readonly catalog: ModelCatalog, private readonly cli: CliOptions, readonly port = 52640) {
    // Transcripts stay out of the logs even when the dashboard's environment asks FLM to log request content.
    const { FLM_LOG_CONTENT, FLM_LOG_RAW_OUTPUT, ...env } = cli.env;
    this.process = new FlmProcess(port, { ...cli, env });
  }

  /** Settles when the running speech server exits. */
  get exited(): Promise<void> { return this.process.exited; }

  async models(): Promise<string[]> {
    return (await this.catalog.list()).filter(model => model.installed && model.kind === "speech").map(model => model.tag);
  }

  state(dictating: boolean): SpeechState {
    const flm = this.process;
    let phase: SpeechState["phase"] = flm.phase;
    if (flm.pid !== null) flm.ready();
    else if (portIsOccupied(this.port)) phase = "external";
    return { phase, model: flm.pid === null ? null : this.model, pid: flm.pid, command: flm.command, logs: flm.logs,
      apiUrl: `http://127.0.0.1:${this.port}/v1`, dictating };
  }

  // Starts and stops run one at a time.
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  // Serves this speech model, replacing another one, and resolves once FLM answers.
  ensure(model: string): Promise<void> {
    return this.serialize(async () => {
      if (this.closing) throw new ControlError("Dashboard is shutting down.", 503);
      if (this.process.pid === null || this.model !== model) {
        await this.process.stop();
        if (!(await this.models()).includes(model)) throw new ControlError("Choose a downloaded speech model. Refresh the list.", 400);
        if (portIsOccupied(this.port)) throw new ControlError(`Port ${this.port} is used by another program. The speech server needs it.`);
        const releaseClock = await this.cli.clock?.hold();
        // Shutdown may have begun meanwhile; nothing may start after it.
        if (this.closing) {
          await releaseClock?.();
          throw new ControlError("Dashboard is shutting down.", 503);
        }
        this.model = model;
        void this.process.spawn([...this.cli.executable, "serve", "-a", model, "--host", "127.0.0.1", "--port", String(this.port), "--cors", "0"], releaseClock);
      }
      while (!this.process.ready()) {
        if (this.process.pid === null) {
          const output = this.process.logs.trim().split("\n").slice(-3).join("\n");
          throw new ControlError(`The speech server exited while loading ${model}.\n${output}`, 500);
        }
        await Bun.sleep(100);
      }
    });
  }

  // Reloads the same model in a new process, the only way to end a transcription that is stuck: FLM works on after the client left.
  async restart(): Promise<void> {
    const model = this.model;
    // Held across the restart: raising the clock again can take longer than loading the model.
    const releaseClock = await this.cli.clock?.hold();
    try {
      await this.serialize(() => this.process.stop());
      if (model) await this.ensure(model);
    } finally { await releaseClock?.(); }
  }

  // Returns the text FLM recognizes in a WAV recording. An empty language leaves detection to the model.
  // Rejects with a TimeoutError after `limitMs`; the server is then still busy until it is restarted.
  async transcribe(wav: Uint8Array<ArrayBuffer>, language: string, limitMs?: number): Promise<string> {
    const form = new FormData();
    form.set("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
    form.set("model", this.model ?? "");
    form.set("response_format", "json");
    if (language) form.set("language", language);
    const response = await fetch(`http://127.0.0.1:${this.port}/v1/audio/transcriptions`, { method: "POST", body: form,
      signal: limitMs === undefined ? undefined : AbortSignal.timeout(limitMs) });
    const body: unknown = await response.json().catch(() => null);
    const field = (name: string) => typeof body === "object" && body !== null && name in body ? (body as Record<string, unknown>)[name] : undefined;
    const text = field("text");
    if (response.ok && typeof text === "string") return text.trim();
    const error = field("error");
    const detail = typeof error === "string" ? error : typeof error === "object" && error !== null && "message" in error ? String(error.message) : `HTTP ${response.status}`;
    throw new Error(`Transcription failed: ${detail}`);
  }

  // Stopping at once also ends a load in progress; the queued stop catches a start that was about to spawn.
  // It is queued first, so a start requested after this one is not stopped.
  async stop(): Promise<void> {
    const queued = this.serialize(() => this.process.stop());
    await this.process.stop();
    await queued;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.stop();
  }
}
