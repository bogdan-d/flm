// Stands in for pw-record: writes its PID to the file named by the first argument, then raw 16 kHz mono PCM, faster than
// real time: the parts of the pattern, each "speech" for a short recorded sentence or a number of seconds of digital silence,
// then the last part again and again until it is stopped, which takes it a moment.
const [pidFile = "", pattern = ""] = process.argv.slice(2);
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
await Bun.write(pidFile, String(process.pid));
const speech = new Uint8Array(await Bun.file(`${import.meta.dir}/speech.wav`).arrayBuffer()).subarray(44);
const parts = pattern.split(",").map(part => part === "speech" ? speech : new Uint8Array(Math.round(Number(part || 0.1) * 16_000) * 2));
const out = Bun.stdout.writer();
for (let i = 0; ; i++) {
  const part = parts[Math.min(i, parts.length - 1)]!;
  for (let at = 0; at < part.length; at += 3200) {
    out.write(part.subarray(at, at + 3200));
    await out.flush();
    await Bun.sleep(2);
  }
}
