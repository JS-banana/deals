import type { CSSProperties } from 'react';
import { cn } from '@/lib/utils';

/*
 * Home-page winter scenery. The sky and falling snow live on the page (`WinterCanvas`), the snow
 * piles up on the catalog sheet's top edge (`data-snow-ground`), and these pieces dress the ground:
 * the snowfield on the sheet and the holiday trees standing on it beside the hero.
 */

/** One 220px tile of four-point ice glints and specks, repeated across the snowfield. */
const GLINT_STARS =
  'M189.8 194.5Q189.8 198.1 193.4 198.1Q189.8 198.1 189.8 201.7Q189.8 198.1 186.2 198.1Q189.8 198.1 189.8 194.5ZM160.8 58.3Q160.8 60.8 163.3 60.8Q160.8 60.8 160.8 63.2Q160.8 60.8 158.4 60.8Q160.8 60.8 160.8 58.3ZM42.5 21.2Q42.5 24.2 45.5 24.2Q42.5 24.2 42.5 27.2Q42.5 24.2 39.5 24.2Q42.5 24.2 42.5 21.2ZM136.3 90.6Q136.3 94 139.6 94Q136.3 94 136.3 97.3Q136.3 94 133 94Q136.3 94 136.3 90.6ZM198.1 54.2Q198.1 57.4 201.3 57.4Q198.1 57.4 198.1 60.7Q198.1 57.4 194.8 57.4Q198.1 57.4 198.1 54.2ZM88.6 207.5Q88.6 210.3 91.4 210.3Q88.6 210.3 88.6 213.1Q88.6 210.3 85.8 210.3Q88.6 210.3 88.6 207.5Z';
const GLINT_DOTS = [
  [100, 206, 0.7],
  [129, 171, 0.7],
  [204, 206, 0.9],
  [213, 188, 0.9],
  [119, 67, 0.7],
  [106, 210, 1.1],
  [74, 70, 0.7],
  [116, 29, 1.1],
  [155, 32, 0.9],
  [67, 166, 0.9],
  [40, 198, 1.1],
  [130, 111, 0.7],
  [62, 122, 1.1],
] as const;

/** Fresh snow, soft drift shadows and glints across the top of the catalog sheet. */
export function SnowField() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[440px] overflow-hidden rounded-t-[inherit] [mask-image:linear-gradient(to_bottom,#000_35%,transparent)]"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 1440 260"
        preserveAspectRatio="none"
        className="absolute inset-x-0 top-0 h-[260px] w-full"
      >
        <g className="text-white dark:opacity-[0.07]">
          <linearGradient id="snowfield-fresh" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.95" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="snowfield-rise" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0.7" />
          </linearGradient>
          <path
            fill="url(#snowfield-fresh)"
            d="M0 0H1440V74C1360 84 1260 66 1120 80C920 100 760 60 560 82C360 104 180 64 0 92Z"
          />
          <path
            fill="url(#snowfield-rise)"
            d="M0 128C240 110 430 148 680 126C900 106 1100 144 1300 124C1370 117 1420 122 1440 120V170C1420 172 1370 167 1300 174C1100 194 900 156 680 176C430 198 240 160 0 178Z"
          />
        </g>
        <g className="text-[#8eaec4] opacity-45 dark:text-black dark:opacity-40">
          <linearGradient id="snowfield-shade" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.55" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <path
            fill="url(#snowfield-shade)"
            d="M0 92C180 64 360 104 560 82C760 60 920 100 1120 80C1260 66 1360 84 1440 74V128C1360 138 1260 120 1120 134C920 154 760 114 560 136C360 158 180 118 0 146Z"
          />
          <path
            fill="url(#snowfield-shade)"
            d="M0 178C240 160 430 198 680 176C900 156 1100 194 1300 174C1370 167 1420 172 1440 170V218C1420 220 1370 215 1300 222C1100 242 900 204 680 224C430 246 240 208 0 226Z"
          />
        </g>
      </svg>
      <svg
        aria-hidden="true"
        className="absolute inset-0 size-full text-[#7f9fbb]/60 dark:text-white/50"
      >
        <pattern id="snowfield-glints" width="220" height="220" patternUnits="userSpaceOnUse">
          <path fill="currentColor" d={GLINT_STARS} />
          {GLINT_DOTS.map(([cx, cy, r]) => (
            <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={r} fill="currentColor" />
          ))}
        </pattern>
        <pattern
          id="snowfield-glints-alt"
          href="#snowfield-glints"
          patternTransform="translate(110 70)"
        />
        <rect width="100%" height="100%" fill="url(#snowfield-glints)" />
        <rect
          width="100%"
          height="100%"
          fill="url(#snowfield-glints-alt)"
          className="holiday-twinkle"
          style={{ animationDuration: '3.6s' }}
        />
      </svg>
    </div>
  );
}

const GROUND = 240;
const PINE_TONE = {
  back: 'fill-[#1f4c39] dark:fill-[#173628]',
  mid: 'fill-[#2a5e46] dark:fill-[#1c4231]',
  front: 'fill-[#35704f] dark:fill-[#224e39]',
} as const;
const LIGHT_COLORS = ['#d6f05a', '#ffc95c', '#ff8f6b'];
const SNOW = 'fill-white stroke-[#b7cbd9] dark:fill-[#dbe7f1] dark:stroke-transparent';

function twinkle(delay: number): CSSProperties {
  return { animationDelay: `${delay}s` };
}

/** A three-tier geometric pine with snow caps; `lights` strings small twinkling bulbs on it. */
function Pine({
  x,
  h,
  w,
  tone,
  lights = false,
  star = false,
}: {
  x: number;
  h: number;
  w: number;
  tone: keyof typeof PINE_TONE;
  lights?: boolean;
  star?: boolean;
}) {
  const tiers = [0.5, 0.76, 1].map((scale, i) => {
    const top = GROUND - h + i * h * 0.27;
    return { top, bottom: i < 2 ? top + h * 0.4 : GROUND - h * 0.08, half: (w / 2) * scale };
  });
  const starPoints = Array.from({ length: 10 }, (_, k) => {
    const angle = -Math.PI / 2 + (k * Math.PI) / 5;
    const r = k % 2 ? 3.4 : 8;
    return `${(x + r * Math.cos(angle)).toFixed(1)},${(GROUND - h - 5 + r * Math.sin(angle)).toFixed(1)}`;
  }).join(' ');
  return (
    <g>
      <rect
        x={x - w * 0.06}
        y={GROUND - h * 0.1}
        width={w * 0.12}
        height={h * 0.1}
        className="fill-[#6b4b36] dark:fill-[#4a3526]"
      />
      {tiers.map(({ top, bottom, half }) => {
        const capY = top + (bottom - top) * 0.36;
        const cw = half * 0.36;
        return (
          <g key={top}>
            <path
              d={`M${x} ${top}L${x + half} ${bottom}Q${x} ${bottom + h * 0.05} ${x - half} ${bottom}Z`}
              className={PINE_TONE[tone]}
            />
            <path
              d={`M${x} ${top}L${x + cw} ${capY}Q${x + cw * 0.66} ${capY + 4} ${x + cw * 0.33} ${capY}Q${x} ${capY + 5} ${x - cw * 0.33} ${capY}Q${x - cw * 0.66} ${capY + 4} ${x - cw} ${capY}Z`}
              strokeWidth="0.75"
              className={SNOW}
            />
          </g>
        );
      })}
      {lights &&
        tiers.flatMap(({ bottom, half }, i) =>
          [-0.58, -0.18, 0.22, 0.6].map((f, j) => {
            const n = i * 4 + j;
            return (
              <g
                key={`${bottom}-${f}`}
                fill={LIGHT_COLORS[n % LIGHT_COLORS.length]}
                className="holiday-twinkle"
                style={twinkle((n * 0.37) % 2.4)}
              >
                <circle
                  cx={x + f * half * 0.9}
                  cy={bottom + (1 - f * f) * h * 0.025 - 2.5}
                  r="4.2"
                  opacity="0.28"
                />
                <circle
                  cx={x + f * half * 0.9}
                  cy={bottom + (1 - f * f) * h * 0.025 - 2.5}
                  r="1.9"
                />
              </g>
            );
          }),
        )}
      {star && (
        <g fill="#f6c453" className="holiday-twinkle" style={{ animationDuration: '2.6s' }}>
          <circle cx={x} cy={GROUND - h - 5} r="12" opacity="0.22" />
          <polygon points={starPoints} />
        </g>
      )}
    </g>
  );
}

/** A wrapped present with a bow and a little snow on its lid. */
function Gift({
  x,
  w,
  h,
  box,
  ribbon,
}: {
  x: number;
  w: number;
  h: number;
  box: string;
  ribbon: string;
}) {
  const top = GROUND - h;
  const cx = x + w / 2;
  return (
    <g>
      <rect x={x} y={top + 5} width={w} height={h - 5} rx="1.5" fill={box} />
      <rect x={x - 2} y={top} width={w + 4} height="7" rx="1.5" fill={box} />
      <rect x={x - 2} y={top} width={w + 4} height="7" rx="1.5" fill="#000" opacity="0.1" />
      <rect x={cx - 2.5} y={top} width="5" height={h} fill={ribbon} />
      <path
        d={`M${cx} ${top}q-9 -9 -11 -2q2 5 11 2ZM${cx} ${top}q9 -9 11 -2q-2 5 -11 2Z`}
        fill={ribbon}
      />
      <path
        d={`M${x - 2} ${top + 2}q${(w + 4) / 4} -3 ${(w + 4) / 2} -1.5q${(w + 4) / 4} 1.5 ${(w + 4) / 2} 1.5v2H${x - 2}Z`}
        strokeWidth="0.6"
        className={SNOW}
      />
    </g>
  );
}

/** Snow banked around the base of each group so it sits on the piled-up ground. */
function Mound() {
  return (
    <path
      d={`M-2 ${GROUND}C30 ${GROUND - 14} 80 ${GROUND - 11} 130 ${GROUND - 10}C180 ${GROUND - 11} 230 ${GROUND - 14} 262 ${GROUND}Z`}
      strokeWidth="0.75"
      className={SNOW}
    />
  );
}

/**
 * Pines with lights and a star on the left, pines and presents on the right. They stand on the
 * catalog sheet's edge, so they only show where the hero leaves enough room beside its content.
 */
export function HolidayTrees() {
  const side = 'absolute bottom-0 h-60 w-[260px] overflow-visible';
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 hidden xl:block"
    >
      <div className="relative mx-auto h-60 max-w-7xl">
        <svg aria-hidden="true" viewBox={`0 0 260 ${GROUND}`} className={cn(side, 'left-2')}>
          <Pine x={140} h={196} w={124} tone="back" lights star />
          <Pine x={212} h={132} w={86} tone="mid" />
          <Pine x={58} h={104} w={70} tone="front" />
          <Mound />
        </svg>
        <svg aria-hidden="true" viewBox={`0 0 260 ${GROUND}`} className={cn(side, 'right-2')}>
          <Pine x={150} h={172} w={112} tone="back" lights />
          <Pine x={218} h={100} w={66} tone="front" />
          <Gift x={34} w={36} h={30} box="#e9785c" ribbon="#f6c453" />
          <Gift x={78} w={26} h={22} box="#cfe66b" ribbon="#24513d" />
          <Mound />
        </svg>
      </div>
    </div>
  );
}
