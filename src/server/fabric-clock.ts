import { readdirSync, readFileSync, readlinkSync } from "node:fs";

type Action = "hold" | "release" | "status";
export type ClockControl = (action: Action) => Promise<{ ok: boolean; output: string }>;

// Root-owned script from Halogen, allowed through sudo without a password. Its `status` needs no root and exits 0 while the clock is held.
const HELPER = "/usr/local/sbin/halogen-fabric-clock";

const runHelper: ClockControl = async action => {
  const child = Bun.spawn([...(action === "status" ? [] : ["sudo", "-n"]), HELPER, action], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, output: (stderr.trim() || stdout.trim()) };
};

// Whether a process has the NPU open, or is a Halogen container that will open it once its models have loaded, or the launcher
// (strix-halo-inference's bin/run.sh) that holds the clock just before it starts such a container.
// Rootless containers are visible here too; other users' processes are not.
function npuInUse(): boolean {
  return readdirSync("/proc").some(pid => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      if (/(^|\0)(HALOGEN_)?NPU_MODELS=[^\0]/.test(readFileSync(`/proc/${pid}/environ`, "latin1"))) return true;
      return readdirSync(`/proc/${pid}/fd`).some(fd => {
        try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === "/dev/accel/accel0"; } catch { return false; }
      });
    } catch { return false; } // Exited meanwhile, or another user's.
  });
}

// GPU and NPU work at the same time can hang Strix Halo or corrupt NPU results while the GPU fabric clock changes speed
// (amd/xdna-driver#1605), so the clock stays at its top level while an FLM server of the dashboard runs.
// Other launchers on this machine hold and release the same clock without knowing of each other. A release by one of them is therefore
// undone while FLM runs, and the dashboard's own release waits until nothing uses the NPU.
export class FabricClock {
  private holders = 0;
  private timer: Timer | null = null;
  private checking = false;
  private failing = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly control: ClockControl = runHelper, private readonly inUse: () => boolean = npuInUse, private readonly interval = 2000) {}

  // Resolves once the clock is held, with the function that gives it back.
  async hold(): Promise<() => Promise<void>> {
    this.holders++;
    let held = true;
    const release = async () => {
      if (!held) return;
      held = false;
      this.holders--;
      await this.check();
    };
    try {
      await this.serialize(async () => {
        const { ok, output } = await this.control("hold");
        if (!ok) throw new Error(`Could not hold the GPU fabric clock, so FLM was not started (README, GPU and NPU together). ${output}`);
      });
    } catch (error) {
      await release();
      throw error;
    }
    this.timer ??= setInterval(() => {
      if (this.checking) return;
      this.checking = true;
      void this.check().finally(() => { this.checking = false; });
    }, this.interval);
    // A clock left held for another NPU user does not keep the dashboard running.
    this.timer.unref();
    return release;
  }

  // Helper calls run one at a time.
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  // Holds the clock again if someone released it under a running server, or releases it once the NPU is free. Never rejects.
  private check(): Promise<void> {
    return this.serialize(async () => {
      if (this.holders > 0) {
        if ((await this.control("status")).ok) return;
        const { ok, output } = await this.control("hold");
        this.report(ok, ok ? "Another program released the GPU fabric clock; held it again." : `The GPU fabric clock is not held: ${output}`);
        return;
      }
      if (this.inUse()) return;
      const { ok, output } = await this.control("release");
      this.report(ok, ok ? "" : `Could not release the GPU fabric clock: ${output}`);
      if (ok && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }).catch(error => this.report(false, `Could not check the GPU fabric clock: ${error}`));
  }

  // A lasting failure is retried at every check but logged once.
  private report(ok: boolean, message: string) {
    if (message && (ok || !this.failing)) console.error(message);
    this.failing = !ok;
  }
}
