// Мандрівник із логотипа й краєвид навколо нього: удень світанок, у темній темі ніч.
// Кольори беруться зі змінних у site.css, тож обидві теми малює той самий код.
import React from 'react';

// Обведений контур public/logo.png (поле 691×691): фігура з пагорбом і окремо зоря.
const WALKER = 'M342 100.5 334 102.6 322 108.6 296 125.6 292.5 129 292.5 136 302.5 149 304.4 155 302.5 162 289.5 187 288.5 198 291.7 205 298 211.4 302 211.5 311 208.5 329 209.5 344 215.5 351.6 221 349 221.5 342 218.6 331 216.6 311 217.5 295 224.6 282.6 236 277.6 243 270.7 257 242.5 334 234.5 353 220.5 381 205.5 406 191.5 426 163.6 460 163.5 464 170.5 474 183 486.4 201.5 500 215 508.4 230 515.4 257 524.5 270 527.4 294 530.5 306 530.5 309.5 527 328.4 447 329.6 438 364.5 282 368.5 268 373.5 257 382.7 243 388.5 237 387.4 229 375.9 215 375.5 210 376.5 207 379 204.5 387 206.4 395 206.5 399 203.7 400.5 198 398.9 188 401.5 177 404 175.5 407 175.5 409.5 173 408.4 167 402.5 154 403.5 138 408.5 122 407 117 394 110.6 367 102.7 356 100.5ZM392.5 130 394.5 130 393.5 140 374.6 169 366.6 186 364.6 198 367.5 209 366 209.5 363.4 207 358.8 203 355.5 197 355.5 189 357.5 183 370.5 160ZM512 193.6 506.5 197 502.6 203 486.5 283 485 284.5 480 285.6 469 295.5 462 295.4 426 290.5 414 287.5 408.6 281 391 250.5 388.8 251 383.5 259 375.6 279 332.4 477 356 473.6 375.5 496 379.5 526 401.5 591 402.1 597 400 618.7 399 619.8 370 618.5 318 618.5 257 622 255.1 617 252 613.6 238.5 608 232.5 589 231.7 581 234.5 577 271.3 541 271.5 539 270 537.6 250 533.4 225 524.5 206.4 553 183.6 576 180.4 583 182.6 588 219.5 626 186 631.6 147 639.6 121 646.6 106 651.7 104.5 653 104.5 655 106 656.5 138 650.5 197 642.5 252 637.6 313 634.5 379 634.6 462 639.6 518 645.5 563 652.6 580 656.4 584 656 585.3 654 583 651.6 558 643.5 525 635.6 486 628.6 485.4 623 482 617.7 451 603.4 444.3 598 440.6 593 494.5 330 496 327.5 503 324.4 505.4 321 510.5 304 511.3 299 510.4 295 508 292.5 502.6 290 511.5 246 516.5 231 524.4 213 526.5 204 525.4 199 521 194.5ZM384.6 325 386 324.5 398 331.5 404 333.4 458 342.5 461 342.5 462.4 341 467 325.5 476 325.5 477.5 327 436 530.9 433.4 545 432 546.2 431.5 545 424.5 481 420.3 470 413.5 457 410 456.7 388 463.4 384.1 463 410 447.5 414.7 443 378.5 370 378.5 362Z';
const STAR = 'M496 33.5 488.5 65 487 67.5 467 55.5 465 55.5 463.6 57 475.5 76 476 78.7 459 83.5 443 86.5 440 87.5 439.5 89 440 90.4 476 99.2 475.5 102 464.7 119 464.5 122 467 122.2 487 110.4 492.5 128 492.7 133 495.8 146 497 148.5 499 146.5 508 110.5 531 123.5 531.5 121 530.4 119 518.5 100 520 98.5 556 90.3 556.5 88 519 78.5 519.5 76 530.2 59 530.5 56 528 55.7 508 67.6 504.5 57 504.5 53 499.5 34Z';
// Точка, де мандрівник торкається землі, у координатах контуру.
const FOOT = { x: 345, y: 626 };

function Walker({ x, y, size }: { x: number; y: number; size: number }) {
  const k = size / 691;
  return <path d={WALKER} fillRule="evenodd" fill="var(--h4)" transform={`translate(${x - FOOT.x * k} ${y - FOOT.y * k}) scale(${k})`} />;
}

export function Mark({ size }: { size: number }) {
  return (
    <svg className="mark-logo" viewBox="90 20 510 650" height={size} aria-hidden="true">
      <path d={WALKER} fillRule="evenodd" fill="currentColor" />
      <path d={STAR} fill="var(--star)" />
    </svg>
  );
}

const SPECKS = [[70, 90, 2], [150, 210, 3], [235, 60, 2], [300, 160, 2], [390, 95, 3], [480, 250, 2], [120, 330, 2],
  [640, 70, 2], [730, 180, 3], [690, 310, 2], [560, 130, 2], [40, 250, 2], [340, 290, 2], [765, 60, 2]];

// Село з церквою на дальньому пагорбі: про них більшість справ.
const VILLAGE = 'M118 600v-74l22-20 22 20v74zM172 600v-70l18-16 18 16v70zM236 600v-94h14v-26h-9l19-24 19 24h-9v26h14v94z' +
  'M259 440h2v7h6v2h-6v8h-2v-8h-6v-2h6zM300 600v-76l20-17 20 17v76z';

export function Scene({ sky = true }: { sky?: boolean }) {
  return (
    <svg className="scene" viewBox="0 0 800 900" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--sky1)" /><stop offset=".45" stopColor="var(--sky2)" /><stop offset=".75" stopColor="var(--sky3)" />
        </linearGradient>
        <radialGradient id="glow">
          <stop offset="0" stopColor="var(--star)" stopOpacity=".5" /><stop offset="1" stopColor="var(--star)" stopOpacity="0" />
        </radialGradient>
      </defs>
      {sky && <rect width="800" height="900" fill="url(#sky)" />}
      <g className="specks">{SPECKS.map(([x, y, r]) => <circle key={`${x}`} cx={x} cy={y} r={r} />)}</g>
      <circle className="orb" cx="250" cy="470" r="118" />
      <path fill="var(--h1)" d="M0 560C120 500 220 560 330 540S560 450 680 500 780 540 800 530V900H0z" />
      <path fill="var(--h2)" d={VILLAGE} />
      <path fill="var(--h2)" d="M0 590C110 530 260 540 380 580S640 640 800 560V900H0z" />
      <path fill="var(--h3)" d="M0 680C140 690 240 620 400 640S700 730 800 650V900H0z" />
      <path fill="var(--h4)" d="M0 800C160 770 280 742 420 742S700 770 800 800V900H0z" />
      <circle className="glow" cx="506" cy="410" r="96" fill="url(#glow)" />
      <Walker x={410} y={744} size={430} />
      <path className="guide" d={STAR} fill="var(--star)" transform="translate(196 355) scale(.622)" />
    </svg>
  );
}

// Дорога до архіву: мандрівник стоїть там, де зараз фонд.
const groundY = (x: number) => 186 - 48 * (x / 640) * (1 - x / 640);
const road = (from: number, to: number) =>
  Array.from({ length: 21 }, (_, i) => from + ((to - from) * i) / 20)
    .map((x, i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${(groundY(x) + 14).toFixed(1)}`).join('');

export function Journey({ pct }: { pct: number }) {
  const START = 50;
  const END = 520;
  const x = START + ((END - START) * Math.min(100, Math.max(0, pct))) / 100;
  return (
    <svg className="journey" viewBox="0 0 640 230" aria-hidden="true">
      <circle className="orb" cx="470" cy="104" r="46" />
      <path fill="var(--h1)" d="M0 150C90 110 190 140 290 128S470 90 640 140V230H0z" />
      <path fill="var(--h2)" d="M0 172C110 140 220 170 340 156S540 130 640 160V230H0z" />
      <path fill="var(--h4)" d="M0 186Q320 162 640 186V230H0z" />
      <g fill="var(--h4)">
        <path d="M548 184v-8h84v8zM552 176v-44h76v44zM546 132l44-26 44 26z" />
      </g>
      <g fill="var(--lamp)"><path d="M561 141h7v27h-7zM575 141h7v27h-7zM598 141h7v27h-7zM612 141h7v27h-7zM586 148h8v28h-8z" /></g>
      <path className="ahead" d={road(START, END + 30)} />
      {x > START + 2 && <path className="walked" d={road(START, x)} />}
      {[25, 50, 75].map(p => {
        const m = START + ((END - START) * p) / 100;
        return <circle key={p} cx={m} cy={groundY(m) + 14} r="4" className={pct >= p ? 'stone on' : 'stone'} />;
      })}
      <Walker x={x} y={groundY(x) + 2} size={112} />
    </svg>
  );
}
