// scripts/e2e-file.mjs — проверка на настоящем mp3: декодирование, анализ,
// режиссура, кадр. Файл передаётся аргументом; в репозиторий он не попадает.
//
//   node scripts/e2e-file.mjs /path/to/track.mp3

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'out');
const FILE = process.argv[2];
const PORT = Number(process.env.PORT ?? 8200);
const CDP_PORT = Number(process.env.CDP_PORT ?? 9334);
const BASE = `http://127.0.0.1:${PORT}`;

if (!FILE) {
  console.error('укажи путь к аудиофайлу');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* стартует */ }
    await sleep(150);
  }
  return false;
}

async function main() {
  await mkdir(OUT, { recursive: true });

  const bin = '/tmp/demosynth-e2e-bin';
  await new Promise((resolve, reject) => {
    const build = spawn('go', ['build', '-o', bin, '.'], { cwd: ROOT, stdio: 'inherit' });
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build ${code}`))));
  });
  const studio = spawn(bin, ['-addr', `127.0.0.1:${PORT}`, '-open=false'], { stdio: 'ignore' });
  if (!(await waitForHttp(`${BASE}/api/health`))) throw new Error('студия не поднялась');

  const browser = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars',
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1440,900', `--remote-debugging-port=${CDP_PORT}`,
    '--user-data-dir=/tmp/demosynth-e2e-file-profile', 'about:blank',
  ], { stdio: 'ignore' });

  try {
    let wsUrl = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !wsUrl) {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
        wsUrl = (await res.json()).webSocketDebuggerUrl;
      } catch { /* ждём */ }
      if (!wsUrl) await sleep(150);
    }
    if (!wsUrl) throw new Error('CDP недоступен');

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
    });

    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params.exceptionDetails.exception?.description ?? 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
      }
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const msgId = ++id;
      // Таймер снимается вместе с ответом и не держит event loop: иначе
      // успешный прогон висит ещё три минуты после последней проверки.
      const timer = setTimeout(() => {
        if (pending.has(msgId)) {
          pending.delete(msgId);
          reject(new Error(`timeout ${method}`));
        }
      }, 180000);
      timer.unref?.();
      pending.set(msgId, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

    const { targetInfos } = await send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('DOM.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId);

    await send('Page.navigate', { url: `${BASE}/` }, sessionId);
    const waitFor = async (expression, label, timeoutMs = 180000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const r = await send('Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true, userGesture: true,
        }, sessionId);
        if (r.result?.value) return r.result.value;
        await sleep(300);
      }
      throw new Error(`не дождались: ${label}`);
    };
    await waitFor('window.__demosynth && window.__demosynth.renderer', 'рендерер');

    // Передаём файл прямо в input — как будто пользователь выбрал его вручную.
    const { root } = await send('DOM.getDocument', {}, sessionId);
    const { nodeId } = await send('DOM.querySelector', {
      nodeId: root.nodeId, selector: '#file',
    }, sessionId);
    await send('DOM.setFileInputFiles', { files: [FILE], nodeId }, sessionId);

    await waitFor('window.__demosynth.state.demo !== null', 'анализ файла', 240000);

    const info = await waitFor(`(() => {
      const s = window.__demosynth.state;
      if (!s.demo) return null;
      return JSON.stringify({
        track: s.trackName,
        duration: Number(s.analysis.duration.toFixed(2)),
        bpm: s.analysis.bpm,
        confidence: Number(s.analysis.tempoConfidence.toFixed(2)),
        key: s.analysis.key.name,
        sections: s.analysis.sections.map(x => x.label + '@' + x.start.toFixed(1)),
        scenes: s.demo.scenes.map(x => x.scene + '@' + x.start.toFixed(1)),
        palette: s.demo.palette.name,
        seed: s.demo.seed,
      });
    })()`, 'отчёт');

    const parsed = JSON.parse(info);

    // Кадр из середины трека
    const mid = Math.min(parsed.duration - 2, parsed.duration * 0.45);
    await send('Runtime.evaluate', {
      expression: `window.__demosynth.seek(${mid})`,
      userGesture: true,
    }, sessionId);
    await sleep(2200);
    const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(path.join(OUT, 'real-track.png'), Buffer.from(shot.data, 'base64'));

    const pixels = await send('Runtime.evaluate', {
      expression: `(() => {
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
        return JSON.stringify({ meanLuma: +(sum/n).toFixed(2), nonBlackPct: +(100*nonBlack/n).toFixed(2) });
      })()`,
      returnByValue: true,
    }, sessionId);

    const frame = JSON.parse(pixels.result.value);
    // Кадр проверяется, а не только снимается: чёрный PNG на настоящем
    // треке — это провал, даже если консоль молчит. Раньше отчёт писал
    // ok:true и выходил с ok:true при любом кадре.
    const alive = frame.meanLuma >= 2 && frame.nonBlackPct >= 8;
    const problems = [
      ...errors.map((e) => `консоль: ${e}`),
      ...(alive ? [] : [`кадр мёртвый: meanLuma ${frame.meanLuma}, nonBlackPct ${frame.nonBlackPct}`]),
      ...(parsed.scenes.length ? [] : ['партитура пустая: ни одной сцены']),
    ];
    const report = {
      ok: problems.length === 0,
      file: path.basename(FILE),
      ...parsed,
      frame,
      alive,
      errors,
      problems,
    };
    await writeFile(path.join(OUT, 'real-track-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
      console.error(`\n[e2e-file] ПРОВАЛ: ${problems.join(' | ')}`);
    }
  } finally {
    browser.kill('SIGKILL');
    studio.kill();
  }
}

/**
 * Даёт stdout/stderr доехать до файла или трубы: process.exit обрывает запись.
 * Ждём колбэк пустой записи, а не `drain`: `drain` приходит только после
 * записи, вернувшей false, и на коротком отчёте не придёт вовсе. Страховочный
 * таймер не unref — иначе процесс может выйти раньше process.exit.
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

main()
  .then(async () => {
    await flushStdout();
    process.exit(process.exitCode ?? 0);
  })
  .catch(async (err) => {
    console.error(err.stack ?? err);
    await flushStdout();
    process.exit(1);
  });
