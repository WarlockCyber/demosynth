// director.js — «режиссёр». Превращает разбор музыки в партитуру демки:
// какие сцены когда, в какой палитре, с какой камерой и какие титры.
//
// Всё детерминировано: один трек + один сид + один набор отключённых
// эффектов = одна и та же демка. Это принципиально — демо должно быть
// воспроизводимым, иначе это не демо, а скринсейвер.

import { NOTE_NAMES } from './dsp.js';

export const SCENE_IDS = Object.freeze([
  'tunnel', 'warp', 'metaball', 'grid', 'kaleido', 'star',
  'plasma', 'moire', 'helix', 'land',
]);

// Сцены, которые режиссёр сам не ставит: только вручную из панели. Ландшафт
// тяжёлый и узнаваемый — в автопул его не пускаем, чтобы он не выпадал
// случайно посреди абстрактного клипа.
export const MANUAL_SCENES = Object.freeze(['land']);

// Сцены, которые не реагируют на музыку: рендерер подаёт им нулевой сэмпл
// и без вспышек, поэтому кадр зависит только от времени. Это не «тихая
// музыка», а именно отсутствие связи: полёт идёт ровно, сколько бы ни было
// баса в треке.
export const MUSICLESS_SCENES = Object.freeze(['land']);

export const PALETTES = Object.freeze([
  { id: 'amber', name: 'C64 AMBER', colors: ['#07060c', '#ffb347', '#ff5a3c', '#ffe6b0'], warm: true },
  { id: 'ember', name: 'EMBER', colors: ['#100404', '#ff2e2e', '#ff9d00', '#ffe9c9'], warm: true },
  { id: 'acid', name: 'ACID', colors: ['#04120a', '#9dff3c', '#00e0a4', '#e9ffd0'], warm: true },
  { id: 'vapor', name: 'VAPOR', colors: ['#0a0b1e', '#ff4fd8', '#6ff2ff', '#f5e6ff'], warm: false },
  { id: 'borealis', name: 'BOREALIS', colors: ['#02080f', '#1ea7ff', '#39ffd0', '#c9f4ff'], warm: false },
  { id: 'mono', name: 'MONOCHROME', colors: ['#050505', '#f2f2f2', '#8a8a8a', '#ffffff'], warm: false },
  // Натуральные палитры — шесть остановок вместо четырёх:
  //   [небо в зените, дымка у горизонта, листва, камень, тёплая трава, снег].
  // Четырёх остановок не хватало: одна рампа не может быть одновременно
  // синим небом и зелёной листвой, и ландшафт выходил монохромным.
  // Остановки идут по смыслу, а не по яркости — небо тёмное, дымка светлая,
  // листва снова тёмная. Абстрактные сцены читают ту же рампу как градиент.
  { id: 'forest', name: 'NORTH WOODS', colors: ['#0f3a52', '#9fd4d8', '#1f7a3c', '#7a6a52', '#d9b35c', '#f6fbf0'], warm: true },
  { id: 'alpine', name: 'HIGH ALPINE', colors: ['#0a2d5c', '#b7dcff', '#2a7d4e', '#726d68', '#e0c17a', '#ffffff'], warm: false },
  { id: 'desert', name: 'DUNE', colors: ['#1f3f6e', '#ffcf94', '#8a6a2e', '#b8752f', '#f2c46a', '#fff3d0'], warm: true },
  { id: 'dusk', name: 'GOLDEN HOUR', colors: ['#2a1450', '#ff8a3d', '#4a352c', '#8a4636', '#ffb066', '#ffe6bc'], warm: true },
  { id: 'lagoon', name: 'TROPIC', colors: ['#053a52', '#8ff0e0', '#12734a', '#6a8060', '#e8d277', '#f2fffc'], warm: false },
  { id: 'glacier', name: 'ICE', colors: ['#082b52', '#c2e4fa', '#1f5a66', '#6b808f', '#d6e8f0', '#ffffff'], warm: false },
]);

// Стартовые настройки камеры и фидбека для каждой сцены.
const SCENE_BASE = Object.freeze({
  tunnel: { zoom: 1.0, rot: 0.34, warp: 0.35, feed: 0.86 },
  warp: { zoom: 1.3, rot: 0.06, warp: 0.95, feed: 0.82 },
  metaball: { zoom: 0.82, rot: 0.18, warp: 0.3, feed: 0.74 },
  grid: { zoom: 1.15, rot: 0.0, warp: 0.2, feed: 0.88 },
  kaleido: { zoom: 1.0, rot: 0.55, warp: 0.5, feed: 0.78 },
  star: { zoom: 1.0, rot: 0.14, warp: 0.3, feed: 0.93 },
  plasma: { zoom: 0.9, rot: 0.05, warp: 0.4, feed: 0.86 },
  moire: { zoom: 1.0, rot: 0.25, warp: 0.25, feed: 0.84 },
  helix: { zoom: 0.66, rot: 0.1, warp: 0.3, feed: 0.8 },
  // Фидбек низкий: быстрая камера иначе размазывает горы в кашу.
  // Крена нет намеренно: камера не поворачивает, она смотрит вдоль оси и
  // сносит вбок. Накопленный rot · t (было 0.02) уводил горизонт тем сильнее,
  // чем дольше играет трек: за 4 минуты — на 34°. У полёта над рельефом
  // горизонт обязан оставаться горизонтом.
  land: { zoom: 0.95, rot: 0.0, warp: 0.0, feed: 0.0 },
});

// Какие сцены уместны для какой части формы.
export const SCENES_FOR_LABEL = Object.freeze({
  intro: ['star', 'helix', 'warp'],
  build: ['tunnel', 'grid', 'plasma'],
  groove: ['tunnel', 'metaball', 'grid', 'kaleido', 'plasma', 'moire'],
  peak: ['metaball', 'kaleido', 'tunnel', 'grid', 'moire', 'plasma'],
  breakdown: ['warp', 'helix', 'grid', 'star', 'moire'],
  outro: ['star', 'helix', 'warp'],
});

// Базовые веса эффектов по части формы. Эффектор получает их как «характер»
// шота: брейкдаун — туман и зеркало, пик — глитч и постеризация, интро и
// аутро — почти чистая картинка.
const FX_BY_LABEL = Object.freeze({
  intro: { wave: 0.14, glitch: 0.0, pixel: 0.0, mirror: 0.0, quant: 0.0, interlace: 0.0, hue: 0.0 },
  build: { wave: 0.2, glitch: 0.12, pixel: 0.0, mirror: 0.0, quant: 0.0, interlace: 0.1, hue: 0.04 },
  groove: { wave: 0.08, glitch: 0.06, pixel: 0.0, mirror: 0.0, quant: 0.0, interlace: 0.0, hue: 0.04 },
  peak: { wave: 0.16, glitch: 0.4, pixel: 0.12, mirror: 0.0, quant: 0.12, interlace: 0.2, hue: 0.1 },
  breakdown: { wave: 0.5, glitch: 0.04, pixel: 0.28, mirror: 0.6, quant: 0.08, interlace: 0.08, hue: 0.08 },
  outro: { wave: 0.24, glitch: 0.0, pixel: 0.12, mirror: 0.2, quant: 0.04, interlace: 0.0, hue: 0.03 },
});

const FX_KEYS = Object.freeze(['glitch', 'pixel', 'wave', 'mirror', 'quant', 'interlace']);

// Всё, что можно отключить вручную в панели «режиссура». hue — не вес, а угол
// поворота оттенка, strobe — не вес партитуры, а добавка от вспышки: оба
// живут в том же проходе эффектора, но вне FX_KEYS, и гасятся тем же способом.
export const FX_IDS = Object.freeze([...FX_KEYS, 'hue', 'strobe']);

// Эквалайзер поверх кадра — не эффектор: он не ломает картинку, а рисует
// поверх неё, поэтому живёт отдельным полем партитуры и не смешивается
// с весами эффектов. Стиль — форма стоек, ориентация — вдоль какой оси.
export const EQ_STYLES = Object.freeze(['off', 'bars', 'led', 'area', 'line']);
export const EQ_ORIENTATIONS = Object.freeze(['horizontal', 'vertical']);

// Скорость полёта над ландшафтом — множитель поверх темпа. 1.0 значит «как
// задумано»: камера проходит одно и то же расстояние за один бит. Диапазон
// ограничен, потому что на 0.25 камера почти висит, а на 9 рельеф проносится
// быстрее, чем глаз успевает прочитать: горы мелькают, кадр читается как
// тряска. Верхняя граница — «быстрый клип», а не «сломанный полёт».
export const FLIGHT_SPEED = Object.freeze({ min: 0.25, max: 9, step: 0.05, default: 1 });

// Пресеты для отладки и скриншотов: имя → веса эффектора.
export const FX_PRESETS = Object.freeze({
  none: {},
  glitch: { glitch: 0.95 },
  pixel: { pixel: 0.9 },
  mirror: { mirror: 1.0 },
  wave: { wave: 0.95 },
  quant: { quant: 0.95 },
  interlace: { interlace: 1.0 },
  hue: { hue: 3.14159 },
});

const GREETINGS = [
  'Complex', 'Farbrausch', 'Conspiracy', 'ASD', 'Haujobb',
  'Mercury', 'Andromeda', 'MFX', 'Quite', 'Elite', 'Fairlight',
];

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hexToRgb(hex) {
  const v = hex.replace('#', '');
  return [
    parseInt(v.slice(0, 2), 16) / 255,
    parseInt(v.slice(2, 4), 16) / 255,
    parseInt(v.slice(4, 6), 16) / 255,
  ];
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

function jitter(rng, value, amount) {
  return value * (1 + (rng() * 2 - 1) * amount);
}

/**
 * Собирает партитуру демки.
 *
 * @param {object} analysis результат analyze()
 * @param {object} [options]
 * @param {number} [options.seed] сид; null/undefined — из отпечатка трека
 * @param {string} [options.scene] зафиксировать сцену (id из SCENE_IDS)
 * @param {string} [options.palette] зафиксировать палитру (id из PALETTES)
 * @param {string} [options.title] заголовок вместо имени файла
 * @param {string} [options.source] подпись источника («track.mp3»)
 * @param {string[]|Set<string>} [options.fxOff] ключи эффектора из FX_IDS,
 *   которые надо выключить; мусор и неизвестные ключи игнорируются
 */
export function buildDemo(analysis, options = {}) {
  const {
    seed = null,
    scene: lockedScene = null,
    palette: lockedPalette = null,
    title = null,
    source = 'unknown source',
    fxOff = null,
    eq = null,
    flight = null,
  } = options;

  const seedValue = (seed ?? analysis.seed ?? 1) >>> 0;
  const rng = mulberry32(seedValue ^ 0x9e3779b9);
  const palette = choosePalette(analysis, rng, lockedPalette);
  const scenes = layoutScenes(analysis, rng, lockedScene);
  const mutedFx = normalizeFxOff(fxOff);
  applyFxOff(scenes, mutedFx);
  const flashes = layoutFlashes(analysis, scenes);
  const text = layoutText({ analysis, scenes, title, source, seedValue, palette });
  const duration = analysis.duration;

  return {
    // Новая версия схемы: добавлено demo.fxOff, потребителю мало знать
    // только version.
    version: 2,
    seed: seedValue,
    title: text.title,
    source,
    duration,
    bpm: analysis.bpm,
    key: analysis.key.name,
    palette,
    scenes,
    flashes,
    text,
    fxOff: mutedFx,
    eq: normalizeEq(eq),
    flight: normalizeFlight(flight),
    stats: {
      sections: analysis.sections.length,
      onsets: analysis.onsets.times.length,
      lowOnsets: analysis.lowOnsets.times.length,
      beats: analysis.beats.length,
      tempoConfidence: analysis.tempoConfidence,
    },
  };
}

export function choosePalette(analysis, rng, lockedPalette = null) {
  if (lockedPalette) {
    const found = PALETTES.find((p) => p.id === lockedPalette);
    if (found) return materializePalette(found, rng);
  }
  const cool = analysis.key.minor;
  const pool = PALETTES.filter((p) => p.warm !== cool);
  const chosen = pick(rng, pool.length ? pool : PALETTES);
  return materializePalette(chosen, rng);
}

function materializePalette(def, rng) {
  // Небольшая вариация яркости: палитра одного сида не выглядит «униформой».
  const lift = 0.9 + rng() * 0.25;
  return {
    id: def.id,
    name: def.name,
    colors: def.colors.map((hex, i) => {
      const rgb = hexToRgb(hex);
      if (i === 0) return rgb; // фон не трогаем
      return rgb.map((c) => Math.min(1, c * lift));
    }),
  };
}

/** Раскладка сцен: секции музыки → шоты по 4 такта, без повторов подряд. */
export function layoutScenes(analysis, rng, lockedScene = null) {
  const { bpm, duration, sections } = analysis;
  const barSec = (60 / bpm) * 4;
  const shots = [];

  for (let si = 0; si < sections.length; si++) {
    const section = sections[si];
    const span = section.end - section.start;
    // Шот — 4 такта, но не короче 5 c и не длиннее самой секции.
    const target = Math.max(5, barSec * 4);
    const count = Math.max(1, Math.round(span / target));
    const shotLen = span / count;

    for (let k = 0; k < count; k++) {
      const start = section.start + k * shotLen;
      const end = Math.min(duration, k === count - 1 ? section.end : start + shotLen);
      if (end - start < 0.4) continue;
      shots.push({
        start,
        end,
        label: section.label,
        intensity: section.intensity,
        // Первый шот секции несёт её характер, дальше — вариации.
        primary: k === 0,
        scene: null,
      });
    }
  }

  let previous = null;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    // Ручные сцены отфильтровываются на месте, а не только отсутствием в
    // пулах: иначе правка пула тихо втягивает тяжёлый ландшафт в автопул.
    const pool = (SCENES_FOR_LABEL[shot.label] ?? SCENES_FOR_LABEL.groove)
      .filter((id) => !MANUAL_SCENES.includes(id));
    let scene;
    if (lockedScene && SCENE_IDS.includes(lockedScene)) {
      scene = lockedScene;
    } else {
      // Кандидаты без повтора предыдущей сцены; если пул исчерпан — повторяем.
      const fresh = pool.filter((s) => s !== previous);
      const candidates = fresh.length ? fresh : pool;
      // Первый шот секции задаёт характер, но не обязан быть первым в
      // списке: иначе последние сцены пула не выпадали бы никогда.
      const primaryPool = candidates.slice(0, Math.min(3, candidates.length));
      scene = shot.primary ? pick(rng, primaryPool) : pick(rng, candidates);
      // Пики после брейкдауна бьют «тяжёлыми» сценами.
      if (shot.primary && shot.label === 'peak' && previous && shots[i - 1]?.label === 'breakdown') {
        scene = lockedScene && SCENE_IDS.includes(lockedScene) ? lockedScene : 'metaball';
      }
    }
    shot.scene = scene;
    previous = scene;
  }

  // Параметры камеры: база сцены + интенсивность + детерминированный шум.
  const out = shots.map((shot) => {
    const base = SCENE_BASE[shot.scene] ?? SCENE_BASE.tunnel;
    const heat = 0.55 + shot.intensity * 0.65;
    // Сцене без музыки не достаётся и эффектор: веса идут из секции трека,
    // то есть глитч на пике — это та же привязка к музыке, только через FX.
    // Свой rng-разброс всё равно тратим, чтобы сид вёл себя одинаково.
    const fxRaw = fxForLabel(shot.label, shot.intensity, rng);
    const fx = MUSICLESS_SCENES.includes(shot.scene)
      ? Object.fromEntries(Object.keys(fxRaw).map((k) => [k, 0]))
      : fxRaw;
    return {
      fx,
      start: round3(shot.start),
      end: round3(shot.end),
      scene: shot.scene,
      label: shot.label,
      intensity: shot.intensity,
      zoom: round3(jitter(rng, base.zoom, 0.08)),
      rot: round3(jitter(rng, base.rot * heat, 0.25)),
      warp: round3(jitter(rng, base.warp * (0.6 + shot.intensity * 0.8), 0.2)),
      feed: round3(Math.min(0.96, jitter(rng, base.feed, 0.03))),
      shift: round3(rng()),
      cut: true,
    };
  });

  return out.length ? out : [{
    start: 0, end: duration, scene: 'warp', label: 'groove', intensity: 0.6,
    zoom: 1.2, rot: 0.1, warp: 0.8, feed: 0.9, shift: 0.3, cut: true,
  }];
}

/** Вспышки: на старте шота — сильная, на сильных битах — слабая. */
export function layoutFlashes(analysis, scenes) {
  const flashes = [];
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    flashes.push({ t: s.start, amp: i === 0 ? 0.25 : 0.5 + s.intensity * 0.5, decay: 5.5 });
  }
  const beats = analysis.beats;
  const period = 60 / analysis.bpm;
  for (let i = 0; i < beats.length; i++) {
    if (i % 4 !== 0) continue;
    const t = beats[i];
    const scene = sceneAtTime(scenes, t);
    if (!scene || scene.label === 'intro' || scene.label === 'outro') continue;
    flashes.push({ t, amp: 0.08 + scene.intensity * 0.12, decay: 9 });
  }
  // Держим плотность вспышек разумной: не больше ~4 в секунду.
  flashes.sort((a, b) => a.t - b.t);
  const filtered = [];
  for (const f of flashes) {
    const last = filtered[filtered.length - 1];
    if (last && f.t - last.t < period / 4 && f.amp <= last.amp) continue;
    filtered.push(f);
  }
  return filtered;
}

export function layoutText({ analysis, scenes, title, source, seedValue, palette }) {
  const name = title || prettifyName(source);
  const sectionTitles = [];
  let index = 0;
  let lastStart = -Infinity;
  for (const shot of scenes) {
    if (shot.start - lastStart < 0.5) continue;
    lastStart = shot.start;
    index++;
    sectionTitles.push({
      t: shot.start,
      index,
      scene: shot.scene,
      label: shot.label,
      text: `${String(index).padStart(2, '0')} // ${shot.scene.toUpperCase()}`,
    });
  }

  const credits = [
    { text: 'DEMOSYNTH', weight: 'big' },
    { text: name, weight: 'mid' },
    { text: `${analysis.bpm.toFixed(1)} BPM · ${analysis.key.name} · seed ${seedValue}`, weight: 'small' },
    { text: `${scenes.length} scenes · ${analysis.sections.length} sections · ${analysis.onsets.times.length} onsets`, weight: 'small' },
    { text: '', weight: 'small' },
    { text: 'greetings to the scene —', weight: 'small' },
    ...chunk(GREETINGS, 4).map((line) => ({ text: line.join('  ·  '), weight: 'small' })),
    { text: '', weight: 'small' },
    { text: 'and to everyone still watching the loading screen.', weight: 'small' },
  ];

  return {
    title: name,
    subtitle: `${analysis.bpm.toFixed(1)} BPM // ${analysis.key.name} // ${palette.name}`,
    sectionTitles,
    credits,
    // Кредиты идут по последней секции формы: раньше — значит спорить с музыкой.
    creditsAt: creditsStart(analysis),
  };
}

/**
 * Веса эффектора для шота. База зависит от части формы, дальше — детермини-
 * рованный разброс: два пика подряд не должны ломать кадр одинаково.
 */
export function fxForLabel(label, intensity, rng) {
  const base = FX_BY_LABEL[label] ?? FX_BY_LABEL.groove;
  const heat = 0.6 + intensity * 0.7;
  const out = {};
  for (const key of FX_KEYS) {
    const value = base[key] ?? 0;
    out[key] = value > 0 ? round3(clamp01(jitter(rng, value * heat, 0.3))) : 0;
  }
  const hue = base.hue ?? 0;
  out.hue = hue > 0 ? round3(jitter(rng, hue * heat, 0.35)) : 0;

  // Зеркало и постеризация — приёмы, а не фон: на большинстве шотов их нет.
  // Иначе кадр каждый раз складывается в мандалу и сцены перестают
  // отличаться друг от друга.
  if (out.mirror > 0 && rng() > 0.45) out.mirror = 0;
  if (out.quant > 0 && rng() > 0.3) out.quant = 0;
  return out;
}

/** Человекочитаемый список активных эффектов шота — для титров и HUD. */
export function fxLabel(fx = {}) {
  const names = [];
  for (const key of FX_KEYS) {
    if ((fx[key] ?? 0) > 0.25) names.push(key.toUpperCase());
  }
  if (Math.abs(fx.hue ?? 0) > 0.5) names.push('HUE');
  return names;
}

/**
 * Настройки эквалайзера. Как и блокировки сцены, мусор не роняет сборку:
 * неизвестный стиль — это выключенный эквалайзер, а не исключение.
 */
/**
 * Настройки полёта. Как и всё остальное в блокировках, мусор не роняет
 * сборку: неизвестное или нечисловое значение — это номинал.
 */
function normalizeFlight(value) {
  const { min, max, default: fallback } = FLIGHT_SPEED;
  const raw = value !== null && typeof value === 'object' ? value.speed : value;
  // null и пустая строка — это «не задано», а не ноль: Number(null) === 0,
  // и без этой ветки умолчание превращалось бы в минимальную скорость.
  const n = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  const speed = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  return { speed: Math.round(speed * 100) / 100 };
}

function normalizeEq(value) {
  const style = value && EQ_STYLES.includes(value.style) ? value.style : 'off';
  const orientation = value && EQ_ORIENTATIONS.includes(value.orientation)
    ? value.orientation : 'horizontal';
  return { style, orientation };
}

/**
 * Ключи эффектора, которые пользователь выключил вручную. Неизвестные ключи
 * отбрасываются — партитура должна описывать только то, что действительно
 * гасится, иначе экспорт и интерфейс будут расходиться.
 */
function normalizeFxOff(value) {
  if (!value) return [];
  // Итерируемое — массив или Set. Всё остальное (true, число, объект) — это
  // мусор в аргументе, и падать из-за него buildDemo не должен: остальная
  // режиссура так же молча игнорирует неизвестный scene или palette.
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'object' && typeof value[Symbol.iterator] === 'function') list = [...value];
  else return [];
  return FX_IDS.filter((key) => list.includes(key));
}

/**
 * Отключение — это нулевой вес в самой партитуре, а не флаг, который рендер
 * обязан помнить: так HUD, экспорт партитуры и скриншоты видят одно и то же.
 */
function applyFxOff(scenes, fxOff) {
  if (!fxOff.length) return;
  for (const shot of scenes) {
    if (!shot.fx) continue;
    for (const key of fxOff) if (key in shot.fx) shot.fx[key] = 0;
  }
}

export function sceneAtTime(scenes, t) {
  for (let i = 0; i < scenes.length; i++) {
    if (t >= scenes[i].start && t < scenes[i].end) return scenes[i];
  }
  return scenes[scenes.length - 1] ?? null;
}

/** Суммарная вспышка в момент t: экспоненциально гаснущая сумма импульсов. */
export function flashAt(flashes, t) {
  let sum = 0;
  for (let i = flashes.length - 1; i >= 0; i--) {
    const f = flashes[i];
    if (f.t > t) continue;
    const age = t - f.t;
    if (age > 1.2) break;
    sum += f.amp * Math.exp(-age * f.decay);
  }
  return Math.min(1.2, sum);
}

/** Начало титров: за 3 такта до конца последней секции, но не раньше 70%. */
export function creditsStart(analysis) {
  const barSec = (60 / analysis.bpm) * 4;
  const last = analysis.sections[analysis.sections.length - 1];
  const fromSection = last ? last.start : analysis.duration;
  const earliest = analysis.duration * 0.7;
  const latest = analysis.duration - Math.min(3, analysis.duration * 0.05);
  return Math.max(earliest, Math.min(fromSection - barSec, latest));
}

function prettifyName(source) {
  const base = String(source).split('/').pop().replace(/\.[a-z0-9]+$/i, '');
  return base.replace(/[_-]+/g, ' ').trim().toUpperCase() || 'UNTITLED TRANSMISSION';
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

export { NOTE_NAMES };
