// Картинка справи з PDF: рендер сторінки, вирізання зон і склеювання в одне фото,
// яке прийме Telegram. Спільне для ручної нарізки й заливки кількох описів.

export interface CropBox { x: number; y: number; w: number; h: number; rotation?: number }

export const RENDER_SCALE = 3.0; // високий dpi для якості кропів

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

// Кропає bbox і повертає JPEG-dataURL (з префіксом) + чи кроп однотонний.
export const cropBoxToDataUrl = async (
  sourceDataUrl: string,
  box: CropBox
): Promise<{ dataUrl: string; blank: boolean }> => {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      // Math.max(1, ...) — дуже тонкий/куций box інакше округлюється до 0px і
      // Telegram відкидає таке фото з PHOTO_INVALID_DIMENSIONS.
      canvas.width = Math.max(1, Math.round(box.w * img.width));
      canvas.height = Math.max(1, Math.round(box.h * img.height));
      const ctx = canvas.getContext('2d')!;
      if (box.rotation) {
        // Розкручуємо джерело так, щоб повернутий прямокутник став вісь-вирівняним
        // у вихідному канвасі. Точне обернення трансформації, яку ми
        // використовуємо при рендері в редакторі.
        const cx = (box.x + box.w / 2) * img.width;
        const cy = (box.y + box.h / 2) * img.height;
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate((-box.rotation * Math.PI) / 180);
        ctx.translate(-cx, -cy);
        ctx.drawImage(img, 0, 0);
      } else {
        ctx.drawImage(
          img,
          box.x * img.width,
          box.y * img.height,
          box.w * img.width,
          box.h * img.height,
          0,
          0,
          canvas.width,
          canvas.height
        );
      }
      resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.85), blank: isCanvasBlank(canvas) });
    };
    img.src = sourceDataUrl;
  });
};

// Ліміти Telegram sendPhoto (недокументовані офіційно, але стабільно відтворювані):
// сторони не більше ніж 20:1, сума width+height не більше 10000 — інакше
// "Bad Request: PHOTO_INVALID_DIMENSIONS". Групи з багатьма дрібними/тонкими
// фрагментами після вертикального склеювання це порушують.
const MAX_PHOTO_RATIO = 20;
const MAX_PHOTO_SUM = 10000;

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

// Якщо навіть після паддінгу сума сторін завелика — пропорційно зменшуємо.
const clampToSumLimit = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
  const sum = canvas.width + canvas.height;
  if (sum <= MAX_PHOTO_SUM) return canvas;
  const scale = MAX_PHOTO_SUM / sum;
  const scaled = document.createElement('canvas');
  scaled.width = Math.max(1, Math.round(canvas.width * scale));
  scaled.height = Math.max(1, Math.round(canvas.height * scale));
  scaled.getContext('2d')!.drawImage(canvas, 0, 0, scaled.width, scaled.height);
  return scaled;
};

// Склеює кілька JPEG-зображень вертикально в одне (нормалізує ширину) і
// гарантує безпечні для sendPhoto пропорції/розміри.
export const stackImagesVertically = async (dataUrls: string[]): Promise<string> => {
  const imgs = await Promise.all(
    dataUrls.map(
      src =>
        new Promise<HTMLImageElement>(res => {
          const im = new Image();
          im.onload = () => res(im);
          im.src = src;
        })
    )
  );
  const targetWidth = Math.max(1, ...imgs.map(im => im.width));
  const totalHeight = imgs.reduce(
    (s, im) => s + Math.max(1, Math.round(im.height * (targetWidth / im.width))),
    0
  );
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = totalHeight;
  const ctx = canvas.getContext('2d')!;
  let y = 0;
  for (const im of imgs) {
    const h = Math.max(1, Math.round(im.height * (targetWidth / im.width)));
    ctx.drawImage(im, 0, y, targetWidth, h);
    y += h;
  }
  const safe = clampToSumLimit(padToSafeRatio(canvas));
  return safe.toDataURL('image/jpeg', 0.88).split(',')[1];
};

// Фрагменти всіх зон справи, склеєні в одну картинку (base64 без префікса).
export const cropCase = async (
  items: { page: number; box: CropBox }[],
  getPageImage: (p: number, fresh?: boolean) => Promise<string>
): Promise<string> => {
  const crops: string[] = [];
  for (const it of items) {
    let crop = await cropBoxToDataUrl(await getPageImage(it.page), it.box);
    // Порожній кроп — найімовірніше, зламаний рендер сторінки. Одна спроба
    // перерендерити її наново, інакше зупиняємось: справу з білою/чорною
    // картинкою в канал не шлемо.
    if (crop.blank) crop = await cropBoxToDataUrl(await getPageImage(it.page, true), it.box);
    if (crop.blank) {
      throw new Error(
        `Фрагмент на сторінці ${it.page} вийшов порожнім (однотонним). ` +
          `Відкрийте цю сторінку й перевірте, що скан видно; якщо ні — перезавантажте вкладку адмінки. ` +
          `Якщо зона справді порожня — видаліть її.`
      );
    }
    crops.push(crop.dataUrl);
  }
  return stackImagesVertically(crops);
};
