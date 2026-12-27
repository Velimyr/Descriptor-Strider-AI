import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import path from "path";
// Першим із модулів API: keep-alive для axios/fetch має діяти до будь-яких вихідних запитів.
import "./_core/keepAlive.js";
import telegramRouter from "./_telegram/index.js";
import publicRouter from "./_public/index.js";
import verifRouter from "./_verif/index.js";
import siteRouter from "./_site/index.js";

dotenv.config({
  path: [
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(process.cwd(), ".env"),
  ],
});

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;

// googleapis дуже важкий (~0.6–1 с CPU лише на імпорт) — вантажимо його ліниво, тільки
// коли викликано OAuth/Sheets-ендпоінт. Інакше він парсився б на КОЖЕН холодний старт
// функції (апдейти бота, віджет, крони), хоча там не потрібен.
let googlePromise: Promise<typeof import("googleapis")["google"]> | null = null;
const loadGoogle = () => (googlePromise ??= import("googleapis").then(m => m.google));

const app = express();

// ETag вимкнено: Express рахував SHA1 по КОЖНОМУ тілу відповіді (звіт «Доброчесності»
// — 8.5 МБ, проксі картинок, JSON адмінки) лише заради рідких 304. Картинки кешує
// CDN за Cache-Control, тож на поведінку це не впливає.
app.set("etag", false);

// ---- Діагностика CPU (Vercel Fluid рахує Active CPU) ----
// Холодний старт: скільки CPU процес спалив до першого запиту (завантаження модулів).
// Запит: дельта process.cpuUsage() за час обробки. Лічильник процесний, тож при
// паралельних запитах в одному інстансі цифри частково перекриваються — але для
// пошуку «важких» маршрутів цього досить. Логуємо лише ≥ CPU_LOG_MS, щоб не шуміти.
// Query-рядок НЕ пишемо (там бувають секрети) — лише шлях з узагальненими id.
const CPU_LOG_MS = Number(process.env.CPU_LOG_MS || 40);
let coldStartLogged = false;
app.use((req, res, next) => {
  if (!coldStartLogged) {
    coldStartLogged = true;
    const boot = process.cpuUsage();
    console.log(`[cpu] cold-start boot=${Math.round((boot.user + boot.system) / 1000)}ms first=${req.method} ${req.path}`);
  }
  const startCpu = process.cpuUsage();
  const startAt = Date.now();
  res.on("finish", () => {
    const d = process.cpuUsage(startCpu);
    const ms = Math.round((d.user + d.system) / 1000);
    if (ms < CPU_LOG_MS) return;
    const route = req.path.replace(/\/[0-9a-f-]{8,}|\/\d+/gi, "/:id");
    console.log(`[cpu] ${ms}ms ${req.method} ${route} status=${res.statusCode} wall=${Date.now() - startAt}ms`);
  });
  next();
});

// maxAge: браузер кешує CORS-preflight (OPTIONS) до 2 год (стеля Chrome) замість
// дефолтних 5 с. Віджет на партнерських сайтах шле X-Partner-Key/Authorization,
// тож без цього майже кожен його запит = 2 виклики функції (OPTIONS + сам запит).
app.use(cors({ maxAge: 7200 }));
app.use(express.json({ limit: '50mb' }));

// Telegram-бот: усі маршрути під /api/telegram. Існуючий функціонал не змінюється.
app.use('/api/telegram', telegramRouter);

// Public widget API для партнерських сайтів. Усі ендпоінти під /api/public/v1.
// Авторизація через X-Partner-Key + (для більшості) Authorization: Bearer <session>.
app.use('/api/public/v1', publicRouter);

// Сайт: вхід через бота, ШІ-перевірка, бали, рейтинг.
app.use('/api/site', siteRouter);

// @deprecated Стара веб-перевірка (входу в неї більше немає, див. api/_verif/index.ts).
// Першосторонній API сайту перевірки справ. Сесія через Bearer-токен (без партнер-ключа).
app.use('/api/verif', verifRouter);

// Колишній проксі PDF (обхід CORS для «Розпізнавання» за посиланням) вимкнено:
// він без авторизації завантажував БУДЬ-ЯКИЙ URL — чужий трафік і SSRF за наш рахунок.
// Маршрут лишено, щоб старі вкладки отримали зрозумілу відповідь, а не index.html.
app.get("/api/proxy-pdf", (_req, res) => {
  res.status(410).send("PDF proxy disabled");
});

// Google Auth URL
app.get("/api/auth/google/url", async (req, res) => {
  const redirectUri = req.query.redirectUri as string;
  if (!redirectUri) return res.status(400).send("redirectUri is required");
  
  const google = await loadGoogle();
  const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, redirectUri);
  const url = client.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive.file"],
    prompt: "consent",
    state: redirectUri
  });
  res.json({ url });
});

// Google Auth Callback
app.get("/api/auth/google/callback", async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.status(400).send("Code is required");
  
  const redirectUri = state as string;
  if (!redirectUri) return res.status(400).send("State (redirectUri) is missing");

  try {
    const google = await loadGoogle();
    const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, redirectUri);
    const { tokens } = await client.getToken({
      code: code as string,
      redirect_uri: redirectUri
    });
    
    res.send(`
      <html>
        <body>
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GOOGLE_AUTH_SUCCESS', tokens: ${JSON.stringify(tokens)} }, '*');
              window.close();
            } else {
              window.location.href = '/';
            }
          </script>
          <p>Authentication successful. This window should close automatically.</p>
        </body>
      </html>
    `);
  } catch (error) {
    console.error("Error exchanging code for tokens:", error);
    res.status(500).send("Authentication failed: " + (error as any).message);
  }
});

// Append to Google Sheets with optional header formatting
app.post("/api/sheets/append", async (req, res) => {
  const { tokens, spreadsheetId, values, sheetName, isHeader, headers } = req.body;
  if (!tokens || !spreadsheetId || !values) return res.status(400).send("Missing parameters");

  const targetSheet = sheetName || "Sheet1";

  try {
    const google = await loadGoogle();
    const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
    client.setCredentials(tokens);
    const sheets = google.sheets({ version: "v4", auth: client });

    // fields — лише потрібні властивості аркушів, а не вся метадата таблиці.
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
    const sheet = spreadsheet.data.sheets?.find(s => s.properties?.title === targetSheet) || spreadsheet.data.sheets?.[0];
    const sheetId = sheet?.properties?.sheetId || 0;

    if (isHeader) {
      try {
        await sheets.spreadsheets.values.clear({
          spreadsheetId,
          range: `${targetSheet}`,
        });
      } catch (e) {
        console.log("Error during clear", e);
      }
    }

    const rows = Array.isArray(values[0]) ? values : [values];
    const processedRows = rows.map(row => 
      row.map(cell => {
        if (typeof cell === 'string' && cell.startsWith('data:image/')) {
          return "[Зображення]";
        }
        return cell;
      })
    );

    let valuesToAppend = processedRows;

    if (!isHeader && Array.isArray(headers) && headers.length > 0) {
      const isBlank = (rows: any[][]) =>
        rows.length === 0 || rows.every(row => row.every(cell => `${cell ?? ""}`.trim() === ""));
      // Спершу читаємо лише рядок 1: після запису заголовків він непорожній, і весь
      // аркуш тягнути не треба. Раніше КОЖНА сторінка читала аркуш цілком — CPU і трафік
      // росли з кожним доданим рядком. Повне читання лишилось тільки коли рядок 1 порожній.
      const firstRow = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${String(targetSheet).replace(/'/g, "''")}'!1:1`,
      });
      let isSheetEmpty = false;
      if (isBlank(firstRow.data.values || [])) {
        const existingResponse = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${targetSheet}`,
        });
        isSheetEmpty = isBlank(existingResponse.data.values || []);
      }

      if (isSheetEmpty) {
        valuesToAppend = [headers, ...processedRows];
      }
    }

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${targetSheet}!A1`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: valuesToAppend
      }
    });

    if (isHeader || valuesToAppend[0] === headers) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              repeatCell: {
                range: {
                  sheetId: sheetId,
                  startRowIndex: 0,
                  endRowIndex: 1,
                },
                cell: {
                  userEnteredFormat: {
                    backgroundColor: { red: 0.9, green: 0.9, blue: 0.9 },
                    textFormat: { bold: true, fontSize: 11 },
                    horizontalAlignment: "CENTER"
                  }
                },
                fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)"
              }
            }
          ]
        }
      });
    }

    res.json({ success: true });
  } catch (error) {
    console.error("Error appending to sheet:", error);
    res.status(500).json({ error: (error as any).message });
  }
});

app.post("/api/sheets/delete-rows", async (req, res) => {
  const { tokens, spreadsheetId, sheetName, pdfUrl, pageNumber, urlColumnIndex, pageColumnIndex } = req.body;
  const targetSheet = sheetName || "Sheet1";
  try {
    const google = await loadGoogle();
    const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
    client.setCredentials(tokens);
    const sheets = google.sheets({ version: "v4", auth: client });

    // fields — лише потрібні властивості аркушів, а не вся метадата таблиці.
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
    const sheet = spreadsheet.data.sheets?.find(s => s.properties?.title === targetSheet) || spreadsheet.data.sheets?.[0];
    const sheetId = sheet?.properties?.sheetId || 0;

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${targetSheet}`,
    });

    const rows = response.data.values || [];
    if (rows.length === 0) return res.json({ success: true, deletedCount: 0 });

    // Resolve URL/Page column indexes. If client passed them, use directly.
    // Otherwise infer from header row by matching well-known labels.
    const headerRow = rows[0] || [];
    let urlIdx: number = Number.isInteger(urlColumnIndex) ? urlColumnIndex : -1;
    let pageIdx: number = Number.isInteger(pageColumnIndex) ? pageColumnIndex : -1;
    if (urlIdx < 0) {
      urlIdx = headerRow.findIndex(c => typeof c === "string" && c.trim() === "Посилання на файл");
    }
    if (pageIdx < 0) {
      pageIdx = headerRow.findIndex(c => typeof c === "string" && c.trim() === "Сторінка");
    }

    if (urlIdx < 0 || pageIdx < 0) {
      return res.status(400).json({
        error: "Не вдалося визначити колонки 'Посилання на файл' / 'Сторінка'. Передайте urlColumnIndex та pageColumnIndex.",
      });
    }

    const pageStr = String(pageNumber);
    const rowsToDelete: number[] = [];
    rows.forEach((row, index) => {
      if (index === 0) return; // skip header row
      const cellUrl = row[urlIdx];
      const cellPage = row[pageIdx];
      if (cellUrl === pdfUrl && cellPage === pageStr) {
        rowsToDelete.push(index);
      }
    });

    if (rowsToDelete.length === 0) return res.json({ success: true, deletedCount: 0 });

    const requests = rowsToDelete.reverse().map(rowIndex => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: rowIndex,
          endIndex: rowIndex + 1,
        }
      }
    }));

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests }
    });

    res.json({ success: true, deletedCount: rowsToDelete.length });
  } catch (error) {
    console.error("Error deleting rows:", error);
    res.status(500).json({ error: (error as any).message });
  }
});

function indexToColumn(index: number): string {
  let column = "";
  while (index >= 0) {
    column = String.fromCharCode((index % 26) + 65) + column;
    index = Math.floor(index / 26) - 1;
  }
  return column;
}

app.post("/api/sheets/update-tags", async (req, res) => {
  const { tokens, spreadsheetId, sheetName, pdfUrl, pageNumber, title, tags, titleColumnIndex, tagsColumnIndex } = req.body;
  const targetSheet = sheetName || "Sheet1";
  
  try {
    const google = await loadGoogle();
    const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
    client.setCredentials(tokens);
    const sheets = google.sheets({ version: "v4", auth: client });

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${targetSheet}`,
    });

    const rows = response.data.values || [];
    if (rows.length === 0) return res.status(404).json({ error: "Sheet is empty" });

    // Find the row
    let rowIndex = -1;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      // Check if this row matches our record
      // We look for pdfUrl and pageNumber in their expected columns if possible, 
      // but the user might have moved columns. However, we usually append them at the end.
      // For robustness, we check if the row contains the values.
      const matchesUrl = row.some(cell => cell === pdfUrl);
      const matchesPage = row.some(cell => cell === pageNumber.toString());
      const matchesTitle = titleColumnIndex >= 0 ? row[titleColumnIndex] === title : row.some(cell => cell === title);

      if (matchesUrl && matchesPage && matchesTitle) {
        rowIndex = i;
        break;
      }
    }

    if (rowIndex === -1) {
      return res.status(404).json({ error: "Record not found in sheet" });
    }

    // Update the tags column
    const colLetter = indexToColumn(tagsColumnIndex);
    const range = `${targetSheet}!${colLetter}${rowIndex + 1}`;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[tags.join(", ")]]
      }
    });

    res.json({ success: true });
  } catch (error) {
    console.error("Error updating tags:", error);
    res.status(500).json({ error: (error as any).message });
  }
});

export default app;
