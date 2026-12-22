import { useEffect, useRef, useState, type RefObject } from "react";
import type { DictationEvent } from "../../server/dictation.ts";
import { BANDS, createOrb, type OrbFrame } from "../orb.ts";

export type OrbState = "off" | "loading" | "listening" | "restarting" | "finishing" | "error";
export type Level = Extract<DictationEvent, { type: "level" }>;

const labels: Record<OrbState, string> = { off: "Microphone off", loading: "Loading the speech model", listening: "Listening",
  restarting: "Restarting the speech model", finishing: "Finishing the text", error: "Stopped by an error" };

// `speed` is how fast the figure moves; `echo` is the shape it keeps without sound.
type Look = Omit<OrbFrame, "time" | "bands" | "voice"> & { speed: number; echo: number };
const dormant: Look = { awake: 0, microphone: 0, busy: 0, scan: 0, glitch: 0, fault: 0, speed: 0.4, echo: 0 };
const looks: Record<OrbState, Look> = {
  off: dormant,
  loading: { ...dormant, awake: 0.6, busy: 1, scan: 1, speed: 1 },
  listening: { ...dormant, awake: 1, microphone: 1, speed: 0.9 },
  restarting: { ...dormant, awake: 0.8, microphone: 1, glitch: 1, speed: 1 },
  finishing: { ...dormant, awake: 0.9, busy: 1, echo: 0.3, speed: 1 },
  error: { ...dormant, fault: 1, speed: 0 },
};

// The loudness in dB at which each band starts to move the sphere; speech has the least power in the highest one.
const FLOORS = [-75, -75, -78, -75, -75, -85];
const RANGE_DB = 50;

// Draws until the returned function is called. The sound arrives 31 times a second; easing fills the frames between.
function animate(canvas: HTMLCanvasElement, draw: (frame: OrbFrame) => void, state: RefObject<OrbState>, sound: RefObject<Level | null>): () => void {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const now: OrbFrame & { speed: number; echo: number } = { ...looks[state.current], time: 2, voice: 0, bands: new Float32Array(BANDS) };
  let last = 0, drawn = false;
  let request = requestAnimationFrame(function tick(at) {
    request = requestAnimationFrame(tick);
    const look = looks[state.current], level = sound.current;
    // Up to 60 frames a second in use; 20 are enough for the slow motion of the dormant sphere.
    if (at - last < (look === dormant ? 45 : 13)) return;
    const elapsed = Math.min(0.1, (at - last) / 1000);
    last = at;
    let moved = 0;
    // Sound acts at once and fades out softly.
    const ease = (from: number, to: number, rise = 0.25, fall = rise) => {
      const next = from + (to - from) * (1 - Math.exp(-elapsed / (to > from ? rise : fall)));
      moved += Math.abs(next - from);
      return next;
    };
    // The recording light follows the microphone promptly, the rest changes gently.
    for (const name of Object.keys(looks.off) as (keyof Look)[]) now[name] = ease(now[name], look[name], name === "microphone" ? 0.08 : 0.25);
    const voice = level?.probability ?? 0;
    now.voice = ease(now.voice, voice, 0.04, 0.2);
    for (let i = 0; i < BANDS; i++) {
      // Noise that is not speech only ruffles the surface.
      const loudness = Math.min(1, Math.max(0, ((level?.bands[i] ?? -100) - FLOORS[i]!) / RANGE_DB)) ** 1.5 * (0.2 + 0.8 * voice);
      now.bands[i] = ease(now.bands[i]!, reduced.matches ? 0 : Math.max(loudness, look.echo), 0.04, 0.16);
    }
    const step = reduced.matches ? 0 : elapsed * (now.speed + now.voice * 0.8);
    now.time += step;
    const ratio = Math.min(devicePixelRatio, 2);
    const width = Math.round(canvas.clientWidth * ratio), height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    // A still picture costs nothing, once it is there: a restored canvas starts empty.
    else if (drawn && step + moved < 1e-3) return;
    drawn = true;
    draw(now);
  });
  return () => cancelAnimationFrame(request);
}

/** The microphone's level and the state of the session as a sphere that takes the shape of the voice. */
export function VoiceOrb({ state, sound }: { state: OrbState; sound: RefObject<Level | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const shown = useRef(state);
  shown.current = state;
  // Without WebGL, or while the graphics driver recovers, a plain disc stands in.
  const [flat, setFlat] = useState(false);
  const [level, setLevel] = useState<Level | null>(null);
  useEffect(() => {
    const node = canvas.current!;
    const lost = (event: Event) => { event.preventDefault(); setFlat(true); };
    const restored = () => setFlat(false);
    node.addEventListener("webglcontextlost", lost);
    node.addEventListener("webglcontextrestored", restored);
    return () => { node.removeEventListener("webglcontextlost", lost); node.removeEventListener("webglcontextrestored", restored); };
  }, []);
  useEffect(() => {
    if (flat) return;
    const draw = createOrb(canvas.current!);
    if (draw) return animate(canvas.current!, draw, shown, sound);
    setFlat(true);
  }, [flat]);
  // Numbers that change 31 times a second cannot be read.
  useEffect(() => {
    const timer = setInterval(() => setLevel(sound.current), 100);
    return () => clearInterval(timer);
  }, []);

  const speech = state === "listening" && level?.speech;
  const reading = level ? `${level.db} dB` : "No audio";
  return <div role="meter" aria-label="Microphone level" aria-valuemin={-100} aria-valuemax={0} aria-valuenow={level?.db ?? -100} aria-valuetext={level ? `${reading}, ${level.speech ? "speech" : "silence"}` : reading}
    className="flex flex-col items-center">
    <canvas ref={canvas} aria-hidden className={flat ? "hidden" : "h-[190px] w-full lg:h-[350px]"} />
    {flat && <div aria-hidden className="grid h-[190px] place-items-center lg:h-[350px]">
      <div className={`size-24 rounded-full border-2 transition-transform duration-100 motion-reduce:transform-none! lg:size-44 ${looks[state].microphone ? "border-bad" : "border-line"} ${speech ? "bg-accent" : "bg-panel"}`} style={{ transform: `scale(${1 + Math.max(0, (level?.db ?? -100) + 70) / 200})` }} />
    </div>}
    <p className={`text-base font-semibold ${speech ? "text-accent" : ""}`}>{speech ? "Speech" : labels[state]}</p>
    <p className="text-xs text-muted tabular-nums">{looks[state].microphone ? reading : "\u00a0"}</p>
  </div>;
}
