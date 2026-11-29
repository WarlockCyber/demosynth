// probe.js — измерение кадра. Общий инструмент для harness и e2e:
// прогнать серию кадров (фидбек должен устояться, как при живом
// воспроизведении), затем снять статистику пикселей.
//
// Нужен, чтобы «эффект работает» было проверяемым утверждением, а не
// впечатлением от скриншота.

import { makeSampler } from './dsp.js';

const IDLE_SAMPLE = Object.freeze({
  bass: 0.32, low: 0.3, mid: 0.22, high: 0.2, energy: 0.42,
  beat: 0, barProgress: 0, centroid: 0.3,
});

/**
 * Статистика canvasa: яркость, разброс, доля непустых пикселей, число
 * цветовых корзин и подпись 8×8 в RGB — по ней видно, изменился ли кадр.
 *
 * Подпись именно цветная: поворот оттенка почти не меняет яркость, и по
 * серой сетке такой эффект выглядел бы «ничего не сделал».
 */
export function canvasStats(source, { width = 320 } = {}) {
  const w = Math.max(8, Math.min(width, source.width));
  const h = Math.max(8, Math.round((w * source.height) / Math.max(1, source.width)));
  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  const ctx = scratch.getContext('2d', { alpha: false });
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  let sum = 0;
  let sumSq = 0;
  let nonBlack = 0;
  const buckets = new Set();
  const CELLS = 8;
  const cells = new Float64Array(CELLS * CELLS * 3);
  const counts = new Float64Array(CELLS * CELLS);

  const count = data.length / 4;
  for (let i = 0, px = 0; i < data.length; i += 4, px++) {
    const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sum += luma;
    sumSq += luma * luma;
    if (luma > 8) nonBlack++;
    buckets.add(((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4));

    const x = px % w;
    const y = (px / w) | 0;
    const cell = Math.min(CELLS - 1, ((y * CELLS) / h) | 0) * CELLS
      + Math.min(CELLS - 1, ((x * CELLS) / w) | 0);
    cells[cell * 3] += data[i];
    cells[cell * 3 + 1] += data[i + 1];
    cells[cell * 3 + 2] += data[i + 2];
    counts[cell]++;
  }

  const mean = sum / count;
  return {
    mean: round(mean),
    std: round(Math.sqrt(Math.max(0, sumSq / count - mean * mean))),
    nonBlackPct: round((nonBlack / count) * 100),
    buckets: buckets.size,
    signature: Array.from(cells, (value, i) => round(value / Math.max(1, counts[(i / 3) | 0]))),
  };
}

/**
 * Обнуляет оба HDR-таргета. Без этого фидбек тянет предыдущую сцену в
 * измеряемый кадр: при feed≈0.86 после десяти кадров остаётся ещё ~19 %
 * старой картинки, и «мёртвая» сцена пройдёт проверку на живой кадр.
 */
export function clearTargets(renderer) {
  const gl = renderer.gl;
  if (!gl || renderer.contextLost) return;
  const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  for (const target of [renderer.read, renderer.write, renderer.fx]) {
    if (!target) continue;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
}

/**
 * Прогоняет серию кадров к моменту t и возвращает статистику последнего.
 * Без analysis сэмплер отдаёт ровный «средний» набор значений.
 */
export function probeFrames(renderer, demo, t, {
  analysis = null, frames = 40, warmup = 1.2, fresh = false,
} = {}) {
  if (fresh) clearTargets(renderer);
  const sampler = analysis ? makeSampler(analysis) : () => IDLE_SAMPLE;
  const start = Math.max(0, t - warmup);
  const step = (t - start) / Math.max(1, frames);
  for (let i = 0; i <= frames; i++) {
    const at = start + i * step;
    renderer.renderFrame(demo, at, sampler(at));
  }
  return canvasStats(renderer.canvas);
}

/** Пиксели кадра в уменьшенном виде — для честного попиксельного сравнения. */
export function captureFrame(renderer, { width = 240 } = {}) {
  const source = renderer.canvas;
  const w = Math.max(8, Math.min(width, source.width));
  const h = Math.max(8, Math.round((w * source.height) / Math.max(1, source.width)));
  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  const ctx = scratch.getContext('2d', { alpha: false, willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

/** Прогнать кадры и вернуть пиксели последнего. */
export function probePixels(renderer, demo, t, options = {}) {
  const { analysis = null, frames = 16, warmup = 1.2, width = 240, fresh = true } = options;
  if (fresh) clearTargets(renderer);
  const sampler = analysis ? makeSampler(analysis) : () => IDLE_SAMPLE;
  const start = Math.max(0, t - warmup);
  const step = (t - start) / Math.max(1, frames);
  for (let i = 0; i <= frames; i++) {
    const at = start + i * step;
    renderer.renderFrame(demo, at, sampler(at));
  }
  return captureFrame(renderer, { width });
}

/**
 * Средняя попиксельная разница двух кадров по RGB, 0..255.
 * Сравнение по пикселям, а не по усреднённым ячейкам: постеризация и
 * глитч меняют высокие частоты, которые усреднение съедает.
 */
export function pixelDiff(a, b) {
  if (!a || !b || a.data.length !== b.data.length) return Infinity;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    sum += Math.abs(a.data[i] - b.data[i])
      + Math.abs(a.data[i + 1] - b.data[i + 1])
      + Math.abs(a.data[i + 2] - b.data[i + 2]);
    count += 3;
  }
  return round(sum / Math.max(1, count));
}

/** Насколько две подписи кадра различаются: 0 — одинаково, 255 — предел. */
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return round(sum / a.length);
}

function round(v) {
  return Math.round(v * 100) / 100;
}
