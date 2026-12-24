import { join } from "node:path";
import type { FabricClock } from "./fabric-clock.ts";
import { FlmProcess, type ProcessPhase } from "./flm-process.ts";
import { ModelCatalog, type CliOptions } from "./model-catalog.ts";
import { Downloads } from "./downloads.ts";
import type { PiProfile } from "./pi-profile.ts";

export const contextLengths = [4096, 8192, 16384, 32768, 65536, 131072, 262144];
export type StartOptions = { model: string; contextLength: number | null };
export type InstalledModel = { tag: string; contextLength: number; vision: boolean };
export type Phase = ProcessPhase | "external";
export type DashboardState = {
  phase: Phase;
  pid: number | null;
  preload: string | null;
  contextLength: number | null;
  command: string[];
  logs: string;
  apiUrl: string;
  modelPath: string;
};

export class ControlError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export function parseStartOptions(value: unknown): StartOptions {
  if (typeof value !== "object" || value === null || !("model" in value) ||
      typeof value.model !== "string" || !("contextLength" in value) ||
      !(value.contextLength === null || (typeof value.contextLength === "number" && contextLengths.includes(value.contextLength)))) {
    throw new ControlError("Choose a preload model and a supported context length.", 400);
  }
  return { model: value.model, contextLength: value.contextLength };
}

export function portIsOccupied(port: number): boolean {
  // Do not connect and immediately disconnect: FLM 1.0.9–1.0.10 can lose an I/O thread that way.
  try {
    const listener = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    listener.stop(true);
    return false;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE") return true;
    throw error;
  }
}

// Own only the child launched here. Never adopt or signal an existing FLM process.
export class FlmServer {
  readonly port: number;
  readonly modelPath: string;
  readonly catalog: ModelCatalog;
  readonly downloads: Downloads;
  /** Executable, environment and stop timeout shared by every FLM command the dashboard runs. */
  readonly cli: CliOptions;
  private readonly process: FlmProcess;
  private readonly pi: PiProfile | null;
  // Pi updates run one at a time, so an early exit cannot restore before its start's activation finished.
  private piTask: Promise<void> = Promise.resolve();
  private finished: Promise<void> = Promise.resolve();
  private busy = false;
  private closing = false;
  private preload: string | null = null;
  private contextLength: number | null = null;

  constructor(options: { port?: number; modelPath?: string; executable?: string[]; stopTimeout?: number; pi?: PiProfile; clock?: FabricClock } = {}) {
    this.port = options.port ?? 52625;
    this.modelPath = options.modelPath ?? process.env.FLM_MODEL_PATH ?? join(process.env.HOME ?? ".", "models/flm");
    this.pi = options.pi ?? null;
    // The DFlash guard's fixed cost model undervalues drafting here: with it off, qwen4-dflash2 decoded as fast or faster on
    // every prompt type measured on Strix Halo (2026-12-14), including images and thinking-off chat.
    const env = { FLM_DFLASH_GUARD: "0", ...process.env, FLM_MODEL_PATH: this.modelPath, FLM_DISABLE_UPDATE_CHECK: "1" };
    this.cli = { executable: options.executable ?? ["stdbuf", "-o0", "flm"], env, stopTimeout: options.stopTimeout ?? 10_000,
      clock: options.clock };
    this.process = new FlmProcess(this.port, this.cli);
    this.catalog = new ModelCatalog(this.cli);
    this.downloads = new Downloads(this.catalog, this.cli);
  }

  async models(): Promise<InstalledModel[]> {
    return (await this.catalog.list()).filter(model => model.installed && model.kind === "chat")
      .map(model => ({ tag: model.tag, contextLength: model.defaultContext, vision: model.capabilities.includes("vision") }));
  }

  async state(): Promise<DashboardState> {
    const flm = this.process;
    let phase: Phase = flm.phase;
    if (flm.pid !== null) flm.ready();
    else if (!this.busy && portIsOccupied(this.port)) phase = "external";
    return { phase, pid: flm.pid, preload: this.preload, contextLength: this.contextLength, command: flm.command,
      logs: flm.logs, apiUrl: `http://127.0.0.1:${this.port}/v1`, modelPath: this.modelPath };
  }

  async start(options: StartOptions): Promise<void> {
    if (this.closing || this.busy || this.process.pid !== null) throw new ControlError("FLM is already running or changing state. Stop it first.");
    this.busy = true;
    this.process.phase = "starting";
    try {
      if (portIsOccupied(this.port)) throw new ControlError(`Port ${this.port} is already in use. Stop that server in its own terminal first.`);
      const catalog = await this.catalog.list();
      if (options.model && !catalog.some(model => model.installed && model.kind === "chat" && model.tag === options.model)) {
        throw new ControlError("Preload must be a downloaded FLM language model. Refresh the model list.", 400);
      }
      const releaseClock = await this.cli.clock?.hold();
      this.preload = options.model || null;
      this.contextLength = options.contextLength;
      this.finished = this.process.spawn([...this.cli.executable, "serve", ...(options.model ? [options.model] : []),
        "--host", "127.0.0.1", "--port", String(this.port),
        "--img-pre-resize", "0", "--cors", "0",
        ...(options.contextLength === null ? [] : ["--ctx-len", String(options.contextLength)])], releaseClock)
        .then(() => this.updatePi(pi => pi.restore().then(() => "Pi: FLM model removed.")));
      void this.updatePi(pi => pi.activate(catalog, this.preload, `http://127.0.0.1:${this.port}/v1`, this.contextLength));
    } catch (error) {
      this.process.phase = "failed";
      this.process.log(`\n[dashboard] ${error instanceof Error ? error.message : String(error)}\n`);
      throw error;
    } finally { this.busy = false; }
  }

  // A Pi update failure is logged; it never blocks or fails the server.
  private updatePi(action: (pi: PiProfile) => Promise<string>): Promise<void> {
    const pi = this.pi;
    if (!pi) return this.piTask;
    this.piTask = this.piTask.then(() => action(pi)).then(
      text => this.process.log(`[dashboard] ${text}\n`),
      error => this.process.log(`[dashboard] Could not update Pi: ${error instanceof Error ? error.message : String(error)}\n`));
    return this.piTask;
  }

  async stop(): Promise<void> {
    if (this.busy) throw new ControlError("A start or stop is already in progress.");
    if (this.process.pid === null) return;
    this.busy = true;
    try {
      await this.process.stop();
      await this.finished;
    } finally { this.busy = false; }
  }

  async close(): Promise<void> {
    this.closing = true;
    while (this.busy) await Bun.sleep(25);
    await Promise.all([this.stop(), this.downloads.close()]);
  }
}
