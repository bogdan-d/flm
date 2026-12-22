import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlmServer } from "../src/server/flm.ts";
import { parseCatalog } from "../src/server/model-catalog.ts";
import { buildPiProvider, PiProfile } from "../src/server/pi-profile.ts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

// Catalog fields already interpreted by this project, not a simulated inference API.
const entry = { model: "qwen3:0.6b", installed: true, default_context_length: 32768, details: { think: false, think_toggleable: true } };
const catalog = parseCatalog({ models: [
  entry,
  { ...entry, model: "qwen3.5:9b", vlm: true, details: { think: true, think_toggleable: false } },
  { ...entry, model: "qwen3vl-flash:4b", default_context_length: 1024, vlm: true, details: {}, label: ["single-turn"] },
  { ...entry, model: "missing:1b", installed: false },
  { ...entry, model: "whisper-v3:turbo", details: { family: "whisper-v3" }, label: ["transcription"] },
  { ...entry, model: "d3:mini", label: ["decision"] },
  { ...entry, model: "embed-gemma:300m", label: ["embeddings"] },
  { ...entry, model: "qwen3-reranker:8b", label: ["reranking"] },
  { ...entry, model: "sweep-next-edit:1.5b", details: { family: "sweep-next-edit" }, label: ["single-turn"] },
] }, null);
const api = "http://127.0.0.1:12345/v1";

async function agentDirs() {
  const root = await mkdtemp(join(tmpdir(), "flm-pi-profile-"));
  directories.push(root);
  const [main, trial] = [join(root, "pi/agent"), join(root, "pi-bolt-trial/agent")];
  await Promise.all([mkdir(main, { recursive: true }), mkdir(trial, { recursive: true })]);
  return { root, main, trial, profile: new PiProfile([main, trial, join(root, "missing")], join(root, "cache/pi-profile.json")) };
}
const read = (path: string) => Bun.file(path).json();

test("serves downloaded chat models only, with per-model inputs, thinking, and conservative context budgets", () => {
  const provider = buildPiProvider(catalog, api, 8192, null);
  if (!provider) throw new Error("Missing provider");
  expect(provider.models.map(model => model.id)).toEqual(["qwen3:0.6b", "qwen3.5:9b", "qwen3vl-flash:4b"]);
  expect(provider.models[0]).toMatchObject({ input: ["text"], reasoning: true, contextWindow: 8192, maxTokens: 2048,
    samplingParams: { think: true }, samplingParamsByThinkingLevel: { off: { think: false } } });
  expect(provider.models[1]).toMatchObject({ input: ["text", "image"], reasoning: true });
  expect(provider.models[1]).not.toHaveProperty("samplingParams");
  expect(provider.models[2]).toMatchObject({ reasoning: false, contextWindow: 1024, maxTokens: 256 });
  expect(buildPiProvider(catalog, api, 262144, null)?.models[0]?.contextWindow).toBe(32768);
  expect(buildPiProvider(catalog, api, 262144, "qwen3.5:9b")?.models.map(model => model.id)).toEqual(["qwen3.5:9b"]);
  expect(buildPiProvider(catalog, api, null, "whisper-v3:turbo")).toBeNull();
});

test("Qwen4 maps Pi thinking levels to its template's reasoning efforts instead of the think toggle", () => {
  const qwen4 = parseCatalog({ models: [{ ...entry, model: "qwen4-dflash2:35b-a3b", details: { family: "qwen4-dflash2", think: true, think_toggleable: true } }] }, null);
  const [model] = buildPiProvider(qwen4, api, null, null)?.models ?? [];
  expect(model).toMatchObject({
    thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
    compat: { thinkingFormat: "chat-template", chatTemplateKwargs: { reasoning_effort: { $var: "thinking.effort" } } },
  });
  expect(model).not.toHaveProperty("samplingParams");
});

test("a preload becomes Pi's only FLM model and default, and stopping restores the previous default", async () => {
  const { main, trial, profile } = await agentDirs();
  const selection = '{"provider":"openai-codex","model":"gpt-x","thinking":"high"}';
  await Promise.all([
    Bun.write(join(main, "models.json"), JSON.stringify({ providers: { other: { apiKey: "k" }, flm: { models: [{ id: "stale:1b" }] } } })),
    Bun.write(join(main, "settings.json"), JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-x", theme: "dark" }, null, "\t")),
    Bun.write(join(main, "pi-accounts-selection.json"), selection),
    Bun.write(join(trial, "models.json"), JSON.stringify({ providers: { halogen: { models: [] } } })),
    Bun.write(join(trial, "settings.json"), JSON.stringify({ defaultProvider: "halogen", defaultModel: "h" })),
  ]);
  await profile.activate(catalog, "qwen3.5:9b", api, null);
  for (const agent of [main, trial]) {
    expect((await read(join(agent, "models.json"))).providers.flm.models.map((model: { id: string }) => model.id)).toEqual(["qwen3.5:9b"]);
    expect(await read(join(agent, "settings.json"))).toMatchObject({ defaultProvider: "flm", defaultModel: "qwen3.5:9b" });
  }
  expect(await read(join(main, "pi-accounts-selection.json"))).toEqual({ provider: "flm", model: "qwen3.5:9b", thinking: "medium" });
  // Another local engine stopped while FLM ran, removing its provider.
  await Bun.write(join(trial, "models.json"), JSON.stringify({ providers: { flm: (await read(join(trial, "models.json"))).providers.flm } }));

  await profile.restore();
  expect((await read(join(main, "models.json"))).providers).toEqual({ other: { apiKey: "k" } });
  // Pi's own formatting (tabs, no final newline) survives the round trip.
  expect(await Bun.file(join(main, "settings.json")).text()).toBe(JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-x", theme: "dark" }, null, "\t"));
  expect(await Bun.file(join(main, "pi-accounts-selection.json")).text()).toBe(selection);
  expect(await read(join(trial, "settings.json"))).toEqual({});
  expect(await Bun.file(join(main, "pi-accounts-selection.json.lock")).exists()).toBe(false);
});

test("a model picked while FLM ran is kept, and without a preload the default is left alone", async () => {
  const { main, profile } = await agentDirs();
  await Bun.write(join(main, "settings.json"), JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-x" }));
  await profile.activate(catalog, "qwen3:0.6b", api, 4096);
  await Bun.write(join(main, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "picked" }));
  await profile.restore();
  expect(await read(join(main, "settings.json"))).toEqual({ defaultProvider: "anthropic", defaultModel: "picked" });

  await profile.activate(catalog, null, api, null);
  expect((await read(join(main, "models.json"))).providers.flm.models).toHaveLength(3);
  expect(await read(join(main, "settings.json"))).toEqual({ defaultProvider: "anthropic", defaultModel: "picked" });
  await profile.restore();
  expect((await read(join(main, "models.json"))).providers).toEqual({});
});

test("Pi follows the managed server's lifetime and a bad Pi config never blocks FLM", async () => {
  const { main, trial, profile } = await agentDirs();
  const control = new FlmServer({ executable: [process.execPath, `${import.meta.dir}/fixtures/process.ts`], pi: profile });
  try {
    await control.start({ model: "qwen3.5:9b", contextLength: null });
    for (let i = 0; i < 100 && !(await Bun.file(join(main, "settings.json")).exists()); i++) await Bun.sleep(20);
    expect(await read(join(main, "settings.json"))).toEqual({ defaultProvider: "flm", defaultModel: "qwen3.5:9b" });
    await control.stop();
    expect(await read(join(main, "settings.json"))).toEqual({});
    expect((await read(join(main, "models.json"))).providers).toEqual({});

    await Bun.write(join(trial, "models.json"), "{ // comments are not plain JSON\n}");
    await control.start({ model: "qwen3.5:9b", contextLength: null });
    for (let i = 0; i < 100 && !(await control.state()).logs.includes("Could not update Pi"); i++) await Bun.sleep(20);
    expect((await control.state()).logs).toContain("is not plain JSON");
    expect((await control.state()).pid).not.toBeNull();
  } finally { await control.close(); }
});
