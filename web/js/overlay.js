// overlay.js — титры и подписи. Рисуются поверх кадра в тот же 2D-канвас,
// поэтому попадают и в запись видео.
//
// Вся вёрстка считается в условных 1080p: масштаб = высота канваса / 1080.

import { fxLabel } from './director.js';

const FONT_STACK = 'ui-monospace, "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace';

function font(ctx, size, weight = '400') {
  ctx.font = `${weight} ${Math.max(8, Math.round(size))}px ${FONT_STACK}`;
}

function tracking(ctx, value) {
  try {
    ctx.letterSpacing = value;
  } catch {
    /* старые браузеры просто не сожмут/разрядят текст */
  }
}

function text(ctx, str, x, y, {
  size = 20,
  weight = '400',
  color = 'rgba(255,255,255,0.9)',
  align = 'left',
  base = 'alphabetic',
  glow = 0,
  glowColor = 'rgba(120,235,255,0.75)',
  track = '0px',
  alpha = 1,
} = {}) {
  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, alpha));
  font(ctx, size, weight);
  tracking(ctx, track);
  ctx.textAlign = align;
  ctx.textBaseline = base;
  ctx.fillStyle = color;
  if (glow > 0) {
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = glow;
  }
  ctx.fillText(str, x, y);
  ctx.restore();
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a || 1e-6));
  return t * t * (3 - 2 * t);
}

export class Overlay {
  draw(ctx, demo, t, opts = {}) {
    const { width, height, hud = false } = opts;
    const s = height / 1080;
    ctx.save();
    ctx.textRendering = 'geometricPrecision';

    if (!demo) {
      this.drawIdle(ctx, width, height);
      ctx.restore();
      return;
    }

    this.drawTitle(ctx, demo, t, width, height, s);
    this.drawCaptions(ctx, demo, t, width, height, s);
    this.drawCredits(ctx, demo, t, width, height, s);
    this.drawWatermark(ctx, demo, t, width, height, s);
    if (hud) this.drawHud(ctx, demo, t, width, height, s);

    ctx.restore();
  }

  drawIdle(ctx, width, height) {
    const s = height / 1080;
    const cx = width / 2;
    ctx.save();
    text(ctx, 'DEMOSYNTH', cx, height * 0.46, {
      size: 118 * s, weight: '800', align: 'center', color: 'rgba(235,250,255,0.94)',
      track: `${18 * s}px`, glow: 34 * s,
    });
    text(ctx, 'mp3  →  demo', cx, height * 0.46 + 66 * s, {
      size: 30 * s, align: 'center', color: 'rgba(150,230,255,0.72)', track: `${9 * s}px`,
    });
    ctx.restore();
  }

  drawTitle(ctx, demo, t, width, height, s) {
    if (t > 7) return;
    const alpha = smoothstep(0, 0.9, t) * smoothstep(7, 5.2, t);
    if (alpha <= 0.001) return;
    const flicker = 0.94 + 0.06 * Math.sin(t * 41) * Math.sin(t * 7.3);
    const rise = (1 - smoothstep(0, 1.6, t)) * 14 * s;
    const cx = width / 2;
    const cy = height * 0.46;

    ctx.save();
    ctx.globalAlpha = alpha * flicker;
    text(ctx, demo.title, cx, cy + rise, {
      size: 86 * s, weight: '800', align: 'center', color: 'rgba(240,252,255,0.96)',
      track: `${16 * s}px`, glow: 42 * s, glowColor: 'rgba(110,235,255,0.8)',
    });

    // тонкая линия-разделитель
    const lineW = 260 * s * smoothstep(0.3, 1.8, t);
    const g = ctx.createLinearGradient(cx - lineW, 0, cx + lineW, 0);
    g.addColorStop(0, 'rgba(120,235,255,0)');
    g.addColorStop(0.5, 'rgba(180,245,255,0.85)');
    g.addColorStop(1, 'rgba(120,235,255,0)');
    ctx.globalAlpha = alpha * flicker * 0.7;
    ctx.fillStyle = g;
    ctx.fillRect(cx - lineW, cy + 30 * s, lineW * 2, Math.max(1, 1.5 * s));
    ctx.globalAlpha = alpha * flicker;

    text(ctx, demo.text.subtitle, cx, cy + 82 * s, {
      size: 24 * s, align: 'center', color: 'rgba(190,240,255,0.8)', track: `${5 * s}px`,
    });
    text(ctx, `seed ${demo.seed}`, cx, cy + 118 * s, {
      size: 19 * s, align: 'center', color: 'rgba(255,255,255,0.38)', track: `${3 * s}px`,
    });
    ctx.restore();
  }

  drawCaptions(ctx, demo, t, width, height, s) {
    if (t < 7) return;
    const shot = currentShot(demo.scenes, t);
    if (!shot) return;
    const age = t - shot.start;
    if (age > 3.6) return;
    const alpha = smoothstep(0, 0.25, age) * smoothstep(3.6, 2.6, age);
    if (alpha <= 0.002) return;

    const title = demo.text.sectionTitles.find((c) => Math.abs(c.t - shot.start) < 0.05);
    const x = 72 * s;
    const y = 78 * s;
    const idx = title ? String(title.index).padStart(2, '0') : '--';

    ctx.save();
    ctx.globalAlpha = alpha;
    text(ctx, `${idx} // ${shot.scene.toUpperCase()}`, x, y, {
      size: 30 * s, weight: '700', color: 'rgba(245,253,255,0.95)',
      track: `${8 * s}px`, glow: 18 * s,
    });
    text(ctx, shot.label.toUpperCase(), x, y + 30 * s, {
      size: 17 * s, color: 'rgba(150,230,255,0.75)', track: `${6 * s}px`,
    });

    // какие эффекты работают в этом шоте — их видно, но не всегда понятно,
    // что именно ломает кадр
    const fx = fxLabel(shot.fx);
    if (fx.length) {
      text(ctx, `fx: ${fx.join(' · ').toLowerCase()}`, x, y + 54 * s, {
        size: 15 * s, color: 'rgba(255,190,120,0.7)', track: `${3 * s}px`,
      });
    }

    // шкала энергии секции
    const segs = 12;
    const segW = 7 * s;
    const gap = 4 * s;
    const bx = x;
    const by = y + (fx.length ? 68 : 46) * s;
    for (let i = 0; i < segs; i++) {
      const on = i / segs < shot.intensity;
      ctx.fillStyle = on ? 'rgba(180,245,255,0.85)' : 'rgba(255,255,255,0.14)';
      ctx.fillRect(bx + i * (segW + gap), by, segW, 5 * s);
    }
    ctx.restore();
  }

  drawCredits(ctx, demo, t, width, height, s) {
    const { creditsAt, credits } = demo.text;
    if (!creditsAt || t < creditsAt) return;
    const span = Math.max(1.5, demo.duration - creditsAt);
    const progress = clamp01((t - creditsAt) / span);

    const sizes = { big: 60 * s, mid: 30 * s, small: 21 * s };
    const lineH = 30 * s;
    const totalH = credits.reduce((acc, line) => acc + (line.weight === 'big' ? 78 * s : line.weight === 'mid' ? 46 * s : lineH), 0);
    const scroll = progress * (totalH + height * 0.6);

    let y = height * 0.5 + height * 0.45 - scroll;
    const cx = width / 2;
    for (const line of credits) {
      const h = line.weight === 'big' ? 78 * s : line.weight === 'mid' ? 46 * s : lineH;
      y += h;
      if (line.text) {
        const alpha = smoothstep(0, height * 0.18, y) * smoothstep(height, height * 0.72, y);
        if (alpha > 0.01) {
          const color = line.weight === 'big'
            ? 'rgba(240,252,255,0.95)'
            : line.weight === 'mid'
              ? 'rgba(190,245,255,0.9)'
              : 'rgba(255,255,255,0.62)';
          text(ctx, line.text, cx, y, {
            size: sizes[line.weight] ?? sizes.small,
            weight: line.weight === 'big' ? '800' : '400',
            align: 'center',
            color,
            glow: line.weight === 'big' ? 30 * s : 0,
            track: line.weight === 'big' ? `${12 * s}px` : '0px',
            alpha,
          });
        }
      }
    }
  }

  drawWatermark(ctx, demo, t, width, height, s) {
    const show = t < 12 || t > demo.text.creditsAt;
    if (!show) return;
    text(ctx, `demosynth · seed ${demo.seed}`, width - 26 * s, height - 22 * s, {
      size: 16 * s, align: 'right', color: 'rgba(255,255,255,0.32)', track: `${2 * s}px`,
    });
  }

  drawHud(ctx, demo, t, width, height, s) {
    const mm = Math.floor(t / 60);
    const ss = Math.floor(t % 60);
    const ff = Math.floor((t % 1) * 100);
    const time = `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`;
    const shot = currentShot(demo.scenes, t);
    const fx = shot ? fxLabel(shot.fx) : [];
    text(ctx, `${time}  ·  ${demo.bpm.toFixed(1)} BPM  ·  ${shot ? shot.scene.toUpperCase() : '-'}`, width - 26 * s, 40 * s, {
      size: 18 * s, align: 'right', color: 'rgba(190,240,255,0.6)', track: `${2 * s}px`,
    });
    if (fx.length) {
      text(ctx, fx.join(' · ').toLowerCase(), width - 26 * s, 64 * s, {
        size: 15 * s, align: 'right', color: 'rgba(255,190,120,0.55)', track: `${2 * s}px`,
      });
    }
  }
}

function currentShot(scenes, t) {
  for (let i = 0; i < scenes.length; i++) {
    if (t >= scenes[i].start && t < scenes[i].end) return scenes[i];
  }
  return scenes.length && t >= scenes[scenes.length - 1].start ? scenes[scenes.length - 1] : null;
}
