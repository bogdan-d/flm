import { afterEach, expect, test } from "bun:test";
import { FabricClock, type ClockControl } from "../src/server/fabric-clock.ts";
import { FlmServer } from "../src/server/flm.ts";
import { SpeechServer } from "../src/server/speech.ts";

const servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  delete process.env.TEST_EXIT;
});

// The machine as the helper sees it: one clock that any program can hold or release.
function machine() {
  const state = { held: false, npuBusy: false, broken: false, calls: [] as string[] };
  const control: ClockControl = async action => {
    if (action !== "status") state.calls.push(action);
    if (state.broken) return { ok: false, output: "sudo: a password is required" };
    if (action !== "status") state.held = action === "hold";
    return { ok: state.held || action === "release", output: "" };
  };
  return { state, clock: new FabricClock(control, () => state.npuBusy, 10) };
}
function freePort() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}
function flm(clock: FabricClock) {
  const server = new FlmServer({ port: freePort(), executable: [process.execPath, `${import.meta.dir}/fixtures/process.ts`], stopTimeout: 100, clock });
  servers.push(server);
  return server;
}
async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Condition never became true");
}

test("the clock stays held until the last of two servers has stopped", async () => {
  const { state, clock } = machine();
  const chat = flm(clock);
  const speech = new SpeechServer(chat.catalog, chat.cli, freePort());
  servers.push(speech);
  await chat.start({ model: "", contextLength: null });
  expect(state.held).toBe(true);
  await speech.ensure("whisper-v3:turbo");
  await chat.stop();
  expect(state.held).toBe(true);
  // A restart ends the only process, yet the clock must not drop in between.
  await speech.restart();
  expect(state.calls).not.toContain("release");
  await speech.stop();
  expect(state.held).toBe(false);
});

test("a server that exits by itself gives the clock back", async () => {
  process.env.TEST_EXIT = "1";
  const { state, clock } = machine();
  const chat = flm(clock);
  await chat.start({ model: "", contextLength: null });
  await until(async () => (await chat.state()).phase === "failed" && !state.held);
});

test("FLM does not start without the clock", async () => {
  const { state, clock } = machine();
  state.broken = true;
  const chat = flm(clock);
  await expect(chat.start({ model: "", contextLength: null })).rejects.toThrow("sudo: a password is required");
  const { phase, pid, logs } = await chat.state();
  expect({ phase, pid }).toEqual({ phase: "failed", pid: null });
  expect(logs).toContain("Could not hold the GPU fabric clock");
});

test("a release by another program is undone while a server runs", async () => {
  const { state, clock } = machine();
  const release = await clock.hold();
  state.held = false;
  await until(() => state.held);
  await release();
  expect(state.held).toBe(false);
});

test("another NPU user keeps the clock until it is done", async () => {
  const { state, clock } = machine();
  const release = await clock.hold();
  state.npuBusy = true;
  await release();
  await Bun.sleep(50);
  expect(state.held).toBe(true);
  state.npuBusy = false;
  await until(() => !state.held);
  // The checks end with the release.
  const calls = state.calls.length;
  await Bun.sleep(50);
  expect(state.calls.length).toBe(calls);
});
