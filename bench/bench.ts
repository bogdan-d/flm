/**
 * Version-to-version FLM benchmark. Prompts, images and seeds are fixed, so runs on two FLM versions compare like for like.
 *
 *   bun bench/bench.ts run      measure the installed FLM into bench/results/<version>.jsonl (about 8 minutes)
 *   bun bench/bench.ts report   medians of every saved version side by side
 *
 * FLM_BIN runs another FLM executable, BENCH_ONLY=<text> limits the run to configurations whose name contains the text
 * and updates only their rows.
 */
import { $ } from "bun";
import { mkdir, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

type Row = { version: string; config: string; test: string; metric: string; value: number; tokens: number };
type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
  prefill_speed_tps: number;
  decoding_speed_tps: number;
};
type Content = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];
type Message = { role: "system" | "user"; content: Content };

const flm = process.env.FLM_BIN ?? "flm";
const port = 52690;
const url = `http://127.0.0.1:${port}`;
const results = join(import.meta.dir, "results");
const env = {
  ...process.env,
  FLM_MODEL_PATH: process.env.FLM_MODEL_PATH ?? join(homedir(), "models/flm"),
  FLM_DISABLE_UPDATE_CHECK: "1",
  FLM_DFLASH_GUARD: "0", // the dashboard's setting
};

const decodePrompts = {
  math: "A train leaves at 14:05 and travels 312 km at an average speed of 78 km/h, then waits 17 minutes, then travels 95 km at 57 km/h. At what time does it arrive? Show the steps.",
  code: "Write a Python function that returns all prime numbers below n using the Sieve of Eratosthenes, with type hints, a docstring, and three pytest tests.",
  json: "Return a JSON object describing three fictional employees with fields id, name, department, salary and a skills array. Output only the JSON.",
  chat: "Write a short, vivid paragraph about a lighthouse keeper's evening routine during a storm.",
};

const words =
  "the server reads a long report about river traffic and records each delay before morning while two engineers compare old maps with new sensor data and write careful notes for their colleagues in another city".split(" ");

/** Repeatable filler of `count` words. A different seed changes the text from the first word, which defeats the prefix cache. */
function filler(count: number, seed: number) {
  let state = seed * 7919 + 1;
  const out = [`Report ${seed}.`];
  for (let i = 1; i < count; i++) {
    state = (state * 48271) % 2147483647;
    out.push(words[state % words.length]! + (i % 14 === 0 ? "." : ""));
  }
  return out.join(" ");
}

async function chat(model: string, messages: Message[], options: Record<string, unknown>) {
  const start = performance.now();
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, ...options }),
    timeout: false,
  } as RequestInit);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  let first = 0;
  let usage: Usage | undefined;
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: {")) continue;
      const event = JSON.parse(line.slice(6));
      if (event.error) throw new Error(JSON.stringify(event.error));
      const delta = event.choices?.[0]?.delta;
      if (!first && (delta?.content || delta?.reasoning_content)) first = performance.now();
      if (event.usage) usage = event.usage;
    }
  }
  if (!usage || !first) throw new Error("The reply had no text or no usage");
  return { ttft: (first - start) / 1000, usage };
}

async function run() {
  const { version } = await $`${flm} version --json`.env(env).json();
  const installed: string = await $`${flm} list --filter installed`.env(env).text();
  const help = await $`${flm} help`.env(env).nothrow().text();
  const only = process.env.BENCH_ONLY ?? "";
  const file = join(results, `${version}.jsonl`);
  const rows: Row[] = [];
  await mkdir(results, { recursive: true });

  const images = join(tmpdir(), "flm-bench");
  await mkdir(images, { recursive: true });
  const image = async (size: string) => {
    const path = join(images, `${size}.jpg`);
    await $`ffmpeg -v error -y -f lavfi -i mandelbrot=size=${size}:start_scale=0.5 -frames:v 1 -q:v 3 ${path}`;
    return `data:image/jpeg;base64,${Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64")}`;
  };

  async function serve(config: string, model: string, args: string[], extraEnv: Record<string, string>, body: (record: (test: string, metric: string, value: number, tokens: number) => void) => Promise<void>) {
    if (!config.includes(only)) return;
    if (!installed.includes(`- ${model} `)) return console.log(`${config}: skipped, ${model} is not installed`);
    const log = join(images, `${config}-${version}.log`);
    const server = Bun.spawn([flm, "serve", model, "--host", "127.0.0.1", "--port", String(port), "--ctx-len", "40960", "--cors", "0", ...args], { env: { ...env, ...extraEnv }, stdout: Bun.file(log), stderr: Bun.file(log) });
    try {
      while (!(await fetch(`${url}/health`).then((r) => r.ok, () => false))) {
        if (server.exitCode !== null) throw new Error(`${config}: FLM exited, see ${log}`);
        await Bun.sleep(500);
      }
      await chat(model, [{ role: "user", content: "Warm up: count to ten." }], { max_tokens: 32 });
      await body((test, metric, value, tokens) => {
        const row = { version, config, test, metric, value: +value.toFixed(2), tokens };
        rows.push(row);
        console.log(`${config}  ${test}  ${metric} ${row.value}  (${tokens} tokens)`);
      });
    } finally {
      server.kill();
      await server.exited;
    }
  }

  type Recorder = Parameters<Parameters<typeof serve>[4]>[0];

  async function prefill(model: string, record: Recorder) {
    // Word counts that land near 2k and 32k tokens. Repeats of the 32k prompt differed by 0.2%, so it runs once.
    for (const [test, count, repeats] of [["prefill-2k", 1780, 3], ["prefill-32k", 29000, 1]] as const) {
      for (let i = 1; i <= repeats; i++) {
        const content = `${filler(count, count + i)}\n\nSummarize the text above in one sentence.`;
        const { ttft, usage } = await chat(model, [{ role: "user", content }], { max_tokens: 8 });
        if (usage.prompt_tokens_details?.cached_tokens) throw new Error(`${test}: the prefix cache was used`);
        record(test, "prefill tok/s", usage.prefill_speed_tps, usage.prompt_tokens);
        record(test, "first token s", ttft, usage.prompt_tokens);
      }
    }
  }

  async function vision(model: string, record: Recorder, sizes: string[]) {
    for (const size of sizes) {
      const data = await image(size);
      for (let i = 1; i <= 2; i++) {
        const content: Content = [{ type: "image_url", image_url: { url: data } }, { type: "text", text: `Question ${i}: describe this image briefly.` }];
        const { ttft, usage } = await chat(model, [{ role: "user", content }], { max_tokens: 8 });
        record(`image-${size}`, "first token s", ttft, usage.prompt_tokens);
      }
    }
  }

  /** Default sampling. Plain decoding speed does not depend on the text (within 2%), so two prompts are enough. */
  async function plainDecode(model: string, record: Recorder) {
    for (const name of ["math", "code"] as const) {
      const { usage } = await chat(model, [{ role: "user", content: decodePrompts[name] }], { max_tokens: 128, seed: 1 });
      record("decode-plain", "decode tok/s", usage.decoding_speed_tps, usage.completion_tokens);
    }
  }

  /** A drafter's speed depends on the text, so every prompt runs with several seeds. */
  async function draftDecode(model: string, record: Recorder) {
    for (const [name, content] of Object.entries(decodePrompts)) {
      for (const seed of [1, 2, 3]) {
        const { usage } = await chat(model, [{ role: "user", content }], { max_tokens: 512, seed });
        record(`decode-${name}`, "decode tok/s", usage.decoding_speed_tps, usage.completion_tokens);
      }
    }
  }

  /** First reply after switching back to Qwen4 from a small model, with a long system prompt both have to hold. */
  async function modelSwitch(record: Recorder) {
    const system: Message = { role: "system", content: filler(8400, 99) };
    const ask = (model: string, text: string) => chat(model, [system, { role: "user", content: text }], { max_tokens: 8 });
    await ask("qwen4:35b-a3b", "Say hello.");
    for (let i = 1; i <= 2; i++) {
      await ask("qwen3:0.6b", `Question ${i}: say hello.`);
      const { ttft, usage } = await ask("qwen4:35b-a3b", `Question ${i}: say hello.`);
      record("switch-back", "first token s", ttft, usage.prompt_tokens);
      if (i > 1) continue;
      const cached = await ask("qwen4:35b-a3b", "Question 0: say hello.");
      record("same-model-cached", "first token s", cached.ttft, cached.usage.prompt_tokens);
    }
  }

  await serve("qwen4", "qwen4:35b-a3b", [], {}, async (record) => {
    await prefill("qwen4:35b-a3b", record);
    await vision("qwen4:35b-a3b", record, ["1280x720"]);
    await plainDecode("qwen4:35b-a3b", record);
  });
  // FLM shrinks images to 720p by default; this measures larger ones at full size.
  await serve("qwen4-full-size-images", "qwen4:35b-a3b", ["--img-pre-resize", "0"], {}, (record) => vision("qwen4:35b-a3b", record, ["1920x1080", "3840x2160"]));
  await serve("qwen4-dflash2", "qwen4-dflash2:35b-a3b", [], {}, (record) => draftDecode("qwen4-dflash2:35b-a3b", record));
  await serve("qwen3.5-9b", "qwen3.5:9b", [], {}, async (record) => {
    await prefill("qwen3.5:9b", record);
    await vision("qwen3.5:9b", record, ["1280x720"]);
    await plainDecode("qwen3.5:9b", record);
  });
  await serve("qwen3.5-9b-dflash2", "qwen3.5-dflash2:9b", [], {}, (record) => draftDecode("qwen3.5-dflash2:9b", record));
  await serve("switch", "qwen4:35b-a3b", [], {}, modelSwitch);
  if (help.includes("--kv-spill-dir")) {
    const spill = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "flm-bench-kv");
    await mkdir(spill, { recursive: true, mode: 0o700 });
    await serve("switch-kv-spill", "qwen4:35b-a3b", ["--kv-spill-dir", spill], {}, modelSwitch);
  }

  // Rows of configurations that did not run this time are kept.
  const measured = new Set(rows.map((row) => row.config));
  const kept = only && (await Bun.file(file).exists()) ? (await readRows(file)).filter((row) => !measured.has(row.config)) : [];
  await Bun.write(file, [...kept, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
  console.log(`Saved ${rows.length} measurements to ${file}`);
}

async function readRows(path: string): Promise<Row[]> {
  return (await Bun.file(path).text()).trim().split("\n").map((line) => JSON.parse(line));
}

async function report() {
  const files = (await readdir(results)).filter((name) => name.endsWith(".jsonl")).sort((a, b) => Bun.semver.order(a.slice(0, -6), b.slice(0, -6)));
  const rows = (await Promise.all(files.map((name) => readRows(join(results, name))))).flat();
  const versions = [...new Set(rows.map((row) => row.version))];
  const groups = Map.groupBy(rows, (row) => `${row.config} | ${row.test} | ${row.metric}`);
  const change = versions.length > 1;
  console.log(`| Model | Test | Metric | ${versions.join(" | ")} |${change ? " Speedup |" : ""}`);
  console.log(`|---|---|---|${versions.map(() => "---").join("|")}|${change ? "---|" : ""}`);
  for (const [name, group] of groups) {
    const medians = versions.map((version) => {
      const values = group.filter((row) => row.version === version).map((row) => row.value).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    });
    const [first, last] = [medians[0], medians.at(-1)];
    const speedup = first && last ? (group[0]!.metric.endsWith(" s") ? first / last : last / first).toFixed(2) + "×" : "";
    console.log(`| ${name} | ${medians.map((value) => value ?? "").join(" | ")} |${change ? ` ${speedup} |` : ""}`);
  }
}

if (Bun.argv[2] === "run") await run();
else if (Bun.argv[2] === "report") await report();
else throw new Error("Usage: bun bench/bench.ts run|report");
