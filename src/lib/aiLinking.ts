// Зв'язування нарізаних справ із ШІ-текстами (режим «ШІ-перевірка»).
//
// Помилка тут дорога: чужий текст піде людям як «прочитане ШІ», і виправляти його
// доведеться цілком. Тому сумнівні зв'язки позначаємо — адмін звіряє їх з картинкою.
//
//   box   — рамка тексту лягла рівно на одну нарізану справу. Надійно.
//   weak  — рамка лягла неточно, підходить кільком справам, на одну справу претендують
//           кілька текстів або порядок на сторінці каже інше: узяли найкращу, треба звірити.
//   order — рамки немає або вона нікуди не лягла: взяли за порядком на сторінці між
//           уже зв'язаними сусідами, і лише коли справ і текстів там порівну.
//
// Решту не вгадуємо: лишаємо без зв'язку. Чистий модуль без React і мережі.

export type LinkKind = 'box' | 'weak' | 'order';

export interface LinkPart { page: number; x: number; y: number; w: number; h: number }   // частки 0..1

export interface LinkCase { id: string; source: string; parts: LinkPart[] }

export interface LinkText {
  id: number;
  source: string;
  page: number | null;
  box: [x: number, y: number, w: number, h: number] | null;   // частки 0..1
  ord: number;                                                 // порядок у файлі
}

export interface LinkPair { caseId: string; textId: number; kind: LinkKind }

export interface LinkResult {
  pairs: LinkPair[];
  // Назви PDF у текстах і нарізці не збіглися, і зіставити їх однозначно не можна.
  sourceMismatch: boolean;
}

const MIN_OVERLAP = 0.5;   // частка меншої з двох рамок, що має перекритися
// Надійний збіг: одна рамка майже вся в іншій або обидві майже однакові. Слабший
// трапляється, коли рамки ШІ зсунуті, — тоді легко схопити сусідню справу.
const SURE_OVERLAP = 0.85;
const SURE_IOU = 0.6;

// «Опис 1.PDF», «/files/опис 1.pdf?x=1» → «опис 1»
export function sourceKey(s: string): string {
  let v = String(s || '').split(/[?#]/)[0].split(/[\\/]/).pop() || '';
  try { v = decodeURIComponent(v); } catch { /* не закодовано — лишаємо як є */ }
  return v.normalize('NFC').toLowerCase().replace(/\.pdf$/, '').replace(/[\s_]+/g, ' ').trim();
}

const partKey = (p: LinkPart) => [p.page, p.x.toFixed(4), p.y.toFixed(4), p.w.toFixed(4)].join('|');

// Колонка на скані: 0 — ліва (або рядок на всю ширину), 1 — права.
const column = (x: number, w: number) => (w > 0.6 || x + w / 2 < 0.5 ? 0 : 1);

// Місце справи в порядку читання опису: сторінка → колонка → висота.
export function readingOrder(p: LinkPart): number {
  return p.page * 20000 + column(p.x, p.w) * 10000 + Math.round(Math.min(Math.max(p.y, 0), 1) * 9999);
}

const intersection = (a: LinkPart, b: LinkPart) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

export function linkTexts(cases: LinkCase[], texts: LinkText[]): LinkResult {
  // --- Файли. Однакова назва → той самий файл. По одному файлу з кожного боку —
  // теж той самий, хоч би як вони називались.
  const caseSources = new Set(cases.map(c => sourceKey(c.source)));
  const textSources = new Set(texts.map(t => sourceKey(t.source)));
  const single = caseSources.size === 1 && textSources.size === 1;
  const keyOf = (s: string) => (single ? '' : sourceKey(s));
  const sourceMismatch = !single && [...textSources].some(s => !caseSources.has(s));

  // Заголовок групи, вирізаний до кількох справ, не каже, де сама справа.
  const shared = new Map<string, number>();
  for (const c of cases) for (const p of c.parts) {
    const k = keyOf(c.source) + '|' + partKey(p);
    shared.set(k, (shared.get(k) || 0) + 1);
  }
  const items = cases
    .map(c => {
      const own = c.parts.filter(p => (shared.get(keyOf(c.source) + '|' + partKey(p)) || 0) < 2);
      return { id: c.id, src: keyOf(c.source), parts: own.length ? own : c.parts };
    })
    .filter(c => c.parts.length > 0);

  const pairs: LinkPair[] = [];
  const usedCase = new Set<string>();
  const usedText = new Set<number>();

  // --- 1. Координати.
  const byPage = new Map<string, typeof items>();
  for (const c of items) for (const page of new Set(c.parts.map(p => p.page))) {
    const k = c.src + '|' + page;
    byPage.set(k, [...(byPage.get(k) || []), c]);
  }
  const candidates: Array<{ c: string; t: number; score: number; sure: boolean }> = [];
  const perCase = new Map<string, number>();
  const perText = new Map<number, number>();
  for (const t of texts) {
    if (t.page === null || !t.box) continue;
    const tb: LinkPart = { page: t.page, x: t.box[0], y: t.box[1], w: t.box[2], h: t.box[3] };
    if (!(tb.w > 0 && tb.h > 0)) continue;
    for (const c of byPage.get(keyOf(t.source) + '|' + t.page) || []) {
      const here = c.parts.filter(p => p.page === t.page);
      const inter = here.reduce((s, p) => s + intersection(tb, p), 0);
      const caseArea = here.reduce((s, p) => s + p.w * p.h, 0);
      const textArea = tb.w * tb.h;
      const overlap = inter / Math.min(caseArea, textArea);
      if (inter <= 0 || overlap < MIN_OVERLAP) continue;
      const iou = inter / (caseArea + textArea - inter);
      candidates.push({ c: c.id, t: t.id, score: iou, sure: overlap >= SURE_OVERLAP || iou >= SURE_IOU });
      perCase.set(c.id, (perCase.get(c.id) || 0) + 1);
      perText.set(t.id, (perText.get(t.id) || 0) + 1);
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.t - b.t);
  for (const k of candidates) {
    if (usedCase.has(k.c) || usedText.has(k.t)) continue;
    usedCase.add(k.c);
    usedText.add(k.t);
    pairs.push({ caseId: k.c, textId: k.t, kind: k.sure && perCase.get(k.c) === 1 && perText.get(k.t) === 1 ? 'box' : 'weak' });
  }

  // --- 2. Порядок на сторінці: проміжки між уже зв'язаними сусідами.
  const caseText = new Map(pairs.map(p => [p.caseId, p.textId]));
  const pairOf = new Map(pairs.map(p => [p.caseId, p]));
  const linkByOrder = (cs: string[], ts: number[]) => {
    const at = new Map(ts.map((id, i) => [id, i]));
    // Справ і текстів порівну, а рамка вказує не на той номер за порядком: щось одне
    // бреше (зсунуті рамки або нарізка в іншому порядку) — хай звірить людина.
    if (cs.length === ts.length) {
      cs.forEach((id, i) => {
        const p = pairOf.get(id);
        if (p && p.kind === 'box' && at.get(p.textId) !== i) p.kind = 'weak';
      });
    }
    let c0 = 0;
    let t0 = 0;
    const close = (c1: number, t1: number) => {
      const freeC = cs.slice(c0, c1).filter(id => !usedCase.has(id));
      const freeT = ts.slice(t0, t1).filter(id => !usedText.has(id));
      if (freeC.length === 0 || freeC.length !== freeT.length) return;
      freeC.forEach((id, i) => {
        usedCase.add(id);
        usedText.add(freeT[i]);
        pairs.push({ caseId: id, textId: freeT[i], kind: 'order' });
      });
    };
    cs.forEach((id, i) => {
      const t = caseText.get(id);
      const j = t === undefined ? undefined : at.get(t);
      if (j === undefined || j < t0) return;   // не зв'язана або порушує порядок — не опора
      close(i, j);
      c0 = i + 1;
      t0 = j + 1;
    });
    close(cs.length, ts.length);
  };

  const first = (c: (typeof items)[number]) => c.parts.reduce((a, b) => (readingOrder(b) < readingOrder(a) ? b : a));
  const sorted = items.map(c => ({ c, p: first(c) })).sort((a, b) => readingOrder(a.p) - readingOrder(b.p));
  const group = <T,>(list: T[], key: (x: T) => string) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(key(x), [...(m.get(key(x)) || []), x]);
    return m;
  };
  const textOrder = (list: LinkText[]) => {
    const boxed = list.every(t => t.box);
    return [...list]
      .sort((a, b) => (boxed ? readingOrder(toPart(a)) - readingOrder(toPart(b)) : 0) || a.ord - b.ord || a.id - b.id)
      .map(t => t.id);
  };

  if (texts.length > 0 && texts.every(t => t.page === null)) {
    // Сторінок немає взагалі: лишається порядок у межах файлу.
    const cs = group(sorted, x => x.c.src);
    for (const [src, list] of group(texts, t => keyOf(t.source))) {
      linkByOrder((cs.get(src) || []).map(x => x.c.id), textOrder(list));
    }
  } else {
    const cs = group(sorted, x => x.c.src + '|' + x.p.page);
    for (const [k, list] of group(texts.filter(t => t.page !== null), t => keyOf(t.source) + '|' + t.page)) {
      linkByOrder((cs.get(k) || []).map(x => x.c.id), textOrder(list));
    }
  }
  return { pairs, sourceMismatch };
}

const toPart = (t: LinkText): LinkPart => ({
  page: t.page ?? 0, x: t.box?.[0] ?? 0, y: t.box?.[1] ?? 0, w: t.box?.[2] ?? 0, h: t.box?.[3] ?? 0,
});
