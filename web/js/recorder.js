// recorder.js — запись демки в webm: видео с канваса + звук из аудиографа.
//
// Важная деталь: аудиотрек у MediaStreamAudioDestinationNode один на всю
// сессию. Если его остановить вместе с потоком записи, он умрёт навсегда и
// вторая запись выйдет немой. Поэтому на каждую запись берём клон.

const CANDIDATE_TYPES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm',
];

export function pickMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of CANDIDATE_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

export function recorderSupported() {
  return typeof MediaRecorder !== 'undefined'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

export class DemoRecorder {
  constructor() {
    this.recorder = null;
    this.chunks = [];
    this.stream = null;
    this.mimeType = '';
    this.stopping = false;
    this.onError = null;
  }

  get active() {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  get busy() {
    return this.recorder !== null || this.stopping;
  }

  /**
   * Начинает запись. Бросает, если запись уже идёт — двойное нажатие не
   * должно порождать две сессии на одном потоке.
   */
  start(canvas, audioStream, { fps = 60, videoBitsPerSecond = 14_000_000 } = {}) {
    if (!recorderSupported()) throw new Error('запись видео не поддерживается браузером');
    if (this.busy) throw new Error('запись уже идёт');

    const stream = canvas.captureStream(fps);
    if (audioStream) {
      // Клон, а не сам трек: им владеет аудиограф, и он должен пережить запись.
      for (const track of audioStream.getAudioTracks()) {
        if (track.readyState === 'live') stream.addTrack(track.clone());
      }
    }

    this.mimeType = pickMimeType();
    this.chunks = [];
    this.stream = stream;
    this.stopping = false;

    let recorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(this.mimeType ? { mimeType: this.mimeType } : {}),
        videoBitsPerSecond,
      });
    } catch (err) {
      this.releaseStreams();
      throw err;
    }

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data);
    };
    // Рекордер может умереть сам (ошибка энкодера, пропал track). Здесь мало
    // сообщить наружу: надо разобрать сессию, иначе recorder навсегда останется
    // «занятым», а захват кадров продолжит жечь ресурсы до перезагрузки.
    recorder.onerror = (event) => {
      const error = event?.error ?? new Error('MediaRecorder error');
      recorder.onerror = null;
      recorder.ondataavailable = null;
      if (this.recorder === recorder) {
        this.chunks = [];
        this.recorder = null;
        this.stopping = false;
        this.releaseStreams(stream);
      }
      if (this.onError) this.onError(error);
    };

    this.recorder = recorder;
    try {
      recorder.start(250);
    } catch (err) {
      this.recorder = null;
      this.releaseStreams();
      throw err;
    }
  }

  /** Останавливает запись и отдаёт blob. Никогда не бросает — отдаёт null. */
  stop() {
    return new Promise((resolve) => {
      const recorder = this.recorder;
      if (!recorder) {
        this.releaseStreams();
        resolve(null);
        return;
      }
      this.stopping = true;

      const sessionStream = this.stream;
      const finish = () => {
        const blob = new Blob(this.chunks, { type: recorder.mimeType || 'video/webm' });
        this.chunks = [];
        if (this.recorder === recorder) this.recorder = null;
        this.stopping = false;
        this.releaseStreams(sessionStream);
        resolve(blob);
      };

      recorder.onstop = finish;
      try {
        if (recorder.state === 'inactive') finish();
        else recorder.stop();
      } catch {
        finish();
      }
    });
  }

  // Гасим только потоки этой сессии: поздний onstop старой записи не должен
  // убить захват новой.
  releaseStreams(sessionStream = this.stream) {
    if (this.stream === sessionStream) this.stream = null;
    const stream = sessionStream;
    if (!stream) return;
    for (const track of stream.getTracks()) {
      // Глушим только то, что создали сами: canvas-трек и клоны аудио.
      // Исходный трек аудиографа остаётся живым.
      try {
        track.stop();
      } catch {
        /* уже остановлен */
      }
    }
  }
}
