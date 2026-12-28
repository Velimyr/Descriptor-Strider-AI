// Картинка справи з PDF: рендер сторінки, вирізання зон і склеювання в одне фото,
// яке прийме Telegram. Спільне для ручної нарізки й заливки кількох описів.

export interface CropBox { x: number; y: number; w: number; h: number; rotation?: number }

export const RENDER_SCALE = 3.0; // сторінка на екрані адмінки; справи ріжемо з renderPageCanvas

// Стискаємо в JPEG лише раз, наприкінці: кожне проміжне стиснення розмиває літери.
const CASE_JPEG_QUALITY = 0.88;
// Більше Telegram однаково зменшить сам (найбільший розмір фото — 2560×2560).
const MAX_PHOTO_SIDE = 2560;
const MAX_PAGE_SIDE = 6000; // щоб величезний скан не з'їв пам'ять вкладки
const PAINT_IMAGE = 85;     // pdfjs OPS.paintImageXObject

// Однотонний кроп (білий/чорний прямокутник) — ознака того, що фоновий рендер
// сторінки pdf.js повернув порожній аркуш. Так у канал пішли 60 білих справ
// (442-448, стор. 21–28). На скані навіть «чисте» поле має шум паперу, тож
// низьке стандартне відхилення яскравості = рендер зламався, а не порожня зона.
const BLANK_CROP_STDDEV = 3;
export function isCanvasBlank(canvas: HTMLCanvasElement): boolean {
  const w = Math.min(128, canvas.width);
  const h = Math.max(1, Math.round((canvas.height * w) / canvas.width));
  const probe = document.createElement('canvas');
  probe.width = w;
  probe.height = h;
  const ctx = probe.getContext('2d')!;
  ctx.drawImage(canvas, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  let sum = 0;
  let sumSq = 0;
  const n = px.length / 4;
  for (let i = 0; i < px.length; i += 4) {
    const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    sum += l;
    sumSq += l * l;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sumSq / n - mean * mean)) < BLANK_CROP_STDDEV;
}

// Рендерить будь-яку сторінку PDF у JPEG-dataURL. intent 'print' не чекає на кадри
// екрана, тож працює й тоді, коли вкладка браузера у фоні.
export const renderPageToDataUrl = async (doc: any, pageNum: number, intent: 'display' | 'print' = 'display'): Promise<string> => {
  const p = await doc.getPage(pageNum);
  const viewport = p.getViewport({ scale: RENDER_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d')!;
  await p.render({ canvasContext: ctx, viewport, canvas, intent }).promise;
  return canvas.toDataURL('image/jpeg', 0.92);
};

// Масштаб, за якого піксель рендеру дорівнює пікселю скану: менший губить літери,
// більший лише роздуває файл. Скан — найбільша картинка на сторінці.
const scanScale = async (page: any, intent: 'display' | 'print'): Promise<number> => {
  const { width, height } = page.getViewport({ scale: 1 });
  let scale = RENDER_SCALE;
  try {
    const ops = await page.getOperatorList({ intent });
    ops.fnArray.forEach((fn: number, i: number) => {
      const [, w, h] = ops.argsArray[i] || [];
      if (fn === PAINT_IMAGE && w > 0 && h > 0) scale = Math.max(scale, Math.sqrt((w * h) / (width * height)));
    });
  } catch {
    /* не вдалося дізнатися — лишається звичайний масштаб */
  }
  return Math.min(scale, MAX_PAGE_SIDE / Math.max(width, height));
};

export type PageSource = (page: number, fresh?: boolean) => Promise<HTMLCanvasElement>;

// Сторінки PDF для нарізання справ. Пам'ятаємо лише кілька останніх: справи йдуть за
// сторінками, а одна сторінка в повній роздільності — це понад 10 МБ пам'яті.
export const pageSource = (doc: any): PageSource => {
  const cache = new Map<number, HTMLCanvasElement>();
  return async (pageNum, fresh = false) => {
    const hit = cache.get(pageNum);
    if (hit && !fresh) return hit;
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale: await scanScale(page, 'print') });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    // 'print' не чекає на кадри екрана, тож працює й у фоновій вкладці.
    await page.render({ canvasContext: canvas.getContext('2d')!, viewport, canvas, intent: 'print' }).promise;
    cache.delete(pageNum);
    cache.set(pageNum, canvas);
    if (cache.size > 3) cache.delete(cache.keys().next().value!);
    return canvas;
  };
};

// Вирізає зону зі сторінки.
const cropBox = (page: HTMLCanvasElement, box: CropBox): HTMLCanvasElement => {
  const canvas = document.createElement('canvas');
  // Math.max(1, ...) — дуже тонкий/куций box інакше округлюється до 0px і
  // Telegram відкидає таке фото з PHOTO_INVALID_DIMENSIONS.
  canvas.width = Math.max(1, Math.round(box.w * page.width));
  canvas.height = Math.max(1, Math.round(box.h * page.height));
  const ctx = canvas.getContext('2d')!;
  // Те, що виходить за край сторінки, у JPEG інакше стало б чорним.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (box.rotation) {
    // Розкручуємо джерело так, щоб повернутий прямокутник став вісь-вирівняним
    // у вихідному канвасі. Точне обернення трансформації, яку ми
    // використовуємо при рендері в редакторі.
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((-box.rotation * Math.PI) / 180);
    ctx.translate(-(box.x + box.w / 2) * page.width, -(box.y + box.h / 2) * page.height);
    ctx.drawImage(page, 0, 0);
  } else {
    // Цілі координати: зсув на частку пікселя розмив би весь фрагмент.
    ctx.drawImage(page, -Math.round(box.x * page.width), -Math.round(box.y * page.height));
  }
  return canvas;
};

// Ліміти Telegram sendPhoto (недокументовані офіційно, але стабільно відтворювані):
// сторони не більше ніж 20:1, сума width+height не більше 10000 (її тримає
// MAX_PHOTO_SIDE) — інакше "Bad Request: PHOTO_INVALID_DIMENSIONS". Групи з багатьма дрібними/тонкими
// фрагментами після вертикального склеювання це порушують.
const MAX_PHOTO_RATIO = 20;

// Домальовує білі поля, щоб співвідношення сторін влізло в ліміт Telegram.
const padToSafeRatio = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
  let w = canvas.width;
  let h = canvas.height;
  if (h / w > MAX_PHOTO_RATIO) w = Math.ceil(h / MAX_PHOTO_RATIO);
  else if (w / h > MAX_PHOTO_RATIO) h = Math.ceil(w / MAX_PHOTO_RATIO);
  if (w === canvas.width && h === canvas.height) return canvas;
  const padded = document.createElement('canvas');
  padded.width = w;
  padded.height = h;
  const ctx = padded.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(canvas, Math.round((w - canvas.width) / 2), Math.round((h - canvas.height) / 2));
  return padded;
};

const shrinkToLimit = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
  const scale = MAX_PHOTO_SIDE / Math.max(canvas.width, canvas.height);
  if (scale >= 1) return canvas;
  const scaled = document.createElement('canvas');
  scaled.width = Math.max(1, Math.round(canvas.width * scale));
  scaled.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = scaled.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
  return scaled;
};

// Склеює фрагменти вертикально в один (нормалізує ширину).
const stackVertically = (parts: HTMLCanvasElement[]): HTMLCanvasElement => {
  if (parts.length === 1) return parts[0];
  const width = Math.max(1, ...parts.map(c => c.width));
  const heights = parts.map(c => Math.max(1, Math.round(c.height * (width / c.width))));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = heights.reduce((s, h) => s + h, 0);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  let y = 0;
  parts.forEach((c, i) => {
    ctx.drawImage(c, 0, y, width, heights[i]);
    y += heights[i];
  });
  return canvas;
};

// Фрагменти всіх зон справи, склеєні в одну картинку (base64 без префікса).
export const cropCase = async (
  items: { page: number; box: CropBox }[],
  getPage: PageSource
): Promise<string> => {
  const crops: HTMLCanvasElement[] = [];
  for (const it of items) {
    let crop = cropBox(await getPage(it.page), it.box);
    // Порожній кроп — найімовірніше, зламаний рендер сторінки. Одна спроба
    // перерендерити її наново, інакше зупиняємось: справу з білою/чорною
    // картинкою в канал не шлемо.
    if (isCanvasBlank(crop)) crop = cropBox(await getPage(it.page, true), it.box);
    if (isCanvasBlank(crop)) {
      throw new Error(
        `Фрагмент на сторінці ${it.page} вийшов порожнім (однотонним). ` +
          `Відкрийте цю сторінку й перевірте, що скан видно; якщо ні — перезавантажте вкладку адмінки. ` +
          `Якщо зона справді порожня — видаліть її.`
      );
    }
    crops.push(crop);
  }
  const photo = padToSafeRatio(shrinkToLimit(stackVertically(crops)));
  return photo.toDataURL('image/jpeg', CASE_JPEG_QUALITY).split(',')[1];
};
