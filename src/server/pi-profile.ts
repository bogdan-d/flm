import { chmod, mkdir, open, realpath, rename, rmdir, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CatalogModel } from "./model-catalog.ts";

const PROVIDER = "flm";
// The pi-stuff accounts extension restores this selection at TUI startup, overriding settings.json's default.
const SELECTION = "pi-accounts-selection.json";

type Json = Record<string, unknown>;
type Saved = { defaultProvider?: unknown; defaultModel?: unknown; selection: string | null; providers: string[] };

function record(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Qwen4's chat template takes reasoning efforts. FLM 1.0.16 folds a top-level reasoning_effort "xhigh" into "high" and lets it
// override the template kwarg, so Pi sends only chat_template_kwargs.reasoning_effort. Pi clamps medium to high and max to xhigh.
const qwen4Thinking = {
  thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
  compat: { thinkingFormat: "chat-template", chatTemplateKwargs: { reasoning_effort: { $var: "thinking.effort" } } },
  // Qwen's non-thinking recommendation; FLM's defaults are the thinking-mode ones.
  samplingParamsByThinkingLevel: { off: { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 } },
};

// Pi entries for the models a running server can answer: the preload only, or every installed chat model without one.
export function buildPiProvider(models: CatalogModel[], apiUrl: string, contextLength: number | null, preload: string | null) {
  const served = models.filter(model => model.installed && model.kind === "chat" && (preload === null || model.tag === preload));
  if (!served.length) return null;
  return {
    baseUrl: apiUrl, api: "openai-completions", apiKey: "flm",
    compat: { supportsStore: false, supportsDeveloperRole: true, supportsReasoningEffort: false, maxTokensField: "max_tokens" },
    models: served.map(model => {
      // Catalog defaults are conservative, and already 1k for fixed-context Flash models; config ceilings alone do not prove FLM runtime support.
      const contextWindow = Math.min(model.defaultContext, contextLength ?? model.defaultContext);
      return {
        id: model.tag, name: `${model.tag} · FLM NPU`,
        reasoning: model.capabilities.includes("reasoning") || model.thinkingToggleable === true,
        input: model.capabilities.includes("vision") ? ["text", "image"] : ["text"],
        contextWindow, maxTokens: Math.max(1, Math.min(32768, Math.floor(contextWindow / 4))),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(model.family?.startsWith("qwen4") ? qwen4Thinking : model.thinkingToggleable === true ? {
          samplingParams: { think: true }, samplingParamsByThinkingLevel: { off: { think: false } },
        } : {}),
      };
    }),
  };
}

async function readText(path: string): Promise<string | null> {
  try { return await Bun.file(path).text(); }
  catch (error) { if (record(error) && error.code === "ENOENT") return null; throw error; }
}

async function readJson(path: string): Promise<Json> {
  const text = await readText(path);
  if (text === null) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${path} is not plain JSON; Pi was not updated.`); }
  if (!record(value)) throw new Error(`${path} must hold a JSON object; Pi was not updated.`);
  return value;
}

// Atomic replacement that keeps the file's mode and writes through a symlink to its target.
async function writeText(path: string, text: string) {
  const target = await realpath(path).catch(() => path);
  const temporary = `${target}.flm-dashboard.tmp`;
  const file = await open(temporary, "w", 0o600);
  try { await file.writeFile(text); } finally { await file.close(); }
  const mode = await stat(target).then(info => info.mode & 0o777, () => null);
  if (mode !== null) await chmod(temporary, mode);
  await rename(temporary, target);
}

async function saveJson(path: string, value: Json) {
  const current = await readText(path);
  if (current !== null && current.trim() && JSON.stringify(JSON.parse(current)) === JSON.stringify(value)) return;
  // Keep the file's own indentation and final newline; Pi writes settings.json with tabs and none.
  const indent = current?.match(/^\{\r?\n([ \t]+)/)?.[1] ?? "  ";
  await writeText(path, JSON.stringify(value, null, indent) + (current === null || current.endsWith("\n") ? "\n" : ""));
}

// The accounts extension's proper-lockfile protocol: a PATH.lock directory, stale after 30 seconds.
async function withLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if (!record(error) || error.code !== "EEXIST") throw error;
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0);
      if (age > 30_000) { await rmdir(lock).catch(() => {}); continue; }
      if (Date.now() > deadline) throw new Error(`${lock} is held by another process; Pi's model selection was not changed.`);
      await Bun.sleep(100);
    }
  }
  try { return await action(); } finally { await rmdir(lock); }
}

function selectionProvider(text: string | null): unknown {
  try { const value: unknown = JSON.parse(text ?? "{}"); return record(value) ? value.provider : undefined; }
  catch { return undefined; }
}

export function defaultAgentDirs(): string[] {
  return (process.env.PI_AGENT_DIRS ?? "~/.pi/agent:~/.pi-bolt-trial/agent").split(":").filter(Boolean)
    .map(path => path.replace(/^~(?=$|\/)/, homedir()));
}

// Registers only what the running FLM server answers in Pi, then removes it and restores Pi's default when FLM exits.
export class PiProfile {
  constructor(
    private readonly dirs = defaultAgentDirs(),
    private readonly statePath = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "flm-dashboard", "pi-profile.json"),
  ) {}

  private async agents() {
    const found: string[] = [];
    for (const dir of this.dirs) if (await stat(dir).then(info => info.isDirectory(), () => false)) found.push(dir);
    return found;
  }

  async activate(models: CatalogModel[], preload: string | null, apiUrl: string, contextLength: number | null): Promise<string> {
    await this.restore();
    const provider = buildPiProvider(models, apiUrl, contextLength, preload);
    if (!provider) return "Pi: no downloaded conversational model to register.";
    const agents = await this.agents();
    // Save the previous defaults before the first change, so an interrupted switch can still be undone.
    const saved: Record<string, Saved> = {};
    for (const agent of agents) {
      const [settings, config, selection] = await Promise.all([readJson(join(agent, "settings.json")), readJson(join(agent, "models.json")), readText(join(agent, SELECTION))]);
      saved[agent] = { defaultProvider: settings.defaultProvider, defaultModel: settings.defaultModel, selection,
        providers: record(config.providers) ? Object.keys(config.providers) : [] };
    }
    await mkdir(dirname(this.statePath), { recursive: true });
    await saveJson(this.statePath, { dirs: saved });
    const model = provider.models[0];
    for (const agent of agents) {
      const config = await readJson(join(agent, "models.json"));
      await saveJson(join(agent, "models.json"), { ...config, providers: { ...(record(config.providers) ? config.providers : {}), [PROVIDER]: provider } });
      if (preload === null || !model) continue;
      const settings = await readJson(join(agent, "settings.json"));
      await saveJson(join(agent, "settings.json"), { ...settings, defaultProvider: PROVIDER, defaultModel: model.id });
      const selection = join(agent, SELECTION);
      if (await readText(selection) !== null) {
        await withLock(selection, () => writeText(selection, JSON.stringify({ provider: PROVIDER, model: model.id, thinking: "thinkingLevelMap" in model ? "high" : model.reasoning ? "medium" : "off" })));
      }
    }
    const where = agents.join(", ") || "no Pi agent directory";
    return preload === null ? `Pi: registered ${provider.models.length} FLM models in ${where}; default unchanged.` : `Pi: default set to ${PROVIDER}/${model?.id} in ${where}.`;
  }

  // Removes the FLM provider. Restores the saved default only where Pi still points at FLM, so a model picked meanwhile stays.
  async restore(): Promise<void> {
    const state = await readJson(this.statePath);
    const saved = record(state.dirs) ? state.dirs as Record<string, Saved> : {};
    for (const agent of await this.agents()) {
      const config = await readJson(join(agent, "models.json"));
      const providers = record(config.providers) ? { ...config.providers } : {};
      if (PROVIDER in providers) {
        delete providers[PROVIDER];
        await saveJson(join(agent, "models.json"), { ...config, providers });
      }
      const previous = saved[agent];
      // A custom provider removed while FLM ran, such as another local engine that stopped, is not restored as the default.
      const usable = (provider: unknown) => typeof provider === "string" && provider !== PROVIDER &&
        (!previous?.providers.includes(provider) || provider in providers);
      const settings = await readJson(join(agent, "settings.json"));
      if (settings.defaultProvider === PROVIDER) {
        const next = { ...settings };
        if (previous && usable(previous.defaultProvider)) Object.assign(next, { defaultProvider: previous.defaultProvider, defaultModel: previous.defaultModel });
        else { delete next.defaultProvider; delete next.defaultModel; }
        await saveJson(join(agent, "settings.json"), next);
      }
      const selection = join(agent, SELECTION);
      if (await readText(selection) !== null) {
        await withLock(selection, async () => {
          if (selectionProvider(await readText(selection)) !== PROVIDER) return;
          if (previous?.selection && usable(selectionProvider(previous.selection))) await writeText(selection, previous.selection);
          else await unlink(selection);
        });
      }
    }
    await unlink(this.statePath).catch(() => {});
  }
}
