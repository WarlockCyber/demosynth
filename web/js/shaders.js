// shaders.js — GLSL ES 3.00. Два прохода: сцена (с фидбеком предыдущего кадра)
// и композит (CRT, аберрация, блум, зерно).

export const vertexShader = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

export const sceneFragment = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uPrev;
uniform vec2 uRes;
uniform float uTime;      // абсолютное время трека, сек
uniform float uBass;
uniform float uMid;
uniform float uHigh;
uniform float uEnergy;
uniform float uBeat;      // импульс от последнего бита, 1 → 0
uniform float uBar;       // фаза такта 0..1
uniform float uBpm;       // темп трека: свойство партитуры, не сэмпла
uniform float uFlight;    // множитель скорости полёта из панели
uniform float uSecT;      // время внутри текущей сцены
uniform float uZoom;
uniform float uRot;
uniform float uWarp;
uniform float uFeed;
uniform float uFlash;
uniform float uGain;
uniform float uShift;
uniform float uAspect;
uniform int uScene;
// Палитра — массив остановок: 4 у абстрактных, 6 у натуральных. Число
// остановок приходит отдельно, поэтому pal() одинаково работает с обеими.
uniform vec3 uPal[6];
uniform int uPalN;

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p, int oct) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < oct; i++) {
    s += a * noise(p);
    p = p * 2.03 + vec2(11.7, 5.3);
    a *= 0.5;
  }
  return s;
}

vec3 pal(float x) {
  int n = clamp(uPalN, 2, 6);
  float f = fract(x) * float(n - 1);
  int i = int(floor(f));
  int j = min(i + 1, n - 1);
  return mix(uPal[clamp(i, 0, 5)], uPal[clamp(j, 0, 5)], f - float(i));
}

// Именованные остановки натуральной палитры: небо сверху, дымка, листва,
// камень, тёплая трава, снег. Для четырёхцветной палитры те же позиции
// попадают в её рампу — ландшафт остаётся осмысленным.
vec3 palSky()     { return pal(0.001); }
vec3 palHaze()    { return pal(0.201); }
vec3 palFoliage() { return pal(0.401); }
vec3 palRock()    { return pal(0.601); }
vec3 palWarm()    { return pal(0.801); }
vec3 palSnow()    { return pal(0.999); }

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// --- 0: туннель ---------------------------------------------------------
// Кирпичная решётка в полярных координатах: линии летят на камеру, стены
// тёмные. Яркость намеренно низкая — иначе фидбек за пару секунд заливает
// кадр ровным светом.
vec3 sceneTunnel(vec2 p, float t) {
  float r = max(length(p), 0.0015);
  float a = atan(p.y, p.x);
  float speed = 0.55 + uBass * 1.35;
  float z = 0.42 / r + t * speed;
  float u = (a / TAU + 0.5) * 8.0;

  float row = floor(z);
  u += mod(row, 2.0) * 0.5; // кирпичная кладка
  vec2 cell = vec2(floor(u), row);
  vec2 f = vec2(fract(u), fract(z));

  float w = 0.03 + 0.025 * clamp(r, 0.0, 1.0);
  float line = max(
    max(smoothstep(w, 0.0, f.x), smoothstep(w, 0.0, 1.0 - f.x)),
    max(smoothstep(w * 1.7, 0.0, f.y), smoothstep(w * 1.7, 0.0, 1.0 - f.y))
  );

  float h = hash21(cell);
  float fog = exp(-r * 2.6);
  float depth = clamp(1.0 - r * 0.8, 0.15, 1.0);

  vec3 wall = pal(h * 0.22 + 0.04) * 0.05 * depth;
  vec3 lit = pal(0.42 + h * 0.4) * (0.45 + 0.8 * h) * (0.3 + 0.8 * fog);
  vec3 col = wall + lit * line;

  col += pal(0.95) * smoothstep(0.07, 0.0, r) * (0.4 + 0.5 * uBeat);
  col += pal(0.3) * smoothstep(0.3, 0.0, r) * uBass * 0.08;
  return col;
}

// --- 1: доменный варп ---------------------------------------------------
// Турбулентность с резкими прожилками: важно не дать фидбеку замылить
// картинку в туман — отсюда жёсткие полосы и низкая базовая яркость.
vec3 sceneWarp(vec2 p, float t) {
  vec2 q = vec2(
    fbm(p * 1.35 + vec2(0.0, t * 0.11), 4),
    fbm(p * 1.35 + vec2(4.7, -t * 0.09), 4)
  ) - 0.5;
  vec2 r = vec2(
    fbm(p * 2.0 + q * 2.4 + vec2(1.9, 8.3) + t * 0.05, 4),
    fbm(p * 2.0 + q * 2.4 + vec2(7.1, 3.2) - t * 0.06, 4)
  ) - 0.5;
  float f = fbm(p * 1.1 + r * 2.2 + uWarp * 0.6, 5);

  float contour = abs(fract(f * 3.1 + uBass * 0.18 + t * 0.03) - 0.5);
  float vein = smoothstep(0.11, 0.0, contour);
  float glow = smoothstep(0.34, 0.0, contour);

  vec3 base = pal(f * 0.8 + 0.05 + uShift * 0.18);
  vec3 col = base * (0.06 + 0.34 * f * f * f);
  col += pal(0.62 + f * 0.3) * vein * (0.55 + 0.75 * uBeat);
  col += pal(0.9) * glow * 0.1;
  col *= 0.8 + 0.4 * smoothstep(0.0, 0.45, length(p)); // центр не засвечиваем
  return col;
}

// --- 2: метаболы (реймарч) ----------------------------------------------
float mapMeta(vec3 p, float t) {
  float d = 1e9;
  for (int i = 0; i < 4; i++) {
    float fi = float(i);
    float sp = 0.55 + 0.14 * sin(t * 0.37 + fi * 1.7);
    vec3 c = vec3(
      sin(t * sp + fi * 2.3) * (0.7 + 0.28 * uBass),
      cos(t * sp * 1.31 + fi * 1.1) * 0.48,
      -1.35 + 0.55 * sin(t * 0.29 + fi * 2.0)
    );
    float rad = 0.34 + 0.15 * uBass + 0.05 * sin(t * 1.7 + fi * 3.0);
    d = smin(d, length(p - c) - rad, 0.42);
  }
  return d;
}

vec3 normalMeta(vec3 p, float t) {
  vec2 e = vec2(0.0018, 0.0);
  return normalize(vec3(
    mapMeta(p + e.xyy, t) - mapMeta(p - e.xyy, t),
    mapMeta(p + e.yxy, t) - mapMeta(p - e.yxy, t),
    mapMeta(p + e.yyx, t) - mapMeta(p - e.yyx, t)
  ));
}

vec3 sceneMeta(vec2 p, float t) {
  vec3 ro = vec3(0.0, 0.0, 2.9);
  vec3 rd = normalize(vec3(p, -1.45));
  float dist = 0.0;
  bool hit = false;
  for (int i = 0; i < 72; i++) {
    vec3 pos = ro + rd * dist;
    float d = mapMeta(pos, t);
    if (d < 0.0015) { hit = true; break; }
    dist += d * 0.85;
    if (dist > 6.0) break;
  }

  // фон: тёмный градиент, чтобы блики читались, а не тонули в шуме
  vec3 col = pal(0.02) * (0.25 + 0.18 * clamp(-p.y * 0.6 + 0.5, 0.0, 1.0));

  if (hit) {
    vec3 pos = ro + rd * dist;
    vec3 n = normalMeta(pos, t);
    vec3 lightDir = normalize(vec3(0.5, 0.8, 0.55));
    float diff = clamp(dot(n, lightDir), 0.0, 1.0);
    float wrap = clamp(dot(n, lightDir) * 0.5 + 0.5, 0.0, 1.0);
    vec3 h = normalize(lightDir - rd);
    float spec = pow(clamp(dot(n, h), 0.0, 1.0), 42.0);
    float fres = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 3.2);

    // глубокий холодный низ + тёплый верхний свет: объём вместо пастели
    vec3 body = mix(pal(0.03), pal(0.46), clamp(wrap * 0.9 + diff * 0.4, 0.0, 1.0));
    body *= 0.35 + 0.85 * diff;
    col = body;
    col += pal(0.97) * spec * (1.7 + 1.5 * uBeat);
    col += pal(0.92) * fres * (0.35 + 0.55 * uBeat);
    col *= 1.0 - 0.35 * exp(-dist * 1.1); // воздух между камерой и телом
  } else {
    col += pal(0.55) * 0.04 * exp(-length(p) * 2.2);
    col += pal(0.3) * uBass * 0.04 * exp(-length(p) * 3.0);
  }
  return col;
}

// --- 3: synthwave-сетка --------------------------------------------------
vec3 sceneGrid(vec2 p, float t) {
  float horizon = 0.04;
  if (p.y > horizon) {
    float y = (p.y - horizon) * 2.1;
    vec3 sky = mix(pal(0.42), pal(0.01), clamp(y, 0.0, 1.0));
    vec2 sunP = vec2(0.0, horizon + 0.3);
    float sd = length((p - sunP) * vec2(1.0, 1.15));
    float sun = smoothstep(0.245, 0.225, sd);
    float cut = smoothstep(0.02, 0.07, fract((p.y - horizon) * 26.0 - t * 0.45));
    sky = mix(sky, pal(0.82), sun * mix(0.45, 0.95, cut));
    sky += pal(0.7) * exp(-abs(p.y - horizon) * 9.0) * (0.25 + 0.35 * uBeat);
    return sky * 0.85;
  }
  float depth = 1.0 / max(horizon - p.y, 0.0018);
  float x = p.x * depth * 0.5;
  float z = depth * 0.5 + t * (1.1 + uBass * 2.2);
  float lx = abs(fract(x) - 0.5);
  float lz = abs(fract(z) - 0.5);
  float line = smoothstep(0.44, 0.5, lx) + smoothstep(0.42, 0.5, lz);
  vec3 col = pal(0.55) * line * (0.6 + 0.8 * uBeat);
  col += pal(0.05) * 0.28;
  col *= clamp(1.2 - depth * 0.03, 0.0, 1.0);
  col += pal(0.3) * exp(-depth * 0.05) * 0.2;
  return col;
}

// --- 4: калейдоскоп ------------------------------------------------------
// Мандала: сектор зеркалится шесть раз, внутри — лог-полярная сетка
// стеклянных осколков с подсвеченными швами.
vec3 sceneKaleido(vec2 p, float t) {
  float r = max(length(p), 1e-3);
  float a = atan(p.y, p.x) + uRot * 0.35;
  float seg = TAU / 6.0;
  a = abs(mod(a + seg * 0.5, seg) - seg * 0.5);

  // лог-полярная сетка: ячейки растут наружу, как в настоящем калейдоскопе
  float u = (a / seg) * 2.0;
  float v = log(r) * 2.1 + t * 0.16;
  vec2 grid = vec2(u * 2.0, v * 1.7 + u * 0.5);
  vec2 cell = floor(grid);
  vec2 f = fract(grid);

  float h = hash21(cell);
  float edge = max(
    max(smoothstep(0.025, 0.0, f.x), smoothstep(0.025, 0.0, 1.0 - f.x)),
    max(smoothstep(0.04, 0.0, f.y), smoothstep(0.04, 0.0, 1.0 - f.y))
  );

  // «стекло»: диагональный градиент внутри осколка + блик по шву
  float glass = 0.35 + 0.65 * smoothstep(0.0, 1.0, (f.x + f.y) * 0.5);
  vec3 col = pal(h * 0.33 + t * 0.02 + uShift * 0.15) * (0.16 + 0.85 * h * glass);
  col += pal(0.9 + h * 0.1) * edge * (0.22 + 0.3 * uBeat);

  // тёмное ядро и затухание у края кадра
  col *= smoothstep(0.01, 0.05, r) * (1.0 - smoothstep(1.1, 1.9, r));
  return col;
}

// --- 5: звёзды ----------------------------------------------------------
// Полёт сквозь звёздное поле: каждая звезда — короткий штрих вдоль луча.
vec3 sceneStar(vec2 p, float t) {
  vec3 col = pal(0.02) * 0.22;
  float speed = 0.22 + uBass * 1.15;
  float ang = atan(p.y, p.x);
  float r = length(p);

  for (int layer = 0; layer < 3; layer++) {
    float fl = float(layer);
    float sectors = 150.0 + fl * 90.0;
    float idx = floor((ang / TAU + 0.5) * sectors);
    float h = hash21(vec2(idx, fl * 13.7 + 1.0));

    // не в каждой ячейке есть звезда — иначе поле выглядит решёткой
    if (h < 0.45) continue;

    float phase = fract(h * 7.31 + t * speed * (0.55 + fl * 0.35));
    float dist = phase * phase * 1.35;
    float wAng = 0.34 / sectors;
    float dAng = abs(fract((ang / TAU + 0.5) * sectors) - 0.5) / sectors;
    float dRad = r - dist;
    float along = smoothstep(0.01 + phase * 0.07, 0.0, abs(dRad));
    float across = smoothstep(wAng, 0.0, dAng);
    float star = along * across * (0.35 + 0.65 * phase);
    col += pal(h * 2.3 + uShift) * star * (0.6 + fl * 0.4);
  }

  col += pal(0.88) * smoothstep(0.02, 0.0, r) * (0.35 + 0.5 * uBeat);
  return col;
}

// --- 6: плазма ----------------------------------------------------------
// Классика демосцены: сумма синусов, которая никогда не повторяется.
// Частоты подобраны так, чтобы на кадре было несколько «водоворотов», а не
// одно плавное пятно: иначе плазма выглядит как размытый градиент.
vec3 scenePlasma(vec2 p, float t) {
  float s1 = sin(p.x * 4.6 + t * 0.9);
  float s2 = sin(p.y * 3.9 - t * 0.75);
  float s3 = sin((p.x + p.y) * 3.1 + t * 0.55);
  float s4 = sin(length(p) * 7.4 - t * 1.4);
  float w = (s1 + s2 + s3 + s4) * 0.25;

  float v = w * 0.5 + 0.5;
  vec3 col = pal(v * 1.75 + t * 0.03 + uShift * 0.2);
  col = mix(col, pal(v * 0.55 + 0.4), 0.25);
  col *= 0.1 + 1.55 * v * v;

  // изолинии: плазма без них выглядит просто пятном
  float band = abs(fract(v * 6.0 + uBass * 0.5) - 0.5);
  col += pal(0.95) * smoothstep(0.055, 0.0, band) * (0.2 + 0.38 * uBeat);
  col += pal(0.4) * max(0.0, w) * uBass * 0.3;
  return col;
}

// --- 7: муар ------------------------------------------------------------
// Две вращающиеся решётки: интерференция даёт кольца и лепестки, которые
// движутся сами, стоит чуть повернуть одну из них.
vec3 sceneMoire(vec2 p, float t) {
  float a1 = t * 0.11;
  float a2 = -t * 0.07 + uShift * 2.0;
  vec2 q1 = mat2(cos(a1), -sin(a1), sin(a1), cos(a1)) * p;
  vec2 q2 = mat2(cos(a2), -sin(a2), sin(a2), cos(a2)) * p;

  float freq = 42.0 + uBass * 26.0;
  float g1 = 0.5 + 0.5 * sin(q1.x * freq + q1.y * 4.0);
  float g2 = 0.5 + 0.5 * sin(q2.x * freq * 0.92 - q2.y * 3.0);
  float m = g1 * g2;

  float r = length(p);
  vec3 col = pal(m * 0.85 + uShift * 0.15 + r * 0.12);
  col *= 0.08 + 1.05 * pow(m, 2.4);
  col += pal(0.9) * pow(clamp((m - 0.82) / 0.18, 0.0, 1.0), 3.0) * (0.28 + 0.45 * uBeat);

  // края гасим: иначе интерференция «звенит» по всему кадру одинаково
  col *= 1.0 - smoothstep(0.55, 1.25, r) * 0.75;
  return col;
}

// --- 8: двойная спираль --------------------------------------------------
// Два ряда точек на цилиндре плюс перекладины. Цикл на 30 итераций дешевле
// любой параметрической поверхности и читается как объём.
vec3 sceneHelix(vec2 p, float t) {
  // Мягкая подсветка фона: без неё кадр почти весь чёрный и читается как
  // «сломалось», а не как спираль в темноте.
  float vignette = smoothstep(1.15, 0.15, length(p));
  vec3 col = pal(0.05) * 0.1 + pal(0.35) * 0.05 * vignette;
  float speed = 0.45 + uBass * 0.9;
  const int DOTS = 34;

  for (int s = 0; s < 2; s++) {
    float phase = float(s) * PI;
    for (int i = 0; i < DOTS; i++) {
      float fi = float(i) / float(DOTS);
      // y «плывёт» и заворачивается — спираль кажется бесконечной
      float y = fract(fi + t * speed * 0.06) * 2.0 - 1.0;
      float ang = y * 2.6 + phase + t * speed;
      float radius = 0.3 + 0.04 * sin(y * 5.0 + t * 0.7);
      vec2 c = vec2(cos(ang) * radius, y * 0.62);

      float d = length(p - c);
      float depth = 0.5 + 0.5 * sin(ang);   // точка ближе или дальше
      float size = 0.016 + 0.022 * depth;
      col += pal(fi * 0.55 + uShift + phase * 0.12)
           * smoothstep(size, 0.0, d)
           * (0.42 + 1.05 * depth);
      col += pal(fi * 0.55 + uShift) * exp(-d * 22.0) * 0.32 * depth;
    }
  }

  // перекладины между спиралями
  float baseY = fract(t * speed * 0.06) * 2.0 - 1.0;
  for (int r = 0; r < 5; r++) {
    float ry = baseY + float(r) * 0.4;
    float ang = ry * 2.6 + t * speed;
    vec2 a = vec2(cos(ang) * 0.32, ry * 0.62);
    vec2 b = vec2(cos(ang + PI) * 0.32, ry * 0.62);
    vec2 ab = b - a;
    float h = clamp(dot(p - a, ab) / max(1e-5, dot(ab, ab)), 0.0, 1.0);
    float d = length(p - (a + ab * h));
    col += pal(0.75) * smoothstep(0.008, 0.0, d) * 0.36;
  }
  return col;
}

// --- 9: полёт над ландшафтом ---------------------------------------------
// Heightfield-реймарч по голому рельефу: высота из fBm + ridge, маска гор
// оставляет долины. Ни воды, ни растительности нет — это и дешевле, и
// честнее: кадр читается как пролёт над рельефом, а не как пейзаж.

// Потолок луча обязан быть выше камеры: камера висит на высоте рельефа
// плюс 5, а рельеф доходит до ~7.74, то есть камера — до ~13.1.
const float LAND_CEIL = 15.0;
// Максимум landHeight = 0.55 + 0.825 + 4.2 * max(landRidge). landRidge
// нормирован на 0.66 при сумме весов 1.0, поэтому его максимум — 1.515,
// а не 1.0: с занижённым потолком ранний выход срезал вершины в небо.
const float LAND_HMAX = 7.75;

// Две-три октавы вместо прежних шести-семи: дальний план всё равно съедает
// дымка, а каждая октава умножается на число шагов марша.
float landFbm(vec2 q) {
  float s = noise(q) * 0.5;
  s += noise(q * 2.03 + vec2(11.3, 7.7)) * 0.25;
  s += noise(q * 4.11 + vec2(3.7, 19.1)) * 0.125;
  return s / 0.875;
}

float landRidge(vec2 q) {
  float a = 1.0 - abs(noise(q) * 2.0 - 1.0);
  float b = 1.0 - abs(noise(q * 2.07 + vec2(5.1, 13.3)) * 2.0 - 1.0);
  return (a * a * 0.66 + b * b * 0.34) / 0.66;
}

// Высота — единственное, что нужно поверхности: воды и растительности нет,
// поэтому нет и второй функции «рельеф плюс надстройка».
//
// Холмы и маска гор — из одного поля: отдельный fBm под маску стоил три
// вызова шума на каждый шаг марша, а корреляция «горы там, где поле выше»
// и так даёт нужную картину.
float landHeight(vec2 q) {
  float base = landFbm(q * 0.062 + 13.0);
  float mask = smoothstep(0.40, 0.70, base);
  // Долины не проваливаются ниже нуля: глубокие впадины читались как
  // водная гладь, а воды в сцене больше нет.
  return 0.55 + (base - 0.45) * 1.5 + landRidge(q * 0.062) * 4.2 * mask;
}

vec3 sceneLand(vec2 p, float t) {
  // Пролёт не реагирует на посекундный звук (ни баса, ни бита), но идёт в
  // темпе трека: скорость пропорциональна BPM, то есть за один бит камера
  // пролетает одно и то же расстояние. Быстрый трек — быстрый полёт.
  // BPM берётся из партитуры (demo.bpm), поэтому это свойство трека, а не
  // сигнал: кадр по-прежнему не зависит от того, что звучит в этот момент.
  // Кламп шире диапазона определителя темпа (68–190), чтобы живой темп
  // никогда не упирался в предел; согласованность держит тест.
  float bpm = clamp(uBpm, 60.0, 200.0);
  // Пользовательский множитель поверх темпа: 1.0 — номинал.
  float flight = clamp(uFlight, 0.25, 9.0);
  // Всё движение масштабируется одним множителем: полёт — это как плёнка,
  // проигранная быстрее на быстром треке. Масштабировать только «вперёд»
  // нельзя: тогда снос и высота жили бы в своём времени, и один и тот же
  // такт выглядел бы по-разному при разных темпах.
  //
  // Крена здесь нет: камера не поворачивает — она смотрит вдоль оси и
  // сносит вбок, а крен кадра у этой сцены нулевой в партитуре (rot = 0,
  // director.js). Поэтому горизонт остаётся горизонтом при любой длине
  // трека, а не только на первых минутах.
  float tt = t * (bpm / 120.0) * flight;
  float z = tt * 1.15 + uShift * 80.0;
  float cx = sin(tt * 0.095 + uShift * 4.4) * 7.0 + sin(tt * 0.037 + uShift * 2.0) * 4.0;
  vec2 cam = vec2(cx, z);
  // Камера выше рельефа на несколько единиц: на 2.6 ближний склон
  // закрывал две трети кадра, и горы вдали не читались.
  float camY = landHeight(cam) + 5.0 + sin(tt * 0.27 + uShift * 3.0) * 0.35;

  vec3 ro = vec3(cx, camY, z);
  vec3 rd = normalize(vec3(p.x * 1.55, p.y * 1.15 - 0.34, 1.0));

  // Небо: дымка у горизонта, глубина к зениту, солнце с ореолом.
  vec3 sunDir = normalize(vec3(0.55, 0.34, 0.78));
  vec3 sky = mix(palHaze(), palSky(), pow(clamp(rd.y, 0.0, 1.0), 0.55));
  float sunDot = max(dot(rd, sunDir), 0.0);
  sky += palSnow() * pow(sunDot, 320.0) * 3.0;
  sky += palWarm() * pow(sunDot, 12.0) * 0.2;

  // Луч смотрит вверх, а камера выше самой высокой возможной точки
  // рельефа — попасть некуда, это точно небо. Критерий строгий: чуть ниже
  // LAND_HMAX земля впереди ещё возможна, и тогда марш обязателен.
  // Дымка та же, что у промахов ниже горизонта: иначе на линии rd.y = 0
  // видна ровная ступенька во весь кадр.
  if (rd.y >= 0.0 && ro.y > LAND_HMAX) {
    return rd.y < 0.02 ? mix(sky, palHaze() * 0.9, 0.62) : sky;
  }

  float dist = 0.1;
  float prevD = dist;
  bool hit = false;
  for (int i = 0; i < 34; i++) {
    vec3 pos = ro + rd * dist;
    if (pos.y > LAND_CEIL) break;
    float s = landHeight(pos.xz);
    // Допуск, а не строгое «ниже поверхности»: скользящий луч иначе
    // проскакивает землю и уходит в небо — отсюда были «острова в море».
    if (pos.y - s < 0.03) { hit = true; break; }
    prevD = dist;
    // Нижний порог шага растёт с дистанцией. Постоянный минимум 0.12 за
    // 34 шага давал всего четыре единицы пути на пологих лучах, и земля
    // в кадре просто не успевала появиться.
    float relax = max(0.12, dist * 0.040);
    dist += clamp((pos.y - s) * 0.62, relax, 2.6);
    if (dist > 58.0) break;
  }

  // Промах ниже горизонта — это не «нет земли», а «дальше предела марша».
  // Там уместна дымка, а не чистое небо: иначе на горизонте виден шов.
  vec3 col = rd.y < 0.02 ? mix(sky, palHaze() * 0.9, 0.62) : sky;
  if (hit) {
    // Пять бисекций: шаг марша крупный и на пологих лучах ступенчатый,
    // без уточнения кромка горы идёт «лесенкой».
    float lo = prevD;
    float hi = dist;
    for (int i = 0; i < 5; i++) {
      float mid = 0.5 * (lo + hi);
      vec3 mp = ro + rd * mid;
      if (mp.y <= landHeight(mp.xz)) hi = mid; else lo = mid;
    }
    vec3 pos = ro + rd * hi;
    float h = landHeight(pos.xz);

    // Нормаль — три выборки вместо четырёх (прямые разности).
    float e = 0.09;
    float hx = landHeight(pos.xz + vec2(e, 0.0));
    float hz = landHeight(pos.xz + vec2(0.0, e));
    vec3 n = normalize(vec3(h - hx, e, h - hz));
    float slope = clamp(n.y, 0.0, 1.0);

    // Снег выше снеговой линии, камень на кручах, трава на пологом.
    float snow = smoothstep(3.2, 4.8, h) * smoothstep(0.28, 0.62, slope);
    float rock = smoothstep(0.68, 0.40, slope);
    float alt = smoothstep(0.3, 3.4, h);
    vec3 grass = mix(palFoliage(), palWarm(), clamp(alt * 0.5 + noise(pos.xz * 0.14 + 5.0) * 0.42 - 0.08, 0.0, 1.0));
    grass *= 0.80 + 0.38 * noise(pos.xz * 0.55);
    vec3 stone = palRock() * (0.76 + 0.44 * noise(pos.xz * 0.95));
    vec3 body = mix(grass, stone, rock);
    body = mix(body, palSnow(), snow);

    float diff = clamp(dot(n, sunDir) * 0.72 + 0.30, 0.0, 1.0);
    body *= 0.30 + 1.35 * diff;

    float fog = 1.0 - exp(-hi * 0.020);
    col = mix(body, palHaze() * 0.92, fog * 0.42);

    // Подъём насыщенности: после дымки и освещения краски сходятся к серому.
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    col = max(vec3(0.0), mix(vec3(lum), col, 1.14));
  }
  return col;
}

void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0) / max(uZoom, 0.2);
  float cs = cos(uRot * 0.12);
  float sn = sin(uRot * 0.12);
  p = mat2(cs, -sn, sn, cs) * p;

  vec3 col;
  if (uScene == 0) col = sceneTunnel(p, uTime);
  else if (uScene == 1) col = sceneWarp(p, uTime);
  else if (uScene == 2) col = sceneMeta(p, uTime);
  else if (uScene == 3) col = sceneGrid(p, uTime);
  else if (uScene == 4) col = sceneKaleido(p, uTime);
  else if (uScene == 5) col = sceneStar(p, uTime);
  else if (uScene == 6) col = scenePlasma(p, uTime);
  else if (uScene == 7) col = sceneMoire(p, uTime);
  else if (uScene == 8) col = sceneHelix(p, uTime);
  // Явная ветка, а не catch-all: неизвестный индекс не должен попадать на
  // самую дорогую сцену (~5 с/кадр на программном растеризаторе). Штатный
  // fallback — дешёвый туннель.
  else if (uScene == 9) col = sceneLand(p, uTime);
  else col = sceneTunnel(p, uTime);

  // фидбек: предыдущий кадр, чуть уменьшенный и повёрнутый
  vec2 c = vUv - 0.5;
  float zoomF = 1.0 - 0.006 - 0.03 * uBeat;
  float ca = cos(0.004 * uRot);
  float sa = sin(0.004 * uRot);
  vec2 fuv = mat2(ca, -sa, sa, ca) * c * zoomF + 0.5;

  // Фидбек с мягким размытием: без него жёсткие силуэты оставляют
  // «лесенку» из наложенных краёв, а не фосфорный след.
  vec2 px = 1.0 / uRes;
  vec3 prev = texture(uPrev, fuv).rgb * 0.4;
  prev += texture(uPrev, fuv + px * vec2(1.7, 1.1)).rgb * 0.15;
  prev += texture(uPrev, fuv - px * vec2(1.7, 1.1)).rgb * 0.15;
  prev += texture(uPrev, fuv + px * vec2(-1.2, 2.0)).rgb * 0.15;
  prev += texture(uPrev, fuv - px * vec2(-1.2, 2.0)).rgb * 0.15;
  col = max(col * uGain, prev * uFeed);

  col += pal(0.97) * uFlash * 0.5;
  outColor = vec4(clamp(col, 0.0, 6.0), 1.0);
}`;

export const compositeFragment = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uTex;
uniform vec2 uRes;
uniform float uTime;
uniform float uAberr;
uniform float uBloom;
uniform float uGrain;
uniform float uScan;
uniform float uVig;
uniform float uCurve;
uniform float uFade;
uniform float uExposure;

// Эквалайзер. Спектр приходит массивом весов по лог-полосам, форма стоек
// выбирается стилем, ось — ориентацией. Рисуется поверх всего кадра,
// после эффектора, поэтому работает с любым эффектом.
const int EQ_BANDS = 32;
uniform float uEq[EQ_BANDS];
uniform int uEqStyle;   // 0 выкл, 1 полосы, 2 сегменты, 3 силуэт, 4 линия
uniform int uEqOrient;  // 0 горизонтально, 1 вертикально
uniform vec3 uEqColor;  // низ спектра
uniform vec3 uEqColor2; // верх спектра

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

void main() {
  vec2 uv = vUv;
  vec2 c = uv - 0.5;
  float r2 = dot(c, c);
  uv = uv + c * r2 * uCurve;

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 dir = normalize(c + 1e-6);
  float ab = uAberr * 0.003;
  vec3 col;
  col.r = texture(uTex, uv + dir * ab).r;
  col.g = texture(uTex, uv).g;
  col.b = texture(uTex, uv - dir * ab).b;

  // Дешёвый блум: 16 выборок по золотой спирали с дрожанием радиуса.
  // Восьми тапов мало: на жёстких краях они дают регулярную «пилу»,
  // которую видно как ступеньки на следах.
  vec3 halo = vec3(0.0);
  for (int i = 1; i <= 16; i++) {
    float fi = float(i);
    float ang = fi * 2.399963;
    float jitter = 0.55 + 0.9 * hash(vec2(fi, floor(uTime * 60.0)));
    float rad = 0.0028 * sqrt(fi) * (1.0 + uBloom) * jitter;
    vec2 off = vec2(cos(ang), sin(ang)) * rad;
    halo += max(texture(uTex, uv + off).rgb - 0.8, 0.0);
  }
  col += halo * (0.055 + uBloom * 0.09);

  col *= uExposure;
  col = col / (1.0 + col * 0.8);
  col = clamp(0.5 + (col - 0.5) * 1.12, 0.0, 1.0); // лёгкая S-кривая

  // --- эквалайзер ---
  if (uEqStyle > 0) {
    float bands = float(EQ_BANDS);
    bool horiz = (uEqOrient == 0);
    float axis = horiz ? uv.x : uv.y;   // вдоль стоек
    float perp = horiz ? uv.y : uv.x;   // поперёк, от края к центру

    float x = axis * bands;
    float local = fract(x);
    int i0 = int(clamp(floor(x), 0.0, bands - 1.0));
    // Эквалайзер не должен закрывать сцену и не должен быть плоским: гамма
    // растягивает тихие полосы вниз, потолок оставляет воздух над стойками.
    const float EQ_MAX = 0.72;
    float raw = clamp(uEq[i0], 0.0, 1.0);
    float level = pow(raw, 1.5) * EQ_MAX;
    // Соседние полосы интерполируются только для непрерывных форм —
    // силуэта и линии; полосы и сегменты обязаны быть ступенчатыми.
    float rawNext = clamp(uEq[clamp(i0 + 1, 0, EQ_BANDS - 1)], 0.0, 1.0);
    float smoothLevel = pow(mix(raw, rawNext, local), 1.5) * EQ_MAX;

    // Зазор между стойками: без него 32 полосы сливаются в заливку.
    float gap = smoothstep(0.0, 0.09, local) * (1.0 - smoothstep(0.91, 1.0, local));
    float fill = 0.0;
    float edge = 0.0;

    if (uEqStyle == 1) {            // полосы
      fill = step(perp, level) * gap;
      edge = smoothstep(0.008, 0.0, abs(perp - level)) * gap;
    } else if (uEqStyle == 2) {     // сегментные светодиоды
      float segs = 26.0;
      float s = perp * segs;
      float segId = floor(s);
      float segLocal = fract(s);
      float lit = step(segId + 0.12, level * segs)
        * smoothstep(0.0, 0.22, segLocal) * (1.0 - smoothstep(0.78, 1.0, segLocal));
      fill = lit * gap;
    } else if (uEqStyle == 3) {     // силуэт
      fill = step(perp, smoothLevel);
      edge = smoothstep(0.012, 0.0, abs(perp - smoothLevel));
    } else {                        // линия
      // Линия без заливки — только контур спектра. Шире, чем у полос: 1-2 px
      // на полном кадре читаются как случайный штрих, а не как эквалайзер.
      edge = smoothstep(0.018, 0.0, abs(perp - smoothLevel)) * 0.85;
    }

    // Тонкая линия по самому краю — «полоса» должна читаться как полоса.
    float base = 1.0 - smoothstep(0.0, 0.0035, perp);
    float a = clamp(fill * 0.38 + edge * 0.95 + base * 0.30, 0.0, 1.0);
    // Цвет ведёт от низа спектра к верху: под палитру, а не белой заливкой.
    vec3 tint = mix(uEqColor, uEqColor2, axis) * (0.70 + 0.85 * raw);
    col *= 1.0 - 0.22 * fill;   // подложка: стойки читаются и на ярком кадре
    col += tint * a;
  }

  float scan = 0.94 + 0.06 * sin(uv.y * uRes.y * 3.14159);
  col *= mix(1.0, scan, uScan);

  float grain = hash(uv * uRes + fract(uTime) * 137.0) - 0.5;
  col += grain * uGrain;

  float vig = pow(clamp(16.0 * uv.x * uv.y * (1.0 - uv.x) * (1.0 - uv.y), 0.0, 1.0), 0.22);
  col *= mix(1.0, vig, uVig);

  col *= uFade;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

// fxFragment — «эффектор»: отдельный проход между сценой и CRT-композитом.
// Здесь живут эффекты, которые ломают уже готовый кадр, а не строят его:
// глитч, пикселизация, волна, зеркало, постеризация, интерлейс и hue.
// Ровно один шейдер вместо девяти: набор управляется весами, а не ветвлением
// на девять программ.
export const fxFragment = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uTex;
uniform vec2 uRes;
uniform float uTime;
uniform float uGlitch;    // рваные полосы и расщепление каналов
uniform float uPixel;     // пикселизация
uniform float uWave;      // синусоидальное искажение
uniform float uMirror;    // складывание кадра в мандалу
uniform float uQuant;     // постеризация цвета
uniform float uInterlace; // горизонтальные штрихи
uniform float uHue;       // поворот оттенка, радианы
uniform float uStrobe;

const float TAU = 6.28318530718;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Поворот оттенка через YIQ: дешевле матрицы 3x3 и не даёт отрицательных
// каналов, которые потом приходится клиппировать.
vec3 hueRotate(vec3 c, float angle) {
  vec3 yiq = vec3(
    dot(c, vec3(0.299, 0.587, 0.114)),
    dot(c, vec3(0.596, -0.274, -0.322)),
    dot(c, vec3(0.211, -0.523, 0.312))
  );
  float cs = cos(angle);
  float sn = sin(angle);
  yiq = vec3(yiq.x, yiq.y * cs - yiq.z * sn, yiq.y * sn + yiq.z * cs);
  return vec3(
    yiq.x + 0.956 * yiq.y + 0.621 * yiq.z,
    yiq.x - 0.272 * yiq.y - 0.647 * yiq.z,
    yiq.x - 1.106 * yiq.y + 1.703 * yiq.z
  );
}

void main() {
  vec2 uv = vUv;
  // Индекс полосы глитча берём по НЕискажённой координате: иначе границы
  // полос идут волной вместе с wave, и полосы перестают быть ровными.
  vec2 bandUv = uv;
  float glitchStrength = clamp(uGlitch, 0.0, 1.0);

  // 1. Пикселизация. Размер ячейки задаётся в пикселях, а не в «26 ячеек на
  // кадр»: иначе на большом окне клетка выходит в 30 px и читается как
  // развал картинки, а не как ретро-разрешение.
  if (uPixel > 0.001) {
    float cell = mix(3.0, 12.0, clamp(uPixel, 0.0, 1.0));
    vec2 grid = max(vec2(2.0), uRes / cell);
    uv = (floor(uv * grid) + 0.5) / grid;
    bandUv = uv;
  }

  // 2. Волна. Амплитуда — проценты кадра, не больше.
  if (uWave > 0.001) {
    float wv = clamp(uWave, 0.0, 1.0);
    uv.x += sin(uv.y * 17.0 + uTime * 2.7) * 0.018 * wv;
    uv.y += sin(uv.x * 13.0 - uTime * 2.1) * 0.010 * wv;
  }

  // 3. Глитч: тонкие срезы (1.5–5 px), сдвиг до 2.5 % ширины, иногда —
  // серия крупных разрывов. Раньше полос было ровно 28 на кадр: на экране
  // ~900 px это давало «сдвиг через каждые 30 px» и выглядело как битый файл.
  float tearBurst = 0.0;
  if (glitchStrength > 0.001) {
    float bandPx = mix(1.5, 5.0, glitchStrength);
    float rows = max(8.0, uRes.y / bandPx);
    float row = floor(bandUv.y * rows);

    // Глитч живёт всплесками: чаще всего это один-два тонких среза,
    // изредка — серия. Постоянного «сдвига всего кадра» быть не должно.
    float tick = floor(uTime * 18.0);
    float burst = step(0.72, hash21(vec2(tick, 2.31)));
    tearBurst = burst;

    float h = hash21(vec2(row, tick));
    // Доля рваных срезов: даже на максимуме рвётся меньше трети строк,
    // иначе кадр не «глючит», а разваливается на полосы.
    float torn = step(1.0 - 0.10 * glitchStrength - 0.14 * burst, h);

    // Сдвиг — проценты ширины: 12–25 px на 1280. Больше уже не читается
    // как сбой синхронизации, а как битый файл.
    float amp = 0.012 * glitchStrength * (1.0 + 1.0 * burst);
    uv.x += torn * (h - 0.5) * 2.0 * amp;
    uv.y += torn * (hash21(vec2(row, 7.31)) - 0.5) * 0.0015 * glitchStrength;
  }

  // 4. Зеркало: шесть секторов вокруг центра
  if (uMirror > 0.001) {
    vec2 c = uv - 0.5;
    float r = length(c);
    float a = atan(c.y, c.x);
    float seg = TAU / 6.0;
    a = abs(mod(a + seg * 0.5, seg) - seg * 0.5);
    vec2 folded = vec2(cos(a), sin(a)) * r + 0.5;
    uv = mix(uv, folded, clamp(uMirror, 0.0, 1.0));
  }

  uv = clamp(uv, vec2(0.001), vec2(0.999));

  // Расщепление каналов: доли процента ширины. Прежние 1.2 % давали
  // «двоение» в полтора десятка пикселей — тоже читалось как артефакт.
  vec3 col;
  if (glitchStrength > 0.001) {
    float sep = (0.0012 + 0.0022 * tearBurst) * glitchStrength;
    col.r = texture(uTex, uv + vec2(sep, 0.0)).r;
    col.g = texture(uTex, uv).g;
    col.b = texture(uTex, uv - vec2(sep, 0.0)).b;
  } else {
    col = texture(uTex, uv).rgb;
  }

  // Постеризация: 64 уровня на «чуть-чуть» и 3 на «как на VGA». Квантуем
  // в гамма-пространстве: в линейном на тёмных кадрах шаг почти не виден,
  // а именно тёмные кадры у нас в большинстве сцен.
  if (uQuant > 0.001) {
    // Верхняя граница ниже, чем кажется нужным: на тёмных кадрах (а их у нас
    // большинство) редкие уровни почти не видны, и эффект «исчезает».
    float levels = mix(24.0, 2.0, clamp(uQuant, 0.0, 1.0));
    vec3 encoded = pow(max(col, 0.0), vec3(1.0 / 2.2));
    encoded = floor(encoded * levels + 0.5) / levels;
    col = pow(encoded, vec3(2.2));
  }

  // Интерлейс: штрих через три строки, а не через одну. Период 2 px бился
  // со скан-линиями композита и давал муар по всему кадру.
  if (uInterlace > 0.001) {
    float line = step(0.5, fract(uv.y * uRes.y / 3.0));
    col *= 1.0 - clamp(uInterlace, 0.0, 1.0) * 0.18 * line;
  }

  if (abs(uHue) > 0.001) col = hueRotate(col, uHue);

  col += uStrobe;

  outColor = vec4(max(col, 0.0), 1.0);
}`;
