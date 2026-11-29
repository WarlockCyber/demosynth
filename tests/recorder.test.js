// tests/recorder.test.js — контракт записи: клоны аудио, разбор сессии при
// ошибке, гонка старт/стоп. Браузерные API подменяются минимальными заглушками,
// потому что проверяется логика владения потоками, а не сам кодек.

import test from 'node:test';
import assert from 'node:assert/strict';

/** Ставит заглушки MediaRecorder/canvas и возвращает управляемый стенд. */
function makeStand() {
  const stopped = [];
  const sessions = [];

  class FakeRecorder {
    static isTypeSupported(type) {
      return type.includes('vp8') || type.includes('vp9') || type === 'video/webm';
    }

    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType ?? 'video/webm';
      this.state = 'inactive';
      this.onstop = null;
      this.onerror = null;
      this.ondataavailable = null;
      sessions.push(this);
    }

    start() {
      this.state = 'recording';
    }

    stop() {
      if (this.state === 'inactive') throw new Error('InvalidStateError');
      this.state = 'inactive';
      this.ondataavailable?.({ data: { size: 1024 } });
      // Настоящий MediaRecorder закрывает сессию асинхронно: именно на этом
      // окне и живёт гонка «стоп, сразу старт».
      setTimeout(() => this.onstop?.(), 0);
    }
  }

  const audioTrack = {
    readyState: 'live',
    stopped: false,
    stop() {
      this.stopped = true;
      stopped.push('audio-source');
    },
    // Клон — отдельный трек: его остановка не должна задевать источник.
    clone() {
      return { readyState: 'live', stop() { stopped.push('clone'); } };
    },
  };
  const audioStream = {
    getAudioTracks: () => [audioTrack],
  };

  const g = globalThis;
  const saved = {
    MediaRecorder: g.MediaRecorder,
    HTMLCanvasElement: g.HTMLCanvasElement,
    Blob: g.Blob,
  };

  g.MediaRecorder = FakeRecorder;
  g.Blob = class {
    constructor(parts, options) {
      this.parts = parts;
      this.type = options?.type ?? '';
      this.size = parts.reduce((sum, p) => sum + (p?.size ?? 0), 0);
    }
  };
  g.HTMLCanvasElement = class {
    captureStream() {
      const tracks = [{ stop() { stopped.push('video'); } }];
      const stream = {
        getTracks: () => tracks,
        getAudioTracks: () => [],
        // Как в настоящем MediaStream: добавленный трек попадает в getTracks(),
        // и значит будет остановлен вместе с потоком.
        addTrack(track) { tracks.push(track); },
      };
      return stream;
    }
  };

  const restore = () => {
    g.MediaRecorder = saved.MediaRecorder;
    g.HTMLCanvasElement = saved.HTMLCanvasElement;
    g.Blob = saved.Blob;
  };

  return { audioStream, audioTrack, stopped, sessions, restore };
}

async function loadRecorder() {
  // Свежий модуль на каждый тест: состояние класса не должно протекать.
  return import(`../web/js/recorder.js?t=${Math.random()}`);
}

test('на запись идёт клон аудиотрека, а не сам трек аудиографа', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    let cloned = 0;
    stand.audioStream.getAudioTracks = () => [{
      readyState: 'live',
      clone() { cloned++; return { readyState: 'live', stop() { stand.stopped.push('clone'); } }; },
    }];

    const recorder = new DemoRecorder();
    recorder.start(new globalThis.HTMLCanvasElement(), stand.audioStream, { fps: 30 });
    assert.equal(cloned, 1, 'трек должен быть склонирован');

    await recorder.stop();
    assert.ok(stand.stopped.includes('clone'), 'клон остановлен');
    assert.ok(!stand.stopped.includes('audio-source'), 'исходный трек аудиографа не тронут');
  } finally {
    stand.restore();
  }
});

test('вторая запись возможна: исходный аудиотрек переживает первую', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    const recorder = new DemoRecorder();
    const canvas = new globalThis.HTMLCanvasElement();

    for (let i = 0; i < 3; i++) {
      recorder.start(canvas, stand.audioStream, { fps: 30 });
      assert.equal(recorder.active, true);
      const blob = await recorder.stop();
      assert.ok(blob.size > 0, `запись ${i + 1} пустая`);
      assert.equal(recorder.busy, false, `после записи ${i + 1} сессия не освободилась`);
    }
    assert.equal(stand.audioTrack.stopped, false);
  } finally {
    stand.restore();
  }
});

test('ошибка энкодера разбирает сессию и не блокирует следующую запись', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    const recorder = new DemoRecorder();
    const errors = [];
    recorder.onError = (err) => errors.push(err.message);

    const canvas = new globalThis.HTMLCanvasElement();
    recorder.start(canvas, stand.audioStream, { fps: 30 });
    const session = recorder.recorder;
    session.onerror({ error: new Error('encoder boom') });

    assert.deepEqual(errors, ['encoder boom']);
    assert.equal(recorder.busy, false, 'после ошибки запись должна быть свободна');
    assert.equal(recorder.recorder, null);
    assert.equal(recorder.stream, null);
    assert.ok(stand.stopped.includes('video'), 'захват кадров остановлен');

    // и новая сессия стартует без препятствий
    recorder.start(canvas, stand.audioStream, { fps: 30 });
    assert.equal(recorder.active, true);
    await recorder.stop();
  } finally {
    stand.restore();
  }
});

test('повторный start во время записи бросает, а не плодит сессии', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    const recorder = new DemoRecorder();
    const canvas = new globalThis.HTMLCanvasElement();

    recorder.start(canvas, stand.audioStream, { fps: 30 });
    assert.throws(() => recorder.start(canvas, stand.audioStream, { fps: 30 }), /уже идёт/);
    assert.equal(stand.sessions.length, 1, 'создана ровно одна сессия');

    await recorder.stop();
  } finally {
    stand.restore();
  }
});

test('stop без активной записи не бросает и отдаёт null', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    const recorder = new DemoRecorder();
    assert.equal(await recorder.stop(), null);
    assert.equal(recorder.busy, false);
  } finally {
    stand.restore();
  }
});

test('во время остановки новая запись не стартует, а поздний onstop не вредит', async () => {
  const stand = makeStand();
  try {
    const { DemoRecorder } = await loadRecorder();
    const recorder = new DemoRecorder();
    const canvas = new globalThis.HTMLCanvasElement();

    recorder.start(canvas, stand.audioStream, { fps: 30 });
    const first = recorder.recorder;
    const firstStopPromise = recorder.stop();

    // Сессия ещё закрывается: второй старт должен быть отвергнут, а не
    // породить вторую запись поверх недописанной.
    assert.throws(() => recorder.start(canvas, stand.audioStream, { fps: 30 }), /уже идёт|запись/);

    const blob = await firstStopPromise;
    assert.ok(blob.size > 0, 'первая сессия отдала файл');
    assert.equal(recorder.busy, false);

    // Теперь новая сессия законно стартует.
    recorder.start(canvas, stand.audioStream, { fps: 30 });
    const second = recorder.recorder;
    const secondStream = recorder.stream;

    // Поздний onstop от давно закрытой сессии не должен тронуть текущую.
    first.onstop?.();
    first.onerror?.({ error: new Error('late failure') });

    assert.equal(recorder.recorder, second, 'текущая сессия на месте');
    assert.equal(recorder.stream, secondStream, 'её поток не подменён');
    assert.equal(recorder.active, true, 'запись продолжается');

    const secondBlob = await recorder.stop();
    assert.ok(secondBlob.size > 0);
  } finally {
    stand.restore();
  }
});

test('без поддержки MediaRecorder — понятная ошибка', async () => {
  const stand = makeStand();
  const saved = globalThis.MediaRecorder;
  try {
    globalThis.MediaRecorder = undefined;
    const { DemoRecorder, recorderSupported } = await loadRecorder();
    assert.equal(recorderSupported(), false);
    const recorder = new DemoRecorder();
    assert.throws(
      () => recorder.start(new globalThis.HTMLCanvasElement(), null),
      /не поддерживается/,
    );
  } finally {
    globalThis.MediaRecorder = saved;
    stand.restore();
  }
});
