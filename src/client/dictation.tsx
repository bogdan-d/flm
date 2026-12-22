import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DictationEvent, Microphone } from "../server/dictation.ts";
import type { SpeechState } from "../server/speech.ts";
import { message, post, useApi, usePolling } from "./api.ts";
import { Header } from "./components/header.tsx";
import { LogPanel } from "./components/log-panel.tsx";

type Options = { models: string[]; microphones: Microphone[]; defaultMicrophone: string | null };
type Status = "idle" | "loading" | "listening" | "finishing";
type Latency = { last: number; total: number; count: number };
const statusLabels: Record<Status, string> = { idle: "Microphone off", loading: "Loading speech model", listening: "Microphone on", finishing: "Microphone off · finishing text" };
const preferredModel = "parakeet-tdt-v3:0.6b";
const FLOOR_DB = -70;
// Parakeet v3's languages; Whisper knows them all. FLM refuses a language the chosen model lacks, and the page shows its message.
const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
const languages = "bg cs da de el en es et fi fr hr hu it lt lv mt nl pl pt ro ru sk sl sv uk".split(" ")
  .map(code => ({ code, name: languageNames.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name));
// Parakeet accepts a language but returns the same text with any.
const detectsLanguage = (model: string) => model.startsWith("parakeet");

function addLatency(latency: Latency | null, ms: number): Latency {
  return { last: ms, total: (latency?.total ?? 0) + ms, count: (latency?.count ?? 0) + 1 };
}
const describe = (latency: Latency | null) => latency ? `${latency.last} ms (average ${Math.round(latency.total / latency.count)} ms over ${latency.count})` : "–";

function Dictation() {
  const api = useApi();
  const [options, setOptions] = useState<Options | null>(null);
  const [model, setModel] = useState("");
  const [microphone, setMicrophone] = useState("");
  const [language, setLanguage] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const socket = useRef<WebSocket | null>(null);
  const [level, setLevel] = useState<{ db: number; speech: boolean } | null>(null);
  const [finals, setFinals] = useState<string[]>([]);
  const [partial, setPartial] = useState("");
  const [partialLatency, setPartialLatency] = useState<Latency | null>(null);
  const [finalLatency, setFinalLatency] = useState<Latency | null>(null);
  const [afterSpeech, setAfterSpeech] = useState<Latency | null>(null);
  const [server, setServer] = useState<SpeechState | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const transcript = useRef<HTMLDivElement>(null);

  async function loadOptions(signal?: AbortSignal) {
    try {
      const next = await api<Options>("/api/speech/options", { signal });
      setOptions(next);
      setModel(current => next.models.includes(current) ? current : next.models.includes(preferredModel) ? preferredModel : next.models[0] ?? "");
      setMicrophone(current => next.microphones.some(item => item.name === current) ? current : "");
    } catch (cause) { if (!signal?.aborted) setError(message(cause)); }
  }
  useEffect(() => {
    const controller = new AbortController();
    void loadOptions(controller.signal);
    return () => controller.abort();
  }, [api]);
  usePolling(async signal => {
    try { setServer(await api<SpeechState>("/api/speech", { signal })); } catch { /* The next poll retries. */ }
  });
  // Leaving the page closes the socket, which turns the microphone off.
  useEffect(() => () => socket.current?.close(), []);
  useEffect(() => {
    const node = transcript.current;
    if (node && node.scrollHeight - node.scrollTop - node.clientHeight < 80) node.scrollTop = node.scrollHeight;
  }, [finals, partial]);

  function receive(event: DictationEvent) {
    if (event.type === "status") setStatus(event.status);
    else if (event.type === "level") setLevel({ db: event.db, speech: event.speech });
    else if (event.type === "partial") { setPartial(event.text); setPartialLatency(latency => addLatency(latency, event.ms)); }
    else if (event.type === "final") {
      setPartial("");
      if (event.text) setFinals(items => [...items, event.text]);
      setFinalLatency(latency => addLatency(latency, event.ms));
      setAfterSpeech(latency => addLatency(latency, event.lagMs));
    } else if (event.type === "notice") setNotice(event.message);
    else if (event.type === "error") setError(event.message);
  }

  function start() {
    if (socket.current || !model) return;
    setError(""); setNotice(""); setStatus("loading"); setLevel(null);
    const query = new URLSearchParams({ model, microphone, language: detectsLanguage(model) ? "" : language });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/dictation?${query}`);
    socket.current = ws;
    let done = false;
    ws.onmessage = event => {
      const data = JSON.parse(String(event.data)) as DictationEvent;
      if (data.type === "done") done = true;
      receive(data);
    };
    ws.onclose = () => {
      if (socket.current === ws) socket.current = null;
      setStatus("idle"); setLevel(null); setPartial("");
      if (!done) setError(current => current || "Lost the connection to the dashboard. The microphone is off.");
    };
  }
  function stop() {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send("stop");
    else ws?.close();
    setStatus(current => current === "idle" ? current : "finishing");
  }
  async function stopServer() {
    setBusy(true); setError("");
    try { setServer(await api<SpeechState>("/api/speech/stop", post())); } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(finals.join(" ")); setNotice("Transcript copied."); }
    catch { setNotice("Copying is blocked here. Select the transcript and press Ctrl+C."); }
  }

  const running = status !== "idle";
  const defaultLabel = options?.microphones.find(item => item.name === options.defaultMicrophone)?.label;
  const meter = level === null ? 0 : Math.min(100, Math.max(0, (level.db - FLOOR_DB) / -FLOOR_DB * 100));
  return <>
    <Header page="Dictation">
      <span role="status" className={`inline-flex items-center gap-2 before:size-2 before:rounded-full before:bg-current ${status === "listening" ? "text-bad" : "text-muted"}`}>{statusLabels[status]}</span>
    </Header>
    <main>
      <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); if (running) stop(); else start(); }}>
        <label className="min-w-0 basis-full sm:min-w-56 sm:flex-1 sm:basis-auto">Speech model
          <select value={model} disabled={running || !options} onChange={event => setModel(event.target.value)}>
            {options && !options.models.length && <option value="">No speech model downloaded</option>}
            {options?.models.map(tag => <option key={tag} value={tag}>{tag}</option>)}
          </select>
        </label>
        <label className="min-w-0 basis-full sm:min-w-44 sm:basis-auto">Language
          <select value={detectsLanguage(model) ? "" : language} disabled={running || !options || detectsLanguage(model)} onChange={event => setLanguage(event.target.value)}>
            <option value="">{detectsLanguage(model) ? "Detected by the model" : "Detect automatically"}</option>
            {languages.map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
        <label className="min-w-0 basis-full sm:min-w-56 sm:flex-1 sm:basis-auto">Microphone
          <select value={microphone} disabled={running || !options} onChange={event => setMicrophone(event.target.value)}>
            <option value="">System default{defaultLabel ? ` · ${defaultLabel}` : options && !options.defaultMicrophone ? " · none selected" : ""}</option>
            {options?.microphones.map(item => <option key={item.name} value={item.name}>{item.label}</option>)}
          </select>
        </label>
        <button type="button" disabled={running} onClick={() => void loadOptions()}>Refresh</button>
        <button className={running ? "" : "primary"} type="submit" disabled={running ? status === "finishing" : !model || busy}>{running ? "Stop" : "Start"}</button>
      </form>
      {status === "listening" && <p className="mt-4 flex items-center gap-2 rounded-md border border-bad bg-panel px-3 py-2 font-semibold text-bad"><span aria-hidden className="size-2.5 animate-pulse rounded-full bg-bad" />Recording from the microphone. Press Stop to turn it off.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <span className="text-muted">Level</span>
        <div role="meter" aria-label="Microphone level" aria-valuemin={FLOOR_DB} aria-valuemax={0} aria-valuenow={level?.db ?? FLOOR_DB} aria-valuetext={level ? `${level.db} dB, ${level.speech ? "speech" : "silence"}` : "No audio"} className="h-3 min-w-40 flex-1 overflow-hidden rounded-full border border-line bg-panel">
          <div className={`h-full transition-[width] duration-100 ${level?.speech ? "bg-accent" : "bg-muted"}`} style={{ width: `${meter}%` }} />
        </div>
        <span className="w-32 text-xs text-muted tabular-nums">{level ? `${level.db} dB · ${level.speech ? "speech" : "silence"}` : "No audio"}</span>
      </div>
      <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
        <div><dt className="text-muted">Provisional text, per request</dt><dd className="tabular-nums">{describe(partialLatency)}</dd></div>
        <div><dt className="text-muted">Final text, per request</dt><dd className="tabular-nums">{describe(finalLatency)}</dd></div>
        <div><dt className="text-muted">Final text after you stop speaking</dt><dd className="tabular-nums">{describe(afterSpeech)}</dd></div>
      </dl>
      <section aria-label="Transcript" className="mt-4 overflow-hidden rounded-lg border border-line">
        <div className="flex flex-wrap items-center gap-3 border-b border-line bg-panel px-4 py-2.5">
          <h2 className="font-semibold">Transcript</h2>
          <span className="text-xs text-muted" role="status">{notice}</span>
          <div className="ml-auto flex gap-2">
            <button className="compact" type="button" disabled={!finals.length} onClick={() => void copy()}>Copy</button>
            <button className="compact" type="button" disabled={!finals.length && !partial} onClick={() => { setFinals([]); setPartial(""); setNotice(""); setPartialLatency(null); setFinalLatency(null); setAfterSpeech(null); }}>Clear</button>
          </div>
        </div>
        <div ref={transcript} tabIndex={0} aria-label="Transcript text" className="h-[max(240px,40vh)] overflow-y-auto p-4 text-base leading-relaxed wrap-anywhere">
          {!finals.length && !partial && <p className="text-muted">Press Start and speak. Final text appears after each pause; the grey italic line is provisional and can still change.</p>}
          <p aria-live="polite">{finals.join(" ")}</p>
          {partial && <p className="text-muted italic">{partial}</p>}
        </div>
      </section>
      <p className="note">The dashboard records the microphone itself with PipeWire, only between Start and Stop, and keeps the audio in memory. Transcripts live only in this page; nothing is stored or logged.</p>
      <p className="note">Speech models run in their own FLM server, so the chat server keeps its model. It stays loaded for the next Start until you stop it or the dashboard exits.</p>
      <LogPanel title="Speech server" output={server?.logs || "Start dictation to launch the speech server."} command={server?.command} status={server?.pid ? `PID ${server.pid} · ${server.model ?? ""} · ${server.phase}` : server?.phase === "external" ? `Port of ${server.apiUrl} is used by another program` : "Not running"}>
        <button type="button" disabled={busy || !server?.pid || running} onClick={() => void stopServer()}>Stop speech server</button>
      </LogPanel>
    </main>
  </>;
}

// Inside another site's frame, a disguised Start button could trick someone into turning the microphone on.
if (window.top === window) createRoot(document.getElementById("root")!).render(<Dictation />);
