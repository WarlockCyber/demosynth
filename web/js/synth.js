// synth.js — встроенный демо-трек. Нужен, чтобы студия работала без файла:
// нажал «демо-трек» — получил музыку с настоящей структурой (интро, билд,
// дроп, брейкдаун, финал), которую анализ обязан найти.
//
// Чистый JS: те же сэмплы генерируются в Node для тестов.

const TAU = Math.PI * 2;

const CHORDS = [
  // Am, F, C, G — по такту
  { name: 'Am', pad: [220.0, 261.63, 329.63], bass: [55.0, 55.0, 65.41, 82.41] },
  { name: 'F', pad: [174.61, 220.0, 261.63], bass: [43.65, 43.65, 55.0, 65.41] },
  { name: 'C', pad: [261.63, 329.63, 392.0], bass: [65.41, 65.41, 82.41, 98.0] },
  { name: 'G', pad: [196.0, 246.94, 293.66], bass: [49.0, 49.0, 61.74, 73.42] },
];

/** Детерминированный шум: тот же трек при каждом запуске. */
function makeNoise(seed) {
  let s = seed | 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13; s |= 0;
    s ^= s >>> 17;
    s ^= s << 5; s |= 0;
    return (s >>> 0) / 2147483648 - 1;
  };
}

function structureForBar(bar, totalBars) {
  const tail = totalBars - bar;
  if (tail <= 2) return 'outro';
  if (bar < 4) return 'intro';
  if (bar < 8) return 'build';
  if (bar < 16) return 'drop';
  if (bar < 20) return 'breakdown';
  return 'peak';
}

/**
 * Рендерит трек. Возвращает каналы в Float32 (как AudioBuffer.getChannelData).
 */
export function synthesizeTrack({
  sampleRate = 44100,
  bpm = 124,
  bars = 26,
  seed = 20241128,
} = {}) {
  const spb = 60 / bpm;
  const barSec = spb * 4;
  const duration = bars * barSec;
  const total = Math.ceil(duration * sampleRate) + Math.ceil(sampleRate * 0.5);
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const noise = makeNoise(seed);
  const noise2 = makeNoise(seed ^ 0x5f356495);
  const structure = [];

  const addSample = (i, v, pan = 0) => {
    if (i < 0 || i >= total) return;
    const l = v * (1 - Math.max(0, pan) * 0.6);
    const r = v * (1 + Math.min(0, pan) * 0.6);
    left[i] += l;
    right[i] += r;
  };

  const kick = (at, gain = 1) => {
    const len = Math.ceil(sampleRate * 0.42);
    const start = Math.round(at * sampleRate);
    let phase = 0;
    for (let n = 0; n < len; n++) {
      const t = n / sampleRate;
      const f = 44 + 116 * Math.exp(-t * 26);
      phase += (TAU * f) / sampleRate;
      const env = Math.exp(-t * 8.5) * Math.min(1, t * 320);
      addSample(start + n, Math.sin(phase) * env * 0.9 * gain);
    }
    // щелчок атаки
    for (let n = 0; n < 240; n++) {
      addSample(start + n, noise() * Math.exp(-n / 60) * 0.25 * gain);
    }
  };

  const snare = (at, gain = 1) => {
    const len = Math.ceil(sampleRate * 0.28);
    const start = Math.round(at * sampleRate);
    let prev = 0;
    for (let n = 0; n < len; n++) {
      const t = n / sampleRate;
      const white = noise();
      const hp = white - prev * 0.75; // грубый хайпас, чтобы шум был «сухим»
      prev = white;
      const env = Math.exp(-t * 17);
      const body = Math.sin(TAU * 186 * t) * Math.exp(-t * 26) * 0.5;
      addSample(start + n, (hp * 0.5 + body) * env * 0.55 * gain);
    }
  };

  const hat = (at, gain = 1, pan = 0.25) => {
    const len = Math.ceil(sampleRate * 0.07);
    const start = Math.round(at * sampleRate);
    let prev = 0;
    for (let n = 0; n < len; n++) {
      const t = n / sampleRate;
      const white = noise2();
      const hp = white - prev;
      prev = white;
      addSample(start + n, hp * 0.16 * Math.exp(-t * 72) * gain, pan);
    }
  };

  const bassNote = (at, freq, dur, gain = 1) => {
    const len = Math.ceil(sampleRate * dur);
    const start = Math.round(at * sampleRate);
    let phase = 0;
    let lp = 0;
    for (let n = 0; n < len; n++) {
      const t = n / sampleRate;
      phase += freq / sampleRate;
      if (phase >= 1) phase -= 1;
      const saw = 2 * phase - 1;
      const cutoff = 260 + 900 * Math.exp(-t * 12);
      const a = 1 - Math.exp((-TAU * cutoff) / sampleRate);
      lp += a * (saw - lp);
      const env = Math.min(1, t * 180) * Math.exp(-t * 3.4);
      addSample(start + n, lp * env * 0.34 * gain);
    }
  };

  const padChord = (at, freqs, dur, gain = 1) => {
    const len = Math.ceil(sampleRate * dur);
    const start = Math.round(at * sampleRate);
    for (let v = 0; v < freqs.length; v++) {
      const f = freqs[v];
      for (const detune of [-0.006, 0.006]) {
        let phase = (v * 0.31 + (detune > 0 ? 0.5 : 0)) % 1;
        const fr = f * (1 + detune);
        const pan = detune > 0 ? 0.35 : -0.35;
        let lp = 0;
        for (let n = 0; n < len; n++) {
          const t = n / sampleRate;
          phase += fr / sampleRate;
          if (phase >= 1) phase -= 1;
          const saw = 2 * phase - 1;
          const a = 1 - Math.exp((-TAU * 1400) / sampleRate);
          lp += a * (saw - lp);
          const attack = Math.min(1, t / 0.45);
          const release = Math.min(1, (dur - t) / 0.35);
          const env = Math.max(0, Math.min(attack, release));
          addSample(start + n, lp * env * 0.055 * gain, pan);
        }
      }
    }
  };

  for (let bar = 0; bar < bars; bar++) {
    const label = structureForBar(bar, bars);
    structure.push({ bar, start: bar * barSec, label });
    const chord = CHORDS[bar % CHORDS.length];
    const barStart = bar * barSec;
    const full = label === 'drop' || label === 'peak';

    // пэды звучат всегда — они держат тональность
    const padGain = label === 'intro' ? 0.55 : label === 'breakdown' ? 0.9 : label === 'outro' ? 0.45 : 0.5;
    padChord(barStart, chord.pad, barSec * 1.02, padGain);

    if (label === 'intro' || label === 'outro') continue;

    // бас — восьмые
    for (let eighth = 0; eighth < 8; eighth++) {
      const note = chord.bass[eighth % 4];
      const swing = eighth % 2 === 1 ? 0.012 : 0;
      bassNote(barStart + eighth * (spb / 2) + swing, note, spb * 0.42, full ? 1 : 0.72);
    }

    // хэты — восьмые, в брейкдауне реже
    const hatStep = label === 'breakdown' ? 2 : 1;
    for (let eighth = 0; eighth < 8; eighth += hatStep) {
      hat(barStart + eighth * (spb / 2), full ? 0.9 : 0.55, eighth % 2 ? 0.3 : -0.2);
    }

    if (full) {
      for (let beat = 0; beat < 4; beat++) kick(barStart + beat * spb, 1);
      for (const beat of [1, 3]) snare(barStart + beat * spb, 0.95);
    } else if (label === 'build' && bar >= 6) {
      for (let beat = 0; beat < 4; beat++) kick(barStart + beat * spb, 0.8);
      snare(barStart + 3 * spb, 0.5);
    }
  }

  // мягкий клип + фейды
  const fadeIn = Math.min(total, Math.round(sampleRate * 0.25));
  const fadeOut = Math.min(total, Math.round(sampleRate * 1.6));
  let peak = 0;
  for (let i = 0; i < total; i++) {
    let g = 1;
    if (i < fadeIn) g *= i / fadeIn;
    if (i > total - fadeOut) g *= (total - i) / fadeOut;
    left[i] = Math.tanh(left[i] * 1.25) * g;
    right[i] = Math.tanh(right[i] * 1.25) * g;
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  const norm = peak > 0 ? 0.92 / peak : 1;
  for (let i = 0; i < total; i++) {
    left[i] *= norm;
    right[i] *= norm;
  }

  return {
    name: 'demo-track // synth',
    bpm,
    bars,
    duration: total / sampleRate,
    sampleRate,
    channels: [left, right],
    structure,
  };
}

/** Микс в моно — ровно то, что ждёт анализ. */
export function toMono(channels) {
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    for (let i = 0; i < n; i++) out[i] += ch[i];
  }
  const k = 1 / Math.max(1, channels.length);
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}
