'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';

type Density = 'page' | 'card';

/** Page snow keeps full strength over the header and hero, then thins out over the catalog. */
const PAGE_FADE_START = 480;
const PAGE_FADE_END = 1100;
const PAGE_FADE_FLOOR = 0.4;
const MAX_CANVAS_PIXELS = 4_500_000;

/**
 * Page snow lands on the element marked `data-snow-ground` (the home catalog sheet) and piles up
 * along its flat top edge: one height per 4px column, capped, slumping to a natural angle of repose.
 */
const PILE_BUCKET = 4;
const PILE_MAX = 18;
const PILE_REPOSE = 0.45;
const PILE_TAPER = 56;
const PILE_KERNEL = [0.06, 0.13, 0.2, 0.22, 0.2, 0.13, 0.06];

interface Ground {
  left: number;
  right: number;
  top: number;
}

/** A thin initial dusting with gentle drifts, so the ground never starts bare. */
function seedPile(size: number): Float32Array {
  const pile = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    pile[i] = 4.5 + 1.4 * Math.sin(i * 0.09) + 1 * Math.sin(i * 0.031 + 1.7);
  }
  return pile;
}

function resizePile(pile: Float32Array, size: number): Float32Array {
  if (pile.length === 0) return seedPile(size);
  const next = new Float32Array(size);
  for (let i = 0; i < size; i++) next[i] = pile[Math.floor((i * pile.length) / size)] ?? 0;
  return next;
}

/** Height scale that tapers the pile to nothing before the sheet's rounded corners. */
function pileTaper(x: number, ground: Ground): number {
  const t = Math.min(x - ground.left, ground.right - x) / PILE_TAPER;
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}

function addSnow(pile: Float32Array, index: number, r: number) {
  // Big foreground bokeh flakes would leave lumps; cap what one flake can add.
  const amount = Math.min(r * r, 6) * 1.4;
  for (let k = 0; k < PILE_KERNEL.length; k++) {
    const j = index + k - 3;
    if (j < 0 || j >= pile.length) continue;
    const h = pile[j] ?? 0;
    pile[j] = h + amount * (PILE_KERNEL[k] ?? 0) * Math.max(0, 1 - h / PILE_MAX);
  }
}

function settlePile(pile: Float32Array) {
  for (let j = 0; j < pile.length - 1; j++) {
    const d = (pile[j] ?? 0) - (pile[j + 1] ?? 0);
    if (Math.abs(d) <= PILE_REPOSE) continue;
    const move = ((Math.abs(d) - PILE_REPOSE) / 2) * Math.sign(d);
    pile[j] = (pile[j] ?? 0) - move;
    pile[j + 1] = (pile[j + 1] ?? 0) + move;
  }
}

function drawPile(
  ctx: CanvasRenderingContext2D,
  pile: Float32Array,
  ground: Ground,
  height: number,
  isDark: boolean,
) {
  if (pile.length < 2 || ground.top < -PILE_MAX || ground.top > height + PILE_MAX) return;
  const crest = new Path2D();
  let px = ground.left;
  let py = ground.top - (pile[0] ?? 0) * pileTaper(px, ground);
  crest.moveTo(px, py);
  for (let i = 1; i < pile.length; i++) {
    const x = Math.min(ground.left + i * PILE_BUCKET, ground.right);
    const y = ground.top - (pile[i] ?? 0) * pileTaper(x, ground);
    crest.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
    px = x;
    py = y;
  }
  crest.lineTo(px, py);

  const body = new Path2D(crest);
  body.lineTo(ground.right, ground.top + 1);
  body.lineTo(ground.left, ground.top + 1);
  body.closePath();
  const fill = ctx.createLinearGradient(0, ground.top - PILE_MAX, 0, ground.top);
  fill.addColorStop(0, isDark ? 'rgba(232, 241, 249, 0.92)' : '#ffffff');
  fill.addColorStop(1, isDark ? 'rgba(176, 198, 216, 0.82)' : 'rgb(229, 239, 246)');
  ctx.fillStyle = fill;
  ctx.fill(body);
  // A soft cool contour keeps white snow legible against the pale morning sky.
  ctx.lineWidth = 1;
  ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(112, 150, 180, 0.65)';
  ctx.stroke(crest);
}

interface Flake {
  x: number;
  y: number;
  r: number;
  depth: 0 | 1 | 2;
  vy: number;
  vx: number;
  alpha: number;
  phase: number;
  sway: number;
  swaySpeed: number;
  warm: boolean;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createFlakes(width: number, height: number, density: Density): Flake[] {
  const area = Math.max(width * height, 1);
  const baseCount =
    density === 'page'
      ? Math.round(Math.min(90, Math.max(36, area / 7200)))
      : Math.round(Math.min(36, Math.max(18, area / 7500)));
  const rand = mulberry32(density === 'page' ? 20261225 : 20261204);
  const flakes: Flake[] = [];

  for (let i = 0; i < baseCount; i++) {
    const roll = rand();
    const depth: 0 | 1 | 2 = roll < 0.46 ? 0 : roll < 0.85 ? 1 : 2;
    const r =
      depth === 0 ? 0.8 + rand() * 0.65 : depth === 1 ? 1.55 + rand() * 1.05 : 3.1 + rand() * 2.1;
    const vy = depth === 0 ? 10 + rand() * 10 : depth === 1 ? 20 + rand() * 14 : 32 + rand() * 18;
    const alpha =
      depth === 0
        ? 0.28 + rand() * 0.22
        : depth === 1
          ? 0.52 + rand() * 0.28
          : 0.48 + rand() * 0.26;
    flakes.push({
      x: rand() * width,
      y: rand() * height,
      r,
      depth,
      vy,
      vx: (rand() - 0.5) * (depth === 0 ? 4 : depth === 1 ? 8 : 13),
      alpha,
      phase: rand() * Math.PI * 2,
      sway: depth === 0 ? 4 : depth === 1 ? 10 : 16,
      swaySpeed: 0.45 + rand() * 0.55,
      // Subtle warm golden-white starlight tint on ~12% of flakes for holiday warmth
      warm: rand() < 0.12,
    });
  }
  return flakes;
}

function drawFlakes(
  ctx: CanvasRenderingContext2D,
  flakes: readonly Flake[],
  width: number,
  height: number,
  isDark: boolean,
  scrollY: number | null,
) {
  ctx.clearRect(0, 0, width, height);
  const topFade = Math.min(48, height * 0.14);
  const bottomFade = Math.min(72, height * 0.22);

  for (const f of flakes) {
    let edgeAlpha = 1;
    if (f.y < topFade) edgeAlpha = Math.max(0, f.y / topFade);
    else if (f.y > height - bottomFade) edgeAlpha = Math.max(0, (height - f.y) / bottomFade);
    if (scrollY !== null) {
      const progress = (scrollY + f.y - PAGE_FADE_START) / (PAGE_FADE_END - PAGE_FADE_START);
      edgeAlpha *= 1 - (1 - PAGE_FADE_FLOOR) * Math.min(1, Math.max(0, progress));
    }
    const baseAlpha = isDark ? f.alpha : Math.min(0.96, f.alpha * 1.28);
    const a = baseAlpha * edgeAlpha;
    if (a <= 0.01) continue;

    const rgb = isDark ? (f.warm ? '255, 245, 214' : '236, 247, 255') : '255, 255, 255';
    const r = isDark ? f.r : f.r * 1.12;

    if (f.depth === 2) {
      // Foreground bokeh-softened flake for 3D depth
      const grad = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r);
      grad.addColorStop(0, `rgba(${rgb}, ${a.toFixed(3)})`);
      grad.addColorStop(0.55, `rgba(${rgb}, ${(a * (isDark ? 0.45 : 0.62)).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(f.x, f.y, r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      if (!isDark && f.depth === 1) {
        // Subtle cool frost halo so sunlit morning flakes pop crisply against pale winter sky
        ctx.fillStyle = `rgba(116, 158, 188, ${(a * 0.18).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(f.x, f.y + 0.6, r + 0.9, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = `rgba(${rgb}, ${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(f.x, f.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/**
 * Three-layer parallax winter snowfall with gentle pointer wind, viewport pause, a static frame
 * under reduced motion and automatic light/dark palette adaptation.
 * `page` is one viewport-fixed layer behind all content that thins out as the page scrolls into
 * the catalog and piles up on the `data-snow-ground` edge; `card` fills its positioned parent
 * (dark event surfaces).
 */
export function WinterCanvas({
  density,
  tone = 'adaptive',
  interactive = false,
}: {
  density: Density;
  tone?: 'adaptive' | 'dark';
  interactive?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const redrawRef = useRef<(() => void) | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const page = density === 'page';
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0;
    let height = 0;
    let flakes: Flake[] = [];
    let rafId = 0;
    let lastTime = 0;
    let visible = true;
    let disposed = false;
    let targetWind = 0;
    let wind = 0;
    const readDark = () => tone === 'dark' || document.documentElement.classList.contains('dark');
    let isDark = readDark();

    // The pile survives client-side navigation because this canvas lives in the locale layout.
    let groundEl: HTMLElement | null | undefined;
    let groundInset = 0;
    let pile: Float32Array = new Float32Array(0);
    const findGround = (): Ground | null => {
      if (!page) return null;
      if (groundEl === undefined || (groundEl && !groundEl.isConnected)) {
        groundEl = document.querySelector<HTMLElement>('[data-snow-ground]');
        groundInset = groundEl
          ? Number.parseFloat(getComputedStyle(groundEl).borderTopLeftRadius) || 0
          : 0;
      }
      if (!groundEl) return null;
      const rect = groundEl.getBoundingClientRect();
      const ground = {
        left: rect.left + groundInset,
        right: rect.right - groundInset,
        top: rect.top,
      };
      const size = Math.max(2, Math.ceil((ground.right - ground.left) / PILE_BUCKET) + 1);
      if (pile.length !== size) pile = resizePile(pile, size);
      return ground;
    };

    const draw = (ground = findGround()) => {
      drawFlakes(ctx, flakes, width, height, isDark, page ? window.scrollY : null);
      if (ground) drawPile(ctx, pile, ground, height, isDark);
    };

    if (page) {
      redrawRef.current = () => {
        groundEl = undefined;
        draw();
      };
    }

    const resize = () => {
      if (disposed) return;
      const rect = canvas.getBoundingClientRect();
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));
      const scale = Math.min(
        window.devicePixelRatio || 1,
        2,
        Math.sqrt(MAX_CANVAS_PIXELS / (nextWidth * nextHeight)),
      );
      const pixelWidth = Math.max(1, Math.floor(nextWidth * scale));
      const pixelHeight = Math.max(1, Math.floor(nextHeight * scale));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      ctx.setTransform(pixelWidth / nextWidth, 0, 0, pixelHeight / nextHeight, 0, 0);
      // Height-only changes (mobile toolbars) keep the current flakes so the snow does not jump.
      if (nextWidth !== width || flakes.length === 0) {
        flakes = createFlakes(nextWidth, nextHeight, density);
      }
      width = nextWidth;
      height = nextHeight;
      draw();
    };

    const shouldAnimate = () => !disposed && !reducedMotion.matches && visible && !document.hidden;

    const tick = (now: number) => {
      if (!shouldAnimate()) {
        rafId = 0;
        return;
      }
      const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
      lastTime = now;
      wind += (targetWind - wind) * Math.min(1, dt * 3.2);
      const ground = findGround();
      const landing = ground !== null && ground.top > 0 && ground.top < height ? ground : null;

      for (const f of flakes) {
        f.phase += f.swaySpeed * dt;
        const depthWind = f.depth === 0 ? 0.35 : f.depth === 1 ? 0.8 : 1.35;
        const prevY = f.y;
        f.y += f.vy * dt;
        f.x += (f.vx + Math.sin(f.phase) * f.sway + wind * depthWind) * dt;
        if (landing && f.x > landing.left && f.x < landing.right) {
          const index = Math.round((f.x - landing.left) / PILE_BUCKET);
          const surface = landing.top - (pile[index] ?? 0) * pileTaper(f.x, landing);
          if (prevY < surface && f.y >= surface) {
            addSnow(pile, index, f.r);
            f.y = -f.r;
            f.x = Math.random() * width;
            continue;
          }
        }
        if (f.y > height + f.r) {
          f.y = -f.r;
          f.x = ((f.x % width) + width) % width;
        }
        if (f.x < -f.r * 2) f.x = width + f.r;
        else if (f.x > width + f.r * 2) f.x = -f.r;
      }

      if (landing) settlePile(pile);
      draw(ground);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      if (shouldAnimate() && !rafId) {
        lastTime = 0;
        rafId = window.requestAnimationFrame(tick);
      } else if (!shouldAnimate() && rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    resize();
    syncLoop();

    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const io = new IntersectionObserver(
      (entries) => {
        visible = entries[0]?.isIntersecting ?? true;
        syncLoop();
      },
      { threshold: 0.01 },
    );
    io.observe(canvas);

    const onVisibility = () => syncLoop();
    document.addEventListener('visibilitychange', onVisibility);
    reducedMotion.addEventListener('change', syncLoop);

    // A static frame (reduced motion) still follows the scroll-depth fade and the ground edge.
    const onScroll = () => {
      if (!rafId) draw();
    };
    if (page) window.addEventListener('scroll', onScroll, { passive: true });

    const themeObserver =
      tone === 'adaptive'
        ? new MutationObserver(() => {
            const nextDark = readDark();
            if (nextDark !== isDark) {
              isDark = nextDark;
              draw();
            }
          })
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    const parent = interactive
      ? (canvas.closest('section') ?? canvas.parentElement?.parentElement)
      : null;
    const onPointerMove = (event: PointerEvent) => {
      if (!parent || event.pointerType === 'touch') return;
      const rect = parent.getBoundingClientRect();
      const norm = (event.clientX - rect.left) / Math.max(rect.width, 1) - 0.5;
      targetWind = norm * 42;
    };
    const onPointerLeave = () => {
      targetWind = 0;
    };
    parent?.addEventListener('pointermove', onPointerMove, { passive: true });
    parent?.addEventListener('pointerleave', onPointerLeave, { passive: true });

    return () => {
      disposed = true;
      redrawRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      ro.disconnect();
      io.disconnect();
      themeObserver?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMotion.removeEventListener('change', syncLoop);
      if (page) window.removeEventListener('scroll', onScroll);
      parent?.removeEventListener('pointermove', onPointerMove);
      parent?.removeEventListener('pointerleave', onPointerLeave);
    };
  }, [density, interactive, tone]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new route replaces the ground beneath the persistent canvas.
  useEffect(() => {
    redrawRef.current?.();
  }, [pathname]);

  return (
    <div
      aria-hidden="true"
      className={cn(
        'pointer-events-none overflow-hidden',
        density === 'page' ? 'fixed inset-x-0 top-0 -z-10 h-lvh' : 'absolute inset-0',
      )}
    >
      <canvas ref={canvasRef} className="size-full" />
    </div>
  );
}
