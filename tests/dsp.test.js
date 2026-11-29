// tests/dsp.test.js — проверки анализа: БПФ, темп, сетка битов, структура.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  makeFFT, estimateTempo, detectOnsets, analyze, makeSampler, gridContrast,
  EQ_BANDS, EQ_RANGE,
} from '../web/js/dsp.js';
import { synthesizeTrack, toMono } from '../web/js/synth.js';

const SR = 44100;

function sine(freq, seconds, sampleRate = SR, amp = 0.8) {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  return out;
}

function clickTrack(bpm, seconds, sampleRate = SR) {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const period = (60 / bpm) * sampleRate;
  for (let pos = 0; pos < n; pos += period) {
    const start = Math.round(pos);
    for (let k = 0; k < 900; k++) {
      const i = start + k;
      if (i >= n) break;
      out[i] += Math.exp(-k / 120) * Math.sin((2 * Math.PI * 110 * k) / sampleRate) * 0.9;
    }
  }
  return out;
}

test('FFT находит частоту синуса в правильном бине', () => {
  const n = 2048;
  const transform = makeFFT(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const freq = 441;
  for (let i = 0; i < n; i++) re[i] = Math.sin((2 * Math.PI * freq * i) / SR);

  transform(re, im);

  let peakBin = 1;
  let peakMag = -1;
  for (let i = 1; i < n / 2; i++) {
    const mag = Math.hypot(re[i], im[i]);
    if (mag > peakMag) { peakMag = mag; peakBin = i; }
  }
  const detected = (peakBin * SR) / n;
  assert.ok(Math.abs(detected - freq) < SR / n, `пик ${detected.toFixed(1)} Гц, ждали ~${freq}`);
});

test('оценка темпа по кликам: 128 BPM', () => {
  const samples = clickTrack(128, 20);
  const fps = SR / 512;
  // огибающая атак: энергия в окнах по 512 сэмплов
  const frames = Math.floor(samples.length / 512);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += Math.abs(samples[f * 512 + i]);
    env[f] = sum / 512;
  }
  const onsetEnv = new Float32Array(frames);
  for (let f = 1; f < frames; f++) onsetEnv[f] = Math.max(0, env[f] - env[f - 1]);

  const { bpm, confidence } = estimateTempo(onsetEnv, fps);
  assert.ok(Math.abs(bpm - 128) <= 1.5, `получили ${bpm} BPM`);
  assert.ok(confidence > 0.3, `уверенность слишком низкая: ${confidence}`);
});

test('онсеты: 20 секунд кликов = ~42 атаки', () => {
  const samples = clickTrack(128, 20);
  const frames = Math.floor(samples.length / 512);
  const fps = SR / 512;
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += Math.abs(samples[f * 512 + i]);
    env[f] = sum / 512;
  }
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, env[f] - env[f - 1]);
  const onsets = detectOnsets(flux, fps);
  // 20 c при 128 BPM ≈ 42 бита
  assert.ok(onsets.times.length >= 38 && onsets.times.length <= 46, `нашли ${onsets.times.length} онсетов`);
});

test('анализ встроенного трека: темп, тональность, структура', async () => {
  const track = synthesizeTrack();
  const analysis = await analyze(toMono(track.channels), track.sampleRate);

  assert.ok(Math.abs(analysis.bpm - track.bpm) <= 2, `темп ${analysis.bpm}, ждали ~${track.bpm}`);
  assert.ok(analysis.tempoConfidence > 0.5, `уверенность ${analysis.tempoConfidence}`);
  assert.equal(analysis.key.name, 'A minor');

  assert.ok(analysis.sections.length >= 4, `секций ${analysis.sections.length}`);
  const labels = analysis.sections.map((s) => s.label);
  assert.equal(labels[0], 'intro');
  assert.equal(labels[labels.length - 1], 'outro');
  assert.ok(labels.includes('peak'), `нет пика: ${labels.join(',')}`);
  assert.ok(labels.includes('breakdown'), `нет брейкдауна: ${labels.join(',')}`);

  // сетка битов: ровная и покрывает трек
  const period = 60 / analysis.bpm;
  assert.ok(analysis.beats.length > 50, `битов ${analysis.beats.length}`);
  for (let i = 1; i < analysis.beats.length; i++) {
    const delta = analysis.beats[i] - analysis.beats[i - 1];
    assert.ok(Math.abs(delta - period) < 0.02 * period + 0.002, `бит ${i}: шаг ${delta.toFixed(4)}`);
  }
  assert.ok(analysis.beats[analysis.beats.length - 1] > analysis.duration * 0.85);

  // атаки синхронизированы с музыкой
  const onsets = Array.from(analysis.onsets.times);
  let worst = 0;
  for (const beat of analysis.beats) {
    let best = Infinity;
    for (const onset of onsets) best = Math.min(best, Math.abs(onset - beat));
    worst = Math.max(worst, best);
  }
  assert.ok(worst < period * 0.35, `максимальное отклонение бита от онсета ${worst.toFixed(3)} c`);
});

test('сэмплер: значения в диапазоне, импульс бита затухает', async () => {
  const track = synthesizeTrack({ bars: 8 });
  const analysis = await analyze(toMono(track.channels), track.sampleRate);
  const sample = makeSampler(analysis);

  const first = analysis.beats[2];
  const atBeat = sample(first + 0.001);
  const later = sample(first + 0.3);

  assert.ok(atBeat.beat > 0.8, `импульс на бите ${atBeat.beat}`);
  assert.ok(later.beat < atBeat.beat, 'импульс должен затухать');

  for (const t of [0, 1, 5, 10]) {
    const s = sample(t);
    for (const key of ['bass', 'mid', 'high', 'energy', 'centroid', 'beat']) {
      assert.ok(Number.isFinite(s[key]) && s[key] >= 0 && s[key] <= 1.2, `${key}=${s[key]} при t=${t}`);
    }
    assert.ok(s.section >= 0 && s.section < analysis.sections.length);
  }
});

test('спектр эквалайзера: 32 полосы, все живые, значения 0..1', async () => {
  const track = synthesizeTrack({ bars: 8 });
  const analysis = await analyze(toMono(track.channels), track.sampleRate);

  assert.equal(analysis.eqBands, EQ_BANDS);
  assert.equal(EQ_BANDS, 32);
  assert.equal(analysis.spectrum.length, analysis.frames * EQ_BANDS);

  for (let i = 0; i < analysis.spectrum.length; i++) {
    const v = analysis.spectrum[i];
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, `бин ${i}: ${v}`);
  }

  // Ни одна полоса не должна быть мёртвой: при лог-сетке от 40 Гц в узкие
  // низкие полосы может не попасть ни одного бина БПФ, и тогда стойка
  // навсегда останется нулём — дыра в эквалайзере.
  const sums = new Array(EQ_BANDS).fill(0);
  for (let t = 0; t < analysis.frames; t++) {
    for (let b = 0; b < EQ_BANDS; b++) sums[b] += analysis.spectrum[t * EQ_BANDS + b];
  }
  const dead = sums.map((s, b) => (s === 0 ? b : -1)).filter((b) => b >= 0);
  assert.deepEqual(dead, [], `мёртвые полосы: ${dead}`);
});

test('спектр: тон виден в своей полосе, а не размазан по всем', async () => {
  // 1 кГц — середина лог-сетки 40 Гц…15 кГц.
  const tone = sine(1000, 3);
  const analysis = await analyze(tone, SR);
  const spectrum = makeSampler(analysis)(1.5).spectrum;
  const peak = spectrum.indexOf(Math.max(...spectrum));
  const expected = Math.floor(Math.log(1000 / EQ_RANGE[0]) / Math.log(EQ_RANGE[1] / EQ_RANGE[0]) * EQ_BANDS);
  assert.ok(Math.abs(peak - expected) <= 2, `пик в полосе ${peak}, ждали ~${expected}`);

  // Полоса пика должна быть заметно выше дальнего края спектра.
  assert.ok(spectrum[peak] > spectrum[0] + 0.3, `пик ${spectrum[peak]} против низа ${spectrum[0]}`);
});

test('спектр не висит диагональю: слева и справа сопоставимо', async () => {
  // Регресс: без снятия тренда спектр музыки всегда спадает с частотой
  // (слева 0.8–0.9, справа 0.2–0.3), и эквалайзер выглядел косой планкой.
  // Проверяем и средний перекос по всему треку, и покадровый.
  const track = synthesizeTrack();
  const analysis = await analyze(toMono(track.channels), track.sampleRate);
  const lows = [];
  const highs = [];

  for (let t = 2; t < analysis.duration - 2; t += 0.5) {
    const sp = makeSampler(analysis)(t).spectrum;
    const low = sp.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
    const high = sp.slice(22).reduce((a, b) => a + b, 0) / 10;
    lows.push(low);
    highs.push(high);
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const tilt = mean(lows) - mean(highs);
  // С фиксом ~0.10, без него ~0.28 — порог посередине, с запасом в обе стороны.
  assert.ok(Math.abs(tilt) < 0.2,
    `систематический наклон ${tilt.toFixed(2)}: правая сторона ниже левой`);

  // Худший покадровый перекос тоже не должен быть косой планкой.
  let worst = 0;
  for (let i = 0; i < lows.length; i++) worst = Math.max(worst, Math.abs(lows[i] - highs[i]));
  // С фиксом ~0.19, без него ~0.5 и больше.
  assert.ok(worst < 0.35, `максимальный перекос кадра ${worst.toFixed(2)}`);

  // И при этом спектр не плоский: форма должна быть.
  const sp = makeSampler(analysis)(analysis.duration / 2).spectrum;
  const mn = Math.min(...sp);
  const mx = Math.max(...sp);
  assert.ok(mx - mn > 0.25, `спектр выродился в плато: размах ${(mx - mn).toFixed(2)}`);
});

test('сэмплер отдаёт срез спектра без копии', async () => {
  const track = synthesizeTrack({ bars: 8 });
  const analysis = await analyze(toMono(track.channels), track.sampleRate);
  const s = makeSampler(analysis)(4);
  assert.ok(s.spectrum instanceof Float32Array);
  assert.equal(s.spectrum.length, EQ_BANDS);
  // Срез ссылается внутрь общей таблицы, а не на новый буфер.
  assert.equal(s.spectrum.buffer, analysis.spectrum.buffer);
});

test('спектр не даёт NaN на низком sample rate', async () => {
  // Регресс: граница верхней полосы могла стать ровно eqNyq, а массив магнитуд
  // кончается на eqNyq-1. На 16 кГц это давало NaN в спектре, NaN в
  // перцентильной нормировке и NaN в юниформе — пустые полосы эквалайзера.
  // 22050 — последняя частота, на которой старое поведение молчало, поэтому
  // проверяем ниже неё, а не только дефолтные 44100.
  for (const SRlow of [8000, 11025, 16000, 18000, 20000, 22050]) {
    const n = SRlow * 3;
    const tone = new Float32Array(n);
    for (let i = 0; i < n; i++) tone[i] = 0.7 * Math.sin((2 * Math.PI * 440 * i) / SRlow);
    const analysis = await analyze(tone, SRlow);

    let bad = 0;
    for (let i = 0; i < analysis.spectrum.length; i++) {
      const v = analysis.spectrum[i];
      if (!Number.isFinite(v) || v < 0 || v > 1) bad++;
    }
    assert.equal(bad, 0, `SR ${SRlow}: ${bad} некорректных значений`);

    // И нормировка не должна выродиться: на тональном сигнале спектр
    // обязан менять высоту между полосами, а не стать плоским.
    const spectrum = makeSampler(analysis)(1.5).spectrum;
    const distinct = new Set(Array.from(spectrum).map((v) => v.toFixed(2))).size;
    assert.ok(distinct >= 3, `SR ${SRlow}: спектр вырожденный, различных значений ${distinct}`);
  }
});

test('константа полос в шейдере совпадает с EQ_BANDS', async () => {
  // Размер юниформы зашит в GLSL. Если разойтись с dsp.js, рендер молча
  // загрузит нули и эквалайзер исчезнет без единой ошибки.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../web/js/shaders.js', import.meta.url), 'utf8');
  const match = source.match(/const int EQ_BANDS = (\d+);/);
  assert.ok(match, 'в шейдере не нашлась константа EQ_BANDS');
  assert.equal(Number(match[1]), EQ_BANDS);
});

test('темп не проваливается в половинную октаву на 150–190 BPM', async () => {
  for (const bpm of [150, 165, 170, 180, 188]) {
    const analysis = await analyze(clickTrack(bpm, 18), SR);
    assert.ok(Math.abs(analysis.bpm - bpm) <= 1.5, `${bpm} определён как ${analysis.bpm}`);
  }
});

test('190 BPM при низком sample rate не читается как 95', async () => {
  // На 22 050 Гц окно STFT даёт вдвое более грубое разрешение по частоте,
  // онсеты размазываются, и грубый перебор темпа садится на 95.5 — ровно
  // нижнюю октаву для 190. Удвоение при этом равно 191, то есть на 1 BPM
  // выше maxBpm: проверка октавы не должна из-за этого отказываться работать
  // и оставлять трек вдвое медленным.
  const SR_LOW = 22050;
  const bpm = 190;
  const n = Math.round(SR_LOW * 18);
  const out = new Float32Array(n);
  const period = (60 / bpm) * SR_LOW;
  for (let pos = 0; pos < n; pos += period) {
    const start = Math.round(pos);
    for (let k = 0; k < 900; k++) {
      const i = start + k;
      if (i >= n) break;
      const env = Math.exp(-k / 120);
      out[i] += env * Math.sin((2 * Math.PI * 110 * k) / SR_LOW) * 0.9;
    }
  }
  const analysis = await analyze(out, SR_LOW);
  assert.ok(Math.abs(analysis.bpm - bpm) <= 1.5, `${bpm} определён как ${analysis.bpm}`);
});

test('медленный темп не удваивается из-за слабых украшений', async () => {
  // бочка на четвертях, тихие хэты на восьмых: пульс остаётся на бочке
  const bpm = 92;
  const n = SR * 18;
  const out = new Float32Array(n);
  const eighth = (30 / bpm) * SR;
  for (let pos = 0, i = 0; pos < n; pos += eighth, i++) {
    const start = Math.round(pos);
    const isKick = i % 2 === 0;
    for (let k = 0; k < (isKick ? 1200 : 300); k++) {
      const j = start + k;
      if (j >= n) break;
      const env = Math.exp(-k / (isKick ? 140 : 40));
      out[j] += env * (isKick ? Math.sin((2 * Math.PI * 90 * k) / SR) * 0.9 : (k % 2 ? 0.05 : -0.05));
    }
  }
  const analysis = await analyze(out, SR);
  assert.ok(Math.abs(analysis.bpm - bpm) <= 2, `${bpm} определён как ${analysis.bpm}`);
});

test('gridContrast: события между долями видны как off', () => {
  const times = Float32Array.from([0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0]);
  const strengths = Float32Array.from([1, 1, 1, 1, 1, 1, 1, 1]);
  const onsets = { times, strengths };
  // 120 BPM: доля каждые 0.5 c — все события на долях
  const onGrid = gridContrast(onsets, 120);
  assert.ok(onGrid.on > 0.9, `on=${onGrid.on}`);
  assert.ok(onGrid.off < 0.2, `off=${onGrid.off}`);
  // 60 BPM: доля каждую секунду — половина событий оказывается между долями,
  // и их сила почти не уступает долевой. Именно этот признак разрешает
  // удвоение темпа.
  const offGrid = gridContrast(onsets, 60);
  assert.ok(offGrid.on > 0.9, `on=${offGrid.on}`);
  assert.ok(offGrid.off >= 0.5 * offGrid.on, `off=${offGrid.off} on=${offGrid.on}`);
});

test('онсеты не уезжают вперёд: центрирование окна', async () => {
  // клики ровно на 0.5/1.0/1.5 c — проверяем знаковое смещение
  const bpm = 120;
  const samples = clickTrack(bpm, 8);
  const analysis = await analyze(samples, SR);
  const devs = [];
  for (const t of [0.5, 1.0, 1.5, 2.0]) {
    let best = Infinity;
    for (const onset of analysis.onsets.times) {
      if (Math.abs(onset - t) < Math.abs(best)) best = onset - t;
    }
    devs.push(best);
  }
  devs.sort((a, b) => a - b);
  const median = devs[devs.length >> 1];
  // Клик начинается точно в момент t; допускаем ±25 мс и никакого
  // систематического опережения на пол-окна (~23 мс).
  assert.ok(Math.abs(median) <= 0.025, `медианное смещение ${(median * 1000).toFixed(1)} мс`);
});

test('тишина: темп 120 с нулевой уверенностью, без NaN', async () => {
  const silence = new Float32Array(SR * 6);
  const analysis = await analyze(silence, SR);
  assert.equal(analysis.bpm, 120);
  assert.equal(analysis.tempoConfidence, 0);
  assert.equal(analysis.sections.length, 1);
  assert.equal(analysis.onsets.times.length, 0);

  const sample = makeSampler(analysis)(analysis.duration / 2);
  for (const [key, value] of Object.entries(sample)) {
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key}=${value}`);
  }
});

test('неритмичный материал не выдаётся за ритм с высокой уверенностью', async () => {
  const tone = await analyze(sine(440, 8), SR);
  assert.ok(Number.isFinite(tone.bpm));
  assert.ok(tone.tempoConfidence < 0.3, `тон: уверенность ${tone.tempoConfidence}`);

  let seed = 12345;
  const rand = () => {
    seed ^= seed << 13; seed |= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed |= 0;
    return (seed >>> 0) / 2147483648 - 1;
  };
  const noise = Float32Array.from({ length: SR * 8 }, () => rand() * 0.5);
  const noiseAnalysis = await analyze(noise, SR);
  assert.ok(noiseAnalysis.tempoConfidence < 0.3, `шум: уверенность ${noiseAnalysis.tempoConfidence}`);
});

test('слишком короткий трек — понятная ошибка', async () => {
  await assert.rejects(() => analyze(sine(440, 1), SR), /короче двух секунд/);
});
