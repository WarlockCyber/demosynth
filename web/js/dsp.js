// dsp.js — анализ музыки. Чистый JS без DOM: тот же код исполняется в браузере
// и в node --test.
//
// Что считается:
//   • STFT (Ханн, 2048/512) → энергия в 8 полосах, спектральный центроид, хрома;
//   • спектральный поток → онсеты (адаптивный порог по медиане);
//   • темп по автокорреляции огибающей онсетов + фаза → сетка битов;
//   • структурная сегментация: бит-синхронные признаки + новизна → секции;
//   • тональность по профилям Крумхансль-Кесслера.

export const ANALYSIS_VERSION = 1;
export const FFT_SIZE = 2048;
export const HOP = 512;

// 9 границ → 8 полос.
export const BAND_EDGES = Object.freeze([20, 60, 120, 250, 500, 1000, 2000, 4000, 16000]);
export const BAND_NAMES = Object.freeze([
  'sub', 'bass', 'low', 'lowmid', 'mid', 'highmid', 'presence', 'air',
]);
export const NOTE_NAMES = Object.freeze([
  'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B',
]);

// Эквалайзер: 32 лог-полосы через весь слышимый диапазон. Восьми полос
// анализа для полосатого эквалайзера мало — нужны ровные по логарифму
// частоты стойки, а не широкие группы.
// Границы определителя темпа. Шейдер ландшафта масштабирует полёт по BPM,
// и его кламп обязан быть шире этих границ — иначе пролёт молча упирался бы
// в предел при живом темпе.
export const TEMPO_MIN_BPM = 68;
export const TEMPO_MAX_BPM = 190;

export const EQ_BANDS = 32;
export const EQ_RANGE = Object.freeze([40, 15000]);

const TAU = Math.PI * 2;

// Krumhansl–Kessler key profiles.
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** Итеративное БПФ radix-2 по месту. Возвращает функцию transform(re, im). */
export function makeFFT(n) {
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error('FFT: размер должен быть степенью двойки');
  const levels = Math.log2(n) | 0;
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((TAU * i) / n);
    sin[i] = Math.sin((TAU * i) / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let j = 0; j < levels; j++) r |= ((i >> j) & 1) << (levels - 1 - j);
    rev[i] = r;
  }
  return function transform(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const c = cos[k];
          const s = sin[k];
          const hr = re[j + half];
          const hi = im[j + half];
          const tr = hr * c + hi * s;
          const ti = hi * c - hr * s;
          re[j + half] = re[j] - tr;
          im[j + half] = im[j] - ti;
          re[j] += tr;
          im[j] += ti;
        }
      }
    }
  };
}

function hann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((TAU * i) / (n - 1));
  return w;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function medianFilter(src, win) {
  const out = new Float32Array(src.length);
  const half = win >> 1;
  const buf = new Float32Array(win);
  for (let i = 0; i < src.length; i++) {
    let n = 0;
    for (let j = i - half; j <= i + half; j++) {
      if (j >= 0 && j < src.length) buf[n++] = src[j];
    }
    const view = buf.subarray(0, n).slice().sort();
    out[i] = view[n >> 1];
  }
  return out;
}

function lerpAt(arr, x) {
  if (x <= 0) return arr[0] ?? 0;
  if (x >= arr.length - 1) return arr[arr.length - 1] ?? 0;
  const i = Math.floor(x);
  const f = x - i;
  return arr[i] * (1 - f) + arr[i + 1] * f;
}

/**
 * Полный анализ моно-сигнала. Асинхронный, чтобы UI не замирал на длинных
 * треках: каждые `yieldEvery` кадров отдаём управление и рапортуем прогресс.
 */
export async function analyze(samples, sampleRate, options = {}) {
  const {
    frameSize = FFT_SIZE,
    hop = HOP,
    yieldEvery = 160,
    onProgress = null,
  } = options;

  if (!(samples instanceof Float32Array)) samples = Float32Array.from(samples);
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new Error(`некорректная частота дискретизации: ${sampleRate}`);
  }
  const duration = samples.length / sampleRate;
  if (duration < 2) throw new Error('трек короче двух секунд — анализировать нечего');

  const progress = (phase, value) => {
    if (typeof onProgress === 'function') onProgress({ phase, value });
  };

  const fps = sampleRate / hop;
  const frames = Math.max(1, 1 + Math.floor((samples.length - frameSize) / hop));
  const window = hann(frameSize);
  const transform = makeFFT(frameSize);
  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);
  const mag = new Float32Array(frameSize / 2);

  if (BAND_EDGES.length !== BAND_NAMES.length + 1) {
    throw new Error('BAND_EDGES и BAND_NAMES рассогласованы');
  }

  const binHz = sampleRate / frameSize;
  const bandBins = [];
  for (let b = 0; b < BAND_EDGES.length - 1; b++) {
    const lo = Math.max(1, Math.round(BAND_EDGES[b] / binHz));
    const hi = Math.max(lo + 1, Math.round(BAND_EDGES[b + 1] / binHz));
    bandBins.push([lo, Math.min(hi, frameSize / 2)]);
  }

  const bandRaw = new Float32Array(frames * BAND_NAMES.length);
  const flux = new Float32Array(frames);
  const fluxLow = new Float32Array(frames); // sub+bass → кики
  const rmsRaw = new Float32Array(frames);
  const centroidRaw = new Float32Array(frames);
  const chromaFrames = new Float32Array(frames * 12);
  const prevBand = new Float32Array(BAND_NAMES.length);

  // Раскладка бинов по полосам эквалайзера. Границы считаем в индексах
  // бинов и раздвигаем, если в узкую низкую полосу не попало ни одного:
  // при лог-сетке от 40 Гц это случается, и такая полоса вышла бы мёртвой.
  const eqRaw = new Float32Array(frames * EQ_BANDS);
  const eqNyq = frameSize / 2;
  // Верх диапазона — не выше реального Найквиста: над ним бинов нет, и
  // верхние полосы схлопнулись бы в последний бин и читали бы за границей
  // массива на низком sample rate (16 кГц и ниже давали NaN).
  const eqTop = Math.max(EQ_RANGE[0] * 1.01, Math.min(EQ_RANGE[1], 0.95 * (sampleRate / 2)));
  const eqSpan = Math.log(eqTop / EQ_RANGE[0]);
  const eqEdges = new Int32Array(EQ_BANDS + 1);
  for (let b = 0; b <= EQ_BANDS; b++) {
    const f = EQ_RANGE[0] * Math.exp((eqSpan * b) / EQ_BANDS);
    eqEdges[b] = Math.min(eqNyq - 1, Math.max(1, Math.round(f / binHz)));
  }
  for (let b = 0; b < EQ_BANDS; b++) {
    if (eqEdges[b + 1] <= eqEdges[b]) eqEdges[b + 1] = Math.min(eqNyq - 1, eqEdges[b] + 1);
  }

  // Коэффициенты для снятия наклона спектра: полосы лог-равномерные, значит
  // индекс полосы пропорционален логарифму частоты, и спад энергии с
  // частотой — это линейный тренд по индексу.
  const eqMeanI = (EQ_BANDS - 1) / 2;
  let eqDen = 0;
  for (let b = 0; b < EQ_BANDS; b++) eqDen += (b - eqMeanI) * (b - eqMeanI);

  // Предвычисляем питч-класс каждого бина: нужно для хромы.
  const chromaBin = new Int8Array(frameSize / 2);
  for (let i = 1; i < frameSize / 2; i++) {
    const f = i * binHz;
    if (f < 60 || f > 5000) { chromaBin[i] = -1; continue; }
    const midi = 12 * Math.log2(f / 440) + 69;
    chromaBin[i] = ((Math.round(midi) % 12) + 12) % 12;
  }

  for (let t = 0; t < frames; t++) {
    const offset = t * hop;
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = offset + i < samples.length ? samples[offset + i] : 0;
      sumSq += s * s;
      re[i] = s * window[i];
      im[i] = 0;
    }
    rmsRaw[t] = Math.sqrt(sumSq / frameSize);
    transform(re, im);

    // Магнитуды считаются один раз на бин: их читают полосы анализа, хрома
    // и спектр эквалайзера. Раньше hypot вызывался трижды для одного бина.
    for (let i = 1; i < frameSize / 2; i++) mag[i] = Math.hypot(re[i], im[i]);

    let magSum = 0;
    let weighted = 0;
    for (let b = 0; b < bandBins.length; b++) {
      const [lo, hi] = bandBins[b];
      let energy = 0;
      for (let i = lo; i < hi; i++) {
        const m = mag[i];
        energy += m;
        magSum += m;
        weighted += m * i * binHz;
      }
      const loud = Math.log10(1 + energy * 8);
      bandRaw[t * BAND_NAMES.length + b] = loud;
      const rise = Math.max(0, loud - prevBand[b]);
      flux[t] += rise;
      if (b <= 1) fluxLow[t] += rise;
      prevBand[b] = loud;
    }
    centroidRaw[t] = magSum > 1e-9 ? Math.min(1, weighted / magSum / 8000) : 0;

    // Спектр для эквалайзера: та же БПФ, но более мелкая сетка частот.
    // Средняя амплитуда по бинам полосы, иначе верхние полосы (где бинов
    // много) давали бы ложный перевес.
    const eqBase = t * EQ_BANDS;
    for (let b = 0; b < EQ_BANDS; b++) {
      const lo = eqEdges[b];
      const hi = Math.max(lo + 1, eqEdges[b + 1]);
      let sum = 0;
      for (let i = lo; i < hi; i++) sum += mag[i];
      const mean = sum / (hi - lo);
      eqRaw[eqBase + b] = Math.log10(1 + mean * 8);
    }
    // Снимаем линейный тренд по частоте — и средний уровень, и наклон.
    // Музыка почти всегда спадает с частотой (слева 0.8–0.9, справа 0.2–0.3
    // в любой момент), и без этого эквалайзер всегда висит диагональю
    // справа-вниз: это читается как брак, а не как спектр. Средний уровень
    // тоже снимаем — иначе громкие секции прижимают все стойки к потолку и
    // форма спектра пропадает; громкость видна по самой сцене.
    let eqSy = 0;
    let eqSiy = 0;
    for (let b = 0; b < EQ_BANDS; b++) {
      const v = eqRaw[eqBase + b];
      eqSy += v;
      eqSiy += v * b;
    }
    const eqMeanY = eqSy / EQ_BANDS;
    const eqSlope = (eqSiy - EQ_BANDS * eqMeanI * eqMeanY) / eqDen;
    for (let b = 0; b < EQ_BANDS; b++) {
      eqRaw[eqBase + b] -= eqMeanY + eqSlope * (b - eqMeanI);
    }

    const base = t * 12;
    for (let i = 1; i < frameSize / 2; i++) {
      const pc = chromaBin[i];
      if (pc < 0) continue;
      chromaFrames[base + pc] += mag[i];
    }

    if (t % yieldEvery === 0) {
      progress('stft', frames > 0 ? t / frames : 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  // Нормировка полос по перцентилям: p10 → 0, p90 → 1. Так тихая музыка
  // тоже даёт живой визуал, а не плоскую линию.
  const bands = [];
  for (let b = 0; b < BAND_NAMES.length; b++) {
    const col = new Float32Array(frames);
    for (let t = 0; t < frames; t++) col[t] = bandRaw[t * BAND_NAMES.length + b];
    const sorted = Array.from(col).sort((x, y) => x - y);
    const lo = percentile(sorted, 0.1);
    const hi = percentile(sorted, 0.92);
    const span = Math.max(1e-6, hi - lo);
    const out = new Float32Array(frames);
    for (let t = 0; t < frames; t++) {
      out[t] = Math.min(1, Math.max(0, (col[t] - lo) / span));
    }
    bands.push(out);
  }

  // Спектр эквалайзера. Наклон по частоте уже снят в кадре (см. выше), здесь
  // общая нормировка на все полосы: пофолосовая растягивала каждую стойку на
  // весь диапазон и стирала форму. Сглаживание — атака мгновенная, спад
  // экспоненциальный, иначе стойки дёргаются на каждом кадре STFT и читаются
  // как шум, а не как музыка.
  const spectrum = new Float32Array(frames * EQ_BANDS);
  // Перцентили — по каждой четвёртой величине: полный sort на 5-минутном
  // треке — это миллион значений и заметный затык на «95 % анализа»
  // (~0.7 с). Выборки для оценки p10/p97 хватает с запасом. Сортируем
  // типизированный массив: у него числовая сортировка по умолчанию, без
  // компаратора и без роста обычного массива.
  const eqSample = new Float32Array(Math.ceil(eqRaw.length / 4));
  for (let i = 0, k = 0; i < eqRaw.length; i += 4, k++) eqSample[k] = eqRaw[i];
  eqSample.sort();
  // Отображение симметричное вокруг середины: отклонение выше среднего идёт
  // вверх, ниже — вниз, с отдельным масштабом на каждую половину (у спектра
  // хвост вниз длиннее, чем вверх). Так стойки ходят вокруг середины, а не
  // прижимаются к потолку.
  const eqDown = Math.max(0.05, -percentile(eqSample, 0.05));
  const eqUp = Math.max(0.05, percentile(eqSample, 0.95));
  const release = Math.exp(-1 / Math.max(1, fps * 0.16));
  for (let b = 0; b < EQ_BANDS; b++) {
    let held = 0.5;
    for (let t = 0; t < frames; t++) {
      const x = eqRaw[t * EQ_BANDS + b];
      const v = Math.min(1, Math.max(0, 0.5 + 0.5 * x / (x >= 0 ? eqUp : eqDown)));
      held = v >= held ? v : v + (held - v) * release;
      spectrum[t * EQ_BANDS + b] = held;
    }
  }

  const rmsSorted = Array.from(rmsRaw).sort((x, y) => x - y);
  const rmsLo = percentile(rmsSorted, 0.1);
  const rmsHi = Math.max(percentile(rmsSorted, 0.97), rmsLo + 1e-6);
  const rms = new Float32Array(frames);
  for (let t = 0; t < frames; t++) {
    rms[t] = Math.min(1, Math.max(0, (rmsRaw[t] - rmsLo) / (rmsHi - rmsLo)));
  }

  progress('onsets', 0.95);
  // Поправка на центр окна: транзиент входит в окно раньше его начала,
  // поэтому время атаки — центр окна, а не его начало.
  const centerOffsetSec = frameSize / 2 / sampleRate;
  const onsets = detectOnsets(flux, fps, { centerOffsetSec });
  // Атаки в низах: полезны для метрик секции и для оверлея.
  const lowOnsets = detectOnsets(fluxLow, fps, {
    sensitivity: 2.4, minGapSec: 0.08, centerOffsetSec,
  });

  progress('tempo', 0.97);
  const { bpm, confidence } = estimateTempo(flux, fps, { onsets, accents: lowOnsets });
  // Мало сильных атак — мало доказательств: уверенность не должна быть
  // громче данных. Слабые пики (шум, дребезг) в счёт не идут.
  let strong = 0;
  for (let i = 0; i < onsets.strengths.length; i++) {
    if (onsets.strengths[i] > 0.2) strong++;
  }
  const evidence = Math.min(1, strong / Math.max(8, duration * 1.5));
  const tempoConfidence = Math.round(confidence * evidence * 1000) / 1000;

  const beats = buildBeatGrid(flux, fps, bpm, duration, onsets, centerOffsetSec);
  const sections = segmentSections({
    beats, bands, rms, centroid: centroidRaw, duration, fps, bpm, lowOnsets,
  });

  const chroma = new Float32Array(12);
  for (let t = 0; t < frames; t++) {
    for (let c = 0; c < 12; c++) chroma[c] += chromaFrames[t * 12 + c];
  }
  const key = detectKey(chroma);

  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }

  progress('done', 1);

  return {
    version: ANALYSIS_VERSION,
    sampleRate,
    duration,
    frameSize,
    hop,
    fps,
    frames,
    bpm,
    tempoConfidence,
    beatPeriod: 60 / bpm,
    beatsPerBar: 4,
    beats,
    onsets,
    lowOnsets,
    bands,
    bandNames: BAND_NAMES,
    spectrum,
    eqBands: EQ_BANDS,
    eqRange: EQ_RANGE,
    rms,
    centroid: centroidRaw,
    chroma,
    key,
    sections,
    peak,
    seed: fingerprint({ bpm, duration, rms }),
    generatedAt: null,
  };
}

/**
 * Пики спектрального потока с адаптивным порогом.
 *
 * Время атаки считается по центру окна STFT, а не по его началу: транзиент
 * попадает в окно раньше, чем оно начинается, и без поправки все онсеты
 * уезжают вперёд на половину окна.
 */
export function detectOnsets(flux, fps, {
  sensitivity = 1.45,
  minGapSec = 0.05,
  centerOffsetSec = 0,
} = {}) {
  const med = medianFilter(flux, Math.max(5, Math.round(fps * 0.16) | 1));
  const minGap = Math.max(1, Math.round(minGapSec * fps));
  const times = [];
  const strengths = [];
  let lastIndex = -Infinity;

  let peakFlux = 0;
  for (let i = 0; i < flux.length; i++) peakFlux = Math.max(peakFlux, flux[i]);
  if (peakFlux <= 0) return { times: new Float32Array(0), strengths: new Float32Array(0) };

  // Абсолютный пол по пику: без него численный шум ровного сигнала
  // (гулок, дрон) проходит медианный порог и выдаётся за атаки.
  const floor = peakFlux * 1e-3;

  for (let i = 1; i < flux.length - 1; i++) {
    const threshold = Math.max(med[i] * sensitivity, floor);
    const isPeak = flux[i] > threshold && flux[i] >= flux[i - 1] && flux[i] > flux[i + 1];
    if (!isPeak) continue;
    const t = i / fps + centerOffsetSec;
    const strength = Math.min(1, flux[i] / peakFlux);
    if (i - lastIndex >= minGap) {
      times.push(t);
      strengths.push(strength);
      lastIndex = i;
    } else if (strengths.length && strength > strengths[strengths.length - 1]) {
      times[times.length - 1] = t;
      strengths[strengths.length - 1] = strength;
      lastIndex = i;
    }
  }
  return { times: Float32Array.from(times), strengths: Float32Array.from(strengths) };
}

/**
 * Темп по автокорреляции огибающей онсетов.
 *
 * Гармоническая сумма (лаг, ×2, ×4) даёт устойчивость, но сама по себе
 * разрешает октаву в пользу медленного варианта: у строго периодичного
 * материала ac(период) и ac(2·период) почти равны, и любой приор вокруг
 * 120 BPM «склоняет» 180 к 90. Поэтому после выбора гипотезы идёт явная
 * проверка: если вдвое быстрее объясняется почти так же хорошо, верим
 * быстрому. Уверенность считается от абсолютной высоты пика, а не от
 * среднего по кривой — иначе шум получает 0.99.
 */
export function estimateTempo(flux, fps, {
  minBpm = TEMPO_MIN_BPM,
  maxBpm = TEMPO_MAX_BPM,
  onsets = null,
  accents = null,
} = {}) {
  const n = flux.length;
  if (n < 8) return { bpm: 120, confidence: 0 };

  let mean = 0;
  for (let i = 0; i < n; i++) mean += flux[i];
  mean /= n;
  const x = new Float64Array(n);
  let variance = 0;
  for (let i = 0; i < n; i++) {
    x[i] = flux[i] - mean;
    variance += x[i] * x[i];
  }
  // Ровный сигнал (тишина, гудок, дрон) не имеет темпа.
  if (variance / n < 1e-9) return { bpm: 120, confidence: 0 };

  const maxLag = Math.min(n - 2, Math.ceil((60 * fps) / minBpm) * 4 + 2);
  const ac = new Float64Array(maxLag + 2);
  const norm = variance / n;

  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    ac[lag] = s / Math.max(1, n - lag) / norm;
  }

  const at = (lag) => {
    if (lag <= 0 || lag >= ac.length - 1) return 0;
    const i = Math.floor(lag);
    const f = lag - i;
    return ac[i] * (1 - f) + ac[i + 1] * f;
  };

  // Насколько хорошо темп bpm объясняет огибающую: пик на лаге плюс его
  // гармоники. Нормируем на сумму весов, чтобы значения были сопоставимы.
  const rawScore = (bpm) => {
    const lag = (60 * fps) / bpm;
    if (lag < 2 || lag * 4 >= ac.length - 2) return null;
    return (at(lag) + 0.5 * at(lag * 2) + 0.25 * at(lag * 4)) / 1.75;
  };

  let best = { bpm: 120, raw: -Infinity, score: -Infinity };
  for (let bpm = minBpm; bpm <= maxBpm; bpm += 0.25) {
    const raw = rawScore(bpm);
    if (raw === null) continue;
    // Слабый приор: разрешает настоящие ничьи, но не перетягивает октаву.
    const prior = 1 + 0.05 * Math.exp(-(((bpm - 124) / 60) ** 2));
    const score = raw * prior;
    if (score > best.score) best = { bpm, raw, score };
  }
  if (!Number.isFinite(best.score)) return { bpm: 120, confidence: 0 };

  // Октавная коррекция. Автокорреляция не различает период и его удвоение:
  // у 188 BPM ac(период) и ac(2·период) почти равны, и scorer садится на 94.
  // Решает дело не «сила акцента на доле», а наличие событий *между* долями:
  // если на полутактовых позициях стоят полноценные события, настоящий темп
  // вдвое выше. Слабые хэты между бочками (сила < половины от долевой) —
  // не повод удваивать: это украшение, а не пульс.
  // Акценты берём из низа спектра, если есть: бочка — это акцент, хэт —
  // украшение, хотя по широкополосному потоку он бывает не слабее.
  const accentSet = accents && accents.times.length >= 8 ? accents : onsets;
  if (accentSet && accentSet.times.length >= 8) {
    const doubled = best.bpm * 2;
    // Верхняя граница проверяется с запасом в один шаг уточнения: истинные
    // 190 BPM дают в грубом переборе гипотезу 95.5, а её удвоение — 191,
    // то есть на 1 BPM выше maxBpm. Отказаться из-за этого от проверки —
    // значит оставить трек на верхней границе диапазона вдвое медленным.
    // refineTempo всё равно упирается в maxBpm и уточняет темп внутри
    // допустимого диапазона.
    if (doubled <= maxBpm * 1.02) {
      const rawFast = rawScore(Math.min(doubled, maxBpm));
      const grid = gridContrast(accentSet, best.bpm);
      const substantive = grid.on > 1e-6 && grid.off >= 0.5 * grid.on;
      if (rawFast !== null && rawFast >= 0.85 * best.raw && substantive) {
        const tuned = refineTempo(rawScore, Math.min(doubled, maxBpm), maxBpm);
        best = { bpm: tuned, raw: rawScore(tuned) ?? rawFast, score: best.score };
      }
    }
  }

  const bpm = Math.round(best.bpm * 10) / 10;
  // Уверенность — от абсолютной высоты пика автокорреляции: 0.15 — «нет
  // ритма», 0.6 и выше — явная периодичность.
  const clarity = Math.max(0, Math.min(1, (best.raw - 0.15) / 0.45));
  return { bpm, confidence: Math.round(clarity * 1000) / 1000 };
}

/**
 * Сравнение силы онсетов «на долях» и «между долями» для данного темпа.
 *
 * on — средняя сила событий на сетке, off — на позициях через полпериода.
 * Если между долями стоят такие же события, темп на самом деле вдвое выше;
 * если там лишь слабые украшения — сетка верна.
 */
export function gridContrast(onsets, bpm, steps = 48) {
  const times = onsets.times;
  if (!times.length) return { on: 0, off: 0 };
  const strengths = onsets.strengths;
  const period = 60 / bpm;
  const tolerance = period * 0.14;
  const start = times[0];
  const end = times[times.length - 1];

  const nearest = (t) => {
    let lo = 0;
    let hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    let idx = lo;
    if (lo > 0 && Math.abs(times[lo - 1] - t) <= Math.abs(times[lo] - t)) idx = lo - 1;
    return Math.abs(times[idx] - t) <= tolerance ? strengths[idx] : 0;
  };

  let best = { on: 0, off: 0 };
  for (let k = 0; k < steps; k++) {
    const phase = start + (k / steps) * period;
    let onSum = 0;
    let offSum = 0;
    let onCount = 0;
    let offCount = 0;
    for (let t = phase - period; t <= end + period; t += period) {
      if (t >= start - tolerance) { onSum += nearest(t); onCount++; }
      if (t + period / 2 >= start - tolerance) { offSum += nearest(t + period / 2); offCount++; }
    }
    const on = onCount ? onSum / onCount : 0;
    const off = offCount ? offSum / offCount : 0;
    if (on > best.on) best = { on, off };
  }
  return best;
}

/**
 * Средняя сила онсетов на сетке данного темпа (лучшая фаза).
 * Служит арбитром между темпом и его удвоением. Возвращает 0..1.
 */
export function accentScore(onsets, bpm, steps = 48) {
  const times = onsets.times;
  if (!times.length) return 0;
  const strengths = onsets.strengths;
  const period = 60 / bpm;
  const tolerance = period * 0.14;
  const start = times[0];
  const end = times[times.length - 1];
  let best = 0;

  for (let k = 0; k < steps; k++) {
    const phase = start + (k / steps) * period;
    let sum = 0;
    let beats = 0;
    for (let t = phase - period; t <= end + period; t += period) {
      if (t < start - tolerance) continue;
      beats++;
      // ближайший онсет к позиции доли
      let lo = 0;
      let hi = times.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      let nearest = lo;
      if (lo > 0 && Math.abs(times[lo - 1] - t) <= Math.abs(times[lo] - t)) nearest = lo - 1;
      if (Math.abs(times[nearest] - t) <= tolerance) sum += strengths[nearest];
    }
    if (beats > 0) best = Math.max(best, sum / beats);
  }
  return best;
}

/** Уточнение темпа локальным поиском вокруг кандидата с шагом 0.05 BPM. */
function refineTempo(rawScore, around, maxBpm) {
  let bestBpm = around;
  let bestRaw = rawScore(around) ?? -Infinity;
  for (let bpm = Math.max(68, around - 3); bpm <= Math.min(maxBpm, around + 3); bpm += 0.05) {
    const raw = rawScore(bpm);
    if (raw !== null && raw > bestRaw) {
      bestRaw = raw;
      bestBpm = bpm;
    }
  }
  return bestBpm;
}

/** Сетка битов: подбираем фазу, затем подтягиваем каждый бит к ближайшему онсету. */
export function buildBeatGrid(flux, fps, bpm, duration, onsets, centerOffsetSec = 0) {
  const period = 60 / bpm;
  const periodFrames = period * fps;
  const n = Math.min(flux.length, Math.ceil(duration * fps));
  const steps = Math.max(8, Math.round(periodFrames * 4));
  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * periodFrames;
    let score = 0;
    for (let pos = phase; pos < n; pos += periodFrames) score += lerpAt(flux, pos);
    if (score > bestScore) {
      bestScore = score;
      bestPhase = phase;
    }
  }

  const times = [];
  for (let pos = bestPhase; pos < n; pos += periodFrames) times.push(pos / fps + centerOffsetSec);

  // Один глобальный сдвиг фазы вместо подтягивания каждого бита: так сетка
  // не «плывёт» от случайных онсетов (хэтов, баса).
  const onsetTimes = onsets?.times ?? [];
  if (onsetTimes.length > 8 && times.length > 4) {
    const offsets = [];
    for (const t of times) {
      const near = nearestOnset(onsetTimes, t);
      if (near === null) continue;
      const d = near - t;
      if (Math.abs(d) < period * 0.3) offsets.push(d);
    }
    if (offsets.length > 4) {
      offsets.sort((a, b) => a - b);
      const shift = offsets[offsets.length >> 1];
      for (let i = 0; i < times.length; i++) times[i] += shift;
    }
  }

  return Float32Array.from(times.filter((t) => t >= 0 && t < duration));
}

function nearestOnset(times, t) {
  if (!times.length) return null;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  const a = times[lo];
  const b = times[lo > 0 ? lo - 1 : lo];
  return Math.abs(a - t) <= Math.abs(b - t) ? a : b;
}

/**
 * Структурная сегментация. Бит-синхронные признаки → новизна по разнице
 * «окно слева / окно справа» → границы секций.
 */
export function segmentSections({ beats, bands, rms, centroid, duration, fps, bpm = 120, lowOnsets = null }) {
  const nb = beats.length;
  const dims = BAND_NAMES.length + 2;
  const fallback = [{
    start: 0,
    end: duration,
    label: 'groove',
    intensity: 0.6,
    beats: nb,
    energy: mean(rms),
    bass: mean(bands[0]),
    brightness: mean(centroid),
  }];
  if (nb < 10) return fallback;

  const feats = [];
  for (let i = 0; i < nb; i++) {
    const t0 = beats[i];
    const t1 = i + 1 < nb ? beats[i + 1] : duration;
    const f0 = Math.min(bands[0].length - 1, Math.max(0, Math.round(t0 * fps)));
    const f1 = Math.min(bands[0].length, Math.max(f0 + 1, Math.round(t1 * fps)));
    const v = new Float32Array(dims);
    for (let b = 0; b < BAND_NAMES.length; b++) {
      let s = 0;
      for (let f = f0; f < f1; f++) s += bands[b][f];
      v[b] = s / (f1 - f0);
    }
    let e = 0;
    let c = 0;
    for (let f = f0; f < f1; f++) { e += rms[f]; c += centroid[f]; }
    v[dims - 2] = e / (f1 - f0);
    v[dims - 1] = c / (f1 - f0);
    feats.push(v);
  }

  // z-нормировка по каждому измерению
  for (let d = 0; d < dims; d++) {
    let m = 0;
    for (let i = 0; i < nb; i++) m += feats[i][d];
    m /= nb;
    let s = 0;
    for (let i = 0; i < nb; i++) s += (feats[i][d] - m) ** 2;
    const sd = Math.sqrt(s / nb) || 1;
    for (let i = 0; i < nb; i++) feats[i][d] = (feats[i][d] - m) / sd;
  }

  const W = Math.min(8, Math.max(2, Math.floor(nb / 8)));
  const novelty = new Float32Array(nb);
  for (let i = W; i < nb - W; i++) {
    let dist = 0;
    for (let d = 0; d < dims; d++) {
      let a = 0;
      let b = 0;
      for (let k = 1; k <= W; k++) { a += feats[i - k][d]; b += feats[i + k - 1][d]; }
      dist += (a / W - b / W) ** 2;
    }
    novelty[i] = Math.sqrt(dist);
  }

  const meanN = mean(novelty);
  let varN = 0;
  for (let i = 0; i < nb; i++) varN += (novelty[i] - meanN) ** 2;
  const sdN = Math.sqrt(varN / nb) || 1e-6;
  const threshold = meanN + 0.55 * sdN;
  // Минимальная длина секции — 8 битов: короче двух тактов демка не переключается.
  const minGap = 8;

  const bounds = [];
  for (let i = 1; i < nb - 1; i++) {
    if (novelty[i] < threshold) continue;
    if (novelty[i] < novelty[i - 1] || novelty[i] < novelty[i + 1]) continue;
    if (bounds.length === 0 || i - bounds[bounds.length - 1] >= minGap) bounds.push(i);
    else if (novelty[i] > novelty[bounds[bounds.length - 1]]) bounds[bounds.length - 1] = i;
  }

  const starts = [0, ...bounds.map((i) => beats[i])];
  const sections = starts.map((start, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1] : duration;
    const f0 = Math.round(start * fps);
    const f1 = Math.min(bands[0].length, Math.round(end * fps));
    const slice = (arr) => {
      let s = 0;
      let c = 0;
      for (let f = f0; f < f1; f++) { s += arr[f]; c++; }
      return c ? s / c : 0;
    };
    let hits = 0;
    if (lowOnsets) {
      for (let k = 0; k < lowOnsets.times.length; k++) {
        const t = lowOnsets.times[k];
        if (t >= start && t < end) hits++;
      }
    }
    return {
      start,
      end,
      label: 'groove',
      intensity: 0.6,
      beats: 0,
      energy: slice(rms),
      bass: slice(bands[0]) * 0.7 + slice(bands[1]) * 0.3,
      brightness: slice(centroid),
      lowDensity: hits / Math.max(0.001, end - start),
    };
  }).filter((s) => s.end - s.start > 1.2);

  if (sections.length === 0) return fallback;

  const energies = sections.map((s) => s.energy).sort((a, b) => a - b);
  const p10 = percentile(energies, 0.1);
  const p95 = Math.max(percentile(energies, 0.95), p10 + 1e-3);
  const medianEnergy = percentile(energies, 0.5);
  const period = 60 / bpm;

  sections.forEach((s, i) => {
    // intensity — для визуала: насколько секция «горячая» в масштабе трека
    s.intensity = Math.round(Math.min(1, Math.max(0, (s.energy - p10) / (p95 - p10))) * 1000) / 1000;

    // label — для режиссёра: что это за часть формы
    const rel = medianEnergy > 1e-6 ? s.energy / medianEnergy : 1;
    const prev = sections[i - 1];
    const next = sections[i + 1];
    const first = i === 0;
    const last = i === sections.length - 1;
    if (first && rel < 0.6) s.label = 'intro';
    else if (last && rel < 0.8) s.label = 'outro';
    else if (rel >= 1.15) s.label = 'peak';
    else if (prev && next && s.energy < 0.8 * Math.min(prev.energy, next.energy)) s.label = 'breakdown';
    else if (next && next.energy > s.energy * 1.3) s.label = 'build';
    else s.label = 'groove';
    s.beats = Math.max(0, Math.round((s.end - s.start) / period));
  });

  return sections;
}

export function detectKey(chromaSum) {
  const total = chromaSum.reduce((a, b) => a + b, 0) || 1;
  const chroma = Array.from(chromaSum, (v) => v / total);
  let best = { tonic: 0, minor: false, score: -Infinity };
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const minor of [false, true]) {
      const profile = minor ? MINOR_PROFILE : MAJOR_PROFILE;
      let score = 0;
      for (let i = 0; i < 12; i++) score += chroma[(tonic + i) % 12] * profile[i];
      if (score > best.score) best = { tonic, minor, score };
    }
  }
  const third = best.minor ? 3 : 4;
  const fifth = 7;
  const strength = chroma[(best.tonic + third) % 12] + chroma[(best.tonic + fifth) % 12];
  return {
    tonic: NOTE_NAMES[best.tonic],
    tonicIndex: best.tonic,
    minor: best.minor,
    name: `${NOTE_NAMES[best.tonic]} ${best.minor ? 'minor' : 'major'}`,
    confidence: Math.min(1, strength * 2.2),
    chroma,
  };
}

/** Стабильный отпечаток трека: один и тот же файл даёт один и тот же сид. */
export function fingerprint({ bpm, duration, rms }) {
  let h = 2166136261 >>> 0;
  const push = (v) => {
    h ^= v & 0xff;
    h = Math.imul(h, 16777619) >>> 0;
  };
  push(Math.round(bpm * 10));
  push(Math.round(duration));
  const step = Math.max(1, Math.floor(rms.length / 64));
  for (let i = 0; i < rms.length; i += step) push(Math.round(rms[i] * 255));
  return h >>> 0;
}

function mean(arr) {
  if (!arr.length) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function smooth(arr, radius) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let s = 0;
    let c = 0;
    for (let j = -radius; j <= radius; j++) {
      const k = i + j;
      if (k < 0 || k >= arr.length) continue;
      s += arr[k];
      c++;
    }
    out[i] = c ? s / c : 0;
  }
  return out;
}

/**
 * Сэмплер: превращает время в набор управляющих величин для рендера.
 * Возвращает свежий объект на каждый вызов — вызывающий может спокойно
 * держать его у себя, не боясь, что следующий кадр затрёт значения.
 */
export function makeSampler(analysis) {
  const { fps, frames, bands, rms, centroid, beats, sections, bpm, spectrum, eqBands } = analysis;
  const period = 60 / bpm;
  const beatArray = Array.from(beats ?? []);
  const bassEnv = smooth(bands[0], 2);
  const midEnv = smooth(bands[4], 2);
  const highEnv = smooth(bands[6], 2);

  return function sample(t) {
    const idx = Math.min(frames - 1, Math.max(0, Math.round(t * fps)));
    const out = {
      t,
      bass: bassEnv[idx],
      low: bands[1][idx],
      mid: midEnv[idx],
      high: highEnv[idx],
      energy: rms[idx],
      centroid: centroid[idx],
      beat: 0,
      beatIndex: 0,
      bar: 0,
      barProgress: 0,
      beatPhase: 0,
      section: 0,
      sectionProgress: 0,
      sectionLabel: 'groove',
      sectionStart: 0,
      bpm,
      period,
    };

    // Срез спектра на этот кадр — представление без копии: рендер сразу
    // загружает его в юниформу и не держит ссылку.
    if (spectrum && eqBands) {
      const base = idx * eqBands;
      out.spectrum = spectrum.subarray(base, base + eqBands);
    }

    // Ближайший предыдущий бит и экспоненциальный импульс от него.
    let lo = 0;
    let hi = beatArray.length - 1;
    let bi = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (beatArray[mid] <= t) { bi = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    const lastBeat = beatArray.length ? beatArray[bi] : 0;
    const since = t - lastBeat;
    out.beatIndex = beatArray.length ? bi : 0;
    out.beatPhase = Math.min(1, Math.max(0, since / period));
    out.beat = since >= 0 ? Math.exp(-since * 9) : 0;
    out.bar = Math.floor((beatArray.length ? bi : 0) / 4);
    out.barProgress = (t % (period * 4)) / (period * 4);

    let si = 0;
    for (let i = 0; i < sections.length; i++) {
      if (t >= sections[i].start) si = i;
      else break;
    }
    const s = sections[si];
    out.section = si;
    out.sectionStart = s.start;
    out.sectionProgress = Math.min(1, Math.max(0, (t - s.start) / Math.max(0.001, s.end - s.start)));
    out.sectionLabel = s.label;
    return out;
  };
}
