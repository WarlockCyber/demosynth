// app.js — сборка студии: загрузка трека, анализ, режиссура, рендер, экспорт.

import { analyze, makeSampler } from './dsp.js';
import { synthesizeTrack, toMono } from './synth.js';
import {
  buildDemo, PALETTES, SCENE_IDS, FX_IDS, EQ_STYLES, EQ_ORIENTATIONS, FLIGHT_SPEED, fxLabel,
} from './director.js';
import { DemoRenderer } from './renderer.js';
import { Overlay } from './overlay.js';
import { DemoRecorder, recorderSupported } from './recorder.js';

const $ = (id) => document.getElementById(id);

const els = {
  stage: $('stage'),
  stageWrap: $('stageWrap'),
  stageHint: $('stageHint'),
  play: $('play'),
  timeNow: $('timeNow'),
  timeTotal: $('timeTotal'),
  seek: $('seek'),
  fs: $('fs'),
  drop: $('drop'),
  file: $('file'),
  demoTrack: $('demoTrack'),
  trackName: $('trackName'),
  analysisBlock: $('analysisBlock'),
  bpm: $('bpm'),
  key: $('key'),
  sections: $('sections'),
  beats: $('beats'),
  timeline: $('timeline'),
  legend: $('legend'),
  seed: $('seed'),
  dice: $('dice'),
  sceneLock: $('sceneLock'),
  paletteLock: $('paletteLock'),
  fxToggles: $('fxToggles'),
  eqStyle: $('eqStyle'),
  eqOrient: $('eqOrient'),
  flightSpeed: $('flightSpeed'),
  flightValue: $('flightValue'),
  sceneList: $('sceneList'),
  record: $('record'),
  png: $('png'),
  json: $('json'),
  status: $('status'),
  progress: $('progress'),
  health: $('health'),
  fatal: $('fatal'),
};

const LABEL_COLORS = {
  intro: '#38506b',
  build: '#4a7f9e',
  groove: '#4f8f7f',
  peak: '#6ff2ff',
  breakdown: '#7a6fa8',
  outro: '#3d4a5c',
};

const state = {
  audio: null,
  gain: null,
  streamDest: null,
  buffer: null,
  analysis: null,
  demo: null,
  sampler: null,
  source: null,
  playing: false,
  offset: 0,
  startedAt: 0,
  pausedAt: 0,
  seed: null,
  sceneLock: '',
  paletteLock: '',
  // Ключи эффектора, выключенные вручную. Пустое множество — всё включено.
  fxOff: new Set(),
  // Эквалайзер поверх кадра: стиль и ось. 'off' — не рисуется.
  eqStyle: 'off',
  eqOrient: 'horizontal',
  // Множитель скорости полёта; действует только на сцену land.
  flightSpeed: FLIGHT_SPEED.default,
  // Доступен ли интерфейс (есть разобранный трек).
  uiEnabled: false,
  trackName: '',
  hud: false,
  recording: false,
  recordingName: '',
  lastRecordingError: '',
  playhead: null,
  lastTransportPaint: 0,
  frames: 0,
  ingestId: 0,
};

let renderer = null;
let overlay = null;
let recorder = null;
let ctx2d = null;

/* ------------------------------------------------------------------ boot */

function boot() {
  ctx2d = els.stage.getContext('2d', { alpha: false });
  if (!ctx2d) {
    fatal('2D-контекст недоступен: браузер совсем старый?');
    return;
  }

  try {
    renderer = new DemoRenderer();
  } catch (err) {
    fatal(`WebGL2 не поднялся: ${err.message}\n\nДемка без GPU не рисуется. Обновите браузер или включите аппаратное ускорение.`);
    return;
  }

  renderer.onContextChange = (kind, err) => {
    if (kind === 'lost') setStatus('потерян WebGL-контекст, жду восстановления…', 0);
    else if (kind === 'restored') setStatus('WebGL-контекст восстановлен', 1);
    else setStatus(`WebGL не восстановился: ${err?.message ?? 'неизвестная ошибка'} — перезагрузите страницу`, 0);
  };

  overlay = new Overlay();
  recorder = new DemoRecorder();
  recorder.onError = (err) => {
    state.lastRecordingError = err?.message ?? String(err);
    state.recording = false;
    els.record.textContent = '● записать видео';
    els.record.classList.remove('rec');
    setStatus(`запись прервалась: ${err.message}`, 0);
  };

  fillPalettes();
  fillScenes();
  fillFx();
  fillEq();
  bindEvents();
  fitStage();
  requestAnimationFrame(frame);

  if (!recorderSupported()) {
    els.record.disabled = true;
    els.record.title = 'MediaRecorder недоступен в этом браузере';
  }

  health();
}

function fatal(message) {
  els.fatal.hidden = false;
  els.fatal.textContent = message;
  console.error(message);
}

function health() {
  fetch('/api/health')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((data) => {
      els.health.textContent = `сервер: ${data.status} · v${data.version}`;
      els.health.style.color = 'rgba(157,255,60,0.7)';
    })
    .catch(() => {
      els.health.textContent = 'сервер: статический режим';
    });
}

/* --------------------------------------------------------------- helpers */

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function setStatus(text, progressValue = null) {
  els.status.textContent = text;
  if (progressValue !== null) setProgress(progressValue);
}

function setProgress(value) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  els.progress.style.width = `${pct.toFixed(1)}%`;
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'demo';
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function fillPalettes() {
  for (const palette of PALETTES) {
    const option = document.createElement('option');
    option.value = palette.id;
    option.textContent = palette.name.toLowerCase();
    els.paletteLock.appendChild(option);
  }
}

// Сцены берём из SCENE_IDS, а не дублируем списком в разметке: иначе новая
// сцена в шейдере молча не появляется в интерфейсе.
const SCENE_LABELS = {
  tunnel: 'туннель',
  warp: 'доменный варп',
  metaball: 'реймарч',
  grid: 'synthwave',
  kaleido: 'калейдоскоп',
  star: 'звёзды',
  plasma: 'плазма',
  moire: 'муар',
  helix: 'спираль',
  land: 'ландшафт',
};

function fillScenes() {
  for (const id of SCENE_IDS) {
    const option = document.createElement('option');
    option.value = id;
    const label = SCENE_LABELS[id];
    option.textContent = label ? `${id} — ${label}` : id;
    els.sceneLock.appendChild(option);
  }
}

// Список переключателей строится из FX_IDS, а не из разметки: эффектор и
// панель описываются одним списком, так что добавленный в него эффект сразу
// получает переключатель. Все включены по умолчанию — галочка снимается,
// чтобы эффект отключить.
const FX_LABELS = {
  glitch: 'глитч',
  pixel: 'пиксели',
  wave: 'волна',
  mirror: 'зеркало',
  quant: 'постеризация',
  interlace: 'интерлейс',
  hue: 'сдвиг цвета',
  strobe: 'строб',
};

function fillFx() {
  for (const id of FX_IDS) {
    const chip = document.createElement('label');
    chip.className = 'fxchip on disabled';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = id;
    input.checked = true;
    input.disabled = true;
    input.setAttribute('aria-label', `эффект ${FX_LABELS[id] ?? id}`);

    input.addEventListener('change', () => {
      chip.classList.toggle('on', input.checked);
      if (input.checked) state.fxOff.delete(id);
      else state.fxOff.add(id);
      rebuild();
    });

    chip.append(input, document.createTextNode(FX_LABELS[id] ?? id));
    els.fxToggles.appendChild(chip);
  }
}

// Эквалайзер: стили и оси берём из констант режиссёра, а не из разметки, по
// той же причине, что и эффектор, — список один на рендер и на интерфейс.
const EQ_STYLE_LABELS = {
  off: 'выкл',
  bars: 'полосы',
  led: 'светодиоды',
  area: 'силуэт',
  line: 'линия',
};
const EQ_ORIENT_LABELS = {
  horizontal: 'горизонтально',
  vertical: 'вертикально',
};

function fillEq() {
  els.eqStyle.innerHTML = '';
  for (const id of EQ_STYLES) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = EQ_STYLE_LABELS[id] ?? id;
    els.eqStyle.appendChild(option);
  }
  els.eqOrient.innerHTML = '';
  for (const id of EQ_ORIENTATIONS) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = EQ_ORIENT_LABELS[id] ?? id;
    els.eqOrient.appendChild(option);
  }
  els.eqStyle.value = state.eqStyle;
  els.eqOrient.value = state.eqOrient;
  els.flightSpeed.min = String(FLIGHT_SPEED.min);
  els.flightSpeed.max = String(FLIGHT_SPEED.max);
  els.flightSpeed.step = String(FLIGHT_SPEED.step);
  els.flightSpeed.value = String(state.flightSpeed);
  paintFlight();
  paintEqEnabled();
}

// Ось без включённого эквалайзера ничего не значит: держим её погашенной,
// чтобы интерфейс не обещал эффект, которого не будет.
// Ползунок скорости значит что-то только когда выбрана сцена land: в
// автопуле её нет, так что «land не выбран» = «контрол погашен».
function paintFlight() {
  const sel = els.sceneLock.value || state.sceneLock;
  const relevant = state.uiEnabled && sel === 'land';
  els.flightSpeed.disabled = !relevant;
  els.flightValue.textContent = `${state.flightSpeed.toFixed(2)}×`;
  els.flightSpeed.title = relevant
    ? 'скорость полёта над ландшафтом'
    : 'доступно для сцены land';
}

function paintEqEnabled() {
  els.eqStyle.disabled = !state.uiEnabled;
  els.eqOrient.disabled = !state.uiEnabled || state.eqStyle === 'off';
}

/* ---------------------------------------------------------------- audio */

function ensureAudio() {
  if (!state.audio) {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) throw new Error('Web Audio API недоступен');
    const audio = new AudioCtor({ latencyHint: 'interactive' });
    const gain = audio.createGain();
    gain.gain.value = 0.9;
    gain.connect(audio.destination);

    let streamDest = null;
    if (typeof audio.createMediaStreamDestination === 'function') {
      streamDest = audio.createMediaStreamDestination();
      gain.connect(streamDest);
    }
    state.audio = audio;
    state.gain = gain;
    state.streamDest = streamDest;
  }
  return state.audio;
}

function currentTime() {
  if (!state.buffer) return 0;
  if (!state.playing) return state.pausedAt;
  const elapsed = state.audio ? state.audio.currentTime - state.startedAt : 0;
  return Math.max(0, Math.min(state.buffer.duration, state.offset + Math.max(0, elapsed)));
}

function stopSource() {
  const source = state.source;
  state.source = null;
  if (!source) return;
  try {
    source.stop();
  } catch {
    /* уже остановлен */
  }
  try {
    source.disconnect();
  } catch {
    /* уже отключён */
  }
}

async function play() {
  if (!state.buffer) return;
  const audio = ensureAudio();
  if (audio.state === 'suspended') await audio.resume();

  stopSource();
  const duration = state.buffer.duration;
  let from = state.pausedAt;
  // В самом конце начинаем сначала — но с явным сообщением, а не молча.
  if (!Number.isFinite(from) || from >= duration - 0.05) from = 0;

  const source = audio.createBufferSource();
  source.buffer = state.buffer;
  source.connect(state.gain);
  source.onended = () => {
    if (state.source === source) onPlaybackEnded();
  };
  source.start(0, from);

  state.source = source;
  state.offset = from;
  state.startedAt = audio.currentTime;
  state.playing = true;
  paintPlaying();
}

function pause() {
  if (!state.playing) return;
  state.pausedAt = currentTime();
  state.playing = false;
  stopSource();
  paintPlaying();
  // Пауза во время записи означала бы «замёрзший» кадр в середине файла:
  // лучше закрыть запись на этом месте. finishRecording сам зовёт pause(),
  // но снимает флаг recording до вызова, так что рекурсии нет.
  if (state.recording) finishRecording();
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function seek(t) {
  const duration = state.buffer?.duration ?? 0;
  if (!duration) return;
  if (state.recording) finishRecording();
  const target = Math.max(0, Math.min(duration, t));
  const wasPlaying = state.playing;
  state.playing = false;
  stopSource();
  state.pausedAt = target;
  if (wasPlaying) play();
  else paintPlaying();
  paintTransport(target, true);
}

function onPlaybackEnded() {
  state.playing = false;
  state.source = null;
  state.pausedAt = state.buffer?.duration ?? 0;
  paintPlaying();
  if (state.recording) finishRecording();
}

function paintPlaying() {
  els.play.textContent = state.playing ? '❚❚ пауза' : '▶ играть';
  els.play.classList.toggle('playing', state.playing);
}

/* -------------------------------------------------------------- ingestion */

async function loadBuiltin() {
  els.drop.classList.remove('hot');
  setStatus('синтезирую демо-трек…', 0.02);
  await nextFrame();

  const track = synthesizeTrack();
  const audio = ensureAudio();
  const buffer = audio.createBuffer(track.channels.length, track.channels[0].length, track.sampleRate);
  track.channels.forEach((channel, i) => buffer.copyToChannel(channel, i));

  await ingest(buffer, track.name, toMono(track.channels), track.sampleRate);
}

async function loadFile(file) {
  if (!file) return;
  try {
    setStatus(`читаю ${file.name}…`, 0.03);
    const bytes = await file.arrayBuffer();
    const audio = ensureAudio();
    const buffer = await audio.decodeAudioData(bytes);
    if (buffer.duration < 2) throw new Error('трек короче двух секунд');
    await ingest(buffer, file.name, downmix(buffer), buffer.sampleRate);
  } catch (err) {
    console.error(err);
    setStatus(`не смог прочитать «${file.name}»: ${err.message}`, 0);
  }
}

function downmix(buffer) {
  const channels = buffer.numberOfChannels;
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) mono[i] += data[i];
  }
  const scale = 1 / Math.max(1, channels);
  for (let i = 0; i < mono.length; i++) mono[i] *= scale;
  return mono;
}

async function ingest(buffer, name, mono, sampleRate) {
  // Новый трек во время записи: старый файл писать бессмысленно.
  if (state.recording) await finishRecording();
  pause();

  const generation = ++state.ingestId;
  state.pausedAt = 0;
  state.seed = null;
  els.seed.value = '';
  setStatus('спектральный анализ…', 0.05);
  await nextFrame();

  let analysis;
  try {
    analysis = await analyze(mono, sampleRate, {
      yieldEvery: 128,
      onProgress: ({ phase, value }) => {
        if (generation !== state.ingestId) return;
        if (phase === 'stft') {
          setProgress(0.05 + value * 0.85);
          els.status.textContent = `спектральный анализ… ${Math.round(value * 100)}%`;
        } else if (phase === 'onsets') {
          setStatus('ищу онсеты…', 0.92);
        } else if (phase === 'tempo') {
          setStatus('определяю темп…', 0.96);
        }
      },
    });
  } catch (err) {
    // Неудачный анализ не должен оставить студию в полуразобранном виде:
    // старый трек мог быть уже остановлен, поэтому просто честно гасим транспорт.
    if (generation === state.ingestId) {
      state.analysis = null;
      state.demo = null;
      state.sampler = null;
      state.buffer = null;
      state.trackName = '';
      els.trackName.textContent = 'трек не загружен';
      els.analysisBlock.hidden = true;
      els.sceneList.innerHTML = '';
      els.timeTotal.textContent = '00:00';
      els.timeNow.textContent = '00:00';
      els.seek.value = '0';
      els.stageHint.hidden = false;
      enable(false);
      setStatus(`анализ не удался: ${err.message}`, 0);
    }
    throw err;
  }

  // Пока считали, пользователь мог загрузить другой трек — тогда этот результат лишний.
  if (generation !== state.ingestId) return;

  // Пока шёл анализ, старый трек оставался рабочим: пользователь мог нажать
  // play или запись. В момент подмены это надо разобрать, иначе кадры будут
  // от нового трека, а звук — от старого.
  if (state.recording) await finishRecording();
  const wasPlaying = state.playing;
  pause();
  stopSource();
  state.offset = 0;

  state.buffer = buffer;
  state.trackName = name;
  state.analysis = analysis;
  state.pausedAt = 0;
  state.sampler = makeSampler(analysis);
  els.seed.value = '';
  els.trackName.textContent = `${name} · ${formatTime(buffer.duration)}`;
  els.stageHint.hidden = true;
  els.timeTotal.textContent = formatTime(buffer.duration);
  els.timeNow.textContent = '00:00';
  els.seek.value = '0';

  state.seed = null;
  paintAnalysis();
  rebuild();
  enable(true);
  if (wasPlaying) play();
  else paintPlaying();
  setStatus(`готово: ${analysis.bpm.toFixed(1)} BPM · ${analysis.key.name} · ${analysis.sections.length} секций`, 1);
}

function enable(on) {
  state.uiEnabled = on;
  for (const el of [els.play, els.seek, els.seed, els.sceneLock, els.paletteLock, els.png, els.json]) {
    el.disabled = !on;
  }
  for (const chip of els.fxToggles.querySelectorAll('.fxchip')) {
    chip.classList.toggle('disabled', !on);
    chip.querySelector('input').disabled = !on;
  }
  paintEqEnabled();
  paintFlight();
  if (recorderSupported()) els.record.disabled = !on;
}

/* ------------------------------------------------------------------- UI */

function paintAnalysis() {
  const a = state.analysis;
  if (!a) return;
  els.analysisBlock.hidden = false;
  // Низкая уверенность — это честное «ритма не нашлось», а не точное число.
  els.bpm.textContent = a.tempoConfidence >= 0.3
    ? `${a.bpm.toFixed(1)}`
    : `≈${a.bpm.toFixed(1)}?`;
  els.bpm.title = `уверенность ${(a.tempoConfidence * 100).toFixed(0)}%`;
  els.key.textContent = a.key.name;
  els.sections.textContent = String(a.sections.length);
  els.beats.textContent = String(a.beats.length);
  els.timeTotal.textContent = formatTime(a.duration);
  paintTimeline();
}

function paintTimeline() {
  const { sections, duration } = state.analysis;
  els.timeline.innerHTML = '';
  for (const section of sections) {
    const seg = document.createElement('button');
    seg.type = 'button';
    const width = ((section.end - section.start) / duration) * 100;
    seg.className = `seg label-${section.label}`;
    seg.style.left = `${(section.start / duration) * 100}%`;
    seg.style.width = `${width}%`;
    seg.title = `${section.label} · ${section.start.toFixed(1)}–${section.end.toFixed(1)} c`;
    seg.setAttribute('aria-label', `${section.label}, ${formatTime(section.start)}`);
    if (width > 7) {
      const label = document.createElement('span');
      label.textContent = section.label;
      seg.appendChild(label);
    }
    seg.addEventListener('click', () => seek(section.start + 0.02));
    els.timeline.appendChild(seg);
  }
  const head = document.createElement('div');
  head.className = 'playhead';
  els.timeline.appendChild(head);
  state.playhead = head;

  els.legend.innerHTML = '';
  for (const [label, color] of Object.entries(LABEL_COLORS)) {
    const item = document.createElement('span');
    item.innerHTML = `<i style="background:${color}"></i>${label}`;
    els.legend.appendChild(item);
  }
}

function paintSceneList() {
  const demo = state.demo;
  if (!demo) return;
  els.sceneList.innerHTML = '';
  for (const shot of demo.scenes) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'shot';
    const fx = fxLabel(shot.fx);
    row.innerHTML = `<span class="t">${formatTime(shot.start)}</span><span class="s">${shot.scene}</span><span class="l">${shot.label}</span>`;
    row.title = fx.length ? `${shot.scene} · ${fx.join(' + ').toLowerCase()}` : shot.scene;
    row.setAttribute('aria-label',
      `${shot.scene}, ${shot.label}, ${formatTime(shot.start)}${fx.length ? `, эффекты: ${fx.join(', ')}` : ''}`);
    row.addEventListener('click', () => seek(shot.start + 0.02));
    els.sceneList.appendChild(row);
  }
}

function paintTransport(t, force = false) {
  const now = performance.now();
  if (!force && now - state.lastTransportPaint < 90) return;
  state.lastTransportPaint = now;
  const duration = state.buffer?.duration ?? 0;
  els.timeNow.textContent = formatTime(t);
  if (state.playhead && duration > 0) {
    state.playhead.style.left = `${Math.min(100, (t / duration) * 100)}%`;
  }
  if (document.activeElement !== els.seek && duration > 0) {
    els.seek.value = String(Math.round((t / duration) * 1000));
  }
}

/* ------------------------------------------------------------- rendering */

function fitStage() {
  if (!renderer) return;
  const cssWidth = els.stage.clientWidth || 1280;
  const cssHeight = els.stage.clientHeight || 720;
  renderer.resize(cssWidth, cssHeight, window.devicePixelRatio || 1);
  // Сравниваем обе размерности: при изменении только высоты (докнутые
  // инструменты разработчика, кламп max-height) ширина остаётся прежней,
  // и проверка по одной ширине оставила бы битмап старым.
  if (els.stage.width !== renderer.width || els.stage.height !== renderer.height) {
    els.stage.width = renderer.width;
    els.stage.height = renderer.height;
  }
}

function frame(now) {
  if (!renderer) return;
  state.frames++;

  const demo = state.demo;
  if (demo) {
    const t = Math.min(currentTime(), demo.duration);
    const sample = state.sampler(t);
    renderer.renderFrame(demo, t, sample);
    ctx2d.drawImage(renderer.canvas, 0, 0);
    overlay.draw(ctx2d, demo, t, {
      width: els.stage.width,
      height: els.stage.height,
      hud: state.hud,
    });
    paintTransport(t);
  } else {
    renderer.renderIdle(now);
    ctx2d.drawImage(renderer.canvas, 0, 0);
    overlay.draw(ctx2d, null, 0, { width: els.stage.width, height: els.stage.height });
  }

  requestAnimationFrame(frame);
}

function rebuild() {
  if (!state.analysis) return;
  state.demo = buildDemo(state.analysis, {
    seed: state.seed,
    scene: state.sceneLock || null,
    palette: state.paletteLock || null,
    source: state.trackName,
    fxOff: [...state.fxOff],
    eq: { style: state.eqStyle, orientation: state.eqOrient },
    flight: { speed: state.flightSpeed },
  });
  paintSceneList();
  setStatus(`демка собрана: ${state.demo.scenes.length} сцен · палитра ${state.demo.palette.name} · сид ${state.demo.seed}`, 1);
}

/* --------------------------------------------------------------- exports */

async function exportPng() {
  if (!state.demo) return;
  els.stage.toBlob((blob) => {
    if (!blob) {
      setStatus('кадр не получился: браузер не отдал PNG', 0);
      return;
    }
    download(blob, `${slug(state.demo.title)}-${state.demo.seed}.png`);
  }, 'image/png');
}

function exportScore() {
  if (!state.demo || !state.analysis) return;
  const a = state.analysis;
  const payload = {
    generator: 'demosynth',
    generatedFor: state.trackName,
    analysis: {
      duration: a.duration,
      bpm: a.bpm,
      tempoConfidence: a.tempoConfidence,
      key: a.key.name,
      beats: a.beats.length,
      onsets: a.onsets.times.length,
      sections: a.sections.map((s) => ({
        start: Number(s.start.toFixed(3)),
        end: Number(s.end.toFixed(3)),
        label: s.label,
        intensity: s.intensity,
        energy: Number(s.energy.toFixed(4)),
      })),
    },
    demo: state.demo,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  download(blob, `${slug(state.demo.title)}-${state.demo.seed}.score.json`);
}

async function toggleRecording() {
  if (state.recording || recorder.busy) {
    await finishRecording();
    return;
  }
  if (!state.demo) return;
  if (!state.streamDest) {
    setStatus('браузер не отдаёт аудиопоток: запись без звука невозможна', 0);
    return;
  }

  // Пишем с самого начала: перематываем и запускаем заново.
  pause();
  state.pausedAt = 0;
  try {
    recorder.start(els.stage, state.streamDest.stream, { fps: 60 });
  } catch (err) {
    setStatus(`запись не началась: ${err.message}`, 0);
    return;
  }

  state.recording = true;
  state.recordingName = `${slug(state.demo?.title ?? state.trackName ?? 'demo')}-${state.demo?.seed ?? 0}`;
  els.record.textContent = '■ остановить запись';
  els.record.classList.add('rec');
  setStatus('пишу видео в реальном времени…', 0);
  await play();
}

async function finishRecording() {
  if (!state.recording) return;
  // Сначала снимаем флаг: повторный вызов во время остановки не должен
  // запустить новую сессию поверх ещё не закрытой.
  state.recording = false;
  els.record.textContent = '● записать видео';
  els.record.classList.remove('rec');
  pause();

  let blob = null;
  try {
    blob = await recorder.stop();
  } catch (err) {
    setStatus(`запись прервалась: ${err.message}`, 0);
    return;
  }

  if (!blob || blob.size === 0) {
    setStatus('запись пустая — попробуйте ещё раз', 0);
    return;
  }
  // Имя зафиксировано на старте записи: трек мог смениться, пока шла запись,
  // и тогда state.demo уже относится к другому треку.
  const name = `${state.recordingName || 'demo'}.webm`;
  try {
    download(blob, name);
    setStatus(`видео готово: ${(blob.size / 1048576).toFixed(1)} МБ · ${name}`, 1);
  } catch (err) {
    setStatus(`видео записано (${(blob.size / 1048576).toFixed(1)} МБ), но не скачалось: ${err.message}`, 0);
  }
}

/* ---------------------------------------------------------------- events */

function bindEvents() {
  els.play.addEventListener('click', () => togglePlay());
  els.fs.addEventListener('click', () => toggleFullscreen());
  els.demoTrack.addEventListener('click', () => {
    loadBuiltin().catch((err) => {
      console.error(err);
      setStatus(`демо-трек не собрался: ${err.message}`, 0);
    });
  });
  els.file.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (file) loadFile(file);
    event.target.value = '';
  });

  els.drop.addEventListener('dragover', (event) => {
    event.preventDefault();
    els.drop.classList.add('hot');
  });
  els.drop.addEventListener('dragleave', () => els.drop.classList.remove('hot'));
  els.drop.addEventListener('drop', (event) => {
    event.preventDefault();
    els.drop.classList.remove('hot');
    const file = event.dataTransfer?.files?.[0];
    if (file) loadFile(file);
  });

  els.seek.addEventListener('input', () => {
    const duration = state.buffer?.duration ?? 0;
    seek((Number(els.seek.value) / 1000) * duration);
  });

  els.seed.addEventListener('change', () => {
    const raw = els.seed.value.trim();
    state.seed = raw === '' ? null : Number(raw) >>> 0;
    rebuild();
  });

  els.dice.addEventListener('click', () => {
    state.seed = Math.floor(Math.random() * 0xffffffff) >>> 0;
    els.seed.value = String(state.seed);
    rebuild();
  });

  els.sceneLock.addEventListener('change', () => {
    state.sceneLock = els.sceneLock.value;
    paintFlight();
    rebuild();
  });

  els.paletteLock.addEventListener('change', () => {
    state.paletteLock = els.paletteLock.value;
    rebuild();
  });

  els.flightSpeed.addEventListener('input', () => {
    state.flightSpeed = Number(els.flightSpeed.value);
    paintFlight();
    rebuild();
  });

  els.eqStyle.addEventListener('change', () => {
    state.eqStyle = els.eqStyle.value;
    paintEqEnabled();
    rebuild();
  });

  els.eqOrient.addEventListener('change', () => {
    state.eqOrient = els.eqOrient.value;
    rebuild();
  });

  els.record.addEventListener('click', () => toggleRecording());
  els.png.addEventListener('click', () => exportPng());
  els.json.addEventListener('click', () => exportScore());

  // перетаскивание в любое место окна
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => {
    // Зона уже обработала этот drop — включая случаи, когда файл упал на
    // её текст, а не на саму рамку.
    if (els.drop.contains(event.target)) return;
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) loadFile(file);
  });

  window.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    // Пробел на сфокусированной кнопке — это её активация, а не транспорт.
    if (event.code === 'Space' && event.target instanceof Element
        && event.target.closest('button, a, [role="button"]')) return;
    if (event.code === 'Space') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'f' || event.key === 'F') {
      toggleFullscreen();
    } else if (event.key === 'h' || event.key === 'H') {
      state.hud = !state.hud;
    } else if (event.key === 'r' || event.key === 'R') {
      if (!els.record.disabled) toggleRecording();
    } else if (event.key === 's' || event.key === 'S') {
      els.dice.click();
    }
  });

  document.addEventListener('fullscreenchange', () => {
    fitStage();
    setTimeout(fitStage, 80);
  });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => fitStage()).observe(els.stage);
  } else {
    window.addEventListener('resize', fitStage);
  }
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.();
  } else {
    els.stage.requestFullscreen?.().catch(() => {});
  }
}

// Для автотестов и отладки из консоли.
window.__demosynth = {
  state,
  loadBuiltin,
  loadFile,
  rebuild,
  play,
  pause,
  seek,
  toggleRecording,
  get demo() { return state.demo; },
  get analysis() { return state.analysis; },
  get renderer() { return renderer; },
  get recorder() { return recorder; },
};

boot();
