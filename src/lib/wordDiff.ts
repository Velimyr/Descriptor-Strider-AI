// Які слова змінилися між двома версіями тексту. Спільне для сайту й карток бота.
export interface DiffPart { text: string; changed: boolean }

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

function join(list: string[], same: boolean[]): DiffPart[] {
  const out: DiffPart[] = [];
  list.forEach((w, i) => {
    const last = out[out.length - 1];
    if (last && last.changed === !same[i]) last.text += ` ${w}`;
    else out.push({ text: w, changed: !same[i] });
  });
  return out;
}

export function wordDiff(before: string, after: string): { before: DiffPart[]; after: DiffPart[] } {
  const a = words(before);
  const b = words(after);
  const sameA = a.map(() => false);
  const sameB = b.map(() => false);
  // Однакові початок і кінець відкидаємо: виправляють зазвичай одне-два слова.
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) { sameA[from] = sameB[from] = true; from++; }
  let endA = a.length;
  let endB = b.length;
  while (endA > from && endB > from && a[endA - 1] === b[endB - 1]) { endA--; endB--; sameA[endA] = sameB[endB] = true; }
  // Найдовша спільна послідовність слів посередині.
  const n = endA - from;
  const m = endB - from;
  const t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i][j] = a[from + i] === b[from + j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[from + i] === b[from + j]) { sameA[from + i] = sameB[from + j] = true; i++; j++; }
    else if (t[i + 1][j] >= t[i][j + 1]) i++;
    else j++;
  }
  return { before: join(a, sameA), after: join(b, sameB) };
}
