// renderer.js — конвейер кадра: сцена с фидбеком → эффектор → композит.
//
// Пинг-понг двух HDR-таргетов даёт следы (фидбек), эффектор ломает готовый
// кадр (глитч, пикселизация, волна, зеркало), композит добавляет CRT:
// бочку, хроматическую аберрацию, блум, зерно и виньетку.

import { vertexShader, sceneFragment, fxFragment, compositeFragment } from './shaders.js';
import { createProgram, createTarget, destroyTarget } from './gl.js';
import { SCENE_IDS, sceneAtTime, flashAt, EQ_STYLES, MUSICLESS_SCENES } from './director.js';
import { EQ_BANDS } from './dsp.js';

const MAX_PIXELS = 2_200_000;

// Индексы стилей для юниформы; порядок совпадает с EQ_STYLES и с ветками
// в композитном шейдере.
const EQ_STYLE_INDEX = Object.freeze(
  Object.fromEntries(EQ_STYLES.map((name, i) => [name, i])),
);
// Длина массива обязана совпадать с EQ_BANDS в шейдере: юниформа фикси-
// рованного размера, и рассинхрон дал бы молча нулевой спектр.
const EQ_UNUSED = new Float32Array(EQ_BANDS);
// Плоский массив палитры: 6 остановок × RGB.
const PAL_FLAT = new Float32Array(18);
// Нулевой сэмпл для сцен без привязки к музыке: полёт над ландшафтом не
// должен дёргаться от баса, бита и энергии.
const NEUTRAL_SAMPLE = Object.freeze({
  bass: 0, mid: 0, high: 0, energy: 0, beat: 0, barProgress: 0,
});

// Экспозиция по сцене: реймарч и тусклые сцены нуждаются в подъёме,
// туннель и сетка и так светятся.
const SCENE_GAIN = Object.freeze({
  tunnel: 1.0,
  warp: 1.45,
  metaball: 1.85,
  grid: 1.05,
  kaleido: 1.25,
  star: 1.25,
  plasma: 1.15,
  moire: 1.05,
  helix: 1.4,
  // Ландшафт рисуется в палитре, которую сам же смешивает: без подъёма
  // тёмные палитры уходят в почти чёрный горизонт.
  land: 1.3,
});

const IDLE_PALETTE = [
  [0.01, 0.03, 0.06],
  [0.12, 0.65, 1.0],
  [0.22, 1.0, 0.82],
  [0.79, 0.96, 1.0],
];

export class DemoRenderer {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1280;
    this.canvas.height = 720;
    this.canvas.className = 'gl-canvas';

    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      depth: false,
      stencil: false,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 недоступен: браузер не сможет нарисовать демку');
    this.gl = gl;

    this.hdr = Boolean(gl.getExtension('EXT_color_buffer_float'));

    this.scenePass = createProgram(gl, vertexShader, sceneFragment, 'scene');
    this.fxPass = createProgram(gl, vertexShader, fxFragment, 'fx');
    this.compositePass = createProgram(gl, vertexShader, compositeFragment, 'composite');

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.width = 0;
    this.height = 0;
    this.read = null;
    this.write = null;
    this.fx = null;
    this.lastCutTime = -1;
    this.contextLost = false;
    this.onContextChange = null;

    // Потеря контекста — не редкость: тяжёлые шейдеры, сон, обновление
    // драйвера. Без обработки все GL-вызовы молча становятся no-op,
    // и студия рисует последний кадр, будто всё в порядке.
    this.canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.contextLost = true;
      this.read = null;
      this.write = null;
      this.fx = null;
      this.onContextChange?.('lost');
    });

    this.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      try {
        this.rebuildResources();
        this.onContextChange?.('restored');
      } catch (err) {
        this.onContextChange?.('failed', err);
      }
    });
  }

  /** Пересоздаёт программы, буфер и таргеты — после потери контекста. */
  rebuildResources() {
    const gl = this.gl;
    // Контекст новый: HDR-возможности надо перепроверить, а не тащить
    // вердикт из прошлой жизни.
    this.hdr = Boolean(gl.getExtension('EXT_color_buffer_float'));
    this.scenePass = createProgram(gl, vertexShader, sceneFragment, 'scene');
    this.fxPass = createProgram(gl, vertexShader, fxFragment, 'fx');
    this.compositePass = createProgram(gl, vertexShader, compositeFragment, 'composite');

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const { width, height } = this;
    if (width > 0 && height > 0) {
      this.width = 0;
      this.height = 0;
      this.resize(width, height, 1);
    }
  }

  /**
   * Меняет размер кадра. Пиксели ограничены бюджетом: 4K-монитор не должен
   * превращать демку в слайд-шоу.
   */
  resize(cssWidth, cssHeight, dpr = 1) {
    // На мёртвом контексте любой GL-вызов бесполезен, а createTarget бросит
    // исключение прямо из ResizeObserver и навсегда выключит HDR.
    if (this.contextLost) return;
    const scale = Math.min(dpr, 2);
    let width = Math.max(320, Math.round(cssWidth * scale));
    let height = Math.max(180, Math.round(cssHeight * scale));

    const pixels = width * height;
    if (pixels > MAX_PIXELS) {
      const k = Math.sqrt(MAX_PIXELS / pixels);
      width = Math.round(width * k);
      height = Math.round(height * k);
    }
    if (width === this.width && height === this.height) return;

    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;

    const gl = this.gl;
    destroyTarget(gl, this.read);
    destroyTarget(gl, this.write);
    destroyTarget(gl, this.fx);
    this.read = this.createTargetSafe(width, height);
    this.write = this.createTargetSafe(width, height);
    this.fx = this.createTargetSafe(width, height);
    gl.viewport(0, 0, width, height);
  }

  createTargetSafe(width, height) {
    if (this.hdr) {
      try {
        return createTarget(this.gl, width, height, true);
      } catch {
        this.hdr = false;
      }
    }
    return createTarget(this.gl, width, height, false);
  }

  bindQuad() {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  drawQuad() {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  /** Один кадр демки в момент t. */
  renderFrame(demo, t, sample) {
    if (this.contextLost || !this.read || !this.write || !this.fx) return;
    const gl = this.gl;
    const scene = sceneAtTime(demo.scenes, t) ?? demo.scenes[0];
    const sceneIndex = Math.max(0, SCENE_IDS.indexOf(scene.scene));
    // Сцены без привязки к музыке получают нейтральный сэмпл и не получают
    // вспышек: кадр зависит только от времени. Ноль вместо сэмпла — одно
    // место, а не флаг, который каждая сцена обязана помнить.
    const musicless = MUSICLESS_SCENES.includes(scene.scene);
    const audio = musicless ? NEUTRAL_SAMPLE : sample;
    const flash = musicless ? 0 : flashAt(demo.flashes, t);
    const colors = demo.palette?.colors ?? IDLE_PALETTE;

    const bass = audio.bass ?? 0;
    const energy = audio.energy ?? 0;
    const high = audio.high ?? 0;

    gl.useProgram(this.scenePass.program);
    const su = this.scenePass.uniforms;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.read.tex);
    gl.uniform1i(su.uPrev, 0);
    gl.uniform2f(su.uRes, this.width, this.height);
    gl.uniform1f(su.uTime, t);
    gl.uniform1f(su.uBass, bass);
    gl.uniform1f(su.uMid, audio.mid ?? 0);
    gl.uniform1f(su.uHigh, high);
    gl.uniform1f(su.uEnergy, energy);
    gl.uniform1f(su.uBeat, audio.beat ?? 0);
    gl.uniform1f(su.uBar, audio.barProgress ?? 0);
    // Темп — из партитуры, а не из сэмпла: он не меняется от кадра к кадру
    // и остаётся доступен сценам без привязки к музыке. NaN отсекаем: он
    // дал бы NaN-камеру и чёрный кадр без всякой ошибки.
    const bpm = Number.isFinite(demo.bpm) ? demo.bpm : 120;
    gl.uniform1f(su.uBpm, bpm);
    // Скорость полёта: множитель из партитуры, номинал — 1.0.
    const flightSpeed = Number.isFinite(demo.flight?.speed) ? demo.flight.speed : 1;
    gl.uniform1f(su.uFlight, flightSpeed);
    gl.uniform1f(su.uSecT, Math.max(0, t - scene.start));
    gl.uniform1f(su.uZoom, scene.zoom * (1 + 0.05 * bass));
    // Крен кадра — медленный поворот абстрактных сцен: это приём, а не
    // имитация камеры, поэтому он вправе накапливаться с временем.
    // Сцены с настоящей камерой (land) крена не получают вовсе — их
    // поведение задано в SCENE_BASE нулём, потому что камера там не
    // поворачивает; см. комментарий к land в director.js.
    gl.uniform1f(su.uRot, scene.rot * t);
    gl.uniform1f(su.uWarp, scene.warp * (0.75 + 0.6 * energy));
    gl.uniform1f(su.uFeed, Math.min(0.965, scene.feed + 0.03 * bass));
    gl.uniform1f(su.uFlash, flash);
    gl.uniform1f(su.uShift, scene.shift ?? 0);
    gl.uniform1f(su.uGain, SCENE_GAIN[scene.scene] ?? 1.0);
    gl.uniform1f(su.uAspect, this.width / Math.max(1, this.height));
    gl.uniform1i(su.uScene, sceneIndex);
    // Палитра уходит одним массивом: 4 или 6 остановок, остальное — повтор
    // последней. Раскладка в плоский Float32Array(18) делается раз на кадр,
    // это дешевле шести отдельных вызовов.
    const palN = Math.min(6, Math.max(2, colors.length));
    for (let i = 0; i < 6; i++) {
      const c = colors[Math.min(i, palN - 1)];
      PAL_FLAT[i * 3] = c[0];
      PAL_FLAT[i * 3 + 1] = c[1];
      PAL_FLAT[i * 3 + 2] = c[2];
    }
    gl.uniform3fv(su.uPal, PAL_FLAT);
    gl.uniform1i(su.uPalN, palN);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.write.fbo);
    gl.viewport(0, 0, this.width, this.height);
    this.bindQuad();
    this.drawQuad();

    // обмен: то, что нарисовали, станет источником фидбека на следующем кадре
    const swap = this.read;
    this.read = this.write;
    this.write = swap;

    // Если эффектору нечего делать, лишний проход на весь кадр не нужен:
    // это заметная экономия на слабых GPU и в программном рендере.
    const fxTexture = this.applyFx(scene, t, {
      flash, energy, high, bass, mute: demo.fxOff, musicless,
    }) ?? this.read.tex;

    this.composite(fxTexture, t, {
      flash,
      energy,
      high,
      fade: frameFade(t, demo.duration),
      eq: demo.eq,
      // Эквалайзер — оверлей, который пользователь включает сам, поэтому
      // спектр он получает всегда: иначе на ландшафте он висит мёртвой
      // полосой. Сцена при этом остаётся без привязки к музыке — это разные
      // вещи: кадр не зависит от трека, а оверлей обязан.
      spectrum: sample.spectrum,
      accent: colors[1] ?? colors[3],
      accent2: colors[2] ?? colors[3],
    });
  }

  /**
   * Эффектор. Веса берутся из партитуры (scene.fx), добавляются музыка и
   * короткий всплеск на склейке — так каждая смена сцены «щёлкает», а не
   * просто переключается.
   */
  applyFx(scene, t, { flash, energy, high, bass, mute, musicless }) {
    const gl = this.gl;
    const base = scene.fx ?? {};
    const sinceCut = Math.max(0, t - scene.start);
    // Всплеск на склейке — приём монтажа, а не музыки, но на естественном
    // ландшафте рваные полосы выглядят как брак, а не как «щелчок».
    const cut = musicless ? 0 : Math.exp(-sinceCut * 5.5);

    // fxExact — отладочный режим: веса берутся ровно как заданы, без музыки
    // и без всплеска на склейке. Нужен, чтобы «пресет glitch» в harness
    // и в тестах означал именно этот эффект, а не его модулированную версию.
    const exact = scene.fxExact === true;
    // Музыка добавляет к базовому весу, но не разбавляет его: иначе тихий
    // участок «выключает» эффект, который режиссёр поставил на весь шот.
    const fx = exact
      ? {
        glitch: clamp01(base.glitch ?? 0),
        pixel: clamp01(base.pixel ?? 0),
        wave: clamp01(base.wave ?? 0),
        mirror: clamp01(base.mirror ?? 0),
        quant: clamp01(base.quant ?? 0),
        interlace: clamp01(base.interlace ?? 0),
        hue: base.hue ?? 0,
        strobe: 0,
      }
      : {
        glitch: clamp01((base.glitch ?? 0) * (0.8 + 0.7 * high) + cut * 0.75),
        pixel: clamp01((base.pixel ?? 0) * (0.85 + 0.4 * energy)),
        wave: clamp01((base.wave ?? 0) * (0.85 + 0.35 * bass)),
        mirror: clamp01(base.mirror ?? 0),
        quant: clamp01((base.quant ?? 0) * (0.85 + 0.5 * high)),
        interlace: clamp01(base.interlace ?? 0),
        hue: (base.hue ?? 0) * (0.85 + 0.4 * energy),
        strobe: Math.min(0.5, flash * 0.25),
      };

    // Отключённые в панели эффекты гасятся и здесь. Партитура уже несёт
    // нулевые веса, но рендер добавляет музыку и всплеск на склейке —
    // без этой маски «выключенный» глитч продолжал бы бить на каждом
    // переходе сцены, то есть выключение было бы неполным.
    if (mute && mute.length) {
      for (const key of mute) {
        if (key in fx) fx[key] = 0;
      }
    }

    const weight = Math.abs(fx.glitch) + Math.abs(fx.pixel) + Math.abs(fx.wave)
      + Math.abs(fx.mirror) + Math.abs(fx.quant) + Math.abs(fx.interlace)
      + Math.abs(fx.hue) + Math.abs(fx.strobe);
    this.activeFx = fx;
    if (weight < 0.002) return null;

    gl.useProgram(this.fxPass.program);
    const fu = this.fxPass.uniforms;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.read.tex);
    gl.uniform1i(fu.uTex, 0);
    gl.uniform2f(fu.uRes, this.width, this.height);
    gl.uniform1f(fu.uTime, t);
    gl.uniform1f(fu.uGlitch, fx.glitch);
    gl.uniform1f(fu.uPixel, fx.pixel);
    gl.uniform1f(fu.uWave, fx.wave);
    gl.uniform1f(fu.uMirror, fx.mirror);
    gl.uniform1f(fu.uQuant, fx.quant);
    gl.uniform1f(fu.uInterlace, fx.interlace);
    gl.uniform1f(fu.uHue, fx.hue);
    gl.uniform1f(fu.uStrobe, fx.strobe);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fx.fbo);
    gl.viewport(0, 0, this.width, this.height);
    this.bindQuad();
    this.drawQuad();

    return this.fx.tex;
  }

  composite(texture, t, { flash, energy, high, fade, eq, spectrum, accent, accent2 }) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.compositePass.program);
    const cu = this.compositePass.uniforms;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(cu.uTex, 0);
    gl.uniform2f(cu.uRes, this.width, this.height);
    gl.uniform1f(cu.uTime, t);
    gl.uniform1f(cu.uAberr, 0.4 + flash * 2.6 + high * 0.6);
    gl.uniform1f(cu.uBloom, 0.55 + energy * 0.9);
    gl.uniform1f(cu.uGrain, 0.022);
    gl.uniform1f(cu.uScan, 0.32);
    gl.uniform1f(cu.uVig, 0.78);
    gl.uniform1f(cu.uCurve, 0.055);
    gl.uniform1f(cu.uFade, fade);
    gl.uniform1f(cu.uExposure, 1.0 + flash * 0.75);

    // Эквалайзер: без спектра или с выключенным стилем просто выключаем
    // ветку в шейдере. Массив всегда EQ_BANDS значений — шейдер не знает о
    // коротких срезах.
    const style = EQ_STYLE_INDEX[eq?.style ?? 'off'] ?? 0;
    gl.uniform1i(cu.uEqStyle, style);
    gl.uniform1i(cu.uEqOrient, eq?.orientation === 'vertical' ? 1 : 0);
    const eqData = spectrum && spectrum.length === EQ_BANDS ? spectrum : EQ_UNUSED;
    gl.uniform1fv(cu.uEq, eqData);
    const tint = accent ?? [0.42, 0.95, 1.0];
    const tint2 = accent2 ?? tint;
    gl.uniform3f(cu.uEqColor, tint[0], tint[1], tint[2]);
    gl.uniform3f(cu.uEqColor2, tint2[0], tint2[1], tint2[2]);

    this.bindQuad();
    this.drawQuad();
  }

  /** Attract mode, пока не загружен трек. */
  renderIdle(nowMs) {
    const t = nowMs / 1000;
    const beat = Math.pow(Math.max(0, Math.sin(t * 1.4)), 8);
    this.renderFrame(
      {
        scenes: [{ start: 0, end: 1e9, scene: 'star', zoom: 1.05, rot: 0.08, warp: 0.3, feed: 0.935, shift: 0.4 }],
        flashes: [],
        palette: { colors: IDLE_PALETTE },
        duration: 1e9,
      },
      t,
      {
        bass: 0.22 + 0.12 * Math.sin(t * 0.6),
        mid: 0.2,
        high: 0.15,
        energy: 0.3,
        beat,
        barProgress: (t * 0.2) % 1,
      },
    );
  }

  destroy() {
    const gl = this.gl;
    destroyTarget(gl, this.read);
    destroyTarget(gl, this.write);
    destroyTarget(gl, this.fx);
    this.read = this.write = this.fx = null;
    for (const pass of [this.scenePass, this.fxPass, this.compositePass]) {
      if (pass?.program) gl.deleteProgram(pass.program);
    }
    this.scenePass = this.fxPass = this.compositePass = null;
    if (this.quad) gl.deleteBuffer(this.quad);
    this.quad = null;
  }
}

function frameFade(t, duration) {
  if (!Number.isFinite(duration) || duration > 1e8) return 1;
  const inFade = Math.min(1, Math.max(0, t / 0.7));
  const outFade = Math.min(1, Math.max(0, (duration - t) / 1.4));
  return Math.min(inFade, outFade);
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}
