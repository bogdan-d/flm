// Stands in for pw-record: writes its PID to the file named by the first argument, then raw 16 kHz mono PCM, faster than
// real time: each "seconds:amplitude" segment of the pattern, then more of the last segment until it is stopped.
const [pidFile = "", pattern = ""] = process.argv.slice(2);
await Bun.write(pidFile, String(process.pid));
const out = Bun.stdout.writer();
async function write(seconds: number, amplitude: number) {
  for (let chunk = 0; chunk < seconds * 10; chunk++) {
    const samples = new Int16Array(1600).map(() => Math.round((Math.random() * 2 - 1) * amplitude));
    out.write(new Uint8Array(samples.buffer));
    await out.flush();
    await Bun.sleep(2);
  }
}
let last = 0;
for (const segment of pattern.split(",").filter(Boolean)) {
  const [seconds = 0, amplitude = 0] = segment.split(":").map(Number);
  await write(seconds, last = amplitude);
}
for (;;) await write(0.1, last);
