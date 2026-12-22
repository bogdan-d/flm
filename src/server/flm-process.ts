import { stripVTControlCharacters } from "node:util";
import type { CliOptions } from "./model-catalog.ts";

export type ProcessPhase = "stopped" | "starting" | "ready" | "stopping" | "failed";

// One FLM server process launched here: its output, readiness and termination. Never adopts or signals another process.
export class FlmProcess {
  phase: ProcessPhase = "stopped";
  command: string[] = [];
  logs = "";
  private child: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private probing: Bun.Subprocess | null = null;
  /** Settles when the current process has exited and its output has been read. */
  exited: Promise<void> = Promise.resolve();

  constructor(readonly port: number, private readonly cli: CliOptions) {}

  get pid(): number | null { return this.child?.pid ?? null; }

  log(text: string) {
    this.logs = stripVTControlCharacters(this.logs + text).replaceAll("\r", "\n").slice(-131072);
  }

  // Resolves once the process has exited and its output has been read.
  spawn(command: string[]): Promise<void> {
    this.command = command;
    this.logs = "";
    this.log(`$ ${command.join(" ")}\n`);
    const child = Bun.spawn(command, { env: this.cli.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    this.child = child;
    this.phase = "starting";
    const read = async (stream: ReadableStream<Uint8Array>) => {
      try {
        const decoder = new TextDecoder();
        for await (const chunk of stream) this.log(decoder.decode(chunk, { stream: true }));
        this.log(decoder.decode());
      } catch (error) { this.log(`\nLog read failed: ${error}\n`); }
    };
    this.exited = Promise.all([child.exited, read(child.stdout), read(child.stderr)]).then(([code]) => {
      this.phase = this.phase === "stopping" || code === 0 ? "stopped" : "failed";
      this.log(`\n[dashboard] FLM exited (${child.signalCode ?? code}).\n`);
      this.child = null;
    });
    return this.exited;
  }

  // FLM listens while it is still loading a model and answers /health (1.0.15+) once loaded. Never abort a probe: a reset connection
  // in its accept queue stops it accepting any more (ROCm/FastFlowLM#762). Child exit ends it.
  ready(): boolean {
    const child = this.child;
    if (child && this.phase === "starting" && this.probing !== child) {
      this.probing = child;
      fetch(`http://127.0.0.1:${this.port}/health`, { timeout: false })
        .then(async response => {
          await response.text();
          if (response.ok && this.child === child && this.phase === "starting") this.phase = "ready";
        })
        .catch(() => { /* A live process is starting until its API answers. */ })
        .finally(() => { if (this.probing === child) this.probing = null; });
    }
    return this.phase === "ready";
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.phase = "stopping";
    this.log("\n[dashboard] Stopping FLM…\n");
    const force = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, this.cli.stopTimeout);
    try {
      child.kill("SIGTERM");
      await this.exited;
    } finally { clearTimeout(force); }
  }
}
