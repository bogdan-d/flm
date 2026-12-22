#!/usr/bin/env bun
// The dashboard in a native window. The dashboard runs as a user service, so FLM keeps serving after the window closes.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DashboardState } from "./server/flm.ts";
import type { SpeechState } from "./server/speech.ts";

// Window class, desktop file name and systemd unit; the first two must match for the taskbar to show the app's icon.
const APP_ID = "flm-dashboard";
const ROOT = join(import.meta.dir, "..");
const port = Number(process.env.DASHBOARD_PORT ?? 9097);
const url = `http://127.0.0.1:${port}`;

async function get<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(1000) });
    return response.ok ? await response.json() as T : null;
  } catch { return null; }
}
const state = () => get<DashboardState>("/api/state");

// Dictation in the closed window ends when its socket closes; one still running after that belongs to another page.
async function dictating(): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if (!(await get<SpeechState>("/api/speech"))?.dictating) return false;
    await Bun.sleep(100);
  }
  return true;
}

function notify(summary: string, body: string) {
  Bun.spawnSync(["notify-send", "--app-name=FLM", `--icon=${join(ROOT, "assets", "flm.svg")}`, summary, body]);
}

function systemctl(...args: string[]) {
  return Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

// Starts the dashboard as a transient user service unless one already answers; the window's process never owns FLM.
async function ensureDashboard(): Promise<void> {
  if (await state()) return;
  if (!systemctl("is-active", "--quiet", APP_ID)) {
    // A user service does not inherit the session's environment; pass on what the dashboard reads.
    const env = Object.entries(process.env).filter(([name]) => name === "PATH" || name === "HOME" || name === "XDG_CACHE_HOME" ||
      name === "DASHBOARD_PORT" || name === "PI_AGENT_DIRS" || name.startsWith("FLM_"));
    const started = Bun.spawnSync(["systemd-run", "--user", `--unit=${APP_ID}`, "--collect", "--quiet", `--working-directory=${ROOT}`,
      "--description=FLM dashboard", ...env.map(([name, value]) => `--setenv=${name}=${value}`), process.execPath, join(ROOT, "src", "index.ts")]);
    if (started.exitCode !== 0) throw new Error(started.stderr.toString().trim() || "systemd-run failed");
  }
  for (let i = 0; i < 100; i++) {
    if (await state()) return;
    await Bun.sleep(100);
  }
  throw new Error(`The dashboard did not answer on ${url}. See journalctl --user -u ${APP_ID}.`);
}

// One file per open window, so closing one window never stops the dashboard under another.
function register(): { others: () => boolean; release: () => void } {
  const dir = join(process.env.XDG_RUNTIME_DIR ?? `/tmp/flm-desktop-${process.getuid?.()}`, "flm-desktop");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mine = join(dir, String(process.pid));
  writeFileSync(mine, "");
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return {
    others: () => readdirSync(dir).some(name => Number(name) !== process.pid && alive(Number(name))),
    release: () => rmSync(mine, { force: true }),
  };
}

const cString = (value: string) => ptr(new TextEncoder().encode(`${value}\0`));

async function open(): Promise<void> {
  try { await ensureDashboard(); }
  catch (error) {
    notify("FLM dashboard could not start", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const instance = register();
  // GTK takes the Wayland app ID and X11 window class from the program name, which would otherwise be "bun".
  const glib = dlopen("libglib-2.0.so.0", { g_set_prgname: { args: [FFIType.ptr], returns: FFIType.void } });
  glib.symbols.g_set_prgname(cString(APP_ID));
  // webview-bun is used only for its prebuilt libwebview (GTK 4, WebKitGTK 6.0); its TypeScript wrapper fails strict checks.
  const { symbols: webview } = dlopen(Bun.resolveSync(`webview-bun/build/libwebview-${process.arch}.so`, import.meta.dir), {
    webview_create: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
    webview_set_title: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    webview_set_size: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.void },
    webview_navigate: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    webview_run: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const view = webview.webview_create(0, null);
  if (!view) throw new Error("could not create the window");
  webview.webview_set_title(view, cString("FLM"));
  webview.webview_set_size(view, 1280, 880, 0);
  webview.webview_navigate(view, cString(url));
  webview.webview_run(view);

  // The window closed. A running FLM keeps serving; an idle dashboard started as the service is stopped, which also stops
  // its speech server. Dictation in another page keeps it running.
  instance.release();
  const current = await state();
  if (current?.pid) notify("FLM keeps running", `${current.preload ?? "The server"} is still serving on ${current.apiUrl}. Open FLM to stop it.`);
  else if (!instance.others() && !(await dictating()) && systemctl("is-active", "--quiet", APP_ID)) systemctl("stop", APP_ID);
  process.exit(0);
}

// Adds a launcher to the application menu and the desktop.
async function install(): Promise<void> {
  const bun = Bun.which("bun") ?? process.execPath;
  const entry = `[Desktop Entry]
Type=Application
Name=FLM
Comment=FastFlowLM NPU server dashboard
Exec="${bun}" "${import.meta.path}"
Icon=${join(ROOT, "assets", "flm.svg")}
Terminal=false
Categories=Development;
StartupWMClass=${APP_ID}
`;
  const desktop = Bun.spawnSync(["xdg-user-dir", "DESKTOP"]).stdout.toString().trim() || join(homedir(), "Desktop");
  for (const dir of [join(homedir(), ".local", "share", "applications"), desktop]) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${APP_ID}.desktop`);
    await Bun.write(file, entry);
    // Desktops treat a launcher as trusted only when it is executable.
    chmodSync(file, 0o755);
    console.log(file);
  }
}

if (process.argv[2] === "install") await install();
else await open();
