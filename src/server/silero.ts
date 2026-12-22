// Silero VAD v6.3 (https://github.com/snakers4/silero-vad, MIT): how likely each 32 ms of audio is to contain speech.
// The network is so small that running it here takes less code than a runtime for it takes packages.
const WEIGHTS = new URL("../../assets/silero-vad/silero_vad_16k.safetensors", import.meta.url);

/** Samples per detection: 32 ms at 16 kHz, the only size the model accepts. */
export const FRAME = 512;
// The model also sees the last 4 ms before each frame.
const CONTEXT = 64;
const WINDOW = 256;
const HOP = 128;
const BINS = WINDOW / 2 + 1;
const HIDDEN = 128;

// Loudness bands from 125 Hz, given by the spectrum bin (62.5 Hz each) after the last one: up to about 310, 625, 1250, 2500,
// 5000 and 8000 Hz.
const FIRST_BIN = 2;
const BAND_ENDS = [5, 10, 20, 40, 80, BINS];

/** `speech` is a probability; `bands` are loudness in dB from low to high frequencies, for the visual. */
export type Detection = { speech: number; bands: number[] };
export type Detector = (frame: Int16Array) => Detection;

export const toDecibels = (power: number) => Math.max(-100, 10 * Math.log10(power || 1e-10));

async function readWeights() {
  const file = await Bun.file(WEIGHTS).arrayBuffer();
  const start = 8 + Number(new DataView(file).getBigUint64(0, true));
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 8, start - 8))) as Record<string, { shape: number[]; data_offsets: [number, number] }>;
  return (name: string, ...shape: number[]) => {
    const entry = header[name];
    if (entry?.shape.join() !== shape.join()) throw new Error(`Unexpected shape of ${name}`);
    return new Float32Array(file.slice(start + entry.data_offsets[0], start + entry.data_offsets[1]));
  };
}

// Reorders convolution filters from [output][input][time] to [output][time][input], the order of `slide`'s input.
function byTime(filters: Float32Array, inputs: number, width = 3) {
  return filters.map((_, i) => {
    const filter = Math.floor(i / (inputs * width)), offset = i % (inputs * width);
    return filters[(filter * inputs + offset % inputs) * width + Math.floor(offset / inputs)]!;
  });
}

// Every layer is this one operation: filters slide over the input, and each output is a dot product plus a bias.
function slide(filters: Float32Array, bias: Float32Array, input: Float32Array, hop = 0): Float32Array {
  const width = filters.length / bias.length;
  const steps = hop ? Math.floor((input.length - width) / hop) + 1 : 1;
  const output = new Float32Array(steps * bias.length);
  for (let step = 0; step < steps; step++) {
    for (let filter = 0; filter < bias.length; filter++) {
      let sum = bias[filter]!;
      for (let i = 0, at = step * hop, from = filter * width; i < width; i++) sum += filters[from + i]! * input[at + i]!;
      output[step * bias.length + filter] = sum;
    }
  }
  return output;
}

function convolve(filters: Float32Array, bias: Float32Array, input: Float32Array, stride: number): Float32Array {
  const inputs = filters.length / bias.length / 3;
  const padded = new Float32Array(input.length + 2 * inputs);
  padded.set(input, inputs);
  return slide(filters, bias, padded, stride * inputs).map(value => Math.max(0, value));
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

/** A detector for one recording: it remembers what it heard, so frames must arrive in order. */
export async function silero(): Promise<Detector> {
  const weight = await readWeights();
  const fourier = weight("stft_conv.weight", 2 * BINS, 1, WINDOW);
  const none = new Float32Array(2 * BINS);
  const layers = ([[BINS, 128, 1], [128, 64, 2], [64, 64, 2], [64, 128, 1]] as const).map(([inputs, outputs, stride], i) => ({
    filters: byTime(weight(`conv${i + 1}.weight`, outputs, inputs, 3), inputs), bias: weight(`conv${i + 1}.bias`, outputs), stride }));
  const fromInput = weight("lstm_cell.weight_ih", 4 * HIDDEN, HIDDEN), inputBias = weight("lstm_cell.bias_ih", 4 * HIDDEN);
  const fromHidden = weight("lstm_cell.weight_hh", 4 * HIDDEN, HIDDEN), hiddenBias = weight("lstm_cell.bias_hh", 4 * HIDDEN);
  const last = weight("final_conv.weight", 1, HIDDEN, 1), lastBias = weight("final_conv.bias", 1);

  const audio = new Float32Array(CONTEXT + FRAME + CONTEXT);
  const hidden = new Float32Array(HIDDEN);
  const cell = new Float32Array(HIDDEN);

  return frame => {
    audio.copyWithin(0, FRAME, FRAME + CONTEXT);
    for (let i = 0; i < FRAME; i++) audio[CONTEXT + i] = frame[i]! / 32768;
    // The end is padded with its own reflection.
    for (let i = 0; i < CONTEXT; i++) audio[CONTEXT + FRAME + i] = audio[CONTEXT + FRAME - 2 - i]!;

    const waves = slide(fourier, none, audio, HOP);
    const steps = waves.length / (2 * BINS);
    const spectrum = new Float32Array(steps * BINS);
    const power = BAND_ENDS.map(() => 0);
    for (let step = 0; step < steps; step++) {
      for (let bin = 0, band = 0; bin < BINS; bin++) {
        const at = step * 2 * BINS + bin;
        const energy = waves[at]! ** 2 + waves[at + BINS]! ** 2;
        spectrum[step * BINS + bin] = Math.sqrt(energy);
        if (bin === BAND_ENDS[band]) band++;
        if (bin >= FIRST_BIN) power[band]! += energy;
      }
    }

    const features = layers.reduce<Float32Array>((input, { filters, bias, stride }) => convolve(filters, bias, input, stride), spectrum);
    const now = slide(fromInput, inputBias, features), before = slide(fromHidden, hiddenBias, hidden);
    const gate = (index: number, i: number) => now[index * HIDDEN + i]! + before[index * HIDDEN + i]!;
    for (let i = 0; i < HIDDEN; i++) {
      cell[i] = sigmoid(gate(1, i)) * cell[i]! + sigmoid(gate(0, i)) * Math.tanh(gate(2, i));
      hidden[i] = sigmoid(gate(3, i)) * Math.tanh(cell[i]!);
    }
    const speech = sigmoid(slide(last, lastBias, hidden.map(value => Math.max(0, value)))[0]!);
    // The window passes 3/8 of the power, and the bins hold half of the spectrum.
    return { speech, bands: power.map(value => toDecibels(value / (steps * WINDOW * WINDOW * 3 / 16))) };
  };
}
