import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextDetails, modelInfoPath, packagePresent, parseCatalog } from "../src/server/model-catalog.ts";

// Relevant fields captured from FLM 1.0.9 catalogs. Tests exercise our interpretation.
const qwen = { model: "qwen3.6-moe:35b-a3b", installed: false, default_context_length: 32768,
  vlm: true, files: ["config.json", "model.q4nx"], file_url: "https://huggingface.co/api/models/FastFlowLM/Qwen3.6-35B-A3B-NPU2/tree/flm_q4k_high_precision",
  details: { parameter_size: "35B", quantization_level: "Q4_K", think: true }, label: ["vision", "reasoning", "tool-calling"] };

test("keeps context default separate from maximum and never presents partial file totals as complete", () => {
  const [model] = parseCatalog({ models: [qwen] }, { [qwen.model]: [{ path: "model.q4nx", size: 21044871704 }] });
  if (!model) throw new Error("Missing model");
  expect(model.downloadBytes).toBeNull();
  expect(model.defaultContext).toBe(32768);
  expect(model.parameters).toBe("35B");
  expect(model.sourceUrl).toBe("https://huggingface.co/FastFlowLM/Qwen3.6-35B-A3B-NPU2");
  expect(model.configUrl).toBe("https://huggingface.co/FastFlowLM/Qwen3.6-35B-A3B-NPU2/resolve/flm_q4k_high_precision/config.json");
  expect(contextDetails(model, { text_config: { max_position_embeddings: 262144 }, vision_config: { max_position_embeddings: 999 } }).tokens).toBe(262144);
  expect(contextDetails(model, { vision_config: { max_position_embeddings: 999 } }).tokens).toBeNull();
  const [sized] = parseCatalog({ models: [qwen] }, { [qwen.model]: [{ path: "model.q4nx", size: 21044871704 }, { path: "config.json", size: 4017 }] });
  expect(sized?.downloadBytes).toBe(21044875721);
});

test("a Flash runtime cap overrides its shared base model config without capping unrelated single-turn models", () => {
  const [flash, other] = parseCatalog({ models: [
    { ...qwen, model: "qwen3.5-flash:2b", default_context_length: 1024, label: ["single-turn"] },
    { ...qwen, model: "future-single-turn:4b", label: ["single-turn"] },
  ] }, null);
  if (!flash || !other) throw new Error("Missing models");
  expect(contextDetails(flash, { max_position_embeddings: 262144 }).tokens).toBe(1024);
  expect(contextDetails(flash, {}).kind).toBe("fixed");
  expect(contextDetails(other, { max_position_embeddings: 32768 }).tokens).toBe(32768);
});

test("a two-package tag counts its base model only while the base is missing", () => {
  const info = { [qwen.model]: [{ path: "model.q4nx", size: 20 }, { path: "config.json", size: 1 }],
    "qwen3.6-dflash:35b": [{ path: "config.json", size: 1 }, { path: "dflash_weight.q4nx", size: 3 }] };
  const draft = { ...qwen, model: "qwen3.6-dflash:35b", base_model: qwen.model, files: ["config.json", "dflash_weight.q4nx"] };
  const [, missing] = parseCatalog({ models: [qwen, draft] }, info);
  expect(missing).toMatchObject({ downloadBytes: 25, fileCount: 4, baseModel: { tag: qwen.model, installed: false } });
  const [, present] = parseCatalog({ models: [{ ...qwen, installed: true }, draft] }, info);
  expect(present).toMatchObject({ downloadBytes: 4, fileCount: 2, baseModel: { tag: qwen.model, installed: true } });
  expect(parseCatalog({ models: [draft] }, info)[0]?.downloadBytes).toBeNull();
});

test("native audio does not exclude Gemma from chat preload while auxiliary models stay separate", () => {
  // Labels as reported by FLM 1.0.17.
  const models = parseCatalog({ models: [
    { ...qwen, model: "gemma4-it:e2b", asr: true, details: { family: "gemma4e" }, label: ["audio", "vision", "reasoning", "tool-calling", "chat-transcription"] },
    { ...qwen, model: "whisper-v3:turbo", asr: true, details: { family: "whisper-v3" }, label: ["audio", "realtime-transcription", "transcription"] },
    { ...qwen, model: "r2t2:1.7b", asr: true, details: { family: "r2t2" }, label: ["audio", "transcription"] },
    { ...qwen, model: "d1-omni:2b", details: { family: "d1" }, label: ["decision"] },
    { ...qwen, model: "embed-gemma:300m", details: { family: "embed-gemma" }, label: ["embeddings"] },
    { ...qwen, model: "qwen3-reranker:8b", details: { family: "qwen3-reranker" }, label: ["reranking"] },
    { ...qwen, model: "sweep-next-edit:1.5b", details: { family: "sweep-next-edit" }, label: ["single-turn"] },
  ] }, null);
  expect(models.map(model => model.kind)).toEqual(["chat", "speech", "speech", "decision", "embedding", "reranking", "next-edit"]);
  expect(models[0]?.capabilities).toContain("audio");
});

test("rejects malformed command tags and ignores untrusted metadata link origins", () => {
  expect(() => parseCatalog({ models: [{ ...qwen, model: "--force" }] }, null)).toThrow();
  const [model] = parseCatalog({ models: [{ ...qwen, file_url: "http://127.0.0.1/private", url: "javascript:alert(1)" }] }, null);
  expect(model?.sourceUrl).toBeNull();
  expect(model?.configUrl).toBeNull();
});

test("a model FLM lists as missing counts as installed only when every packaged file is on disk at its packaged size", () => {
  // FLM 1.0.17 reports Parakeet v3 missing because its config.json has no flm_version.
  const parakeet = { model: "parakeet-tdt-v3:0.6b", installed: false, default_context_length: 4096, asr: true, label: ["audio", "transcription"],
    files: ["config.json", "model.safetensors"], file_url: "https://huggingface.co/api/models/FastFlowLM/Parakeet-TDT-0.6B-v3-NPU2/tree/main" };
  const info = { [parakeet.model]: [{ path: "config.json", size: 4 }, { path: "model.safetensors", size: 8 }] };
  const root = mkdtempSync(join(tmpdir(), "flm-catalog-test-"));
  const folder = join(root, "models", "Parakeet-TDT-0.6B-v3-NPU2");
  const installed = () => parseCatalog({ models: [parakeet] }, info, (name, files) => packagePresent(root, name, files))[0]?.installed;
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "config.json"), "{ }\n");
    writeFileSync(join(folder, "model.safetensors.part"), "1234");
    expect(installed()).toBe(false);
    writeFileSync(join(folder, "model.safetensors"), "1234");
    expect(installed()).toBe(false);
    writeFileSync(join(folder, "model.safetensors"), "12345678");
    expect(installed()).toBe(true);
    // Only speech models: a chat model's draft package can be complete while its base model is missing.
    expect(parseCatalog({ models: [{ ...parakeet, label: ["speculative"] }] }, info, () => true)[0]?.installed).toBe(false);
    expect(parseCatalog({ models: [parakeet] }, null, (name, files) => packagePresent(root, name, files))[0]?.installed).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("finds the packaged file sizes beside a portable FLM reached through a link", () => {
  const root = mkdtempSync(join(tmpdir(), "flm-portable-"));
  try {
    const version = join(root, "versions", "1.0.17");
    const bin = join(root, "bin");
    mkdirSync(version, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(version, "flm"), "#!/bin/sh\n");
    chmodSync(join(version, "flm"), 0o755);
    symlinkSync("../versions/1.0.17/flm", join(bin, "flm"));
    const cli = { executable: ["stdbuf", "-o0", "flm"], env: { PATH: bin }, stopTimeout: 0 };
    // A distribution package has only the program in the bin directory.
    expect(modelInfoPath(cli)).toBe("/usr/share/flm/model_info.json");
    writeFileSync(join(version, "model_info.json"), "{}");
    expect(modelInfoPath(cli)).toBe(join(version, "model_info.json"));
    expect(modelInfoPath({ ...cli, env: { PATH: bin, FLM_MODELINFO_PATH: "/elsewhere.json" } })).toBe("/elsewhere.json");
  } finally { rmSync(root, { recursive: true }); }
});
