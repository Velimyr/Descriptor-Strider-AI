// Захист від повторної заливки опису: вирішує, про що перепитати адміна
// перед заливкою справ у бот.

export interface UploadCheckInput {
  // Що вже є в описі на сервері.
  existingTotal: number;
  existingPages: number[];
  existingGroupIds: string[];
  // Що заливаємо зараз: одна група зон = одна справа.
  planned: Array<{ groupId: string; pages: number[] }>;
  // Зони, незалиті попередньою спробою в цій вкладці (вона впала посередині);
  // null — це не повтор після збою.
  retryGroupIds: ReadonlySet<string> | null;
}

export type UploadCheck =
  // Опис порожній або це продовження перерваної заливки — питати нічого.
  | { kind: 'ok' }
  // Опис уже є, але нові сторінки — дозаливка.
  | { kind: 'append' }
  // Дублікати: ті самі зони вже в боті та/або на цих сторінках уже є справи.
  | { kind: 'duplicate'; sameZones: number; overlapPages: number[] };

export function checkUpload(input: UploadCheckInput): UploadCheck {
  const { existingTotal, existingPages, existingGroupIds, planned, retryGroupIds } = input;
  if (existingTotal === 0) return { kind: 'ok' };

  const zones = new Set(existingGroupIds);
  const sameZones = planned.filter(g => zones.has(g.groupId)).length;

  // Повтор після збою: заливаємо лише те, що не встигли, тож справи на тих самих
  // сторінках — наші власні. Але якщо зона вже в боті (сервер зберіг справу, а
  // відповідь загубилась), це все одно дублікат.
  const isRetry = !!retryGroupIds && planned.every(g => retryGroupIds.has(g.groupId));

  const existing = new Set(existingPages);
  const overlapPages = isRetry
    ? []
    : [...new Set(planned.flatMap(g => g.pages))].filter(p => existing.has(p)).sort((a, b) => a - b);

  if (sameZones > 0 || overlapPages.length > 0) return { kind: 'duplicate', sameZones, overlapPages };
  return isRetry ? { kind: 'ok' } : { kind: 'append' };
}

// [3,4,5,7] → "3–5, 7"
export function formatPages(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    out.push(i === j ? `${pages[i]}` : `${pages[i]}–${pages[j]}`);
    i = j;
  }
  return out.join(', ');
}
