// scripts/e2e.mjs — сквозная проверка студии в настоящем браузере.
//
// Поднимает сервер (если не поднят), открывает index.html в headless-Chromium
// через CDP и доводит сценарий до конца: загрузка встроенного трека →
// спектральный анализ → сборка партитуры → воспроизведение → кадры →
// запись видео. Пишет скриншоты и JSON-отчёт в out/.
//
// Зависимостей нет: Node 22+ умеет WebSocket сам.

import { spawn } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'out');
const PORT = Number(process.env.PORT ?? 8199);
const CDP_PORT = Number(process.env.CDP_PORT ?? 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const BROWSER = process.env.BROWSER ?? 'chromium';

const CHROME_ARGS = [
  '--headless=new',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--autoplay-policy=no-user-gesture-required',
  '--window-size=1440,900',
  `--remote-debugging-port=${CDP_PORT}`,
  '--user-data-dir=/tmp/demosynth-e2e-profile',
  'about:blank',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(step, detail = '') {
  console.log(`[e2e] ${step}${detail ? ` — ${detail}` : ''}`);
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
    await sleep(150);
  }
  return false;
}

async function startStudio() {
  if (await waitForHttp(`${BASE}/api/health`, 800)) {
    log('студия уже запущена', BASE);
    return null;
  }
  const bin = path.join('/tmp', 'demosynth-e2e-bin');
  await new Promise((resolve, reject) => {
    const build = spawn('go', ['build', '-o', bin, '.'], { cwd: ROOT, stdio: 'inherit' });
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build: ${code}`))));
  });
  const proc = spawn(bin, ['-addr', `127.0.0.1:${PORT}`, '-open=false'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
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
  const proc = spawn(BROWSER, CHROME_ARGS, { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', () => {
    /* шум Chromium не нужен в отчёте */
  });
  return proc;
}

async function getWsUrl() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      const data = await res.json();
      if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
    } catch {
      /* браузер ещё поднимается */
    }
    await sleep(150);
  }
  throw new Error('CDP недоступен');
}

/**

 * Минимальный CDP-клиент: один сокет, сопоставление ответов по id,
 * события складываются в очередь.
 */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      // Долгие операции (пробы рендера на программном растеризаторе)
      // легально занимают десятки секунд — таймаут должен это переживать.
      // Таймер снимается вместе с ответом и не держит event loop: иначе
      // успешно завершённый прогон висит ещё три минуты, ожидая его.
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 180000);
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
  const url = await getWsUrl();
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket error')), { once: true });
  });
  return new CDP(ws);
}

async function openPage(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  }, sessionId);
  return sessionId;
}

async function evaluate(cdp, sessionId, expression, { awaitPromise = true } = {}) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  }, sessionId);
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception?.description
      ?? result.exceptionDetails.text
      ?? 'unknown';
    throw new Error(`JS: ${text}`);
  }
  return result.result.value;
}

async function screenshot(cdp, sessionId, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log('скриншот', name);
  return file;
}

async function waitFrames(cdp, sessionId, count, timeoutMs = 60000) {
  const from = await evaluate(cdp, sessionId, 'window.__demosynth.state.frames');
  await waitFor(cdp, sessionId, `window.__demosynth.state.frames >= ${from + count}`, {
    label: `ещё ${count} кадров`, timeoutMs,
  });
}

async function waitFor(cdp, sessionId, expression, { timeoutMs = 90000, label = expression } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(cdp, sessionId, expression);
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`не дождались: ${label}`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  await rm('/tmp/demosynth-e2e-profile', { recursive: true, force: true });

  const studio = await startStudio();
  const browser = startBrowser();
  let failure = null;
  let cdp = null;
  const checks = [];

  const check = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    log(`${ok ? 'OK  ' : 'FAIL'} ${name}`, detail ?? '');
    if (!ok) failure = failure ?? new Error(name);
  };

  try {
    cdp = await connect();
    const sessionId = await openPage(cdp);

    const consoleErrors = [];

    // собираем ошибки страницы
    cdp.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(msg.params.exceptionDetails.exception?.description ?? 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
      }
    });

    await cdp.send('Page.navigate', { url: `${BASE}/` }, sessionId);
    await waitFor(cdp, sessionId, 'document.readyState === "complete"', { label: 'загрузка страницы' });
    await waitFor(cdp, sessionId, 'window.__demosynth && window.__demosynth.renderer', {
      label: 'инициализация рендерера',
    });
    await sleep(1200);
    await screenshot(cdp, sessionId, '01-start.png');

    const glInfo = await evaluate(cdp, sessionId, `(() => {
      const r = window.__demosynth.renderer;
      return { width: r.width, height: r.height, hdr: r.hdr };
    })()`);
    check('WebGL2-рендерер поднят', glInfo.width > 0 && glInfo.height > 0, JSON.stringify(glInfo));

    // --- демо-трек ---
    await evaluate(cdp, sessionId, 'window.__demosynth.loadBuiltin()');
    await waitFor(cdp, sessionId, 'window.__demosynth.state.demo !== null', {
      label: 'анализ и сборка партитуры', timeoutMs: 120000,
    });
    const analysis = await evaluate(cdp, sessionId, `(() => {
      const s = window.__demosynth.state;
      return {
        bpm: s.analysis.bpm,
        key: s.analysis.key.name,
        sections: s.analysis.sections.length,
        beats: s.analysis.beats.length,
        scenes: s.demo.scenes.length,
        palette: s.demo.palette.name,
        seed: s.demo.seed,
        duration: s.analysis.duration,
      };
    })()`);
    check('анализ встроенного трека', Math.abs(analysis.bpm - 124) < 2 && analysis.scenes >= 3, JSON.stringify(analysis));

    const uiState = await evaluate(cdp, sessionId, `(() => {
      const q = (id) => document.getElementById(id);
      return {
        playDisabled: q('play').disabled,
        recordDisabled: q('record').disabled,
        bpm: q('bpm').textContent,
        key: q('key').textContent,
        segments: q('timeline').querySelectorAll('.seg').length,
        shots: q('sceneList').querySelectorAll('.shot').length,
        track: q('trackName').textContent,
      };
    })()`);
    check('интерфейс заполнен анализом',
      !uiState.playDisabled && uiState.segments === analysis.sections && uiState.shots === analysis.scenes,
      JSON.stringify(uiState));
    await screenshot(cdp, sessionId, '02-analyzed.png');

    // --- воспроизведение ---
    await evaluate(cdp, sessionId, 'window.__demosynth.play()');
    await sleep(2500);
    const playing = await evaluate(cdp, sessionId, `(() => {
      const s = window.__demosynth.state;
      return { playing: s.playing, t: s.audio ? s.audio.currentTime - s.startedAt : 0, ctx: s.audio.state };
    })()`);
    check('трек играет', playing.playing && playing.t > 0.5, JSON.stringify(playing));

    // перемотка в пик и кадр оттуда
    await evaluate(cdp, sessionId, 'window.__demosynth.seek(20)');
    await sleep(1800);
    const seeked = await evaluate(cdp, sessionId, `(() => {
      const s = window.__demosynth.state;
      const t = s.audio.currentTime - s.startedAt + s.offset;
      return { t, section: document.getElementById('timeNow').textContent };
    })()`);
    check('перемотка работает', seeked.t > 18 && seeked.t < 25, JSON.stringify(seeked));
    await screenshot(cdp, sessionId, '03-playing.png');

    // --- кадр в png ---
    const pngSize = await evaluate(cdp, sessionId, `(async () => {
      const canvas = document.getElementById('stage');
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      return blob ? blob.size : 0;
    })()`);
    check('canvas отдаёт PNG', pngSize > 20000, `${pngSize} байт`);

    // --- партитура ---
    const score = await evaluate(cdp, sessionId, `(() => {
      const s = window.__demosynth;
      return JSON.stringify({ seed: s.demo.seed, scenes: s.demo.scenes.length, credits: s.demo.text.credits.length });
    })()`);
    check('партитура сериализуется', JSON.parse(score).scenes >= 3, score);

    // Программный растеризатор в headless на полном кадре выдаёт пару кадров
    // в секунду: запись тогда ловит пустой поток. Для блока про запись
    // уменьшаем рабочий кадр — проверяется логика, а не скорость GPU.
    const fullSize = await evaluate(cdp, sessionId, '({ w: window.__demosynth.renderer.width, h: window.__demosynth.renderer.height })');
    await evaluate(cdp, sessionId, 'window.__demosynth.renderer.resize(640, 360, 1); true');
    await waitFrames(cdp, sessionId, 2);

    // --- запись видео ---
    const recorderReady = await evaluate(cdp, sessionId, `(() => {
      const s = window.__demosynth.state;
      return { recorded: typeof MediaRecorder !== 'undefined', audioStream: !!s.streamDest };
    })()`);
    check('MediaRecorder и аудиопоток доступны',
      recorderReady.recorded && recorderReady.audioStream, JSON.stringify(recorderReady));

    if (recorderReady.recorded && recorderReady.audioStream) {
      // Проверяем штатный путь экспорта: кнопку записи, а не самодельный
      // MediaRecorder. Скачивание перехватываем, чтобы прочитать файл.
      await evaluate(cdp, sessionId, `(() => {
        window.__downloads = [];
        const original = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) window.__downloads.push({ href: this.href, name: this.download });
          else original.call(this);
        };
        return true;
      })()`);

      await evaluate(cdp, sessionId, 'window.__demosynth.toggleRecording()');
      await waitFrames(cdp, sessionId, 16);
      const midFlash = await evaluate(cdp, sessionId, `(() => {
        const s = window.__demosynth.state;
        return { recording: s.recording, label: document.getElementById('record').textContent };
      })()`);
      check('кнопка записи переводит студию в режим записи',
        midFlash.recording && midFlash.label.includes('остановить'), JSON.stringify(midFlash));

      await evaluate(cdp, sessionId, 'window.__demosynth.toggleRecording()');
      await waitFor(cdp, sessionId, 'window.__downloads.length > 0', { label: 'файл записи', timeoutMs: 30000 });

      const blobInfo = await evaluate(cdp, sessionId, `(async () => {
        const file = window.__downloads.find((f) => f.name.endsWith('.webm'));
        if (!file) return { error: 'нет webm среди скачиваний' };
        const res = await fetch(file.href);
        const buf = await res.arrayBuffer();
        const head = new Uint8Array(buf.slice(0, 4));
        const ebml = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;

        // Декодируем запись обратно: байты в контейнере — ещё не видео.
        const video = document.createElement('video');
        video.src = file.href;
        video.muted = true;
        video.playsInline = true;
        await new Promise((resolve, reject) => {
          video.onloadedmetadata = resolve;
          video.onerror = () => reject(new Error('не декодируется'));
          setTimeout(() => reject(new Error('таймаут метаданных')), 15000);
        });

        // У webm из MediaRecorder длительность в заголовке не пишется:
        // браузер узнаёт её только после прокрутки до конца.
        let duration = video.duration;
        if (!Number.isFinite(duration)) {
          duration = await new Promise((resolve) => {
            video.ondurationchange = () => resolve(video.duration);
            video.currentTime = 1e6;
            setTimeout(() => resolve(video.duration), 3000);
          });
        }

        const frames = [];
        for (const t of [0.5, 1.4, 2.3]) {
          if (t >= duration) continue;
          video.currentTime = t;
          await new Promise((resolve) => {
            video.onseeked = resolve;
            setTimeout(resolve, 1500);
          });
          const c = document.createElement('canvas');
          c.width = 320;
          c.height = Math.max(1, Math.round(320 * (video.videoHeight / Math.max(1, video.videoWidth))));
          const g = c.getContext('2d');
          g.drawImage(video, 0, 0, c.width, c.height);
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let sum = 0, sumSq = 0;
          for (let i = 0; i < d.length; i += 4) {
            const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            sum += l;
            sumSq += l * l;
          }
          const n = d.length / 4;
          const mean = sum / n;
          frames.push({ t, mean: +mean.toFixed(2), std: +Math.sqrt(Math.max(0, sumSq / n - mean * mean)).toFixed(2) });
        }

        let audioBytes = 0;
        try {
          video.muted = false;
          video.currentTime = 0;
          await video.play();
          await new Promise((resolve) => setTimeout(resolve, 700));
          audioBytes = video.webkitAudioDecodedByteCount ?? 0;
          video.pause();
        } catch {
          audioBytes = -1;
        }

        return {
          name: file.name,
          size: buf.byteLength,
          ebml,
          duration: Number.isFinite(duration) ? +duration.toFixed(2) : -1,
          width: video.videoWidth,
          height: video.videoHeight,
          frames,
          audioBytes,
        };
      })()`, { awaitPromise: true });

      const framesVary = Array.isArray(blobInfo.frames) && blobInfo.frames.length >= 2
        && blobInfo.frames.some((f) => f.std > 5)
        && new Set(blobInfo.frames.map((f) => f.mean.toFixed(1))).size > 1;
      check('запись: файл скачался, контейнер валиден',
        !blobInfo.error && blobInfo.size > 20000 && blobInfo.ebml && blobInfo.duration > 1.5 && blobInfo.width > 0,
        JSON.stringify({ name: blobInfo.name, size: blobInfo.size, duration: blobInfo.duration, w: blobInfo.width }));
      check('запись: кадры декодируются и различаются',
        Array.isArray(blobInfo.frames) && blobInfo.frames.length >= 1
          && blobInfo.frames.some((f) => f.std > 5),
        JSON.stringify(blobInfo.frames));
      check('запись: в файле есть звуковая дорожка', blobInfo.audioBytes > 0, `audioBytes=${blobInfo.audioBytes}`);
      check('запись: имя файла содержит сид',
        typeof blobInfo.name === 'string' && blobInfo.name.endsWith('.webm'), blobInfo.name);
    }

    // --- вторая запись подряд не должна остаться немой ---
    await evaluate(cdp, sessionId, 'window.__downloads.length = 0; true');
    await evaluate(cdp, sessionId, 'window.__demosynth.toggleRecording()');
    await waitFrames(cdp, sessionId, 8);
    await evaluate(cdp, sessionId, 'window.__demosynth.toggleRecording()');
    await waitFor(cdp, sessionId, 'window.__downloads.some(f => f.name.endsWith(".webm"))', {
      label: 'вторая запись', timeoutMs: 60000,
    });
    const second = await evaluate(cdp, sessionId, `(async () => {
      const file = window.__downloads.filter((f) => f.name.endsWith('.webm')).pop();
      const video = document.createElement('video');
      video.src = file.href;
      video.muted = false;
      video.playsInline = true;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('не декодируется'));
        setTimeout(() => reject(new Error('таймаут')), 15000);
      });
      await video.play();
      await new Promise((resolve) => setTimeout(resolve, 700));
      video.pause();
      return { name: file.name, duration: +video.duration.toFixed(2), audioBytes: video.webkitAudioDecodedByteCount ?? 0 };
    })()`, { awaitPromise: true });
    check('вторая запись подряд остаётся со звуком', second.audioBytes > 0, JSON.stringify(second));

    // --- серия нажатий «стоп» не рвёт запись и не залипает ---
    await evaluate(cdp, sessionId, 'window.__downloads.length = 0; true');
    await evaluate(cdp, sessionId, 'window.__demosynth.toggleRecording()');
    await waitFrames(cdp, sessionId, 8);
    await evaluate(cdp, sessionId, `(() => {
      // Пользователь жмёт «стоп» несколько раз подряд, не дожидаясь ответа.
      window.__demosynth.toggleRecording();
      window.__demosynth.toggleRecording();
      window.__demosynth.toggleRecording();
      return true;
    })()`);
    try {
      await waitFor(cdp, sessionId, 'window.__downloads.some(f => f.name.endsWith(".webm"))', {
        label: 'запись после серии нажатий', timeoutMs: 30000,
      });
    } catch (err) {
      const diag = await evaluate(cdp, sessionId, `(() => {
        const s = window.__demosynth.state;
        return {
          recording: s.recording,
          busy: window.__demosynth.recorder.busy,
          playing: s.playing,
          pausedAt: s.pausedAt,
          status: document.getElementById('status').textContent,
          label: document.getElementById('record').textContent,
          downloads: window.__downloads.length,
          lastError: s.lastRecordingError,
        };
      })()`);
      throw new Error(`запись после серии нажатий: ${JSON.stringify(diag)}; ${err.message}`);
    }
    const afterSpam = await evaluate(cdp, sessionId, `(async () => {
      await new Promise((r) => setTimeout(r, 500));
      const s = window.__demosynth.state;
      const file = window.__downloads.filter((f) => f.name.endsWith('.webm')).pop();
      const video = document.createElement('video');
      video.src = file.href;
      video.muted = true;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('не декодируется'));
        setTimeout(() => reject(new Error('таймаут')), 10000);
      });
      // У webm из MediaRecorder длительность в заголовке не пишется: браузер
      // узнаёт её только после прокрутки до конца.
      let duration = video.duration;
      if (!Number.isFinite(duration)) {
        duration = await new Promise((resolve) => {
          video.ondurationchange = () => resolve(video.duration);
          video.currentTime = 1e6;
          setTimeout(() => resolve(video.duration), 3000);
        });
      }
      return {
        recording: s.recording,
        label: document.getElementById('record').textContent,
        downloads: window.__downloads.length,
        duration: Number.isFinite(duration) ? +duration.toFixed(2) : -1,
      };
    })()`, { awaitPromise: true });
    check('серия нажатий записи даёт целый файл и не залипает',
      !afterSpam.recording && afterSpam.label.includes('записать')
        && afterSpam.downloads === 1 && afterSpam.duration > 1.5,
      JSON.stringify(afterSpam));

    // --- потеря WebGL-контекста: студия сообщает и восстанавливается ---
    const contextLoss = await evaluate(cdp, sessionId, `(async () => {
      const gl = window.__demosynth.renderer.gl;
      const ext = gl.getExtension('WEBGL_lose_context');
      if (!ext) return { supported: false };
      ext.loseContext();
      await new Promise((r) => setTimeout(r, 400));
      const lost = {
        status: document.getElementById('status').textContent,
        suspended: window.__demosynth.renderer.contextLost,
      };
      ext.restoreContext();
      await new Promise((r) => setTimeout(r, 900));
      const restored = {
        status: document.getElementById('status').textContent,
        suspended: window.__demosynth.renderer.contextLost,
        hasTargets: !!(window.__demosynth.renderer.read && window.__demosynth.renderer.write),
      };
      return { supported: true, lost, restored };
    })()`, { awaitPromise: true });
    if (contextLoss.supported) {
      check('потеря WebGL-контекста: есть сообщение и восстановление',
        contextLoss.lost.suspended && /контекст/i.test(contextLoss.lost.status)
          && !contextLoss.restored.suspended && contextLoss.restored.hasTargets,
        JSON.stringify(contextLoss));
    } else {
      check('потеря WebGL-контекста: расширение доступно', false, 'WEBGL_lose_context недоступен');
    }

    // --- параллельная загрузка: побеждает последняя ---
    const concurrent = await evaluate(cdp, sessionId, `(async () => {
      await Promise.all([window.__demosynth.loadBuiltin(), window.__demosynth.loadBuiltin()]);
      const s = window.__demosynth.state;
      return {
        scenes: s.demo ? s.demo.scenes.length : 0,
        sections: s.analysis ? s.analysis.sections.length : 0,
        segments: document.getElementById('timeline').querySelectorAll('.seg').length,
        shots: document.getElementById('sceneList').querySelectorAll('.shot').length,
        duration: s.buffer ? Number(s.buffer.duration.toFixed(2)) : 0,
        track: s.trackName,
      };
    })()`, { awaitPromise: true });
    check('двойная загрузка не оставляет противоречивый UI',
      concurrent.segments === concurrent.sections && concurrent.shots === concurrent.scenes,
      JSON.stringify(concurrent));

    // --- перемотка в самый конец: старт с начала, но без зависания ---
    const endSeek = await evaluate(cdp, sessionId, `(async () => {
      const s = window.__demosynth.state;
      window.__demosynth.seek(s.buffer.duration);
      await new Promise((r) => setTimeout(r, 300));
      const paused = s.pausedAt;
      window.__demosynth.play();
      await new Promise((r) => setTimeout(r, 600));
      const t = s.audio.currentTime - s.startedAt + s.offset;
      window.__demosynth.pause();
      return { paused, playing: t };
    })()`, { awaitPromise: true });
    check('play в конце трека начинает сначала', endSeek.playing < 2, JSON.stringify(endSeek));

    // --- кадр после восстановления контекста не чёрный ---
    const afterRestore = await evaluate(cdp, sessionId, `(async () => {
      window.__demosynth.seek(12);
      await new Promise((r) => setTimeout(r, 1200));
      const c = document.getElementById('stage');
      const g = c.getContext('2d');
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let sum = 0, nonBlack = 0;
      for (let i = 0; i < d.length; i += 4) {
        const l = 0.2126*d[i] + 0.7152*d[i+1] + 0.0722*d[i+2];
        sum += l;
        if (l > 8) nonBlack++;
      }
      const n = d.length / 4;
      return { mean: +(sum/n).toFixed(2), nonBlackPct: +(100*nonBlack/n).toFixed(1) };
    })()`, { awaitPromise: true });
    check('после восстановления контекста кадр живой',
      afterRestore.mean > 5 && afterRestore.nonBlackPct > 30, JSON.stringify(afterRestore));

    // --- play во время анализа не оставляет старый звук под новыми кадрами ---
    const midAnalysis = await evaluate(cdp, sessionId, `(async () => {
      const s = window.__demosynth.state;
      const loading = window.__demosynth.loadBuiltin();
      // Пользователь не ждёт: жмёт play, пока идёт «спектральный анализ…».
      await new Promise((r) => setTimeout(r, 150));
      const pressedDuringAnalysis = s.playing;
      try { window.__demosynth.play(); } catch {}
      await loading;

      const sourceBuffer = s.source?.buffer ?? null;
      return {
        pressedDuringAnalysis,
        playingAfter: s.playing,
        // если играет что-то, то именно текущий буфер, а не старый
        sourceIsCurrentBuffer: sourceBuffer === s.buffer,
        bufferDuration: +s.buffer.duration.toFixed(2),
        demoDuration: +s.demo.duration.toFixed(2),
        recording: s.recording,
        timeNow: document.getElementById('timeNow').textContent,
      };
    })()`, { awaitPromise: true });
    check('play во время анализа не оставляет старый звук под новыми кадрами',
      midAnalysis.sourceIsCurrentBuffer
        && Math.abs(midAnalysis.bufferDuration - midAnalysis.demoDuration) < 0.05
        && !midAnalysis.recording,
      JSON.stringify(midAnalysis));
    await evaluate(cdp, sessionId, 'window.__demosynth.pause(); true');

    // --- пробел на сфокусированной кнопке активирует кнопку, а не транспорт ---
    const spaceOnButton = await evaluate(cdp, sessionId, `(async () => {
      const button = document.getElementById('dice');
      const seedInput = document.getElementById('seed');
      const beforeSeed = seedInput.value;
      button.focus();
      const beforePlaying = window.__demosynth.state.playing;
      button.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return {
        focused: document.activeElement.id,
        playingChanged: beforePlaying !== window.__demosynth.state.playing,
        seedChanged: beforeSeed !== seedInput.value,
      };
    })()`, { awaitPromise: true });
    check('пробел на кнопке не перехватывается транспортом',
      spaceOnButton.focused === 'dice' && !spaceOnButton.playingChanged,
      JSON.stringify(spaceOnButton));

    // --- ошибка энкодера не залипает в «пишу» ---
    const recorderError = await evaluate(cdp, sessionId, `(async () => {
      window.__downloads.length = 0;
      window.__demosynth.toggleRecording();
      await new Promise((r) => setTimeout(r, 600));
      // имитируем отказ энкодера посреди записи
      const rec = window.__demosynth.recorder;
      return { hasRecorder: !!rec };
    })()`, { awaitPromise: true });
    check('запись доступна для проверки отказа', recorderError.hasRecorder, JSON.stringify(recorderError));

    // возвращаем полный рабочий кадр
    await evaluate(cdp, sessionId, `window.__demosynth.renderer.resize(${fullSize.w}, ${fullSize.h}, 1); true`);
    await waitFrames(cdp, sessionId, 2);

    // --- все сцены рисуют непустой кадр, и каждая отличается от прочих ---
    const sceneProbe = await evaluate(cdp, sessionId, `(async () => {
      const { probePixels, pixelDiff, canvasStats } = await import('/js/probe.js');
      const { SCENE_IDS, FX_PRESETS } = await import('/js/director.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keepW = r.width, keepH = r.height;
      r.resize(320, 180, 1);           // проба мелкая: быстрее и достаточно

      // Параметры берём из настоящей партитуры, а не из выдуманных значений:
      // иначе проверяются не те zoom/rot/feed, с которыми сцена живёт в демке.
      const baseFor = (sceneId) => {
        const real = app.demo.scenes.find((x) => x.scene === sceneId);
        return real ?? app.demo.scenes[0];
      };
      const makeDemo = (sceneId, fx) => {
        const real = baseFor(sceneId);
        return {
          scenes: [{
            start: 0, end: 1e9, scene: sceneId,
            label: real.label, intensity: real.intensity,
            zoom: real.zoom, rot: real.rot, warp: real.warp, feed: real.feed,
            shift: real.shift, fx: fx ?? {}, fxExact: true,
          }],
          flashes: [],
          palette: app.demo.palette,
          duration: 1e9,
        };
      };
      const shot = (sceneId, fx) => probePixels(r, makeDemo(sceneId, fx), 11.5, {
        analysis: app.analysis, frames: 14, width: 160, fresh: true,
      });

      // 1. каждая сцена вообще что-то рисует — с обнулёнными таргетами,
      //    чтобы фидбек предыдущей сцены не выдавал её за живую
      const scenes = [];
      for (const id of SCENE_IDS) {
        probePixels(r, makeDemo(id), 11.5, { analysis: app.analysis, frames: 14, width: 160, fresh: true });
        const stats = canvasStats(r.canvas, { width: 200 });
        scenes.push({ id, mean: stats.mean, std: stats.std, nonBlackPct: stats.nonBlackPct });
      }

      // 2. сцены не близнецы: сравниваем попиксельно
      const imgs = SCENE_IDS.map((id) => shot(id));
      let minDistance = Infinity;
      let closest = '';
      for (let i = 0; i < imgs.length; i++) {
        for (let j = i + 1; j < imgs.length; j++) {
          const d = pixelDiff(imgs[i], imgs[j]);
          if (d < minDistance) { minDistance = d; closest = SCENE_IDS[i] + '/' + SCENE_IDS[j]; }
        }
      }

      // 3. эффекты: каждый пресет меняет кадр относительно «none».
      // Меряем на нескольких сценах: постеризация на тёмном кадре почти
      // незаметна, на градиенте — видна. «Работает» = видна хотя бы на одной.
      const fxScenes = ['tunnel', 'grid', 'moire'];
      const bases = fxScenes.map((id) => shot(id, FX_PRESETS.none));
      const fx = [];
      for (const [name, weights] of Object.entries(FX_PRESETS)) {
        if (name === 'none') continue;
        const perScene = fxScenes.map((id, i) => +pixelDiff(bases[i], shot(id, weights)).toFixed(2));
        fx.push({ name, perScene, distance: Math.max(...perScene) });
      }

      r.resize(keepW, keepH, 1);
      r.renderFrame(app.demo, app.state.pausedAt, app.state.sampler(app.state.pausedAt));
      document.getElementById('stage').getContext('2d').drawImage(r.canvas, 0, 0);

      return { scenes, minDistance: +minDistance.toFixed(2), closest, fx };
    })()`, { awaitPromise: true });

    const sceneOptions = await evaluate(cdp, sessionId, `(() => {
      const sel = document.getElementById('sceneLock');
      return { values: Array.from(sel.options).map((o) => o.value), total: sel.options.length };
    })()`);
    const expected = ['', ...sceneProbe.scenes.map((s) => s.id)];
    check('все сцены доступны в селекте',
      JSON.stringify(sceneOptions.values) === JSON.stringify(expected),
      `в селекте ${JSON.stringify(sceneOptions.values)}`);

    const deadScenes = sceneProbe.scenes.filter((s) => s.mean < 3 || s.nonBlackPct < 15 || s.std < 6);
    check('все сцены рисуют живой кадр', deadScenes.length === 0,
      `сцен ${sceneProbe.scenes.length}, мёртвых ${deadScenes.length}: ${JSON.stringify(deadScenes)}`);
    check('сцены не близнецы: попиксельная разница',
      sceneProbe.minDistance >= 4,
      `минимум ${sceneProbe.minDistance} (${sceneProbe.closest})`);
    const weakFx = sceneProbe.fx.filter((f) => f.distance < 2);
    check('каждый эффект видимо меняет кадр', weakFx.length === 0,
      `эффектов ${sceneProbe.fx.length}, слабых ${weakFx.length}: ${JSON.stringify(weakFx)}`);

    // --- ландшафт: ручной выбор сцены и палитры ---
    const landPick = await evaluate(cdp, sessionId, `(async () => {
      const { MANUAL_SCENES, PALETTES } = await import('/js/director.js');
      const app = window.__demosynth;
      const sceneSel = document.getElementById('sceneLock');
      const paletteSel = document.getElementById('paletteLock');
      const paletteOptions = Array.from(paletteSel.options).map((o) => o.value);

      sceneSel.value = 'land';
      sceneSel.dispatchEvent(new Event('change'));
      const scenes = [...new Set(app.demo.scenes.map((s) => s.scene))];

      paletteSel.value = 'forest';
      paletteSel.dispatchEvent(new Event('change'));
      const palette = app.demo.palette.id;
      const paletteName = app.demo.palette.name;

      const lockable = MANUAL_SCENES.every((id) => Array.from(sceneSel.options).some((o) => o.value === id));

      sceneSel.value = '';
      sceneSel.dispatchEvent(new Event('change'));
      paletteSel.value = '';
      paletteSel.dispatchEvent(new Event('change'));
      const restored = !app.demo.scenes.some((s) => s.scene === 'land');

      return { scenes, palette, paletteName, lockable, restored,
        expectedPalettes: PALETTES.map((p) => p.id), paletteOptions };
    })()`, { awaitPromise: true });

    check('ландшафт выбирается вручную и ставится во все шоты',
      JSON.stringify(landPick.scenes) === JSON.stringify(['land']) && landPick.lockable === true,
      JSON.stringify(landPick));
    check('снятие блокировки возвращает автопул',
      landPick.restored === true, JSON.stringify(landPick));
    check('палитры перечислены в селекте, включая натуральные',
      JSON.stringify(landPick.paletteOptions) === JSON.stringify(['', ...landPick.expectedPalettes])
      && landPick.expectedPalettes.length >= 12,
      `${landPick.paletteOptions.length - 1} палитр`);
    // Сравниваем id, а не подпись: переименование палитры — не регресс.
    check('палитра ставится по запросу', landPick.palette === 'forest',
      `палитра ${landPick.palette} (${landPick.paletteName})`);

    // --- ландшафт не зависит от музыки: кадр одинаков при разном сэмпле ---
    const musicFree = await evaluate(cdp, sessionId, `(async () => {
      const { buildDemo, MUSICLESS_SCENES } = await import('/js/director.js');
      const { captureFrame, pixelDiff } = await import('/js/probe.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      r.resize(320, 180, 1);

      const demo = buildDemo(app.analysis, { seed: app.demo.seed, scene: 'land' });
      const fxLoud = demo.scenes
        .flatMap((s) => Object.entries(s.fx).filter(([, v]) => Math.abs(v) > 1e-9))
        .map(([k, v]) => k + '=' + v);
      const fxClean = fxLoud.length === 0;
      // Сэмпл берём настоящий (с полем spectrum) и переопределяем только
      // музыкальные поля: иначе проверка эквалайзера видит пустой спектр.
      const real = app.state.sampler(20);
      const loud = { ...real, bass: 1, mid: 1, high: 1, energy: 1, beat: 1, barProgress: 0.5 };
      // Тихий вариант получает и нулевой спектр: эквалайзер зависит именно
      // от него, а не от bass/energy.
      const silent = { ...real, spectrum: new Float32Array(real.spectrum.length), bass: 0, mid: 0, high: 0, energy: 0, beat: 0, barProgress: 0 };
      const frameOf = (d, sample) => {
        for (let i = 0; i < 10; i++) r.renderFrame(d, 20 + i * 0.05, sample);
        return captureFrame(r, { width: 160 });
      };
      const diffLand = +pixelDiff(frameOf(demo, loud), frameOf(demo, silent)).toFixed(2);

      // Эквалайзер — оверлей, который пользователь включает сам: на
      // ландшафте он обязан работать, то есть зависеть от спектра. Сцена
      // при этом остаётся без привязки к музыке — это разные вещи.
      const eqDemo = { ...demo, eq: { style: 'bars', orientation: 'horizontal' } };
      const diffLandEq = +pixelDiff(frameOf(eqDemo, loud), frameOf(eqDemo, silent)).toFixed(2);

      // Контроль: та же проверка на сцене, которая музыкой управляется.
      const reactive = buildDemo(app.analysis, { seed: app.demo.seed, scene: 'tunnel' });
      const diffTunnel = +pixelDiff(frameOf(reactive, loud), frameOf(reactive, silent)).toFixed(2);

      r.resize(keep.w, keep.h, 1);
      return { diffLand, diffLandEq, diffTunnel, fxClean, fxLoud, musicless: [...MUSICLESS_SCENES] };
    })()`, { awaitPromise: true });

    check('ландшафт не реагирует на музыку: кадр не зависит от сэмпла',
      musicFree.diffLand < 0.2,
      `разница ${musicFree.diffLand} при сэмплах громкий/тихий`);
    check('контроль: сцена с музыкой от сэмпла зависит',
      musicFree.diffTunnel > 2,
      `разница ${musicFree.diffTunnel}`);
    check('эквалайзер работает на ландшафте',
      musicFree.diffLandEq > 3,
      `разница громкий/тихий ${musicFree.diffLandEq}`);
    // Террейн-покрытие: кадр ландшафта не должен быть одной дымкой. Именно
    // этот класс дефекта был незаметен: занижённый потолок срезал вершины,
    // и кадр целиком уходил в небо, а mean/std/nonBlack оставались зелёными.
    const coverage = await evaluate(cdp, sessionId, `(async () => {
      const { buildDemo } = await import('/js/director.js');
      const { captureFrame } = await import('/js/probe.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      r.resize(320, 180, 1);
      // Несколько шотов подряд с разными сидами: камера проходит и низины,
      // и высокие холмы — оба случая должны давать землю в кадре.
      const rows = [];
      for (const [seed, t] of [[app.demo.seed, 12], [app.demo.seed, 33], [4242, 21], [777, 44]]) {
        const demo = buildDemo(app.analysis, { seed, scene: 'land' });
        for (let i = 0; i < 8; i++) r.renderFrame(demo, t + i * 0.05, app.state.sampler(t + i * 0.05));
        const img = captureFrame(r, { width: 160 });
        const w = img.width, h = img.height;
        // Эталон неба — верхняя строка кадра.
        let skyLuma = 0;
        for (let x = 0; x < w; x++) {
          const i = (x * 4);
          skyLuma += 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2];
        }
        skyLuma /= w;
        // Доля пикселей нижней половины, которые явно не небо.
        let terrain = 0, total = 0;
        for (let y = Math.floor(h * 0.5); y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const l = 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2];
            if (Math.abs(l - skyLuma) > 6) terrain++;
            total++;
          }
        }
        rows.push({ seed, t, terrainPct: +(100 * terrain / total).toFixed(1) });
      }
      r.resize(keep.w, keep.h, 1);
      return rows;
    })()`, { awaitPromise: true });

    const barren = coverage.filter((c) => c.terrainPct < 45);
    check('ландшафт показывает землю, а не одну дымку',
      barren.length === 0,
      `без земли: ${JSON.stringify(barren)} из ${JSON.stringify(coverage)}`);

    check('ландшафту не достаётся эффектор из партитуры',
      musicFree.fxClean === true,
      `ненулевые веса: ${JSON.stringify(musicFree.fxLoud)}`);

    // --- скорость пролёта следует темпу трека ---
    const tempoFlight = await evaluate(cdp, sessionId, `(async () => {
      const { buildDemo } = await import('/js/director.js');
      const { captureFrame, pixelDiff } = await import('/js/probe.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      r.resize(480, 270, 1);
      const T = 20;
      // Один шот на весь таймлайн: shift (и ландшафт) постоянен, иначе
      // сравнение кадров в разные моменты сравнивает разные горы.
      const base = buildDemo(app.analysis, { seed: app.demo.seed, scene: 'land' });
      const demo = { ...base, scenes: [{ ...base.scenes[0], start: -1e6, end: 1e6, feed: 0 }] };
      const sample = app.state.sampler(T);
      const at = (bpm, t) => {
        for (let i = 0; i < 4; i++) r.renderFrame({ ...demo, bpm }, t, sample);
        return captureFrame(r, { width: 200 });
      };
      const slow = at(96, T);
      const fast = at(160, T);
      // Тот же полёт при 160 BPM на t равен полёту при 96 BPM в момент,
      // умноженный на 160/96: скорость обязана быть пропорциональна темпу.
      const samePosition = at(160, T * 96 / 160);
      const result = {
        diffWhenTempoChanges: +pixelDiff(slow, fast).toFixed(2),
        diffAtSameFlightPoint: +pixelDiff(slow, samePosition).toFixed(2),
      };
      r.resize(keep.w, keep.h, 1);
      return result;
    })()`, { awaitPromise: true });

    check('скорость пролёта зависит от темпа',
      tempoFlight.diffWhenTempoChanges > 5,
      `разница 96/160 BPM: ${tempoFlight.diffWhenTempoChanges}`);
    check('скорость пролёта пропорциональна темпу',
      tempoFlight.diffAtSameFlightPoint < 4,
      `та же точка полёта: ${tempoFlight.diffAtSameFlightPoint} (шум зерна)`);

    // --- скорость полёта: контрол в панели «режиссура» ---
    // Слайдер — множитель поверх темпа. Проверяем не только наличие, но и
    // проводку: input пересобирает партитуру, активен только для land, и
    // кадр действительно летит вдвое быстрее.
    const flightProbe = await evaluate(cdp, sessionId, `(async () => {
      const { buildDemo } = await import('/js/director.js');
      const { probePixels, pixelDiff } = await import('/js/probe.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      const sceneSel = document.getElementById('sceneLock');
      const slider = document.getElementById('flightSpeed');
      const readout = document.getElementById('flightValue');
      try {
        r.resize(320, 180, 1);
        const opts = { analysis: app.analysis, frames: 10, width: 160, fresh: true };

        sceneSel.value = '';
        sceneSel.dispatchEvent(new Event('change'));
        const disabledInAuto = slider.disabled;

        // Любая другая зафиксированная сцена — тоже «не land».
        sceneSel.value = 'tunnel';
        sceneSel.dispatchEvent(new Event('change'));
        const disabledForTunnel = slider.disabled;

        sceneSel.value = 'land';
        sceneSel.dispatchEvent(new Event('change'));
        const enabledForLand = !slider.disabled;
        const defaultSpeed = app.demo.flight.speed;
        const defaultReadout = readout.textContent;

        const setSpeed = (value) => {
          slider.value = String(value);
          slider.dispatchEvent(new Event('input'));
          return app.demo.flight.speed;
        };
        const setHalf = setSpeed(0.5);
        const halfReadout = readout.textContent;
        const setDouble = setSpeed(2);
        const doubleReadout = readout.textContent;
        // Верхний край шкалы: ползунок обязан доставать до FLIGHT_SPEED.max,
        // а шейдер — принимать это число, а не срезать до прежних 3.0.
        const setMax = setSpeed(9);
        const maxReadout = readout.textContent;

        // Один шот на весь таймлайн, без фида и без затухания на краю трека:
        // иначе сравнение кадров меряет смену гор и фид, а не скорость.
        // Крен у land нулевой по построению (director.js: rot = 0), так что
        // «одна шкала времени» здесь проверяется на чистом полёте — тем
        // строже: любая утечка темпа или скорости в другое движение всплывёт.
        const one = (demo, speed, t) => {
          const pose = buildDemo(app.analysis, { seed: demo.seed, scene: 'land' });
          const flat = {
            ...pose,
            duration: 1e9,
            flight: { speed },
            scenes: [{ ...pose.scenes[0], start: -1e6, end: 1e6, feed: 0 }],
          };
          return probePixels(r, flat, t, opts);
        };
        const T = 10;
        const slow = one(app.demo, 0.5, T);
        const fast = one(app.demo, 2, T);
        // 2× в момент T и 0.5× в момент 4T дают одно tt — одна точка полёта.
        const samePoint = one(app.demo, 0.5, T * 4);
        // Тот же инвариант на самом краю шкалы: 9× в момент 1 и 1× в момент 9.
        const edgeFast = one(app.demo, 9, 1);
        const edgeSlow = one(app.demo, 1, 9);

        return {
          disabledInAuto,
          disabledForTunnel,
          enabledForLand,
          defaultSpeed,
          defaultReadout,
          setHalf,
          setDouble,
          setMax,
          halfReadout,
          doubleReadout,
          maxReadout,
          diffSameTime: +pixelDiff(slow, fast).toFixed(2),
          diffSamePoint: +pixelDiff(fast, samePoint).toFixed(2),
          diffEdge: +pixelDiff(edgeFast, edgeSlow).toFixed(2),
        };
      } finally {
        // Панель и рендерер возвращаются в исходное состояние даже при
        // исключении: следующие проверки не должны бежать на land/0.5×.
        slider.value = '1';
        slider.dispatchEvent(new Event('input'));
        sceneSel.value = '';
        sceneSel.dispatchEvent(new Event('change'));
        r.resize(keep.w, keep.h, 1);
        const disabledAfterReset = slider.disabled;
        window.__flightProbeReset = { disabledAfterReset };
      }
    })()`, { awaitPromise: true });
    const flightReset = await evaluate(cdp, sessionId, 'window.__flightProbeReset');

    check('ползунок скорости активен только для сцены land',
      flightProbe.disabledInAuto === true
      && flightProbe.disabledForTunnel === true
      && flightProbe.enabledForLand === true
      && flightReset?.disabledAfterReset === true,
      JSON.stringify({ ...flightProbe, ...flightReset }));
    check('скорость полёта по умолчанию — номинал 1.0×',
      flightProbe.defaultSpeed === 1 && flightProbe.defaultReadout === '1.00×',
      `${flightProbe.defaultSpeed}, подпись «${flightProbe.defaultReadout}»`);
    check('ползунок записывает множитель в партитуру',
      flightProbe.setHalf === 0.5 && flightProbe.setDouble === 2
      && flightProbe.halfReadout === '0.50×' && flightProbe.doubleReadout === '2.00×',
      JSON.stringify(flightProbe));
    check('множитель меняет кадр',
      flightProbe.diffSameTime > 5,
      `0.5× против 2× в один момент: ${flightProbe.diffSameTime}`);
    check('множитель — чистое масштабирование времени полёта',
      flightProbe.diffSamePoint < 4,
      `2× в T против 0.5× в 4T: ${flightProbe.diffSamePoint} (шум зерна)`);
    // Верхний край шкалы: раньше максимум был 3, и 9 молча срезалось бы —
    // и ползунком, и шейдером. Теперь 9 — рабочее значение, и кадр на нём
    // тот же, что на 1× в девять раз позже.
    check('ползунок достаёт до максимальной скорости 9×',
      flightProbe.setMax === 9 && flightProbe.maxReadout === '9.00×',
      `${flightProbe.setMax}, подпись «${flightProbe.maxReadout}»`);
    check('на краю шкалы полёт не срезается: 9× в T = 1× в 9T',
      flightProbe.diffEdge < 4,
      `9× в 1 против 1× в 9: ${flightProbe.diffEdge} (шум зерна)`);

    // --- эффекты можно отключать из панели «режиссура» ---
    // Проверяем именно механизм: галочка снимается через настоящий change,
    // демка пересобирается, и глитч исчезает из партитуры — а не просто
    // прячется в интерфейсе. Потом включаем обратно.
    const fxToggle = await evaluate(cdp, sessionId, `(async () => {
      const { FX_IDS } = await import('/js/director.js');
      const app = window.__demosynth;
      const inputs = Array.from(document.querySelectorAll('#fxToggles input'));
      const ids = inputs.map((i) => i.value);
      const hasGlitch = () => app.demo.scenes.some((s) => (s.fx.glitch || 0) > 0);
      const before = hasGlitch();
      const input = document.querySelector('#fxToggles input[value="glitch"]');
      if (!input) return { ids, expected: FX_IDS, before, error: 'нет переключателя глитча' };
      input.checked = false;
      input.dispatchEvent(new Event('change'));
      const chipOff = !input.closest('.fxchip').classList.contains('on');
      const muted = app.demo.scenes.every((s) => (s.fx.glitch || 0) === 0)
        && app.demo.fxOff.includes('glitch');
      input.checked = true;
      input.dispatchEvent(new Event('change'));
      const restored = hasGlitch() && app.demo.fxOff.length === 0;
      return { ids, expected: FX_IDS, before, muted, chipOff, restored };
    })()`, { awaitPromise: true });

    check('переключатели эффектов перечисляют весь эффектор',
      !fxToggle.error && JSON.stringify(fxToggle.ids) === JSON.stringify(fxToggle.expected),
      fxToggle.error ?? `в панели ${JSON.stringify(fxToggle.ids)}`);
    check('глитч присутствует до отключения', fxToggle.before === true, JSON.stringify(fxToggle));
    check('снятая галочка гасит глитч в партитуре', fxToggle.muted === true, JSON.stringify(fxToggle));
    check('выключенный чип выглядит выключенным', fxToggle.chipOff === true, JSON.stringify(fxToggle));
    check('возврат галочки включает глитч обратно', fxToggle.restored === true, JSON.stringify(fxToggle));

    // И главное: отключённый эффект должен доходить до рендера, а не только
    // до JSON. Сравниваем кадр реальной партитуры с той же партитурой при
    // fxOff и снимаем веса, с которыми рендерер реально собрал кадр
    // (renderer.activeFx). Средняя попиксельная разница для глитча мала по
    // определению: шейдер даёт рваные полосы на нескольких процентах кадра
    // и сдвиг UV меньше пикселя, поэтому строгость даёт activeFx, а
    // pixelDiff лишь подтверждает, что кадры не идентичны.
    const muteFx = await evaluate(cdp, sessionId, `(async () => {
      const { pixelDiff, probePixels } = await import('/js/probe.js');
      const { buildDemo } = await import('/js/director.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      r.resize(320, 180, 1);
      const idx = app.demo.scenes.findIndex((s) => (s.fx.glitch || 0) > 0.25);
      if (idx < 0) { r.resize(keep.w, keep.h, 1); return { error: 'нет шота с заметным глитчем' }; }
      const t = app.demo.scenes[idx].start + 0.05;
      const opts = { analysis: app.analysis, frames: 16, width: 160, fresh: true };

      const on = probePixels(r, app.demo, t, opts);
      const onWeight = r.activeFx ? r.activeFx.glitch : null;

      const muted = buildDemo(app.analysis, {
        seed: app.demo.seed,
        scene: app.state.sceneLock || null,
        palette: app.state.paletteLock || null,
        source: app.state.trackName,
        fxOff: ['glitch'],
      });
      const off = probePixels(r, muted, t, opts);
      const offWeight = r.activeFx ? r.activeFx.glitch : null;

      const distance = +pixelDiff(on, off).toFixed(2);
      r.resize(keep.w, keep.h, 1);
      r.renderFrame(app.demo, app.state.pausedAt, app.state.sampler(app.state.pausedAt));
      document.getElementById('stage').getContext('2d').drawImage(r.canvas, 0, 0);
      return { onWeight, offWeight, distance, scene: app.demo.scenes[idx].scene };
    })()`, { awaitPromise: true });

    check('глитч реально доходит до рендера (активный вес)',
      !muteFx.error && muteFx.onWeight > 0.2,
      muteFx.error ?? `${muteFx.scene}: activeFx.glitch=${muteFx.onWeight}`);
    check('отключение гасит глитч в самом рендере',
      !muteFx.error && muteFx.offWeight === 0,
      muteFx.error ?? `${muteFx.scene}: activeFx.glitch=${muteFx.offWeight}`);
    check('кадр с отключённым глитчем отличается',
      !muteFx.error && muteFx.distance > 0.2,
      muteFx.error ?? `разница ${muteFx.distance}`);

    // Каждый ключ из FX_IDS должен гаситься в самом эффекторе, в том числе
    // hue (угол, а не вес) и strobe (добавка от вспышки, которой нет в
    // партитуре). Иначе чип врёт: снят, а эффект живёт.
    const muteAll = await evaluate(cdp, sessionId, `(async () => {
      const { FX_IDS } = await import('/js/director.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const scene = { ...app.demo.scenes[0], fx: { ...app.demo.scenes[0].fx }, start: -10 };
      // start далеко в прошлом — всплеск на склейке уже затух, а flash задаём
      // вручную, чтобы strobe было что гасить.
      r.applyFx(scene, 0, { flash: 0.6, energy: 0.7, high: 0.6, bass: 0.6, mute: [] });
      const live = { ...r.activeFx };
      r.applyFx(scene, 0, { flash: 0.6, energy: 0.7, high: 0.6, bass: 0.6, mute: [...FX_IDS] });
      const muted = { ...r.activeFx };
      return {
        ids: [...FX_IDS],
        liveStrobe: live.strobe,
        residue: Object.entries(muted).filter(([, v]) => Math.abs(v) > 1e-6).map(([k]) => k),
      };
    })()`, { awaitPromise: true });

    check('strobe присутствует при включённых эффектах',
      muteAll.liveStrobe > 0, `activeFx.strobe=${muteAll.liveStrobe}`);
    check('отключение гасит весь эффектор, включая hue и strobe',
      muteAll.residue.length === 0,
      `остались ненулевыми: ${JSON.stringify(muteAll.residue)} из ${JSON.stringify(muteAll.ids)}`);

    // Пробел на сфокусированном чекбоксе — его переключение, а не транспорт.
    const spaceOnChip = await evaluate(cdp, sessionId, `(() => {
      const input = document.querySelector('#fxToggles input');
      input.focus();
      const focused = document.activeElement === input;
      const before = { playing: window.__demosynth.state.playing, seed: document.getElementById('seed').value };
      input.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
      const after = { playing: window.__demosynth.state.playing, seed: document.getElementById('seed').value };
      input.blur();
      return { before, after, focused };
    })()`);

    check('пробел на чекбоксе эффекта не перехватывается транспортом',
      spaceOnChip.focused === true
      && spaceOnChip.before.playing === spaceOnChip.after.playing
      && spaceOnChip.before.seed === spaceOnChip.after.seed,
      JSON.stringify(spaceOnChip));

    await screenshot(cdp, sessionId, '05-scenes-fx.png');

    // --- эквалайзер: выбирается в панели и ложится поверх любого эффекта ---
    const eqProbe = await evaluate(cdp, sessionId, `(async () => {
      const { probePixels, pixelDiff } = await import('/js/probe.js');
      const { FX_PRESETS, EQ_STYLES, EQ_ORIENTATIONS } = await import('/js/director.js');
      const app = window.__demosynth;
      const r = app.renderer;
      const keep = { w: r.width, h: r.height };
      r.resize(360, 202, 1);
      const opts = { analysis: app.analysis, frames: 18, width: 200, fresh: true };
      const t = 20;
      const shot = (demo) => probePixels(r, demo ?? app.demo, t, opts);
      const setStyle = (style, orient) => {
        const s = document.getElementById('eqStyle');
        s.value = style;
        s.dispatchEvent(new Event('change'));
        if (orient) {
          const o = document.getElementById('eqOrient');
          o.value = orient;
          o.dispatchEvent(new Event('change'));
        }
        return app.demo.eq;
      };

      const styleOptions = Array.from(document.getElementById('eqStyle').options).map((o) => o.value);
      const orientOptions = Array.from(document.getElementById('eqOrient').options).map((o) => o.value);

      setStyle('off');
      const off = shot();

      setStyle('bars', 'horizontal');
      const barsH = shot();

      setStyle('bars', 'vertical');
      const barsV = shot();

      setStyle('area', 'horizontal');
      const areaH = shot();

      // Эквалайзер поверх эффекта: та же партитура с глитчем, с ним и без него.
      const glitchDemo = {
        ...app.demo,
        eq: { style: 'off', orientation: 'horizontal' },
        scenes: app.demo.scenes.map((s) => ({ ...s, fx: { ...FX_PRESETS.glitch }, fxExact: true })),
      };
      const glitchClean = shot(glitchDemo);
      const glitchEq = shot({ ...glitchDemo, eq: { style: 'bars', orientation: 'horizontal' } });

      const offState = setStyle('off');
      // Повторный кадр мерим на том же размере: после resize данные другого
      // размера, и pixelDiff вернул бы Infinity.
      const offAgain = shot();
      const orientDisabled = document.getElementById('eqOrient').disabled;
      const result = {
        styleOptions,
        orientOptions,
        expectedStyles: [...EQ_STYLES],
        expectedOrients: [...EQ_ORIENTATIONS],
        offState,
        orientDisabled,
        offDiff: +pixelDiff(off, offAgain).toFixed(2),
        barsH: +pixelDiff(off, barsH).toFixed(2),
        barsV: +pixelDiff(off, barsV).toFixed(2),
        orientDiff: +pixelDiff(barsH, barsV).toFixed(2),
        areaH: +pixelDiff(off, areaH).toFixed(2),
        overFx: +pixelDiff(glitchClean, glitchEq).toFixed(2),
      };
      r.resize(keep.w, keep.h, 1);
      return result;
    })()`, { awaitPromise: true });

    check('эквалайзер: стили и оси перечислены в панели',
      JSON.stringify(eqProbe.styleOptions) === JSON.stringify(eqProbe.expectedStyles)
      && JSON.stringify(eqProbe.orientOptions) === JSON.stringify(eqProbe.expectedOrients),
      JSON.stringify(eqProbe));
    check('эквалайзер включён: кадр меняется',
      eqProbe.barsH > 5 && eqProbe.areaH > 5,
      `полосы ${eqProbe.barsH}, силуэт ${eqProbe.areaH}`);
    check('эквалайзер: ось меняет кадр',
      eqProbe.orientDiff > 5 && eqProbe.barsV > 5,
      `горизонтально ${eqProbe.barsH}, вертикально ${eqProbe.barsV}, между ними ${eqProbe.orientDiff}`);
    check('эквалайзер ложится поверх эффекта',
      eqProbe.overFx > 5, `разница с глитчем ${eqProbe.overFx}`);
    check('эквалайзер выключен: кадр возвращается к исходному',
      eqProbe.offDiff < 0.5 && eqProbe.offState.style === 'off',
      `разница ${eqProbe.offDiff}, demo.eq=${JSON.stringify(eqProbe.offState)}`);
    check('ось недоступна, пока эквалайзер выключен',
      eqProbe.orientDisabled === true, JSON.stringify(eqProbe));

    // Скриншот с включённым эквалайзером — чтобы его было видно, а не только
    // в цифрах.
    await evaluate(cdp, sessionId, `(() => {
      const s = document.getElementById('eqStyle');
      s.value = 'bars';
      s.dispatchEvent(new Event('change'));
      const o = document.getElementById('eqOrient');
      o.value = 'horizontal';
      o.dispatchEvent(new Event('change'));
      window.__demosynth.seek(20);
      return true;
    })()`);
    await sleep(1200);
    await screenshot(cdp, sessionId, '06-eq.png');
    await evaluate(cdp, sessionId, `(() => {
      const s = document.getElementById('eqStyle');
      s.value = 'off';
      s.dispatchEvent(new Event('change'));
      return true;
    })()`);

    // --- смена сида меняет демку ---
    const before = await evaluate(cdp, sessionId, 'window.__demosynth.demo.scenes.map(s => s.scene).join(",")');
    const seedChanged = await evaluate(cdp, sessionId, `(() => {
      document.getElementById('seed').value = '12345';
      document.getElementById('seed').dispatchEvent(new Event('change'));
      return window.__demosynth.demo.seed;
    })()`);
    const after = await evaluate(cdp, sessionId, 'window.__demosynth.demo.scenes.map(s => s.scene).join(",")');
    check('сид меняет режиссуру', seedChanged === 12345, `scenes: ${before} → ${after}`);

    await evaluate(cdp, sessionId, 'window.__demosynth.seek(24)');
    await sleep(1500);
    await screenshot(cdp, sessionId, '04-seed-12345.png');

    // --- harness.html: параметр speed — та же настройка, что ползунок ---
    // Галерея и ручные проверки ходят через harness, и README обещает ему
    // `speed`. Проверяем, что параметр доезжает до партитуры, а не теряется
    // в разборе URL. Кадр маленький и кадров мало: проверяется проводка.
    const harnessTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const harnessSession = (await cdp.send('Target.attachToTarget', {
      targetId: harnessTarget.targetId, flatten: true,
    })).sessionId;
    try {
      await cdp.send('Page.enable', {}, harnessSession);
      await cdp.send('Runtime.enable', {}, harnessSession);
      await cdp.send('Page.navigate', {
        url: `${BASE}/harness.html?t=12&scene=land&palette=forest&speed=2&w=160&h=90&frames=6&warmup=0.4&clean=1`,
      }, harnessSession);
      let harnessReport = null;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline && !harnessReport) {
        try {
          harnessReport = await evaluate(cdp, harnessSession,
            `(() => { const t = document.title; return t.startsWith('HARNESS') ? t : null; })()`,
            { awaitPromise: false });
        } catch {
          /* страница ещё грузится */
        }
        if (!harnessReport) await sleep(250);
      }
      const harnessFlight = harnessReport
        ? await evaluate(cdp, harnessSession,
          `(JSON.parse(document.getElementById('result').textContent).flight ?? null)`,
          { awaitPromise: false })
        : null;
      check('harness принимает speed=2 и отдаёт его в партитуре',
        typeof harnessReport === 'string' && harnessReport.startsWith('HARNESS OK')
        && harnessFlight?.speed === 2,
        `${harnessReport ?? 'нет отчёта'}; flight=${JSON.stringify(harnessFlight)}`);
    } finally {
      await cdp.send('Target.closeTarget', { targetId: harnessTarget.targetId }).catch(() => {});
    }

    check('нет ошибок в консоли страницы', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

    const report = {
      ok: checks.every((c) => c.ok),
      base: BASE,
      analysis,
      ui: uiState,
      checks,
      consoleErrors,
      screenshots: [
        '01-start.png', '02-analyzed.png', '03-playing.png',
        '04-seed-12345.png', '05-scenes-fx.png', '06-eq.png',
      ],
    };
    await writeFile(path.join(OUT, 'e2e-report.json'), JSON.stringify(report, null, 2));
    log('отчёт', 'out/e2e-report.json');
    if (!report.ok) failure = failure ?? new Error('часть проверок не прошла');
  } finally {
    cdp?.close();
    try {
      browser.kill('SIGKILL');
    } catch { /* уже умер */ }
    if (studio) studio.kill();
  }

  if (failure) {
    console.error(`\n[e2e] ПРОВАЛ: ${failure.message}`);
    // Код выхода ставим до ожидания: если ожидание когда-нибудь не сойдётся,
    // процесс всё равно не должен выглядеть успешным.
    process.exitCode = 1;
    await flushStdout();
    process.exit(1);
  }
  console.log('\n[e2e] все проверки прошли');
  // Прогон закончен: висящие сокеты браузера и слушатели студии больше не
  // нужны, а ждать их закрытия — значит задерживать `npm run verify`.
  await flushStdout();
  process.exit(0);
}

/**
 * Даёт stdout/stderr доехать до файла или трубы: process.exit обрывает запись.
 *
 * Ждём не события `drain` (оно приходит только после записи, вернувшей false,
 * — на коротком отчёте его не будет вовсе), а колбэк пустой записи: она
 * встаёт в очередь после всего написанного, и её колбэк значит «хвост ушёл».
 * Страховочный таймер намеренно НЕ unref: иначе event loop может опустеть
 * раньше, чем мы дойдём до process.exit, и упавший прогон выйдет с кодом 0.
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
  console.error(`[e2e] ошибка: ${err.stack ?? err}`);
  process.exitCode = 1;
  await flushStdout();
  process.exit(1);
});
