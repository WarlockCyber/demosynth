// scripts/shots.mjs — пересобрать галерею кадров: каждая сцена и каждый
// пресет эффектора отдельным PNG плюс контактные листы.
//
// Скриншоты в out/ — не украшение, а способ увидеть, что сцена или эффект
// действительно изменились после правки шейдера. Поэтому они обязаны
// пересобираться одной командой, а не жить с прошлой версии GLSL.
//
//   node scripts/shots.mjs            # out/scene-*.png, out/fx-*.png и листы
//   node scripts/shots.mjs --only=fx  # только эффектор
//
// Кадры снимаются через web/harness.html — ту самую страницу, что описана в
// README: она синтезирует трек, анализирует его, рисует кадр и отдаёт пиксели.
// Зависимостей нет: CDP гоняется через встроенный WebSocket в Node.

import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'out');
const PORT = Number(process.env.PORT ?? 8201);
const CDP_PORT = Number(process.env.CDP_PORT ?? 9335);
const BASE = `http://127.0.0.1:${PORT}`;
const BROWSER = process.env.BROWSER ?? 'chromium';

const WIDTH = 1280;
const HEIGHT = 720;
const THUMB_WIDTH = 640;

// Кадров перед снимком: фидбек должен устояться, но гонять 91 кадр
// 1280×720 на программном растеризаторе — это минуты на сцену.
const FRAMES = 30;
const WARMUP = 1.0;

// Сцена, характерная для каждого эффекта: постеризация на тёмной сцене почти
// не видна, а на градиенте «сетки» читается сразу.
// Сцена и, если нужно, своё число кадров: ландшафт на программном
// растеризаторе стоит секунды на кадр, и тридцать кадров на него — это
// три минуты галереи впустую (фидбек у него выключен, устаивать нечему).
const SCENES = [
  'tunnel', 'warp', 'metaball', 'grid', 'kaleido',
  'star', 'plasma', 'moire', 'helix', 'land',
];

const FX = [
  { name: 'none', scene: 'grid' },
  { name: 'glitch', scene: 'moire' },
  { name: 'pixel', scene: 'moire' },
  { name: 'mirror', scene: 'grid' },
  { name: 'wave', scene: 'tunnel' },
  { name: 'quant', scene: 'tunnel' },
  { name: 'interlace', scene: 'grid' },
  { name: 'hue', scene: 'grid' },
];

// Эквалайзер: стили и обе оси. Пары стилей и осей — чтобы в листе было видно
// и форму стоек, и разницу горизонтально/вертикально.
const EQ_SHOTS = [
  { style: 'bars', orient: 'horizontal' },
  { style: 'bars', orient: 'vertical' },
  { style: 'led', orient: 'horizontal' },
  { style: 'led', orient: 'vertical' },
  { style: 'area', orient: 'horizontal' },
  { style: 'area', orient: 'vertical' },
  { style: 'line', orient: 'horizontal' },
  { style: 'line', orient: 'vertical' },
];

const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(step, detail = '') {
  console.log(`[shots] ${step}${detail ? ` — ${detail}` : ''}`);
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* сервер ещё стартует */
    }
    await SLEEP(150);
  }
  return false;
}

async function startStudio() {
  if (await waitForHttp(`${BASE}/api/health`, 800)) {
    log('студия уже запущена', BASE);
    return null;
  }
  const bin = path.join('/tmp', 'demosynth-shots-bin');
  await new Promise((resolve, reject) => {
    const build = spawn('go', ['build', '-o', bin, '.'], { cwd: ROOT, stdio: 'inherit' });
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build: ${code}`))));
  });
  const proc = spawn(bin, ['-addr', `127.0.0.1:${PORT}`, '-open=false'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (chunk) => process.stdout.write(`[studio] ${chunk}`));
  proc.stderr.on('data', (chunk) => process.stderr.write(`[studio] ${chunk}`));
  if (!(await waitForHttp(`${BASE}/api/health`))) {
    proc.kill();
    throw new Error('студия не поднялась');
  }
  log('студия запущена', BASE);
  return proc;
}

function startBrowser() {
  const proc = spawn(BROWSER, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${WIDTH},${HEIGHT}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--user-data-dir=/tmp/demosynth-shots-profile',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', () => {
    /* шум Chromium не нужен в отчёте */
  });
  return proc;
}

/** Минимальный CDP-клиент: один сокет, ответы по id, события в очередь. */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      // Таймер не должен держать event loop после ответа: иначе успешный
      // прогон висит ещё три минуты, ожидая его срабатывания.
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 240000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch { /* сокет уже закрыт */ }
  }
}

async function connect() {
  const deadline = Date.now() + 20000;
  let url = null;
  while (Date.now() < deadline && !url) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      const data = await res.json();
      if (data.webSocketDebuggerUrl) url = data.webSocketDebuggerUrl;
    } catch {
      /* браузер ещё поднимается */
    }
    if (!url) await SLEEP(150);
  }
  if (!url) throw new Error('CDP недоступен');

  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket error')), { once: true });
  });
  return new CDP(ws);
}


async function evaluate(cdp, sessionId, expression, { awaitPromise = true } = {}) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true, userGesture: true,
  }, sessionId);
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(text);
  }
  return result.result?.value;
}

/**
 * Один кадр: своя вкладка на harness.html с нужными параметрами, ожидание
 * отчёта, затем два PNG — полный (в файл) и уменьшенный (в контактный лист).
 *
 * Каждый кадр — новая вкладка. Переиспользовать одну и ту же — значит
 * полагаться на то, что навигация поверх страницы с работающим rAF-циклом
 * всегда доедет: на практике один такой переход изредка зависает, и галерея
 * падает на ровном месте. Сносим вкладку в finally — заодно освобождается
 * WebGL-контекст, а он на программном растеризаторе не бесплатный.
 */
async function capture(cdp, query, attempt = 1) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  // attach — внутри try: провал attachToTarget (ошибка или таймаут CDP) иначе
  // оставил бы созданный таргет открытым. buildSheet делает так же.
  try {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: `${BASE}/harness.html?${query}` }, sessionId);

    const deadline = Date.now() + 180000;
    let title = '';
    let failureText = '';
    while (Date.now() < deadline) {
      let state = null;
      try {
        state = await evaluate(cdp, sessionId, `({
          readyState: document.readyState,
          title: document.title,
          text: (document.getElementById('result') || {}).textContent || '',
        })`);
      } catch {
        // Контекст документа ещё не создан (или уже сменился) — ждём дальше.
      }
      if (state && state.readyState === 'complete') {
        title = state.title;
        if (title.startsWith('HARNESS OK')) break;
        if (title.startsWith('HARNESS FAIL')) {
          failureText = state.text.slice(0, 400);
          break;
        }
      }
      await SLEEP(250);
    }

    if (!title.startsWith('HARNESS OK')) {
      if (attempt < 2 && !failureText) {
        log('повтор', `${query} — вкладка не отчиталась, пробуем ещё раз`);
        return capture(cdp, query, attempt + 1);
      }
      throw new Error(`${query}: harness не отработал${failureText ? ` — ${failureText}` : ' за отведённое время'}`);
    }

    return await evaluate(cdp, sessionId, `(() => {
      const stage = document.getElementById('stage');
      const thumb = document.createElement('canvas');
      thumb.width = ${THUMB_WIDTH};
      thumb.height = ${Math.round((THUMB_WIDTH * HEIGHT) / WIDTH)};
      const tctx = thumb.getContext('2d');
      tctx.drawImage(stage, 0, 0, thumb.width, thumb.height);
      return {
        full: stage.toDataURL('image/png'),
        thumb: thumb.toDataURL('image/jpeg', 0.9),
        size: [stage.width, stage.height],
      };
    })()`);
  } finally {
    try {
      await cdp.send('Target.closeTarget', { targetId });
    } catch {
      /* вкладка могла умереть сама */
    }
  }
}
/** Страница-сборщик контактного листа: сетка 3 колонки с подписями. */
const SHEET_SETUP = `(() => {
  const CELL_W = 416;
  const CELL_H = 234;
  const LABEL_H = 26;
  const GAP = 10;
  const COLS = 3;
  const rows = Math.ceil(TOTAL / COLS);
  const canvas = document.createElement('canvas');
  canvas.width = COLS * CELL_W + (COLS + 1) * GAP;
  canvas.height = rows * (CELL_H + LABEL_H + GAP) + GAP;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#05070c';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  window.__sheet = { canvas, ctx, CELL_W, CELL_H, LABEL_H, GAP, COLS, index: 0 };
  return { width: canvas.width, height: canvas.height };
})()`;

const SHEET_DRAW = `(async (items) => {
  const s = window.__sheet;
  for (const item of items) {
    const img = new Image();
    img.src = item.thumb;
    await img.decode();
    const col = s.index % s.COLS;
    const row = (s.index / s.COLS) | 0;
    const x = s.GAP + col * (s.CELL_W + s.GAP);
    const y = s.GAP + row * (s.CELL_H + s.LABEL_H + s.GAP);
    s.ctx.drawImage(img, x, y + s.LABEL_H, s.CELL_W, s.CELL_H);
    s.ctx.font = '15px ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace';
    s.ctx.fillStyle = 'rgba(180,240,255,0.85)';
    s.ctx.fillText(item.label, x + 2, y + s.LABEL_H / 2 + 1);
    s.index++;
  }
  return s.index;
})`;

async function buildSheet(cdp, items, filename) {
  // Отдельная пустая страница: canvасу не нужен ни трек, ни анализ.
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  let size;
  let png;
  try {
    const { sessionId: sheetSession } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sheetSession);
    size = await evaluate(cdp, sheetSession, SHEET_SETUP.replace('TOTAL', String(items.length)));

    // Пачками: один evaluate с шестнадцатью JPEG-стрингами — это мегабайты
    // JSON, и такой запрос рискует упасть по размеру.
    const CHUNK = 4;
    for (let i = 0; i < items.length; i += CHUNK) {
      const chunk = items.slice(i, i + CHUNK);
      await evaluate(cdp, sheetSession, `${SHEET_DRAW}(${JSON.stringify(chunk)})`);
    }
    png = await evaluate(cdp, sheetSession, `window.__sheet.canvas.toDataURL('image/png')`);
  } finally {
    try {
      await cdp.send('Target.closeTarget', { targetId });
    } catch {
      /* вкладка могла умереть сама */
    }
  }
  const file = path.join(OUT, filename);
  await writeFile(file, Buffer.from(png.split(',')[1], 'base64'));
  log('лист', `${filename} (${size.width}×${size.height}, кадров ${items.length})`);
  return filename;
}

/** Прошлый отчёт, если он есть и читается: нужен для слияния половин галереи. */
async function readReport() {
  try {
    const parsed = JSON.parse(await readFile(path.join(OUT, 'shots-report.json'), 'utf8'));
    if (!Array.isArray(parsed.shots)) return { shots: [] };
    return {
      shots: parsed.shots,
      sceneSheet: parsed.sceneSheet,
      fxSheet: parsed.fxSheet,
      eqSheet: parsed.eqSheet,
    };
  } catch {
    return { shots: [] };
  }
}

async function main() {
  // Валидация --only — до любых побочных эффектов: опечатка не должна успевать
  // снести профиль Chromium и создать out/.
  const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').split('=')[1] ?? '';
  // Опечатка в --only раньше означала «ничего не снимать»: обе половины
  // выключены, отчёт сливается со старым и выглядит зелёным. Лучше упасть.
  if (!['', 'scenes', 'fx', 'eq'].includes(only)) {
    console.error(`[shots] неизвестный --only=${only}: допустимо scenes, fx, eq или ничего`);
    process.exitCode = 2;
    await flushStdout();
    process.exit(2);
  }
  const wantScenes = only === '' || only === 'scenes';
  const wantFx = only === '' || only === 'fx';
  const wantEq = only === '' || only === 'eq';

  await mkdir(OUT, { recursive: true });
  await rm('/tmp/demosynth-shots-profile', { recursive: true, force: true });

  const studio = await startStudio();
  const browser = startBrowser();
  let cdp = null;

  // Отчёт описывает всю галерею, а не последний запуск: прогон с --only=fx
  // не должен делать вид, что сцен в галерее нет.
  const previous = await readReport();
  const fresh = (kind) => ({ scene: wantScenes, fx: wantFx, eq: wantEq }[kind] === true);
  const report = {
    ok: true,
    width: WIDTH,
    height: HEIGHT,
    shots: previous.shots.filter((s) => !fresh(s.kind)),
    sceneSheet: wantScenes ? undefined : previous.sceneSheet,
    fxSheet: wantFx ? undefined : previous.fxSheet,
    eqSheet: wantEq ? undefined : previous.eqSheet,
  };
  try {
    cdp = await connect();

    if (wantScenes) {
      const thumbs = [];
      for (const id of SCENES) {
        const frames = id === 'land' ? 6 : FRAMES;
        // Ландшафт снимаем в его палитре: из абстрактной он выходит
        // неоновым, и в листе это читается как другое, чужое кадр.
        const extra = id === 'land' ? '&palette=forest' : '';
        const shot = await capture(
          cdp,
          `t=12&scene=${id}&fx=none${extra}&clean=1&w=${WIDTH}&h=${HEIGHT}&frames=${frames}&warmup=${id === 'land' ? 0.4 : WARMUP}`,
        );
        const file = `scene-${id}.png`;
        await writeFile(path.join(OUT, file), Buffer.from(shot.full.split(',')[1], 'base64'));
        report.shots.push({ kind: 'scene', id, file, size: shot.size });
        thumbs.push({ thumb: shot.thumb, label: id.toUpperCase() });
        log('сцена', `${id} → out/${file}`);
      }
      report.sceneSheet = await buildSheet(cdp, thumbs, 'scene-sheet.png');
    }

    if (wantFx) {
      const thumbs = [];
      for (const { name, scene } of FX) {
        const shot = await capture(
          cdp,
          `t=36&scene=${scene}&fx=${name}&clean=1&w=${WIDTH}&h=${HEIGHT}&frames=${FRAMES}&warmup=${WARMUP}`,
        );
        const file = `fx-${name}.png`;
        await writeFile(path.join(OUT, file), Buffer.from(shot.full.split(',')[1], 'base64'));
        report.shots.push({ kind: 'fx', id: name, scene, file, size: shot.size });
        thumbs.push({ thumb: shot.thumb, label: `${name.toUpperCase()} (${scene})` });
        log('эффект', `${name} на ${scene} → out/${file}`);
      }
      report.fxSheet = await buildSheet(cdp, thumbs, 'fx-sheet.png');
    }

    if (wantEq) {
      const thumbs = [];
      for (const { style, orient } of EQ_SHOTS) {
        // Эквалайзер снимаем поверх «сетки»: у неё ровный градиент, на нём
        // силуэт и линия читаются лучше всего.
        const shot = await capture(
          cdp,
          `t=20&scene=grid&fx=none&eq=${style}&eqo=${orient}&clean=1&w=${WIDTH}&h=${HEIGHT}&frames=${FRAMES}&warmup=${WARMUP}`,
        );
        const id = `${style}-${orient}`;
        const file = `eq-${id}.png`;
        await writeFile(path.join(OUT, file), Buffer.from(shot.full.split(',')[1], 'base64'));
        report.shots.push({ kind: 'eq', id, style, orient, file, size: shot.size });
        thumbs.push({ thumb: shot.thumb, label: `${style.toUpperCase()} (${orient})` });
        log('эквалайзер', `${style} ${orient} → out/${file}`);
      }
      report.eqSheet = await buildSheet(cdp, thumbs, 'eq-sheet.png');
    }

    // ok — «всё, что просили, снято и записано», complete — «в галерее обе
    // половины». Прогон с --only=fx законен и не должен быть красным, но и
    // выдавать неполную галерею за полную тоже нельзя.
    report.complete = report.sceneSheet !== undefined && report.fxSheet !== undefined
      && report.eqSheet !== undefined;
    report.ok = report.shots.length > 0
      && (wantScenes ? report.shots.some((s) => s.kind === 'scene') : true)
      && (wantFx ? report.shots.some((s) => s.kind === 'fx') : true)
      && (wantEq ? report.shots.some((s) => s.kind === 'eq') : true);
    await writeFile(path.join(OUT, 'shots-report.json'), JSON.stringify(report, null, 2));
    log('отчёт', 'out/shots-report.json');
  } finally {
    cdp?.close();
    try {
      browser.kill('SIGKILL');
    } catch { /* уже умер */ }
    if (studio) studio.kill();
  }

  console.log(`\n[shots] в галерее кадров: ${report.shots.length}${report.complete ? '' : ' (только часть)'}`);
  if (!report.complete) {
    console.log('[shots] галерея неполная: прогоните без --only, чтобы снять обе половины');
  }
  await flushStdout();
  process.exit(report.ok ? 0 : 1);
}

/**
 * Даёт stdout/stderr доехать до файла или трубы: process.exit обрывает запись.
 * Ждём колбэк пустой записи, а не `drain`. Страховочный таймер не unref —
 * иначе процесс может выйти раньше, чем дойдёт до process.exit(code).
 */
async function flushStdout() {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 2000);
    stream.once('error', done);
    stream.write('', done);
  })));
}

main().catch(async (err) => {
  console.error(`[shots] ошибка: ${err.stack ?? err}`);
  process.exitCode = 1;
  await flushStdout();
  process.exit(1);
});
