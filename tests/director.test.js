// tests/director.test.js — партитура: детерминизм, покрытие таймлайна, блокировки.
import test from 'node:test';
import assert from 'node:assert/strict';

import { analyze } from '../web/js/dsp.js';
import { synthesizeTrack, toMono } from '../web/js/synth.js';
import {
  buildDemo, flashAt, sceneAtTime, PALETTES, SCENE_IDS, mulberry32, hexToRgb,
  FX_PRESETS, FX_IDS, fxForLabel, fxLabel, EQ_STYLES, EQ_ORIENTATIONS, MANUAL_SCENES, SCENES_FOR_LABEL,
  MUSICLESS_SCENES, FLIGHT_SPEED,
} from '../web/js/director.js';
import { TEMPO_MIN_BPM, TEMPO_MAX_BPM } from '../web/js/dsp.js';

const analysis = await analyze(toMono(synthesizeTrack().channels), 44100);

test('один трек + один сид = одна и та же демка', () => {
  const a = buildDemo(analysis, { source: 'track.mp3' });
  const b = buildDemo(analysis, { source: 'track.mp3' });
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('разные сиды дают разные демки', () => {
  const signatures = new Set();
  for (let seed = 1; seed <= 6; seed++) {
    const demo = buildDemo(analysis, { seed });
    signatures.add(`${demo.palette.id}|${demo.scenes.map((s) => s.scene).join(',')}`);
  }
  assert.ok(signatures.size >= 3, `всего ${signatures.size} уникальных раскладок из 6`);
});

test('партитура покрывает таймлайн без дыр и пересечений', () => {
  const demo = buildDemo(analysis, { seed: 7 });
  assert.equal(demo.scenes[0].start, 0);
  assert.ok(Math.abs(demo.scenes[demo.scenes.length - 1].end - analysis.duration) < 0.01);

  for (let i = 0; i < demo.scenes.length; i++) {
    const scene = demo.scenes[i];
    assert.ok(scene.end > scene.start, `пустая сцена ${i}`);
    assert.ok(SCENE_IDS.includes(scene.scene), `неизвестная сцена ${scene.scene}`);
    if (i > 0) {
      assert.ok(Math.abs(demo.scenes[i - 1].end - scene.start) < 0.01, `разрыв перед сценой ${i}`);
      assert.notEqual(demo.scenes[i - 1].scene, scene.scene, `повтор сцены подряд на ${i}`);
    }
  }
});

test('сцена и палитра фиксируются по запросу', () => {
  const demo = buildDemo(analysis, { scene: 'kaleido', palette: 'amber' });
  assert.ok(demo.scenes.every((s) => s.scene === 'kaleido'));
  assert.equal(demo.palette.id, 'amber');
  // У абстрактных четыре остановки, у естественных шесть.
  assert.ok([4, 6].includes(demo.palette.colors.length), `остановок ${demo.palette.colors.length}`);
  for (const color of demo.palette.colors) {
    assert.equal(color.length, 3);
    for (const channel of color) assert.ok(channel >= 0 && channel <= 1);
  }
});

test('неизвестная блокировка не ломает сборку', () => {
  const demo = buildDemo(analysis, { scene: 'nope', palette: 'nope' });
  assert.ok(SCENE_IDS.includes(demo.scenes[0].scene));
  assert.ok(PALETTES.some((p) => p.id === demo.palette.id));
});

test('вспышки в пределах трека и затухают', () => {
  const demo = buildDemo(analysis, { seed: 11 });
  assert.ok(demo.flashes.length > 0);
  for (const flash of demo.flashes) {
    assert.ok(flash.t >= 0 && flash.t <= analysis.duration);
    assert.ok(flash.amp > 0 && flash.amp <= 1.2);
  }
  const first = demo.flashes[1];
  assert.ok(flashAt(demo.flashes, first.t) > flashAt(demo.flashes, first.t + 0.4));
});

test('сцены следуют форме трека: интро — спокойная сцена', () => {
  const demo = buildDemo(analysis, { seed: 3 });
  const intro = demo.scenes[0];
  assert.equal(intro.label, 'intro');
  assert.ok(['star', 'warp'].includes(intro.scene), `интро началось с ${intro.scene}`);

  const afterBreakdown = demo.scenes.find((s, i) => i > 0 && demo.scenes[i - 1].label === 'breakdown' && s.label === 'peak');
  if (afterBreakdown) assert.equal(afterBreakdown.scene, 'metaball');
});

test('титры: подпись на каждую сцену, кредиты в конце', () => {
  const demo = buildDemo(analysis, { seed: 5 });
  assert.equal(demo.text.sectionTitles.length, demo.scenes.length);
  assert.ok(demo.text.credits.length > 5);
  assert.ok(demo.text.creditsAt > analysis.duration * 0.5);
  assert.ok(demo.text.creditsAt < analysis.duration);
  assert.match(demo.text.subtitle, /\d+\.\d BPM/);
});

test('короткий трек не ломает режиссёра', async () => {
  const short = await analyze(toMono(synthesizeTrack({ bars: 6 }).channels), 44100);
  const demo = buildDemo(short);
  assert.ok(demo.scenes.length >= 1);
  assert.ok(demo.scenes[demo.scenes.length - 1].end <= short.duration + 0.01);
  assert.ok(sceneAtTime(demo.scenes, 0) !== null);
});

test('эффектор: веса в диапазоне и детерминированы', () => {
  const a = buildDemo(analysis, { seed: 9 });
  const b = buildDemo(analysis, { seed: 9 });
  for (let i = 0; i < a.scenes.length; i++) {
    const fx = a.scenes[i].fx;
    assert.ok(fx, `у шота ${i} нет весов эффектора`);
    assert.deepEqual(fx, b.scenes[i].fx, 'веса должны быть воспроизводимы');
    for (const key of ['glitch', 'pixel', 'wave', 'mirror', 'quant', 'interlace']) {
      assert.ok(Number.isFinite(fx[key]), `${key} не число`);
      assert.ok(fx[key] >= 0 && fx[key] <= 1, `${key}=${fx[key]} вне диапазона`);
    }
    assert.ok(Number.isFinite(fx.hue) && Math.abs(fx.hue) < Math.PI);
  }
});

test('эффектор: пик ломает кадр глитчем, брейкдаун — волной', () => {
  const demo = buildDemo(analysis, { seed: 4 });
  const peaks = demo.scenes.filter((s) => s.label === 'peak');
  const breakdowns = demo.scenes.filter((s) => s.label === 'breakdown');
  assert.ok(peaks.length > 0 && breakdowns.length > 0);
  for (const shot of peaks) {
    assert.ok(shot.fx.glitch > 0.2, `пик без глитча: ${shot.fx.glitch}`);
  }
  for (const shot of breakdowns) {
    assert.ok(shot.fx.wave > 0.25, `брейкдаун без волны: ${shot.fx.wave}`);
  }
});

test('эффектор: интро и аутро почти чистые', () => {
  const demo = buildDemo(analysis, { seed: 6 });
  const calm = demo.scenes.filter((s) => s.label === 'intro' || s.label === 'outro');
  assert.ok(calm.length > 0);
  for (const shot of calm) {
    assert.ok(shot.fx.glitch === 0, `на спокойной части глитч: ${shot.fx.glitch}`);
    assert.ok(shot.fx.quant <= 0.1, `на спокойной части постеризация: ${shot.fx.quant}`);
  }
});

test('fxLabel называет только заметные эффекты', () => {
  assert.deepEqual(fxLabel({}), []);
  assert.deepEqual(fxLabel({ glitch: 0.1, wave: 0.05 }), []);
  assert.deepEqual(fxLabel({ glitch: 0.5, wave: 0.4, hue: 2 }), ['GLITCH', 'WAVE', 'HUE']);
  assert.deepEqual(fxLabel({ mirror: 1, pixel: 0.9 }), ['PIXEL', 'MIRROR']);
});

test('пресеты эффектора пригодны для отладки', () => {
  assert.ok(FX_PRESETS.none);
  assert.deepEqual(FX_PRESETS.none, {});
  for (const [name, weights] of Object.entries(FX_PRESETS)) {
    for (const [key, value] of Object.entries(weights)) {
      assert.ok(['glitch', 'pixel', 'wave', 'mirror', 'quant', 'interlace', 'hue'].includes(key),
        `пресет ${name}: неизвестный ключ ${key}`);
      assert.ok(value > 0 && value <= 3.2, `пресет ${name}: вес ${key}=${value}`);
    }
  }
});

test('fxForLabel: разброс есть, но характер сохраняется', () => {
  const rng = mulberry32(11);
  const a = fxForLabel('peak', 0.9, rng);
  const b = fxForLabel('peak', 0.9, rng);
  assert.notDeepEqual(a, b, 'два вызова с разным состоянием PRNG должны отличаться');
  assert.ok(a.glitch > 0.2 && b.glitch > 0.2, 'глитч на пике обязан быть');
});

test('эффект отключается нулевым весом, остальные не трогаются', () => {
  const base = buildDemo(analysis, { seed: 7 });
  const off = buildDemo(analysis, { seed: 7, fxOff: ['glitch', 'hue'] });
  // Предпосылка: в базовой партитуре глитч действительно есть, иначе тест
  // прошёл бы на пустом месте.
  assert.ok(base.scenes.some((s) => s.fx.glitch > 0), 'глитч должен присутствовать до отключения');
  for (const shot of off.scenes) {
    assert.equal(shot.fx.glitch, 0, 'глитч выключен во всех шотах');
    assert.equal(shot.fx.hue, 0, 'hue выключен во всех шотах');
  }
  assert.deepEqual(off.fxOff, ['glitch', 'hue']);

  // Отключение эффектов не должно переставлять сцены или менять прочие веса.
  assert.deepEqual(off.scenes.map((s) => s.scene), base.scenes.map((s) => s.scene));
  for (let i = 0; i < base.scenes.length; i++) {
    for (const key of ['pixel', 'wave', 'mirror', 'quant', 'interlace']) {
      assert.equal(off.scenes[i].fx[key], base.scenes[i].fx[key], `шот ${i}: ${key} изменился`);
    }
  }
});

test('отключение всех эффектов даёт чистую партитуру', () => {
  const demo = buildDemo(analysis, { seed: 7, fxOff: FX_IDS });
  assert.deepEqual(demo.fxOff, [...FX_IDS]);
  assert.deepEqual([...new Set(demo.scenes.flatMap((s) => fxLabel(s.fx)))], []);
});

test('неизвестный ключ в fxOff игнорируется, детерминизм сохраняется', () => {
  const a = buildDemo(analysis, { seed: 3, fxOff: ['nope', 'glitch'] });
  const b = buildDemo(analysis, { seed: 3, fxOff: ['glitch', 'nope', 'glitch'] });
  assert.deepEqual(a.fxOff, ['glitch'], 'в партитуру попадает только известный ключ');
  assert.deepEqual(a, b, 'порядок и дубликаты fxOff не меняют результат');
});

test('мусор в fxOff не ломает сборку', () => {
  // Публичный аргумент: мусор здесь — та же категория, что неизвестный
  // scene в блокировке, то есть игнорируется, а не роняет весь разбор.
  for (const junk of [true, 0, '', {}, 'glitch', ['nope'], null, undefined]) {
    const demo = buildDemo(analysis, { seed: 5, fxOff: junk });
    assert.deepEqual(demo.fxOff, [], `fxOff=${JSON.stringify(junk)}`);
  }
  // Set — допустимый аргумент, не только массив.
  assert.deepEqual(buildDemo(analysis, { seed: 5, fxOff: new Set(['glitch']) }).fxOff, ['glitch']);
});

test('эквалайзер: по умолчанию выключен, стиль и ось проходят в партитуру', () => {
  const off = buildDemo(analysis, { seed: 4 });
  assert.deepEqual(off.eq, { style: 'off', orientation: 'horizontal' });

  const bars = buildDemo(analysis, { seed: 4, eq: { style: 'bars', orientation: 'vertical' } });
  assert.deepEqual(bars.eq, { style: 'bars', orientation: 'vertical' });

  // Эквалайзер переживает пересборку по сиду и не трогает сцены.
  const sameSeed = buildDemo(analysis, { seed: 4, eq: { style: 'led' } });
  assert.deepEqual(sameSeed.scenes.map((s) => s.scene), off.scenes.map((s) => s.scene));
  assert.deepEqual(sameSeed.eq, { style: 'led', orientation: 'horizontal' });
});

test('эквалайзер: мусор в стиле и оси не ломает сборку', () => {
  for (const junk of [null, undefined, 'bars', 42, {}, { style: 'nope' }, { style: EQ_STYLES[0] }]) {
    const demo = buildDemo(analysis, { seed: 3, eq: junk });
    assert.ok(EQ_STYLES.includes(demo.eq.style), `style=${demo.eq.style} из ${JSON.stringify(junk)}`);
    assert.ok(EQ_ORIENTATIONS.includes(demo.eq.orientation));
  }
  const badOrient = buildDemo(analysis, { seed: 3, eq: { style: 'bars', orientation: 'diag' } });
  assert.equal(badOrient.eq.orientation, 'horizontal');
});

test('скорость полёта: по умолчанию номинал, блокировка не трогает раскладку', () => {
  const base = buildDemo(analysis, { seed: 9 });
  assert.deepEqual(base.flight, { speed: 1 });

  // Множитель — настройка показа, а не режиссуры: сцены и палитра те же.
  const fast = buildDemo(analysis, { seed: 9, flight: { speed: 2 } });
  assert.deepEqual(fast.flight, { speed: 2 });
  assert.deepEqual(fast.scenes, base.scenes);
  assert.deepEqual(fast.palette, base.palette);

  // Число принимается наравне с объектом — так проще звать из консоли.
  assert.deepEqual(buildDemo(analysis, { seed: 9, flight: 0.5 }).flight, { speed: 0.5 });
});

test('скорость полёта: мусор и выход за диапазон не ломают сборку', () => {
  const { min, max } = FLIGHT_SPEED;
  assert.equal(FLIGHT_SPEED.default, 1);
  // «Не задано» — это номинал, а не ноль и не минимум (Number(null) === 0).
  for (const junk of [null, undefined, '', 'abc', {}, [], NaN]) {
    const demo = buildDemo(analysis, { seed: 3, flight: junk });
    assert.equal(demo.flight.speed, 1, `flight=${JSON.stringify(junk)}`);
  }
  // Явные числа клампятся по краям, а не отбрасываются.
  assert.equal(buildDemo(analysis, { seed: 3, flight: { speed: 0.1 } }).flight.speed, min);
  assert.equal(buildDemo(analysis, { seed: 3, flight: { speed: 99 } }).flight.speed, max);
  assert.equal(buildDemo(analysis, { seed: 3, flight: { speed: -3 } }).flight.speed, min);
  // Округление до сотых: ползунок ходит шагом 0.05 и показывает 1.00×.
  assert.equal(buildDemo(analysis, { seed: 3, flight: { speed: 1.234 } }).flight.speed, 1.23);
});

test('скорость полёта: кламп в шейдере совпадает с FLIGHT_SPEED', async () => {
  // Шейдер не импортирует JS-константы, поэтому диапазон продублирован
  // строкой. Если одно число поменяют, а другое забудут, ползунок на краю
  // будет обещать скорость, которую шейдер срежет молча.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../web/js/shaders.js', import.meta.url), 'utf8');
  const clamp = src.match(/clamp\(uFlight, ([\d.]+), ([\d.]+)\)/);
  assert.ok(clamp, 'в шейдере не нашлось clamp(uFlight, …)');
  assert.equal(Number(clamp[1]), FLIGHT_SPEED.min);
  assert.equal(Number(clamp[2]), FLIGHT_SPEED.max);
  // Ползунок ходит по тем же границам: иначе он не достал бы до края.
  assert.ok(FLIGHT_SPEED.default >= FLIGHT_SPEED.min && FLIGHT_SPEED.default <= FLIGHT_SPEED.max);
  assert.ok(FLIGHT_SPEED.step > 0 && FLIGHT_SPEED.step < FLIGHT_SPEED.max - FLIGHT_SPEED.min);
});

test('каждая сцена достижима на реальном треке', () => {
  // Регресс: helix одно время стоял последним в пулах, и первый (primary)
  // шот секции всегда брал candidates[0] — сцена не выпадала ни разу.
  const seen = new Set();
  for (let seed = 1; seed <= 120; seed++) {
    for (const shot of buildDemo(analysis, { seed }).scenes) seen.add(shot.scene);
  }
  const auto = SCENE_IDS.filter((id) => !MANUAL_SCENES.includes(id));
  assert.ok(auto.length >= 9, `автопул подозрительно мал: ${auto.length}`);
  const missing = auto.filter((id) => !seen.has(id));
  assert.deepEqual(missing, [], `не выпали за 120 сидов: ${missing.join(', ')}`);
  // Ручные сцены не должны появляться сами: они тяжёлые и узнаваемые.
  const leaked = MANUAL_SCENES.filter((id) => seen.has(id));
  assert.deepEqual(leaked, [], `ручные сцены выпали автоматически: ${leaked.join(', ')}`);
});

test('сцены распределены, а не одна на всё', () => {
  const counts = new Map();
  for (let seed = 1; seed <= 60; seed++) {
    for (const shot of buildDemo(analysis, { seed }).scenes) {
      counts.set(shot.scene, (counts.get(shot.scene) ?? 0) + 1);
    }
  }
  const auto = SCENE_IDS.length - MANUAL_SCENES.length;
  assert.equal(counts.size, auto, `использовано ${counts.size} из ${auto} автоматических сцен`);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  // ни одна сцена не должна занимать больше половины шотов
  for (const [id, count] of counts) {
    assert.ok(count / total < 0.5, `${id} занимает ${Math.round((count / total) * 100)}% шотов`);
  }
});

test('ландшафт ставится только вручную', () => {
  // Автопулы его не содержат...
  assert.ok(Object.keys(SCENES_FOR_LABEL).length >= 6, 'автопулы не описаны');
  for (const [label, pool] of Object.entries(SCENES_FOR_LABEL)) {
    assert.ok(!pool.includes('land'), `land попал в автопул секции ${label}`);
  }
  // ...но по блокировке он доступен и звучит во всех шотах.
  const demo = buildDemo(analysis, { seed: 9, scene: 'land' });
  assert.deepEqual([...new Set(demo.scenes.map((s) => s.scene))], ['land']);
  assert.ok(SCENE_IDS.includes('land'));
  assert.ok(MANUAL_SCENES.includes('land'));
});

test('каждой сцене хватает настроек камеры, экспозиции и подписи', async () => {
  // Регресс: сцена без записи в SCENE_BASE берёт базу туннеля, без
  // SCENE_GAIN — экспозицию 1.0, без подписи — сырой id в селекте.
  // Ни одно из этих падений не видно в юнит-тестах режиссёра, поэтому
  // проверяем согласованность списков напрямую.
  const { readFile } = await import('node:fs/promises');
  const renderer = await readFile(new URL('../web/js/renderer.js', import.meta.url), 'utf8');
  const app = await readFile(new URL('../web/js/app.js', import.meta.url), 'utf8');
  const gainBlock = renderer.slice(renderer.indexOf('const SCENE_GAIN'), renderer.indexOf('});', renderer.indexOf('const SCENE_GAIN')));
  const labelsBlock = app.slice(app.indexOf('const SCENE_LABELS'), app.indexOf('};', app.indexOf('const SCENE_LABELS')));
  for (const id of SCENE_IDS) {
    assert.ok(gainBlock.includes(`${id}:`), `SCENE_GAIN без сцены ${id}`);
    assert.ok(labelsBlock.includes(`${id}:`), `SCENE_LABELS без сцены ${id}`);
    // Блокировка сцены должна давать базу камеры, а не проваливаться в tunnel.
    const demo = buildDemo(analysis, { seed: 2, scene: id });
    assert.ok(demo.scenes.every((s) => s.scene === id), `сцена ${id} не зафиксировалась`);
    assert.ok(Number.isFinite(demo.scenes[0].zoom) && demo.scenes[0].zoom > 0, `${id}: zoom`);
    assert.ok(Number.isFinite(demo.scenes[0].feed), `${id}: feed`);
  }
});

test('сцены без привязки к музыке перечислены явно', () => {
  assert.ok(MUSICLESS_SCENES.includes('land'), 'ландшафт должен быть без музыки');
  for (const id of MUSICLESS_SCENES) {
    assert.ok(SCENE_IDS.includes(id), `MUSICLESS_SCENES: неизвестная сцена ${id}`);
  }
  // Ландшафт не должен при этом попасть в автопулы (он ручной).
  for (const id of MUSICLESS_SCENES) {
    for (const [label, pool] of Object.entries(SCENES_FOR_LABEL)) {
      assert.ok(!pool.includes(id), `пул ${label} содержит ${id}`);
    }
  }
});

test('темп трека доезжает до партитуры (для скорости пролёта)', async () => {
  // Скорость полёта в land пропорциональна demo.bpm. Если bpm не попадает в
  // партитуру или теряется, пролёт перестаёт следовать темпу молча.
  const demo = buildDemo(analysis, { seed: 5, scene: 'land' });
  assert.equal(typeof demo.bpm, 'number');
  assert.ok(Math.abs(demo.bpm - analysis.bpm) < 1e-9, `bpm ${demo.bpm}`);
  assert.ok(demo.bpm > 60 && demo.bpm < 200);

  // Кламп в шейдере обязан быть шире диапазона определителя темпа, иначе
  // быстрый или медленный трек полетит не в своём темпе.
  const { readFile } = await import('node:fs/promises');
  const shaderSrc = await readFile(new URL('../web/js/shaders.js', import.meta.url), 'utf8');
  const clamp = shaderSrc.match(/clamp\(uBpm, ([\d.]+), ([\d.]+)\)/);
  assert.ok(clamp, 'в шейдере не нашлось clamp(uBpm, …)');
  const lo = Number(clamp[1]);
  const hi = Number(clamp[2]);
  assert.ok(lo < TEMPO_MIN_BPM, `нижний кламп ${lo} не ниже ${TEMPO_MIN_BPM}`);
  assert.ok(hi > TEMPO_MAX_BPM, `верхний кламп ${hi} не выше ${TEMPO_MAX_BPM}`);
});

test('крен кадра не тянет за собой время полёта и наоборот', async () => {
  // Крен — единственное движение камеры, которое живёт в своём времени:
  // у абстрактных сцен это «кадр медленно вращается», а не полёт. Важно,
  // что темп и множитель скорости в него не протекают: иначе 2× в t
  // перестало бы совпадать с 0.5× в 4t, а e2e сравнивает именно это.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../web/js/renderer.js', import.meta.url), 'utf8');
  const rot = src.match(/uniform1f\(su\.uRot,([^;]+);/);
  assert.ok(rot, 'в renderer.js не нашлось присваивания uRot');
  assert.doesNotMatch(rot[1], /flightSpeed|bpm/, `в крен протёк темп или скорость: ${rot[1].trim()}`);
  // И в другую сторону: крен не должен застыть константой — иначе
  // `uniform1f(su.uRot, 0)` прошёл бы эту проверку, а все абстрактные сцены
  // потеряли бы вращение молча.
  assert.match(rot[1], /scene\.rot/, `крен отвязан от шота: ${rot[1].trim()}`);
});

test('полёт над ландшафтом не накапливает крен: у шотов land rot = 0', () => {
  // Регресс: rot = 0.02 у land давал uRot = rot · t, то есть горизонт уезжал
  // тем сильнее, чем дольше играет трек (≈8.5°/мин, за 4 минуты — 34°).
  // Камера land не поворачивает: она смотрит вдоль оси и сносит вбок,
  // поэтому накопленного крена в ней быть не может — ни на одном сиде,
  // ни при какой интенсивности шота.
  let checked = 0;
  for (let seed = 1; seed <= 80; seed++) {
    const demo = buildDemo(analysis, { seed, scene: 'land' });
    assert.ok(demo.scenes.length > 0);
    for (const shot of demo.scenes) {
      assert.equal(shot.scene, 'land');
      assert.equal(shot.rot, 0, `seed ${seed}, шот ${shot.start}: rot ${shot.rot}`);
      checked++;
    }
  }
  assert.ok(checked > 80, `проверено шотов: ${checked}`);
});

test('сцене без музыки не достаётся и эффектор', () => {
  // Веса эффектора идут из секции трека: глитч на пике — это та же
  // привязка к музыке, только через FX. У такой сцены все веса нулевые.
  const demo = buildDemo(analysis, { seed: 2790385635, scene: 'land' });
  for (const shot of demo.scenes) {
    const loud = Object.entries(shot.fx).filter(([, v]) => Math.abs(v) > 1e-9);
    assert.deepEqual(loud, [], `шот ${shot.start}: ненулевые веса ${JSON.stringify(loud)}`);
    assert.equal(shot.feed, 0, `шот ${shot.start}: feed ${shot.feed}`);
  }
  // А обычным сценам эффектор по-прежнему достаётся.
  const auto = buildDemo(analysis, { seed: 2790385635 });
  assert.ok(auto.scenes.some((s) => Object.values(s.fx).some((v) => v > 0.1)),
    'автопул потерял эффектор');
});

test('потолки рельефа в шейдере покрывают его же амплитуду', async () => {
  // Регресс: LAND_HMAX стоял 5.6 при настоящем максимуме 7.74 (landRidge
  // нормирован на 0.66 при сумме весов 1.0), и ранний выход срезал вершины
  // в небо. А с потолком марша 9 камера (до 13) оказывалась выше него, и
  // весь кадр уходил в дымку. Оба числа обязаны следовать за формулой.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../web/js/shaders.js', import.meta.url), 'utf8');
  const num = (re, what) => {
    const m = src.match(re);
    assert.ok(m, `в шейдере не нашлось: ${what}`);
    return Number(m[1]);
  };
  const ceil = num(/const float LAND_CEIL = ([\d.]+);/, 'LAND_CEIL');
  const hmax = num(/const float LAND_HMAX = ([\d.]+);/, 'LAND_HMAX');
  // Коэффициенты landHeight и нормировка landRidge — из того же файла.
  const plains = num(/return ([\d.]+) \+ \(base - 0\.45\)/, 'база landHeight');
  const slope = num(/\(base - 0\.45\) \* ([\d.]+) \+ landRidge/, 'наклон landHeight');
  const ridgeAmp = num(/\+ landRidge\(q \* 0\.062\) \* ([\d.]+) \* mask/, 'амплитуда ridge');
  const ridgeNorm = num(/return \(a \* a \* ([\d.]+) \+ b \* b/, 'нормировка ridge');

  const ridgeMax = ((1 * ridgeNorm) + (1 * (1 - ridgeNorm))) / ridgeNorm;
  const trueMax = plains + (1 - 0.45) * slope + ridgeAmp * ridgeMax;
  const camMax = trueMax + 5.0 + 0.35;

  assert.ok(hmax >= trueMax,
    `LAND_HMAX=${hmax} меньше реального максимума рельефа ${trueMax.toFixed(2)}`);
  assert.ok(ceil > camMax,
    `LAND_CEIL=${ceil} не выше камеры ${camMax.toFixed(2)}`);
  assert.ok(hmax < ceil, 'потолок рельефа должен быть ниже потолка луча');
});

test('все сцены из пулов существуют', () => {
  // Опечатка в пуле не падает, а молча уходит в indexOf → 0 → туннель.
  for (const [label, pool] of Object.entries(SCENES_FOR_LABEL)) {
    for (const id of pool) assert.ok(SCENE_IDS.includes(id), `пул ${label}: неизвестная сцена ${id}`);
  }
});

test('фильтр ручных сцен держит их вне автопула, даже если их туда добавить', () => {
  // Проверка механизма, а не принципа: временно дописываем land в каждый
  // пул и убеждаемся, что режиссёр его всё равно не ставит. Без фильтра в
  // layoutScenes этот тест краснеет.
  const touched = [];
  try {
    for (const [label, pool] of Object.entries(SCENES_FOR_LABEL)) {
      if (pool.includes('land')) continue;
      pool.push('land');
      touched.push(pool);
    }
    const seen = new Set();
    for (let seed = 1; seed <= 40; seed++) {
      for (const shot of buildDemo(analysis, { seed }).scenes) seen.add(shot.scene);
    }
    assert.ok(!seen.has('land'), 'land выпал автоматически, хотя он ручной');
  } finally {
    for (const pool of touched) {
      const i = pool.indexOf('land');
      if (i >= 0) pool.splice(i, 1);
    }
  }
});

test('естественные палитры: шесть остановок, тёмное небо, светлый снег', () => {
  // Порядок остановок смысловой, а не по яркости:
  // [зенит, дымка, листва, камень, тёплая трава, снег].
  const natural = ['forest', 'alpine', 'desert', 'dusk', 'lagoon', 'glacier'];
  const luma = (hex) => {
    const [r, g, b] = hexToRgb(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const id of natural) {
    const p = PALETTES.find((x) => x.id === id);
    assert.ok(p, `нет палитры ${id}`);
    assert.equal(p.colors.length, 6, `${id}: остановок ${p.colors.length}`);
    const [zenith, haze, foliage, , , snow] = p.colors.map(luma);
    assert.ok(zenith < 0.28, `${id}: зенит не тёмный (${zenith.toFixed(2)})`);
    assert.ok(haze > zenith + 0.3, `${id}: дымка не светлее зенита`);
    assert.ok(foliage < haze, `${id}: листва не темнее дымки`);
    assert.ok(snow > 0.88, `${id}: снег не светлый (${snow.toFixed(2)})`);
  }
});

test('палитры разнообразны и годятся для палитрового градиента', () => {
  // Уникальность id: на нём держится select и блокировка палитры.
  const ids = PALETTES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, `дубли id: ${ids}`);
  assert.ok(PALETTES.length >= 12, `палитр ${PALETTES.length}`);

  const luma = (hex) => {
    const [r, g, b] = hexToRgb(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const p of PALETTES) {
    // Абстрактные — 4 остановки, натуральные — 6; pal() работает с любым.
    assert.ok([4, 6].includes(p.colors.length), `${p.id}: цветов ${p.colors.length}`);
    const isNatural = p.colors.length === 6;
    // Первый цвет — фон/зенит, его тёмность обязательна. Порог мягче у
    // натуральных: их зенит — синее небо, а не почти чёрный фон.
    assert.ok(luma(p.colors[0]) < (isNatural ? 0.28 : 0.1), `${p.id}: фон не тёмный`);
    assert.ok(luma(p.colors[p.colors.length - 1]) > 0.45, `${p.id}: верхний цвет не светлый`);
    for (let i = 1; i < p.colors.length; i++) {
      const a = hexToRgb(p.colors[i - 1]);
      const b = hexToRgb(p.colors[i]);
      const dist = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
      assert.ok(dist > 0.15, `${p.id}: цвета ${i - 1} и ${i} почти одинаковы`);
    }
  }
  // Разнообразие: есть и тёплые, и холодные — от тональности зависит выбор.
  assert.ok(PALETTES.some((p) => p.warm) && PALETTES.some((p) => !p.warm));
});

test('PRNG и цветовые утилиты', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  for (let i = 0; i < 100; i++) assert.equal(a(), b());
  const c = mulberry32(43);
  assert.notEqual(mulberry32(42)(), c());

  assert.deepEqual(hexToRgb('#ff8000').map((v) => Math.round(v * 255)), [255, 128, 0]);
});
