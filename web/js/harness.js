// harness.js — безголовая проверка конвейера: синтез трека → анализ →
// режиссура → кадр. Пишет отчёт в #result и в document.title, чтобы
// headless-браузер мог отдать доказательства без ручного участия.
//
// Параметры: ?t=12&w=1280&h=720&frames=90&warmup=1.5&scene=land&speed=2
//
// frames/warmup задают, сколько кадров прокрутить перед снимком: фидбек
// должен устояться. Для галереи хватает ~30 кадров (0.86^30 ≈ 1 % остатка),
// а на программном растеризаторе 91 кадр 1280×720 — это минуты.

import { synthesizeTrack, toMono } from './synth.js';
import { analyze, makeSampler } from './dsp.js';
import { buildDemo, sceneAtTime, FX_PRESETS, fxLabel, FLIGHT_SPEED } from './director.js';
import { DemoRenderer } from './renderer.js';
import { Overlay } from './overlay.js';
import { probeFrames } from './probe.js';

const params = new URLSearchParams(location.search);

// Мусор в параметре не должен доезжать до расчётов как NaN: цикл
// `for (i = 0; i <= NaN; i++)` не выполнится ни разу, и страница честно
// отрапортует ok:true про чёрный кадр, который никто не рисовал.
function clamped(raw, fallback, lo, hi) {
  // Пустая строка — это тоже «параметр не задан»: Number('') === 0, и без
  // этой ветки `?frames=` дал бы два кадра вместо дефолтных девяноста,
  // то есть кадр без устоявшегося фидбека.
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(lo, Math.min(hi, value));
}

// Всё, что уходит в рендер или в снимок, проходит через clamped: `?t=abc`
// раньше давал NaN во всех координатах кадра, а `?w=abc` — канвас 0×0.
const time = clamped(params.get('t'), 12, 0, 3600);
const width = Math.round(clamped(params.get('w'), 1280, 64, 3840));
const height = Math.round(clamped(params.get('h'), 720, 64, 2160));
const frames = Math.round(clamped(params.get('frames'), 90, 2, 240));
const warmup = clamped(params.get('warmup'), 1.5, 0, 6);
const clean = params.get('clean') === '1';
const sceneLock = params.get('scene') ?? '';
const paletteLock = params.get('palette') ?? '';
const fxLock = params.get('fx') ?? '';
// Эквалайзер в harness: те же параметры, что и в панели, чтобы галерея
// могла снимать стили без запуска студии.
const eqLock = params.get('eq') ?? 'off';
// Скорость полёта для галереи: та же настройка, что в панели, и тот же
// диапазон — из FLIGHT_SPEED, а не второй копией чисел.
const flightLock = clamped(params.get('speed'), FLIGHT_SPEED.default, FLIGHT_SPEED.min, FLIGHT_SPEED.max);
const eqOrientLock = params.get('eqo') === 'vertical' ? 'vertical' : 'horizontal';

// Порог «кадр живой». Тот же смысл, что у e2e: сцена, отдавшая ровную
// темноту, — это не демка, а сломанный шейдер, и рапортовать про неё ok
// нельзя. Порог мягкий: интро и аутро намеренно тёмные.
const MIN_MEAN_LUMA = 2;
const MIN_NON_BLACK_PCT = 8;

if (clean) document.getElementById('result').hidden = true;

const result = document.getElementById('result');
const stage = document.getElementById('stage');
stage.width = width;
stage.height = height;

function report(payload) {
  const json = JSON.stringify(payload, null, 2);
  result.textContent = json;
  document.title = payload.ok ? `HARNESS OK t=${time}` : `HARNESS FAIL: ${payload.error}`;
  console.log(json);
}

try {
  const t0 = performance.now();
  const track = synthesizeTrack();
  const mono = toMono(track.channels);
  const tSynth = performance.now();
  const analysis = await analyze(mono, track.sampleRate);
  const tAnalyze = performance.now();
  const demo = buildDemo(analysis, {
    source: 'harness-demo-track.wav',
    scene: sceneLock || null,
    palette: paletteLock || null,
    eq: { style: eqLock, orientation: eqOrientLock },
    flight: { speed: flightLock },
  });
  if (fxLock && FX_PRESETS[fxLock]) {
    const weights = FX_PRESETS[fxLock];
    // Веса ровно как в пресете: иначе скриншот эффекта показывает не эффект,
    // а его смесь с музыкой момента.
    for (const shot of demo.scenes) {
      shot.fx = { ...weights };
      shot.fxExact = true;
    }
  }

  const sampler = makeSampler(analysis);
  void sampler; // сэмплер создаёт probeFrames: здесь он не нужен
  const renderer = new DemoRenderer();
  renderer.resize(width, height, 1);

  const ctx = stage.getContext('2d', { alpha: false });
  const overlay = new Overlay();

  // Прокручиваем полторы секунды кадров к целевому моменту: фидбек должен
  // устояться так же, как при живом воспроизведении.
  const stats = probeFrames(renderer, demo, time, {
    analysis,
    frames,
    warmup,
  });

  ctx.drawImage(renderer.canvas, 0, 0, width, height);
  overlay.draw(ctx, demo, time, { width, height, hud: true });

  // «Живой кадр» — проверяемое утверждение, а не пожелание: страница,
  // которую README предлагает как способ убедиться, что сцена не стала
  // чёрным экраном, обязана сама сказать, когда он чёрный.
  const alive = stats.mean >= MIN_MEAN_LUMA && stats.nonBlackPct >= MIN_NON_BLACK_PCT;
  const verdict = alive ? {} : {
    error: `кадр мёртвый: meanLuma ${stats.mean}, nonBlackPct ${stats.nonBlackPct}`,
  };

  report({
    ...verdict,
    ok: alive,
    time,
    renderedFrames: frames + 1,
    params: { frames, warmup },
    renderer: {
      width: renderer.width,
      height: renderer.height,
      hdr: renderer.hdr,
      webgl2: true,
    },
    audio: {
      duration: Number(track.duration.toFixed(2)),
      bpmTrue: track.bpm,
      bpmDetected: analysis.bpm,
      tempoConfidence: Number(analysis.tempoConfidence.toFixed(3)),
      key: analysis.key.name,
      beats: analysis.beats.length,
      onsets: analysis.onsets.times.length,
      sections: analysis.sections.map((s) => `${s.label}@${s.start.toFixed(1)}-${s.end.toFixed(1)}`),
    },
    demo: {
      seed: demo.seed,
      palette: demo.palette.name,
      scenes: demo.scenes.map((s) => `${s.scene}@${s.start.toFixed(1)}`),
      flashes: demo.flashes.length,
      sceneAtFrame: sceneAtTime(demo.scenes, time)?.scene,
      fxAtFrame: fxLabel(sceneAtTime(demo.scenes, time)?.fx ?? {}),
    },
    fx: fxLock && FX_PRESETS[fxLock] ? { preset: fxLock, weights: FX_PRESETS[fxLock] } : null,
    eq: demo.eq,
    flight: demo.flight,
    alive,
    pixels: {
      meanLuma: stats.mean,
      stdLuma: stats.std,
      nonBlackPct: stats.nonBlackPct,
      distinctColorBuckets: stats.buckets,
      signature: stats.signature,
    },
    timingMs: {
      synth: Math.round(tSynth - t0),
      analyze: Math.round(tAnalyze - tSynth),
    },
  });
} catch (err) {
  report({ ok: false, error: String(err && err.message ? err.message : err), stack: String(err && err.stack) });
}
