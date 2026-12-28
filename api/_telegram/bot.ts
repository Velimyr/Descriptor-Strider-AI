import type { TableColumn, ColumnRole } from '../../src/types.js';
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import {
  appendSubmission,
  BotSession,
  BotUser,
  BotCase,
  deleteSession,
  claimConfirmEvent,
  claimSessionForSubmit,
  releaseSessionSubmit,
  getCase,
  getMeta,
  setMeta,
  getSession,
  getUser,
  incDailyCount,
  incGlobalDailyDone,
  incMonthlyPoints,
  patchUser,
  recordSkippedCase,
  setSession,
  upsertUser,
  getDailyCount,
  getResultsTotals,
  getFundEtaStats,
  getDescriptionProgressViaRpc,
  getMonthlyLeaderboard,
  getMonthlyMonths,
  // Collab helpers
  lockCase,
  unlockCase,
  recordCaseEvent,
  hasUserTouchedCase,
  setCaseCreated,
  setCaseEdited,
  updateCaseCommentOnly,
  confirmCase,
  captureTgUsername,
  getUserGeminiKeys,
  setUserGeminiKeys,
  getUserGeminiModel,
  resolveGeminiModelId,
  getUserHardPref,
  getUserWithSession,
  withRequestCache,
  CaseFilter,
  GeminiModelChoice,
} from './storage.js';
import {
  answerCallbackQuery,
  editMessageText,
  sendMessage,
  sendPhotoByFileId,
  deleteMessage,
  downloadTelegramFileBase64,
} from './tg-api.js';
import {
  validateGeminiKey,
  recognizeWithRotation,
  AllKeysExhaustedError,
  NoValidKeyError,
} from './ocr.js';
import { secretBoxReady } from './secretBox.js';
import {
  recordPendingPoints,
  settleCaseAtClose,
  getRecentForfeited,
  isCommentField,
  onlyCommentFieldChanged,
} from '../_core/pendingPoints.js';
import {
  computeFundEtaFromStats,
  computePointsForToday,
  getTodayProcessedCases,
  kyivDateString,
  kyivMonthString,
  nowIsoUtc,
  progressByDescription,
  recomputeCaseSubmissionCount,
  selectNextCaseForUser,
  hasCandidateForUser,
} from './scheduler.js';
import {
  applyMarathonBonus,
  getActiveMarathon,
  marathonActionWord,
  type MarathonAction,
} from './marathon.js';
import {
  evaluateBadges,
  countEarnedInCatalog,
  sendBadgesList,
  sendBadgeCardById,
} from './badges.js';
import {
  collectPuzzleWordsOnCreate,
  onCollabCaseConfirmed,
  sendPuzzleTask,
  sendPuzzleRules,
  sendPuzzleResults,
} from './puzzle.js';
import {
  listKeywordBlocksWithStatus,
  createKeywordBlock,
  removeKeywordBlock,
  parseVariantsInput,
  MAX_VARIANTS,
  KeywordBlockWithStatus,
  KeywordValidationError,
} from './keywords.js';

import {
  aiRulesText,
  dispatchAiCase,
  handleAiCallback,
  handleAiText,
  oldPending,
  pendingLine,
  placeKeyboard,
  savePlace,
  setMarkup,
  skipAiCase,
} from './aiCheck.js';
import { handleVillainCallback, sendVillain } from './villain.js';
import { getMarks } from '../_core/villains.js';
import { getAiMy } from '../_core/aiDescriptions.js';
import { getProgress } from '../_core/progress.js';
import { siteUrl } from './botHost.js';

const T = telegramBotConfig.texts;
// Стара гейміфікація (бейджі, марафони, пазл, вікторина, стендап, фільтр і складні
// справи). false — розділів немає; код під цим прапорцем @deprecated.
const LEGACY = telegramBotConfig.legacyGamification;

// Кнопки прибраних розділів, які ще висять у старих повідомленнях.
const RETIRED_CALLBACK =
  /^(fun:|su:|badges$|badge:|puzzle(:|$)|help:badges$|settings:(casefilter$|cf:|hard$|sh:))/;

// --------- helpers ---------

export function fmt(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => String(values[k] ?? `{${k}}`));
}

// Питання змінюються максимум кілька разів за весь час життя проєкту,
// але читаються в кожному dispatch / submit / preview — до сотень разів на день.
// Кеш у пам'яті Vercel-інстансу на 5 хв скорочує читання bot_meta до 1/5хв
// (warm-window). Cold-start скине кеш — ОК, перше читання все одно піде в БД.
let questionsCache: { value: TableColumn[]; expiresAt: number } | null = null;
const QUESTIONS_TTL_MS = 5 * 60 * 1000;

// Викликати з ендпоінту /admin/save-questions після setMeta — щоб одразу побачити
// нові питання, а не чекати до 5 хв на природний TTL. Кеш живе в межах одного
// інстансу, тож інші теплі інстанси оновляться лише через TTL — для рідких
// правок питань це прийнятно.
export function invalidateQuestionsCache(): void {
  questionsCache = null;
}

async function getQuestions(): Promise<TableColumn[]> {
  if (questionsCache && questionsCache.expiresAt > Date.now()) {
    return questionsCache.value;
  }
  const raw = await getMeta('questions');
  if (!raw) {
    questionsCache = { value: [], expiresAt: Date.now() + QUESTIONS_TTL_MS };
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const value = Array.isArray(parsed) ? parsed : [];
    questionsCache = { value, expiresAt: Date.now() + QUESTIONS_TTL_MS };
    return value;
  } catch {
    questionsCache = { value: [], expiresAt: Date.now() + QUESTIONS_TTL_MS };
    return [];
  }
}

function questionPromptText(q: TableColumn, index: number, total: number): string {
  const header = fmt(T.questionPrefix, { n: index + 1, total });
  const hint = roleHint(q.role);
  return `<b>${header}</b>\n${escapeHtml(q.label)}${hint ? `\n<i>${hint}</i>` : ''}`;
}

function roleHint(role?: ColumnRole): string {
  switch (role) {
    case 'date_start':
    case 'date_end':
      return 'Вводьте дату так, як вона вказана в описі';
    case 'page_count':
      return 'Введіть число';
    case 'year_range':
      return 'Вводьте діапазон дат так, як вони вказані в описі';
    default:
      return '';
  }
}

function validateAnswer(role: ColumnRole | undefined, text: string): string | null {
  const t = text.trim();
  if (!t) return 'Порожньо';
  if (role === 'page_count') {
    if (!/^\d+$/.test(t)) return T.invalidNumber;
  }
  if (role === 'date_start' || role === 'date_end') {
    if (!/^(\d{1,2}\.\d{1,2}\.\d{4}|\d{4})$/.test(t)) return T.invalidDate;
  }
  if (role === 'case_no' || role === 'order_no') {
    // Дозволяємо лише цифри, літери (латиниця + кирилиця, регістр будь-який) і пробіли.
    if (!/^[\p{L}\p{N} ]+$/u.test(t)) return T.invalidCaseNumber;
  }
  return null;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch] || ch));
}

// Inline-меню всередині розділу «Допомога».
function helpMenuKeyboard(): any {
  return {
    inline_keyboard: [
      [{ text: 'ℹ Про що цей бот', callback_data: 'help:about' }],
      [{ text: '📑 З чого складається опис', callback_data: 'help:descstruct' }],
      [{ text: '📝 Як перевіряти справу', callback_data: 'help:howto' }],
      [{ text: '📜 Правила і бали', callback_data: 'help:points' }],
      ...(LEGACY ? [[{ text: '🏅 Досягнення', callback_data: 'help:badges' }]] : []),
      [{ text: '🔔 Розклад і сповіщення', callback_data: 'help:schedule' }],
      [{ text: '💡 Поширені питання', callback_data: 'help:faq' }],
    ],
  };
}

// @deprecated Динамічний список усіх досягнень з умовами — будується з каталогу config.badges,
// щоб не розходитися з реальними критеріями. Групуємо за типом критерію.
function badgeCriteriaText(c: { type: string; threshold: number }): string {
  switch (c.type) {
    case 'cases_total': return `опрацювати ${c.threshold} справ загалом`;
    case 'day_count': return `опрацювати ${c.threshold} справ за один день`;
    case 'total_points': return `накопичити ${c.threshold} балів`;
    case 'verifications_total': return `перевірити ${c.threshold} справ`;
    case 'corrected_words_total': return `виправити ${c.threshold} слів під час перевірки`;
    default: return '';
  }
}

function buildBadgesHelpText(): string {
  const groups: Array<{ type: string; header: string }> = [
    { type: 'cases_total', header: '📚 За кількістю опрацьованих справ' },
    { type: 'day_count', header: '⚡ За активністю за один день' },
    { type: 'total_points', header: '🏆 За накопиченими балами' },
    { type: 'verifications_total', header: '🔍 За перевіреними справами' },
    { type: 'corrected_words_total', header: '✏️ За виправленими словами' },
  ];
  const parts: string[] = [T.helpBadgesIntro];
  for (const g of groups) {
    const items = telegramBotConfig.badges.filter(b => b.criteria.type === g.type);
    if (items.length === 0) continue;
    const lines = items.map(
      b => `🏅 <b>${escapeHtml(b.title)}</b> — ${badgeCriteriaText(b.criteria as any)}`
    );
    parts.push(`<b>${g.header}</b>\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

function settingsMenuKeyboard(): any {
  // Імʼя перенесено всередину Профілю — лишаємо лише одну точку входу.
  return {
    inline_keyboard: [
      [{ text: T.settingsProfileButton, callback_data: 'settings:profile' }],
      [{ text: T.profileKeysButton, callback_data: 'settings:keys' }],
      [{ text: T.aiModelButton, callback_data: 'settings:aimodel' }],
      ...(LEGACY
        ? [
            [{ text: T.caseFilterButton, callback_data: 'settings:casefilter' }],
            [{ text: T.hardButton, callback_data: 'settings:hard' }],
          ]
        : []),
      [{ text: T.keywordsButton, callback_data: 'settings:keywords' }],
      ...(siteUrl() ? [[{ text: T.placeButton, callback_data: 'settings:place' }]] : []),
      [{ text: T.cardsButton, callback_data: 'settings:cards' }],
    ],
  };
}

// @deprecated Підменю «Чи надсилати складні справи». Поточний варіант позначаємо ✅.
function hardCasesKeyboard(current: boolean): any {
  const opt = (value: boolean, label: string) => [
    { text: (current === value ? '✅ ' : '') + label, callback_data: `settings:sh:${value ? 'yes' : 'no'}` },
  ];
  return {
    inline_keyboard: [
      opt(true, T.hardYes),
      opt(false, T.hardNo),
      [{ text: T.profileBackButton, callback_data: 'settings:back' }],
    ],
  };
}

// Назва поточної моделі — для підменю/підтвердження.
function aiModelLabel(m: GeminiModelChoice): string {
  return m === 'flash' ? T.aiModelFlash : T.aiModelFlashLite;
}

// Підменю вибору моделі AI. Поточний варіант позначаємо ✅.
function aiModelKeyboard(current: GeminiModelChoice): any {
  const opt = (value: GeminiModelChoice, label: string) => [
    { text: (current === value ? '✅ ' : '') + label, callback_data: `settings:am:${value}` },
  ];
  return {
    inline_keyboard: [
      opt('flash-lite', T.aiModelFlashLite),
      opt('flash', T.aiModelFlash),
      [{ text: T.profileBackButton, callback_data: 'settings:back' }],
    ],
  };
}

// @deprecated Назва поточного фільтра справ — для показу в підменю/підтвердженні.
function caseFilterLabel(f: CaseFilter): string {
  return f === 'recognition'
    ? T.caseFilterRecognition
    : f === 'verification'
      ? T.caseFilterVerification
      : T.caseFilterAll;
}

// @deprecated Підменю вибору фільтра справ. Поточний варіант позначаємо ✅.
function caseFilterKeyboard(current: CaseFilter): any {
  const opt = (value: CaseFilter, label: string) => [
    { text: (current === value ? '✅ ' : '') + label, callback_data: `settings:cf:${value}` },
  ];
  return {
    inline_keyboard: [
      opt('all', T.caseFilterAll),
      opt('recognition', T.caseFilterRecognition),
      opt('verification', T.caseFilterVerification),
      [{ text: T.profileBackButton, callback_data: 'settings:back' }],
    ],
  };
}

function settingsRenameCancelKeyboard(): any {
  return {
    inline_keyboard: [
      [{ text: T.cancelButton, callback_data: 'settings:rename_cancel' }],
    ],
  };
}

function profileMenuKeyboard(): any {
  return {
    inline_keyboard: [
      [{ text: T.profileEditNameButton, callback_data: 'profile:edit_name' }],
      [{ text: T.profileEditCityButton, callback_data: 'profile:edit_city' }],
      [{ text: T.profileEditPhotoButton, callback_data: 'profile:edit_photo' }],
      [{ text: T.profileEditFacebookButton, callback_data: 'profile:edit_facebook' }],
      [{ text: T.profileEditContactButton, callback_data: 'profile:edit_contact' }],
      [{ text: T.profileBackButton, callback_data: 'settings:back' }],
    ],
  };
}

// Екран керування Gemini-ключами: список наявних (за last4) + додати/видалити.
function geminiKeysKeyboard(keys: string[]): any {
  const rows: any[] = [];
  keys.forEach((_, i) => {
    rows.push([{ text: fmt(T.profileKeysDeleteButton, { n: i + 1 }), callback_data: `profile:delkey:${i}` }]);
  });
  rows.push([{ text: T.profileKeysAddButton, callback_data: 'profile:addkey' }]);
  rows.push([{ text: T.profileBackButton, callback_data: 'settings:back' }]);
  return { inline_keyboard: rows };
}

async function sendGeminiKeysScreen(chatId: number | string, tgId: string) {
  const keys = await getUserGeminiKeys(tgId);
  const list = keys.length
    ? keys.map((k, i) => fmt(T.profileKeysItem, { n: i + 1, hint: k.slice(-4) })).join('\n')
    : T.profileKeysEmpty;
  await sendMessage(chatId, `${T.profileKeysTitle}\n\n${list}`, {
    reply_markup: geminiKeysKeyboard(keys),
  });
}

// Екран "Ключові слова": список блоків (варіанти + 🟢/⚪ активний) + додати/видалити.
function keywordsKeyboard(blocks: KeywordBlockWithStatus[]): any {
  const rows: any[] = [];
  blocks.forEach((b, i) => {
    rows.push([{ text: fmt(T.keywordsDeleteButton, { n: i + 1 }), callback_data: `keywords:del:${b.id}` }]);
  });
  rows.push([{ text: T.keywordsAddButton, callback_data: 'keywords:add' }]);
  rows.push([{ text: T.profileBackButton, callback_data: 'settings:back' }]);
  return { inline_keyboard: rows };
}

async function sendKeywordsScreen(chatId: number | string, tgId: string): Promise<void> {
  const blocks = await listKeywordBlocksWithStatus(tgId);
  const list = blocks.length
    ? blocks
        .map((b, i) =>
          fmt(T.keywordsBlockLine, {
            n: i + 1,
            variants: b.variants.join(', '),
            status: b.active ? T.keywordsActiveMark : T.keywordsInactiveMark,
          })
        )
        .join('\n')
    : T.keywordsEmpty;
  await sendMessage(chatId, `${T.keywordsTitle}\n\n${list}`, {
    reply_markup: keywordsKeyboard(blocks),
  });
}

// Обробка введених варіантів слова: парсинг → валідація → створення блоку →
// ретроскан (усередині createKeywordBlock) → результат користувачу.
async function processKeywordBlockInput(chatId: number | string, tgId: string, rawText: string): Promise<void> {
  const variants = parseVariantsInput(rawText);
  await patchUser(tgId, { pendingAction: '' });

  try {
    const { active, matchedCount, deliveredCount } = await createKeywordBlock(tgId, variants);
    await sendMessage(
      chatId,
      active
        ? fmt(T.keywordsAddedActive, { matched: matchedCount, delivered: deliveredCount })
        : T.keywordsAddedInactive
    );
  } catch (e) {
    if (!(e instanceof KeywordValidationError)) throw e;
    if (e.code === 'empty') {
      await sendMessage(chatId, T.keywordsErrorEmpty);
    } else if (e.code === 'too_many') {
      await sendMessage(chatId, fmt(T.keywordsErrorTooMany, { max: MAX_VARIANTS }));
    } else {
      await sendMessage(chatId, fmt(T.keywordsErrorTooDifferent, {
        a: e.details.a || '',
        b: e.details.b || '',
        dist: e.details.dist || 0,
      }));
    }
  }
  await sendKeywordsScreen(chatId, tgId);
}

// Обробка введеного ключа: валідація → збереження → видалення повідомлення з ключем.
async function processGeminiKeyInput(
  chatId: number | string,
  tgId: string,
  rawKey: string,
  userMessageId: number
) {
  // Прибираємо повідомлення з ключем одразу — щоб не висіло у переписці.
  await deleteMessage(chatId, userMessageId);
  await patchUser(tgId, { pendingAction: '' });

  const key = rawKey.trim();
  const checking = await sendMessage(chatId, T.profileKeysChecking);
  const ok = await validateGeminiKey(key);
  const checkingId = checking?.message_id;
  if (checkingId) await deleteMessage(chatId, checkingId);

  if (!ok) {
    await sendMessage(chatId, T.profileKeysInvalid);
    await sendGeminiKeysScreen(chatId, tgId);
    return;
  }
  const existing = await getUserGeminiKeys(tgId);
  if (!existing.includes(key)) existing.push(key);
  await setUserGeminiKeys(tgId, existing);
  await sendMessage(chatId, fmt(T.profileKeysSaved, { count: existing.length }));
  await sendGeminiKeysScreen(chatId, tgId);
}

// Клавіатура під edit-промптом: «Скасувати» + «Видалити» (якщо значення є).
function profileEditCancelKeyboard(field?: 'name' | 'city' | 'facebook' | 'photo' | 'contact', hasValue = false): any {
  const rows: any[] = [];
  if (field && hasValue) {
    rows.push([{ text: T.profileDeleteButton, callback_data: `profile:clear_${field}` }]);
  }
  rows.push([{ text: T.profileEditCancelButton, callback_data: 'profile:cancel' }]);
  return { inline_keyboard: rows };
}

// Reply-keyboard з кнопкою «Поділитися контактом» (request_contact).
function profileContactReplyKeyboard(): any {
  return {
    keyboard: [
      [{ text: T.profileContactButton, request_contact: true }],
      [{ text: T.cancelButton }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function helpBackKeyboard(): any {
  return {
    inline_keyboard: [[{ text: T.helpBackButton, callback_data: 'help:menu' }]],
  };
}

function keyboardForQuestion(qIndex: number, hasPrefill = false): any {
  // Skip-кнопка в окремий ряд — її текст довгий і обрізається коли вона поряд з іншими.
  const navRow: any[] = [];
  if (qIndex > 0) navRow.push({ text: T.backButton, callback_data: 'back' });
  navRow.push({ text: T.cancelButton, callback_data: 'cancel' });
  const rows: any[] = [];
  if (hasPrefill) {
    rows.push([{ text: '✅ Залишити поточну', callback_data: `keep:${qIndex}` }]);
  }
  rows.push([{ text: T.fieldEmptyButton, callback_data: 'skip' }]);
  rows.push(navRow);
  return { inline_keyboard: rows };
}

// Reply-клавіатура головного меню (внизу екрана). Pause/Resume — динамічно.
export function mainMenuKeyboard(user: BotUser | null): any {
  const pauseRow =
    user?.status === 'paused'
      ? [{ text: T.menuResume }]
      : [{ text: T.menuPause }];
  // Кнопка «Розваги» — одна на всі стрімові ігри, ховається лише перемикачем у
  // конфігу. Показуємо її ВСІМ, навіть кому ще не вистачає балів: клік дає текст
  // із поточним балансом і порогом — це видима мотивація дотягнутися до 100.
  const funRow = LEGACY && telegramBotConfig.fun.enabled ? [[{ text: T.menuFun }]] : [];
  return {
    keyboard: [
      [{ text: T.menuNext }],
      [{ text: T.menuVillain }, ...(siteUrl() ? [{ text: T.menuSite }] : [])],
      ...funRow,
      [{ text: T.menuStats }, { text: T.menuProgress }],
      [{ text: T.menuLeaderboard }, { text: T.menuHelp }],
      [{ text: T.menuSettings }],
      pauseRow,
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function keyboardForConfirm(): any {
  return {
    inline_keyboard: [
      [
        { text: T.confirmButton, callback_data: 'confirm' },
        { text: T.editButton, callback_data: 'edit' },
      ],
      [{ text: T.cancelButton, callback_data: 'cancel' }],
    ],
  };
}

function keyboardForEdit(questions: TableColumn[]): any {
  return {
    inline_keyboard: questions.map((q, i) => [
      { text: `${i + 1}. ${q.label.slice(0, 40)}`, callback_data: `edit:${i}` },
    ]),
  };
}

// --------- Intro onboarding («З чого складається опис») ---------
// File-id картинки кешуємо в bot_meta('intro_file_id'). Якщо ще не залито —
// читаємо public/sample.png з диска, шлемо в канал, зберігаємо file_id.
async function getIntroFileId(): Promise<string | null> {
  const cached = await getMeta('intro_file_id');
  if (cached) return cached;
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    // На Vercel serverless лише файли, що лежать поряд із кодом функції, потрапляють
    // у бандл. Пробуємо кілька шляхів у такому порядку, що покриває dev і прод.
    const candidates = [
      path.join(process.cwd(), 'api', 'telegram', 'sample.png'),
      path.join(process.cwd(), 'public', 'sample.png'),
    ];
    let buf: Buffer | null = null;
    for (const p of candidates) {
      try {
        buf = await fs.readFile(p);
        if (buf) break;
      } catch {
        // спробуємо наступний
      }
    }
    if (!buf) {
      console.warn('[intro] sample.png not found in', candidates);
      return null;
    }
    const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
    if (!channelId) return null;
    const { sendPhotoByBuffer } = await import('./tg-api.js');
    const res = await sendPhotoByBuffer(channelId, buf, 'sample.png');
    const photoArr = res?.photo || [];
    const fid = photoArr.length ? photoArr[photoArr.length - 1].file_id : '';
    if (fid) await setMeta('intro_file_id', fid);
    return fid || null;
  } catch (e) {
    console.error('getIntroFileId failed', e);
    return null;
  }
}

// Шле користувачу пам'ятку з картинкою. Caption Telegram обмежений 1024 символами —
// якщо текст довший за caption-ліміт, шлемо як photo+text окремо.
async function sendIntroHelp(chatId: number | string, withAckButton: boolean): Promise<void> {
  const text = T.helpDescStruct;
  const replyMarkup = withAckButton
    ? { inline_keyboard: [[{ text: T.introAckButton, callback_data: 'intro:ack' }]] }
    : helpBackKeyboard();
  const fid = await getIntroFileId();
  if (fid && text.length <= 1024) {
    await sendPhotoByFileId(chatId, fid, text, { reply_markup: replyMarkup });
    return;
  }
  if (fid) {
    await sendPhotoByFileId(chatId, fid);
  }
  await sendMessage(chatId, text, { reply_markup: replyMarkup });
}

// Якщо користувачу ще не показували онбординг — показуємо зараз і фіксуємо час.
// Викликається на старті будь-якої дії існуючого користувача.
async function maybeShowIntro(chatId: number | string, user: BotUser): Promise<void> {
  if (user.introShownAt) return;
  if (!user.displayName) return; // ще не зареєстрований остаточно — інший шлях
  try {
    await patchUser(user.tgId, { introShownAt: nowIsoUtc() });
    user.introShownAt = nowIsoUtc();
    await sendIntroHelp(chatId, true);
  } catch (e) {
    console.error('maybeShowIntro failed', e);
  }
}

// Мінімальна форма справи, потрібна для посилання на опис/фото — той самий
// набір полів є і в BotCase (collab), і в VerifCaseRow (веб-перевірка), тож
// сповіщення "Ключові слова" (keywords.ts) можуть переюзати ці функції для обох.
export interface CasePhotoInfo {
  tgFileId: string;
  sourcePdf: string;
  page: string;
}

// Повне посилання на PDF архівного опису: база (config.verif.opysBaseUrl) + назва файлу
// + #page=N (скрол до сторінки у вбудованих PDF-переглядачах). Назва файлу — завжди
// source_pdf справи. '' якщо source_pdf порожній (тоді кнопку не показуємо).
export function buildOpysUrl(cse: CasePhotoInfo): string {
  const fileName = String(cse.sourcePdf || '').trim();
  if (!fileName) return '';
  const base = telegramBotConfig.verif.opysBaseUrl || 'https://cdiak.archives.gov.ua/files/';
  const url = /^https?:\/\//i.test(fileName) ? fileName : `${base}${encodeURIComponent(fileName)}`;
  const p = parseInt(String(cse.page || '').match(/\d+/)?.[0] || '', 10);
  return Number.isFinite(p) && p > 0 ? `${url}#page=${p}` : url;
}

// Надсилає дисклеймер + кнопки («Переглянути опис» і, у flow створення, «AI розпізнавання»)
// ПЕРЕД фото, а потім саме фото. Якщо опису немає — AI-кнопку чіпляємо до фото,
// а без жодних кнопок шлемо просто фото.
export async function sendCasePhotoWithOpys(
  chatId: number | string,
  cse: CasePhotoInfo,
  // Якщо передано — додаємо кнопку «AI розпізнавання» (лише у flow створення).
  aiCaseId?: string
): Promise<void> {
  if (!cse.tgFileId) return;
  const opysUrl = buildOpysUrl(cse);
  const aiRow = aiCaseId ? [{ text: T.aiButton, callback_data: `aiocr:${aiCaseId}` }] : null;
  if (opysUrl) {
    // Дисклеймер + кнопки (Опис + AI) ПЕРЕД фото, потім саме фото.
    const page = String(cse.page || '').match(/\d+/)?.[0] || '';
    const caption = page ? fmt(T.opysDisclaimer, { page }) : T.opysDisclaimerNoPage;
    const inline_keyboard: any[] = [[{ text: T.opysButton, url: opysUrl }]];
    if (aiRow) inline_keyboard.push(aiRow);
    await sendMessage(chatId, caption, { reply_markup: { inline_keyboard } });
    await sendPhotoByFileId(chatId, cse.tgFileId);
  } else if (aiRow) {
    // Немає опису — AI-кнопку чіпляємо до самого фото, щоб не загубити її.
    await sendPhotoByFileId(chatId, cse.tgFileId, undefined, { reply_markup: { inline_keyboard: [aiRow] } });
  } else {
    await sendPhotoByFileId(chatId, cse.tgFileId);
  }
}

// Перед показом блоку підтвердження надсилаємо ту ж картинку ще раз —
// щоб користувачу не довелось скролити вгору, щоб її побачити.
async function resendCasePhoto(chatId: number | string, caseId: string): Promise<void> {
  if (!caseId) return;
  try {
    const cse = await getCase(caseId);
    if (cse?.tgFileId) await sendCasePhotoWithOpys(chatId, cse);
  } catch (e) {
    console.error('resendCasePhoto failed', e);
  }
}

// Лише рядки полів, без заголовка "Перевірте відповіді:" — для переюзання там,
// де заголовок уже інший (напр. сповіщення "Ключові слова" в keywords.ts).
export function buildFieldsList(questions: { label: string }[], answers: string[]): string {
  return questions.map((q, i) => `<b>${escapeHtml(q.label)}</b>: ${escapeHtml(answers[i] ?? '—')}`).join('\n');
}

export function buildSummary(questions: { label: string }[], answers: string[]): string {
  return `${T.confirmHeader}\n\n${buildFieldsList(questions, answers)}`;
}

// --------- Collaborative mode helpers ---------

// Клавіатура екрану перегляду чужого варіанту: підтвердити / редагувати / пропустити.
function keyboardForCollabPreview(): any {
  return {
    inline_keyboard: [
      [
        { text: T.confirmButton, callback_data: 'collab:confirm' },
        { text: T.editButton, callback_data: 'collab:edit' },
      ],
      [{ text: T.cancelButton, callback_data: 'collab:cancel' }],
    ],
  };
}

async function getMinConfirmations(caseOverride?: number | null): Promise<number> {
  // Per-опис оверрайд (виставляється в адмінці для конкретної справи) має пріоритет
  // над глобальним bot_meta-перемикачем.
  if (typeof caseOverride === 'number' && caseOverride > 0) return caseOverride;
  const raw = await getMeta('min_confirmations');
  const n = parseInt(raw || '', 10);
  // Fallback — config (а не хардкод), щоб поріг закриття бота збігався з порогом
  // прогресу/вибору справ (усі RPC беруть cases.targetSubmissions).
  return Number.isFinite(n) && n > 0 ? n : telegramBotConfig.cases.targetSubmissions;
}
async function getCollabLockMinutes(): Promise<number> {
  const raw = await getMeta('collab_lock_minutes');
  const n = parseInt(raw || '', 10);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

// --------- main handler ---------

export async function handleUpdate(update: any): Promise<void> {
  // Один кеш рядка bot_users на весь апдейт: бан-чек, преференси вибору справи й
  // dispatch читають той самий рядок — тепер одним запитом (див. withRequestCache).
  return withRequestCache(() => handleUpdateInner(update));
}

async function handleUpdateInner(update: any): Promise<void> {
  // Діагностика: коли бот отримує будь-що з групи/супергрупи, запам'ятовуємо її ID
  // у bot_meta('recent_groups') — щоб адмін міг побачити правильний chat_id для
  // налаштування announceChatIds. Fire-and-forget.
  try {
    const chat = update?.message?.chat || update?.callback_query?.message?.chat;
    if (chat && (chat.type === 'group' || chat.type === 'supergroup')) {
      rememberGroupChat({ id: String(chat.id), title: chat.title || '', type: chat.type })
        .catch(() => {});
    }
  } catch {/* ignore */}

  if (update.callback_query) {
    return handleCallback(update.callback_query);
  }
  if (update.message) {
    return handleMessage(update.message);
  }
}

// Кеш + запис у bot_meta. Тримаємо до 10 останніх груп.
async function rememberGroupChat(g: { id: string; title: string; type: string }) {
  const raw = (await getMeta('recent_groups')) || '[]';
  let list: Array<{ id: string; title: string; type: string; lastAt: string }>;
  try { list = JSON.parse(raw); if (!Array.isArray(list)) list = []; } catch { list = []; }
  const without = list.filter(x => x.id !== g.id);
  without.unshift({ ...g, lastAt: nowIsoUtc() });
  await setMeta('recent_groups', JSON.stringify(without.slice(0, 10)));
}

// Кнопки рейтингу зі старого меню («Топ-10», «Працівники місяця»).
function isOldRatingButton(text: string): boolean {
  const t = text.trim();
  return t === T.oldMenuLeaderboard || t === T.menuHallOfFame;
}

// Нормалізуємо текст: команда чи натискання кнопки меню → канонічна команда.
function normalizeCommand(text: string): string {
  const trimmed = text.trim();
  if (trimmed === T.menuNext) return '/next';
  if (trimmed === T.menuSite) return '/site';
  if (trimmed === T.menuVillain) return '/villain';
  if (trimmed === T.menuStats) return '/stats';
  if (trimmed === T.menuProgress) return '/progress';
  if (trimmed === T.menuLeaderboard) return '/leaderboard';
  if (isOldRatingButton(trimmed)) return '/leaderboard';
  if (trimmed === T.menuHelp) return '/help';
  if (trimmed === T.menuSettings) return '/settings';
  if (trimmed === T.menuFun) return '/fun';
  // Підписи ігор лишаються командами: вони й далі доступні напряму й з підменю.
  if (trimmed === T.menuQuiz) return '/quiz';
  if (trimmed === T.menuStandup) return '/standup';
  if (trimmed === T.menuPause) return '/stop';
  if (trimmed === T.menuResume) return '/resume';
  return trimmed;
}

async function handleMessage(msg: any) {
  // Бот спілкується лише у приватних чатах. У групах/каналах ігноруємо все,
  // інакше реагуватиме на КОЖНЕ повідомлення учасників «надішліть /start».
  // Захоплення group chat_id для діагностики йде ще на рівні handleUpdate.
  if (msg.chat?.type !== 'private') return;

  const chatId = msg.chat.id;
  const tgId = String(msg.from.id);
  const rawText: string = msg.text || '';
  const text = normalizeCommand(rawText);

  // User і session одним запитом — все одно потрібні для більшості шляхів.
  const { user, session } = await getUserWithSession(tgId);

  // Вхід на сайт «Документи Губернатора»: /start gp_XXXXXX або /kod XXXXXX.
  // Обробляємо ДО бану й до «Надішліть /start»: сайт має дізнатися про бан
  // (сесію не видасть), а новий учасник — отримати підтвердження з 0 балів.
  const siteStart = rawText.match(/^\/start(?:@\S+)?\s+(gp_\S*)/i);
  const siteKod = rawText.match(/^\/kod(?:@\S+)?(?:\s+(.*))?$/is);
  if (siteStart || siteKod) {
    const { confirmSiteLogin, siteLoginName } = await import('./siteLogin.js');
    const reply = await confirmSiteLogin(siteStart ? siteStart[1] : (siteKod![1] || ''), {
      tgId,
      name: siteLoginName(msg.from),
      points: user?.totalPoints || 0,
      banned: !!user?.banned,
    });
    if (user?.banned) await sendMessage(chatId, T.bannedNotice);
    else await sendMessage(chatId, reply, user ? { reply_markup: mainMenuKeyboard(user) } : undefined);
    return;
  }

  // Бан (перевірка доброчесності): заблокований не може виконати жодну дію.
  if (user?.banned) {
    await sendMessage(chatId, T.bannedNotice);
    return;
  }

  // Лагідно фіксуємо @username — буде корисний адміну, щоб написати юзеру в особисті.
  // Передаємо поточне значення з user, щоб уникнути зайвого UPDATE коли нічого не змінилось.
  // Fire-and-forget.
  if (msg.from?.username) {
    captureTgUsername(tgId, msg.from.username, user?.tgUsername).catch(() => {});
  }

  // --- Профіль: нетекстові повідомлення (фото / контакт) у режимі редагування. ---
  if (user) {
    if (user.pendingAction === 'edit_photo' && msg.photo) {
      await processProfilePhotoInput(chatId, user, msg.photo);
      return;
    }
    if (user.pendingAction === 'edit_contact' && msg.contact) {
      await processProfileContactInput(chatId, user, msg.contact);
      return;
    }
  }

  if (text.startsWith('/start')) {
    // /start link_XXXX — дип-лінк лінкінгу web-юзера до цього TG-юзера.
    // payload приходить як другий "токен" у тексті (Telegram передає його тут же).
    const startPayload = rawText.replace(/^\/start(@\S+)?\s*/, '').trim();
    const linkCode = startPayload.startsWith('link_') ? startPayload.slice(5) : null;
    const loginCode = startPayload.startsWith('login_') ? startPayload.slice(6) : null;

    // Завжди гарантуємо існування TG-юзера до мерджу.
    let currentUser = user;
    if (!currentUser) {
      const newUser: Omit<BotUser, 'rowIndex'> = {
        tgId,
        displayName: '',
        totalPoints: 0,
        lastDispatchedCaseId: '',
        lastDispatchedAt: '',
        consecutiveMisses: 0,
        status: 'active',
        pendingAction: '',
        createdAt: nowIsoUtc(),
        introShownAt: '',
        // Новому юзеру одразу фіксуємо засів бейджів, щоб його справжні
        // досягнення сповіщалися (тиха видача — лише для існуючих до фічі).
        badgesSeededAt: nowIsoUtc(),
        source: 'tg',
        partnerId: null,
        city: '',
        region: '',
        tgUsername: '',
        phoneNumber: '',
        facebookUrl: '',
        photoFileId: '',
        photoMessageId: '',
        banned: false,
        hasGeminiKeys: false,
        caseFilter: 'all',
        geminiModel: 'flash-lite',
        sendHardCases: false,
        casesSinceHardOffer: 0,
      };
      await upsertUser(newUser);
      currentUser = { ...newUser, rowIndex: 0 } as BotUser;
    }

    if (linkCode) {
      try {
        const { consumeLinkCode } = await import('../_core/linking.js');
        const r = await consumeLinkCode(linkCode, tgId);
        if (r.ok) {
          const updated = await getUser(tgId);
          const msg = updated && r.transferredPoints
            ? `✅ Готово! До твого акаунту додано ${r.transferredPoints} балів з веб-сесії «${r.webNickname}».\n\nЗагалом тепер: ${updated.totalPoints} балів.`
            : '✅ Готово! Веб-акаунт прив\'язаний.';
          await sendMessage(chatId, msg, { reply_markup: mainMenuKeyboard(updated || currentUser) });
        } else {
          const errMap: Record<string, string> = {
            unknown_code: 'Код невідомий. Спробуйте згенерувати новий у віджеті.',
            used: 'Цей код уже використано.',
            expired: 'Код прострочений (10 хв). Згенеруйте новий у віджеті.',
            web_user_missing: 'Веб-сесію вже видалено.',
            self_link: 'Не можна привʼязати TG до самого себе.',
          };
          await sendMessage(chatId, `⚠ ${errMap[r.reason!] || 'Не вдалось прив\'язати акаунт.'}`, {
            reply_markup: mainMenuKeyboard(currentUser),
          });
        }
      } catch (e: any) {
        console.error('link consume failed', e?.message || e);
        await sendMessage(chatId, '⚠ Помилка прив\'язки. Спробуйте пізніше.', {
          reply_markup: mainMenuKeyboard(currentUser),
        });
      }
      return;
    }

    // /start login_<код> — вхід на сайт. Спершу питаємо: посилання міг надіслати хтось
    // інший, щоб увійти в чужий акаунт.
    if (loginCode) {
      const { isLoginCode, loginNumber } = await import('../_core/siteAuth.js');
      if (!isLoginCode(loginCode)) {
        await sendMessage(chatId, T.siteLoginExpired, { reply_markup: mainMenuKeyboard(currentUser) });
        return;
      }
      await sendMessage(chatId, fmt(T.siteLoginAsk, { number: loginNumber(loginCode) }), {
        reply_markup: {
          inline_keyboard: [
            [{ text: T.siteLoginYes, callback_data: `login:yes:${loginCode}` }],
            [{ text: T.siteLoginNo, callback_data: 'login:no' }],
          ],
        },
      });
      return;
    }

    // Звичайний /start без link-payload.
    if (!user) {
      await sendMessage(chatId, T.welcome, { reply_markup: mainMenuKeyboard(currentUser) });
    } else {
      await sendMessage(chatId, `З поверненням, ${user.displayName}! 👋`, {
        reply_markup: mainMenuKeyboard(user),
      });
    }
    return;
  }

  if (!user) {
    await sendMessage(chatId, 'Надішліть /start');
    return;
  }

  // /linknavigator <КОД> — привʼязка акаунта до системи «Карма» Генеалогічного
  // навігатора (uagenealogy.com). ВАЖЛИВО: перевіряємо ДО /link, бо рядок
  // '/linknavigator' теж проходить '/link'.startsWith.
  if (text.startsWith('/linknavigator')) {
    const code = rawText.replace(/^\/linknavigator(@\S+)?\s*/i, '').trim();
    if (!code) {
      await sendMessage(
        chatId,
        'Використання: <code>/linknavigator КОД</code>\n' +
          'Код покаже сайт Генеалогічного навігатора, коли ви натиснете «Привʼязати Telegram».',
        { reply_markup: mainMenuKeyboard(user) }
      );
      return;
    }
    try {
      const { linkRedeem } = await import('./karma.js');
      // login = числовий telegram_id; total — поточний сумарний бал (лише якщо є).
      const total = user.totalPoints > 0 ? Math.round(user.totalPoints) : undefined;
      const r = await linkRedeem(code, tgId, total);
      if (r.status === 200 && r.ok) {
        const lines = ['✅ Акаунт привʼязано до Генеалогічного навігатора'];
        if (r.awarded > 0) lines.push(`Нараховано ${r.awarded} балів карми.`);
        await sendMessage(chatId, lines.join('\n'), { reply_markup: mainMenuKeyboard(user) });
      } else if (r.status === 404 && r.error === 'invalid_or_expired') {
        await sendMessage(
          chatId,
          '❌ Код недійсний або прострочений (діє 15 хв). Отримайте новий на сайті Навігатора.',
          { reply_markup: mainMenuKeyboard(user) }
        );
      } else if (r.status === 409 && r.error === 'already_linked') {
        await sendMessage(chatId, '⚠️ Цей акаунт уже привʼязаний іншим користувачем.', {
          reply_markup: mainMenuKeyboard(user),
        });
      } else {
        await sendMessage(chatId, 'Сталася помилка, спробуйте пізніше.', {
          reply_markup: mainMenuKeyboard(user),
        });
      }
    } catch (e: any) {
      console.error('/linknavigator failed', e?.message || e);
      await sendMessage(chatId, 'Сталася помилка, спробуйте пізніше.', {
        reply_markup: mainMenuKeyboard(user),
      });
    }
    return;
  }

  // /link <CODE> — fallback для випадку, коли Telegram втратив payload при
  // переході з deep-link (часто буває для юзерів, у яких чат з ботом уже існує).
  if (text.startsWith('/link')) {
    const code = rawText.replace(/^\/link(@\S+)?\s*/i, '').trim().toUpperCase();
    if (!code) {
      await sendMessage(
        chatId,
        'Використання: <code>/link CODE</code>\nКод покаже віджет, коли ви натиснете «Привʼязати Telegram».',
        { reply_markup: mainMenuKeyboard(user) }
      );
      return;
    }
    try {
      const { consumeLinkCode } = await import('../_core/linking.js');
      const r = await consumeLinkCode(code, tgId);
      if (r.ok) {
        const updated = await getUser(tgId);
        const msg = updated && r.transferredPoints
          ? `✅ Готово! До твого акаунту додано ${r.transferredPoints} балів з веб-сесії «${r.webNickname}».\n\nЗагалом тепер: ${updated.totalPoints} балів.`
          : '✅ Готово! Веб-акаунт прив\'язаний.';
        await sendMessage(chatId, msg, { reply_markup: mainMenuKeyboard(updated || user) });
      } else {
        const errMap: Record<string, string> = {
          unknown_code: 'Код невідомий. Перевірте у віджеті.',
          used: 'Цей код уже використано.',
          expired: 'Код прострочений (10 хв). Згенеруйте новий у віджеті.',
          web_user_missing: 'Веб-сесію вже видалено.',
          self_link: 'Не можна привʼязати TG до самого себе.',
        };
        await sendMessage(chatId, `⚠ ${errMap[r.reason!] || 'Не вдалось привʼязати акаунт.'}`, {
          reply_markup: mainMenuKeyboard(user),
        });
      }
    } catch (e: any) {
      console.error('/link consume failed', e?.message || e);
      await sendMessage(chatId, '⚠ Помилка привʼязки. Спробуйте пізніше.', {
        reply_markup: mainMenuKeyboard(user),
      });
    }
    return;
  }

  // ім'я ще не задано
  if (!user.displayName) {
    const name = rawText.trim().slice(0, 32);
    if (!name || name.startsWith('/')) {
      await sendMessage(chatId, T.namePromptInvalid);
      return;
    }
    // Захист від випадкового кліку по кнопці меню — її текст не може бути імʼям.
    const menuTexts = new Set([
      T.menuNext, T.menuStats, T.menuProgress, T.menuLeaderboard, T.menuHallOfFame, T.oldMenuLeaderboard,
      T.menuPause, T.menuResume, T.menuHelp, T.menuSettings, T.menuFun, T.menuQuiz, T.menuStandup, T.menuSite, T.menuVillain,
    ]);
    if (menuTexts.has(rawText.trim())) {
      await sendMessage(chatId, T.nameIsMenuButton || T.namePromptInvalid);
      return;
    }
    // Перевірка унікальності — case-insensitive, через індекс (зекономлений CPU на повний скан).
    const { userExistsByDisplayNameCi } = await import('./storage.js');
    const taken = await userExistsByDisplayNameCi(name, tgId);
    if (taken) {
      await sendMessage(chatId, fmt(T.nameTaken || 'Імʼя «{name}» вже зайняте, оберіть інше.', { name }));
      return;
    }
    // Фіксуємо ім'я + одразу позначаємо, що онбординг показано (нижче його надішлемо).
    // Якщо інтро впаде з помилкою — користувач все одно зможе натиснути «❓ Допомога → 📑 З чого складається опис».
    const introTime = nowIsoUtc();
    const updatedUser = { ...user, displayName: name, introShownAt: introTime };
    await Promise.all([
      upsertUser(updatedUser, user.rowIndex),
      sendMessage(chatId, fmt(T.nameSaved, { name }), {
        reply_markup: mainMenuKeyboard(updatedUser),
      }),
    ]);
    await sendIntroHelp(chatId, true);
    return;
  }

  // Існуючий користувач робить дію — якщо інтро ще не показували, покажемо зараз.
  // patchUser виставляє introShownAt усередині, щоб більше не повторювати.
  await maybeShowIntro(chatId, user);

  if (text === '/help') {
    await sendMessage(chatId, T.helpText, { reply_markup: helpMenuKeyboard() });
    return;
  }
  if (text === '/stop') {
    const updated = { ...user, status: 'paused' as const };
    await Promise.all([
      upsertUser(updated, user.rowIndex),
      sendMessage(chatId, T.paused, { reply_markup: mainMenuKeyboard(updated) }),
    ]);
    return;
  }
  if (text === '/resume') {
    const updated = { ...user, status: 'active' as const, consecutiveMisses: 0 };
    await Promise.all([
      upsertUser(updated, user.rowIndex),
      sendMessage(chatId, T.resumed, { reply_markup: mainMenuKeyboard(updated) }),
    ]);
    return;
  }
  if (text === '/cancel' && session?.mode === 'ai_check') {
    await skipAiCase(tgId, session);
    await sendMessage(chatId, T.cancelled, { reply_markup: mainMenuKeyboard(user) });
    return;
  }
  if (text === '/cancel') {
    // Запам'ятовуємо відмову, щоб ця сама справа більше не приходила цьому юзеру.
    if (session?.caseId) {
      try {
        await recordSkippedCase(tgId, session.caseId);
        // Забагато пропусків за добу — попереджаємо про втрату призів пазла.
        const { onCaseSkipped } = await import('./puzzle.js');
        await onCaseSkipped(chatId, tgId);
      } catch (e) {
        console.error('recordSkippedCase failed', e);
      }
      // Збити лок, якщо collab.
      try {
        const cse = await getCase(session.caseId);
        if (cse?.mode === 'collaborative' && cse.lockedByTgId === tgId) {
          await unlockCase(session.caseId);
        }
      } catch (e) {
        console.error('unlockCase failed', e);
      }
    }
    const had = await deleteSession(tgId);
    await sendMessage(chatId, had ? T.cancelled : T.nothingToCancel, {
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }
  if (text === '/settings') return void (await cmdSettings(chatId, user));

  // Профіль: «Скасувати» з reply-клавіатури (contact-промпт).
  if (user.pendingAction === 'edit_contact' && rawText.trim() === T.cancelButton) {
    await Promise.all([
      patchUser(tgId, { pendingAction: '' }),
      sendMessage(chatId, T.profileEditCancelled, {
        reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
      }),
    ]);
    return;
  }

  // BYOK: користувач надсилає Gemini-ключ. Будь-який звичайний текст — це ключ.
  // Якщо тицьнув кнопку меню (команда) — мовчки скидаємо режим.
  if (user.pendingAction === 'add_gemini_key') {
    if (!text.startsWith('/')) {
      await processGeminiKeyInput(chatId, tgId, rawText, msg.message_id);
      return;
    }
    await patchUser(tgId, { pendingAction: '' });
    user.pendingAction = '';
  }

  // Ключові слова: користувач надсилає варіанти нового блоку одним повідомленням.
  if (user.pendingAction === 'add_keyword_block') {
    if (!text.startsWith('/')) {
      await processKeywordBlockInput(chatId, tgId, rawText);
      return;
    }
    await patchUser(tgId, { pendingAction: '' });
    user.pendingAction = '';
  }

  // Профіль: текстові поля (місто/Facebook). Скидаємо режим якщо юзер тицьнув кнопку меню.
  if (user.pendingAction === 'edit_city' || user.pendingAction === 'edit_facebook') {
    if (!text.startsWith('/')) {
      if (user.pendingAction === 'edit_city') await processProfileCityInput(chatId, user, rawText);
      else await processProfileFacebookInput(chatId, user, rawText);
      return;
    }
    await patchUser(tgId, { pendingAction: '' });
    user.pendingAction = '';
  }

  // Користувач у режимі введення нового імені — будь-який звичайний текст є відповіддю.
  // Якщо натиснув іншу кнопку меню (нормалізується в команду) — мовчки скидаємо режим
  // і даємо команді виконатись.
  if (user.pendingAction === 'rename') {
    if (!text.startsWith('/')) {
      await processRenameInput(chatId, user, rawText);
      return;
    }
    await patchUser(tgId, { pendingAction: '' });
    user.pendingAction = '';
  }

  // Режим вікторини: будь-який звичайний текст — відповідь на активне питання
  // (відповідати можна скільки завгодно разів). Кнопка меню — вихід із режиму.
  if (user.pendingAction === 'quiz') {
    if (LEGACY && !text.startsWith('/')) {
      await processQuizAnswer(chatId, user, rawText);
      return;
    }
    await patchUser(tgId, { pendingAction: '' });
    user.pendingAction = '';
  }

  if (!LEGACY && (text === '/fun' || text === '/quiz' || text === '/standup')) {
    return void (await sendMessage(chatId, T.sectionRetired, { reply_markup: mainMenuKeyboard(user) }));
  }
  if (text === '/fun') return void (await cmdFun(chatId, user));
  if (text === '/quiz') return void (await cmdQuiz(chatId, user));
  if (text === '/standup') return void (await cmdStandup(chatId, user));
  if (text === '/stats') return void (await cmdStats(chatId, tgId, user));
  if (text === '/progress') return void (await cmdProgress(chatId, user));
  if (text === '/leaderboard') {
    return void (await cmdLeaderboard(chatId, tgId, user, isOldRatingButton(rawText)));
  }
  if (text === '/halloffame') return void (await cmdHallOfFame(chatId));
  if (text === '/next') return void (await cmdNext(chatId, tgId, session));
  if (text === '/site') return void (await cmdSite(chatId, user));
  if (text === '/villain') return void (await sendVillain(chatId, tgId, user?.plainCards));
  if (text === '/rules') return void (await sendMessage(chatId, aiRulesText()));

  // якщо є відкрита сесія — це відповідь на питання
  if (session?.mode === 'ai_check') {
    await handleAiText(chatId, user, session, rawText);
    return;
  }
  if (session) {
    await processAnswer(chatId, tgId, session, rawText);
    return;
  }

  // Невідомий текст і немає сесії — підказка з основним меню (не повний help).
  await sendMessage(chatId, 'Скористайтеся кнопками меню внизу.', {
    reply_markup: mainMenuKeyboard(user),
  });
}

async function handleCallback(cb: any) {
  // Так само як handleMessage — лише приват. У групах reply-кнопки бота можуть
  // спрацювати у відповідь на чужі тапи, що не має сенсу.
  if (cb.message?.chat?.type && cb.message.chat.type !== 'private') return;

  const chatId = cb.message.chat.id;
  const tgId = String(cb.from.id);
  const messageId = cb.message?.message_id;
  const data: string = cb.data || '';

  // Один запит тут обслуговує і бан-чек, і онбординг нижче, і сесію для кнопок
  // справи в кінці (усі гілки до неї завершуються return і сесію не пишуть).
  const { user: cbUser, session: cbSession } = await getUserWithSession(tgId);

  // Бан (перевірка доброчесності): заблокований не може виконати жодну дію.
  if (cbUser?.banned) {
    await answerCallbackQuery(cb.id);
    await sendMessage(chatId, T.bannedNotice);
    return;
  }

  // Якщо існуючий користувач уже зареєстрований і ще не бачив онбординг —
  // показуємо зараз. Не блокуємо обробку основного callback-у (fire-and-forget).
  // Виняток — сам callback 'intro:ack', щоб не зациклити.
  if (data !== 'intro:ack' && cbUser) {
    Promise.resolve(maybeShowIntro(chatId, cbUser))
      .catch(e => console.error('maybeShowIntro (callback) failed', e));
  }

  // Кнопка прибраного розділу зі старого повідомлення: пояснюємо й оновлюємо меню.
  if (!LEGACY && RETIRED_CALLBACK.test(data)) {
    await answerCallbackQuery(cb.id);
    await sendMessage(chatId, T.sectionRetired, cbUser ? { reply_markup: mainMenuKeyboard(cbUser) } : {});
    return;
  }

  // Підменю «Розваги»: перехід у гру або видача посилання на зустріч.
  if (data.startsWith('fun:')) {
    await answerCallbackQuery(cb.id);
    if (!cbUser) return;
    const action = data.slice(4);
    if (action === 'quiz') await cmdQuiz(chatId, cbUser);
    else if (action === 'standup') await cmdStandup(chatId, cbUser);
    else if (action === 'meet') await sendMeetLink(chatId, cbUser);
    return;
  }

  // Вхід на сайт: відповідь на «це ви?».
  if (data.startsWith('login:')) {
    await answerCallbackQuery(cb.id);
    let reply = T.siteLoginDenied;
    if (data.startsWith('login:yes:') && cbUser) {
      const { confirmSiteLogin } = await import('../_core/siteAuth.js');
      reply = (await confirmSiteLogin(data.slice('login:yes:'.length), tgId)) ? T.siteLoginDone : T.siteLoginExpired;
    }
    if (messageId) await editMessageText(chatId, messageId, reply);
    return;
  }

  // «Наступна справа» під завершеною карткою — те саме, що «Нова справа» в меню.
  if (data === 'ai:next' && cbUser) {
    await Promise.all([answerCallbackQuery(cb.id), setMarkup(chatId, messageId, { inline_keyboard: [] })]);
    await cmdNext(chatId, tgId, cbSession);
    return;
  }
  // Картки ШІ-перевірки.
  if (data.startsWith('ai:')) {
    if (!cbUser) await answerCallbackQuery(cb.id);
    else await handleAiCallback(cb, cbUser, cbSession);
    return;
  }

  // Архівний поганець і бонуси.
  if (data.startsWith('vl:')) {
    if (!cbUser) await answerCallbackQuery(cb.id);
    else await handleVillainCallback(cb, tgId, cbUser.plainCards);
    return;
  }

  // Кнопки стендапу: запис у чергу / лайк / оновити картку виступу.
  if (data.startsWith('su:')) {
    if (!cbUser) {
      await answerCallbackQuery(cb.id);
      return;
    }
    await handleStandupCallback(cb, cbUser, data);
    return;
  }

  // Клік по кнопці адмін-розсилки: `bc:<id>:<action>`. Логуємо клік (для звіту в
  // адмінці) і делегуємо наявній команді бота — жодної нової поведінки для юзера.
  if (data.startsWith('bc:')) {
    await answerCallbackQuery(cb.id);
    const [, idStr, action] = data.split(':');
    const bcId = parseInt(idStr, 10);
    if (Number.isFinite(bcId)) {
      try {
        const { recordBroadcastClick } = await import('./storage.js');
        await recordBroadcastClick(bcId, tgId, action || '');
      } catch (e) {
        console.error('recordBroadcastClick failed', e);
      }
    }
    if (!cbUser) return;
    switch (action) {
      case 'next': {
        const session = await getSession(tgId);
        await cmdNext(chatId, tgId, session);
        break;
      }
      case 'stats':       await cmdStats(chatId, tgId, cbUser); break;
      case 'progress':    await cmdProgress(chatId, cbUser); break;
      case 'villain':     await sendVillain(chatId, tgId, cbUser?.plainCards); break;
      // halloffame — кнопка старих розсилок, той самий рейтинг.
      case 'halloffame':
      case 'leaderboard': await cmdLeaderboard(chatId, tgId, cbUser); break;
      case 'help':        await sendMessage(chatId, T.helpText, { reply_markup: helpMenuKeyboard() }); break;
      case 'settings':    await cmdSettings(chatId, cbUser); break;
      default: break; // невідома дія — клік уже залоговано, мовчки виходимо
    }
    return;
  }

  // Help-навігація — не залежить від сесії, обробляємо одразу.
  if (data.startsWith('help:')) {
    await answerCallbackQuery(cb.id);
    const section = data.slice(5);
    // «З чого складається опис» — окремий шлях: фото + caption, editMessageText не підходить.
    if (section === 'descstruct') {
      await sendIntroHelp(chatId, false);
      return;
    }
    const sections: Record<string, string> = {
      menu: T.helpText,
      about: T.helpAbout,
      howto: T.helpHowToAnswer,
      points: `${aiRulesText()}\n\n${T.helpPoints}`,
      badges: buildBadgesHelpText(),
      schedule: T.helpSchedule,
      faq: T.helpFaq,
    };
    const text = sections[section] || T.helpText;
    const markup = section === 'menu' ? helpMenuKeyboard() : helpBackKeyboard();
    if (messageId) {
      try {
        await editMessageText(chatId, messageId, text, { reply_markup: markup });
        return;
      } catch {
        // fallback нижче
      }
    }
    await sendMessage(chatId, text, { reply_markup: markup });
    return;
  }

  // Ack кнопки «Ознайомився» в онбординг-пам'ятці.
  if (data === 'intro:ack') {
    await answerCallbackQuery(cb.id, T.introAcknowledged);
    // introShownAt уже виставлений у момент показу — тут просто ховаємо кнопку.
    if (messageId) {
      try {
        // У caption-повідомлень edit працює через editMessageCaption, а не editMessageText.
        // Простіше — просто прибрати reply_markup. Telegram дозволяє editMessageReplyMarkup.
        const { tg } = await import('./tg-api.js');
        await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
      } catch (e) {
        // не критично
      }
    }
    return;
  }

  // Налаштування — теж не залежить від сесії.
  if (data.startsWith('settings:')) {
    await answerCallbackQuery(cb.id);
    const action = data.slice('settings:'.length);
    const user = await getUser(tgId);
    if (!user) {
      await sendMessage(chatId, 'Надішліть /start');
      return;
    }
    if (action === 'rename') {
      await Promise.all([
        patchUser(tgId, { pendingAction: 'rename' }),
        sendMessage(chatId, T.settingsRenamePrompt, {
          reply_markup: settingsRenameCancelKeyboard(),
        }),
      ]);
      return;
    }
    if (action === 'rename_cancel') {
      await Promise.all([
        patchUser(tgId, { pendingAction: '' }),
        sendMessage(chatId, T.settingsRenameCancelled, {
          reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
        }),
      ]);
      return;
    }
    if (action === 'profile') {
      await sendProfileMenu(chatId, user);
      return;
    }
    // --- BYOK: Gemini-ключі (вхід із меню Налаштування) ---
    if (action === 'keys') {
      if (!secretBoxReady()) {
        await sendMessage(chatId, T.profileKeysNotConfigured);
        return;
      }
      await sendGeminiKeysScreen(chatId, tgId);
      return;
    }
    // --- Ключові слова ---
    if (action === 'keywords') {
      await sendKeywordsScreen(chatId, tgId);
      return;
    }
    // --- Фільтр «Які справи надсилати» ---
    if (action === 'casefilter') {
      await sendMessage(chatId, fmt(T.caseFilterTitle, { current: caseFilterLabel(user.caseFilter) }), {
        reply_markup: caseFilterKeyboard(user.caseFilter),
      });
      return;
    }
    if (action.startsWith('cf:')) {
      const value = action.slice('cf:'.length) as CaseFilter;
      if (value === 'all' || value === 'recognition' || value === 'verification') {
        await patchUser(tgId, { caseFilter: value });
        await sendMessage(chatId, fmt(T.caseFilterSaved, { current: caseFilterLabel(value) }), {
          reply_markup: caseFilterKeyboard(value),
        });
      }
      return;
    }
    // --- Модель AI (Flash / Flash Lite) ---
    if (action === 'aimodel') {
      await sendMessage(chatId, fmt(T.aiModelTitle, { current: aiModelLabel(user.geminiModel) }), {
        reply_markup: aiModelKeyboard(user.geminiModel),
      });
      return;
    }
    if (action.startsWith('am:')) {
      const value = action.slice('am:'.length) as GeminiModelChoice;
      if (value === 'flash' || value === 'flash-lite') {
        await patchUser(tgId, { geminiModel: value });
        await sendMessage(chatId, fmt(T.aiModelSaved, { current: aiModelLabel(value) }), {
          reply_markup: aiModelKeyboard(value),
        });
      }
      return;
    }
    // --- Де перевіряти справи: бот чи міні-сайт ---
    if (action === 'place' && siteUrl()) {
      const current = user.checkPlace === 'site' ? 'site' : 'bot';
      await sendMessage(chatId, fmt(T.placeTitle, { current: current === 'site' ? T.placeSite : T.placeBot }), {
        reply_markup: placeKeyboard(current),
      });
      return;
    }
    const placeMatch = /^place:(bot|site)(:next)?$/.exec(action);
    if (placeMatch && siteUrl()) {
      const place = placeMatch[1] as 'bot' | 'site';
      await savePlace(tgId, place);
      const saved = place === 'site' ? T.placeSavedSite : T.placeSavedBot;
      // Питання зникає разом із кнопками: вибір уже зроблено.
      await editMessageText(chatId, messageId, saved).catch(() => sendMessage(chatId, saved));
      if (placeMatch[2]) await cmdNext(chatId, tgId, cbSession);
      return;
    }
    // --- Вигляд карток ШІ-перевірки: таблиця або фото з підписом ---
    if (action === 'cards' || action === 'cards:rich' || action === 'cards:plain') {
      let plain = !!user.plainCards;
      if (action !== 'cards') {
        plain = action === 'cards:plain';
        await patchUser(tgId, { plainCards: plain });
      }
      await sendMessage(chatId, fmt(T.cardsTitle, { current: plain ? T.cardsPlain : T.cardsRich }), {
        reply_markup: {
          inline_keyboard: [
            [{ text: plain ? T.cardsRich : T.cardsPlain, callback_data: plain ? 'settings:cards:rich' : 'settings:cards:plain' }],
          ],
        },
      });
      return;
    }
    // --- Чи надсилати складні справи ---
    if (action === 'hard') {
      await sendMessage(chatId, T.hardTitle, { reply_markup: hardCasesKeyboard(user.sendHardCases) });
      return;
    }
    if (action.startsWith('sh:')) {
      const value = action.slice('sh:'.length) === 'yes';
      await patchUser(tgId, { sendHardCases: value });
      await sendMessage(chatId, value ? T.hardSavedYes : T.hardSavedNo, {
        reply_markup: hardCasesKeyboard(value),
      });
      return;
    }
    if (action === 'back') {
      await cmdSettings(chatId, user);
      return;
    }
    return;
  }

  // ---- Ключові слова: callback-кнопки додати/видалити ----
  if (data.startsWith('keywords:')) {
    await answerCallbackQuery(cb.id);
    const action = data.slice('keywords:'.length);
    const user = await getUser(tgId);
    if (!user) {
      await sendMessage(chatId, 'Надішліть /start');
      return;
    }
    if (action === 'add') {
      await Promise.all([
        patchUser(tgId, { pendingAction: 'add_keyword_block' }),
        sendMessage(chatId, fmt(T.keywordsAddPrompt, { max: MAX_VARIANTS }), {
          reply_markup: profileEditCancelKeyboard(),
        }),
      ]);
      return;
    }
    if (action.startsWith('del:')) {
      const id = Number(action.slice('del:'.length));
      if (Number.isInteger(id)) await removeKeywordBlock(id, tgId);
      await sendKeywordsScreen(chatId, tgId);
      return;
    }
    return;
  }

  // ---- Профіль: callback-кнопки редагування ----
  if (data.startsWith('profile:')) {
    await answerCallbackQuery(cb.id);
    const action = data.slice('profile:'.length);
    const user = await getUser(tgId);
    if (!user) {
      await sendMessage(chatId, 'Надішліть /start');
      return;
    }
    // --- BYOK: Gemini-ключі ---
    if (action === 'keys') {
      if (!secretBoxReady()) {
        await sendMessage(chatId, T.profileKeysNotConfigured);
        return;
      }
      await sendGeminiKeysScreen(chatId, tgId);
      return;
    }
    if (action === 'addkey') {
      if (!secretBoxReady()) {
        await sendMessage(chatId, T.profileKeysNotConfigured);
        return;
      }
      await Promise.all([
        patchUser(tgId, { pendingAction: 'add_gemini_key' }),
        sendMessage(chatId, T.profileKeysPrompt, { reply_markup: profileEditCancelKeyboard() }),
      ]);
      return;
    }
    if (action.startsWith('delkey:')) {
      const idx = Number(action.slice('delkey:'.length));
      const keys = await getUserGeminiKeys(tgId);
      if (Number.isInteger(idx) && idx >= 0 && idx < keys.length) {
        keys.splice(idx, 1);
        await setUserGeminiKeys(tgId, keys);
        await sendMessage(chatId, fmt(T.profileKeysDeleted, { count: keys.length }));
      }
      await sendGeminiKeysScreen(chatId, tgId);
      return;
    }
    if (action === 'edit_name') {
      // Імʼя — обовʼязкове, кнопки «Видалити» немає.
      await Promise.all([
        patchUser(tgId, { pendingAction: 'rename' }),
        sendMessage(chatId, T.settingsRenamePrompt, {
          reply_markup: profileEditCancelKeyboard(),
        }),
      ]);
      return;
    }
    if (action === 'edit_city') {
      await Promise.all([
        patchUser(tgId, { pendingAction: 'edit_city' }),
        sendMessage(chatId, T.profileCityPrompt, {
          reply_markup: profileEditCancelKeyboard('city', !!user.city),
        }),
      ]);
      return;
    }
    if (action === 'edit_facebook') {
      await Promise.all([
        patchUser(tgId, { pendingAction: 'edit_facebook' }),
        sendMessage(chatId, T.profileFacebookPrompt, {
          reply_markup: profileEditCancelKeyboard('facebook', !!user.facebookUrl),
        }),
      ]);
      return;
    }
    if (action === 'edit_photo') {
      await Promise.all([
        patchUser(tgId, { pendingAction: 'edit_photo' }),
        sendMessage(chatId, T.profilePhotoPrompt, {
          reply_markup: profileEditCancelKeyboard('photo', !!user.photoFileId),
        }),
      ]);
      return;
    }
    if (action === 'edit_contact') {
      await patchUser(tgId, { pendingAction: 'edit_contact' });
      await sendMessage(chatId, T.profileContactPrompt, {
        reply_markup: profileContactReplyKeyboard(),
      });
      // Додатково даємо інлайн-кнопку «Видалити», якщо вже збережено.
      if (user.phoneNumber) {
        await sendMessage(chatId, 'Або видалити вже збережений контакт:', {
          reply_markup: { inline_keyboard: [[{ text: T.profileDeleteButton, callback_data: 'profile:clear_contact' }]] },
        });
      }
      return;
    }
    if (action === 'cancel') {
      await Promise.all([
        patchUser(tgId, { pendingAction: '' }),
        sendMessage(chatId, T.profileEditCancelled, {
          reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
        }),
      ]);
      return;
    }
    if (action.startsWith('clear_')) {
      const field = action.slice('clear_'.length);
      await processProfileClear(chatId, user, field);
      return;
    }
    return;
  }

  // AI-розпізнавання справи (BYOK) — ключами користувача.
  if (data.startsWith('aiocr:')) {
    await answerCallbackQuery(cb.id);
    const caseId = data.slice('aiocr:'.length);
    await handleAiRecognition(chatId, tgId, caseId);
    return;
  }

  // Справи за 24 год без нарахованих балів.
  if (data === 'nopoints') {
    await answerCallbackQuery(cb.id);
    await sendNoPointsList(chatId, tgId);
    return;
  }

  // Відповідь на пропозицію складної справи. У будь-якому разі скидаємо лічильник.
  if (data === 'hardoffer:yes' || data === 'hardoffer:no') {
    await answerCallbackQuery(cb.id);
    if (!LEGACY) {
      // Пропозиція зі старого повідомлення: справи тепер однакові, просто даємо наступну.
      if (cbUser) await cmdNext(chatId, tgId, cbSession);
      return;
    }
    await patchUser(tgId, { casesSinceHardOffer: 0 });
    await sendMessage(chatId, T.processingNotice);
    await dispatchCaseToUser(tgId, true, /*forceHard*/ data === 'hardoffer:yes');
    return;
  }

  // Досягнення — не залежать від сесії.
  if (data === 'badges') {
    await answerCallbackQuery(cb.id);
    await sendBadgesList(chatId, tgId);
    return;
  }
  if (data.startsWith('badge:')) {
    const badgeId = data.slice('badge:'.length);
    const ok = await sendBadgeCardById(chatId, tgId, badgeId);
    await answerCallbackQuery(cb.id, ok ? undefined : T.badgeLockedToast);
    return;
  }

  // Рейтинг: список минулих місяців або один обраний (місце + сусіди).
  if (data.startsWith('hof:')) {
    await answerCallbackQuery(cb.id);
    const month = data.slice('hof:'.length);
    if (month === 'pick') {
      await cmdHallOfFame(chatId);
      return;
    }
    if (!/^\d{4}-\d{2}$/.test(month)) return;
    await sendMessage(chatId, await buildMonthlyLeaderboardText(month, tgId));
    return;
  }

  // Описовий пазл — не залежить від сесії.
  if (data === 'puzzle') {
    await answerCallbackQuery(cb.id);
    await sendPuzzleTask(chatId, tgId);
    return;
  }
  if (data === 'puzzle:rules') {
    await answerCallbackQuery(cb.id);
    await sendPuzzleRules(chatId);
    return;
  }
  if (data === 'puzzle:me') {
    await answerCallbackQuery(cb.id);
    await sendPuzzleResults(chatId, tgId);
    return;
  }

  // ack + читання питань — паралельно (сесію прочитано разом із юзером на вході).
  // Кнопка старої картки не має діяти на відкриту ШІ-справу.
  const session = cbSession?.mode === 'ai_check' ? null : cbSession;
  const [, questions] = await Promise.all([
    answerCallbackQuery(cb.id),
    getQuestions(),
  ]);

  if (!session) {
    await sendMessage(chatId, T.sessionExpired);
    return;
  }

  // Сабміт цієї сесії вже в процесі (паралельний виклик) — жодну дію по ній
  // виконувати не можна: повторний «Підтвердити» дав би дубль submission,
  // «Змінити»/«Скасувати» посеред запису — неконсистентний стан.
  if (session.state === 'submitting') {
    await sendMessage(chatId, T.alreadySavingNotice);
    return;
  }

  const answers: string[] = JSON.parse(session.answersJson || '[]');

  if (data === 'cancel') {
    // Запам'ятовуємо відмову, щоб ця сама справа більше не приходила цьому юзеру.
    if (session.caseId) {
      try {
        await recordSkippedCase(tgId, session.caseId);
        const { onCaseSkipped } = await import('./puzzle.js');
        await onCaseSkipped(chatId, tgId);
      } catch (e) {
        console.error('recordSkippedCase failed', e);
      }
      // Якщо collab-справа була залочена за цим юзером — звільняємо.
      try {
        const cse = await getCase(session.caseId);
        if (cse?.mode === 'collaborative' && cse.lockedByTgId === tgId) {
          await unlockCase(session.caseId);
        }
      } catch (e) {
        console.error('unlockCase failed', e);
      }
    }
    await deleteSession(tgId);
    await sendMessage(chatId, T.cancelled);
    return;
  }

  // ----- Collaborative mode preview buttons -----
  if (data === 'collab:cancel') {
    if (session.caseId) {
      try {
        await recordSkippedCase(tgId, session.caseId);
        const { onCaseSkipped } = await import('./puzzle.js');
        await onCaseSkipped(chatId, tgId);
      } catch (e) { console.error(e); }
      try { await unlockCase(session.caseId); } catch (e) { console.error(e); }
    }
    await deleteSession(tgId);
    await sendMessage(chatId, T.cancelled);
    return;
  }

  if (data === 'collab:confirm') {
    if (!session.caseId) { await sendMessage(chatId, T.sessionExpired); return; }
    // Той самий атомарний клейм, що й для 'confirm' — захист від подвійного тапу
    // та гонитви з «Нова справа».
    if (!(await claimSessionForSubmit(tgId))) {
      await sendMessage(chatId, T.alreadySavingNotice);
      return;
    }
    // Ack-повідомлення несе нижнє меню: це єдина точка потоку справи, де
    // reply_markup вільний (фото й питання зайняті inline-кнопками). Так меню
    // оновлюється саме — на кожній підтвердженій справі, без зайвих повідомлень
    // і без жодного додаткового запиту в БД (cbUser уже завантажений вище).
    await sendMessage(chatId, T.savingNotice, { reply_markup: mainMenuKeyboard(cbUser) });
    try {
      await collabConfirm(chatId, tgId, session.caseId);
    } catch (e) {
      // Відкат у стан, з якого клеймили (для прев'ю це 'previewing').
      await releaseSessionSubmit(tgId, session.caseId, session.state).catch(() => {});
      throw e;
    }
    return;
  }

  if (data === 'collab:edit') {
    if (!session.caseId) { await sendMessage(chatId, T.sessionExpired); return; }
    // Фіксуємо намір редагувати: записуємо edit-подію зараз.
    try { await recordCaseEvent(session.caseId, tgId, 'edit'); } catch (e) { console.error(e); }
    // Переходимо у 'confirming' (щоб після зміни поля повертатись у summary з [Підтвердити]),
    // і одразу показуємо список полів для вибору.
    const next: BotSession = {
      ...session,
      state: 'confirming',
      updatedAt: nowIsoUtc(),
    };
    await Promise.all([
      setSession(next, session.rowIndex),
      sendMessage(chatId, 'Оберіть питання для редагування:', {
        reply_markup: keyboardForEdit(questions),
      }),
    ]);
    return;
  }

  // "Залишити поточну" — користувач погоджується з prefilled відповіддю.
  // Поведінка ідентична набору цього самого тексту вручну.
  if (data.startsWith('keep:')) {
    const idx = parseInt(data.split(':')[1], 10) || 0;
    const current = answers[idx] ?? '';
    await processAnswer(chatId, tgId, session, current);
    return;
  }

  if (data === 'skip') {
    // Користувач підтверджує, що поле в оригінальному документі не заповнене.
    answers[session.currentQ] = T.fieldEmptyValue || '';
    const nextIndex = session.currentQ + 1;
    // Режим редагування одного поля → одразу до підтвердження.
    if (session.state === 'editing') {
      const editedSession: BotSession = {
        ...session,
        answersJson: JSON.stringify(answers),
        state: 'confirming',
        updatedAt: nowIsoUtc(),
      };
      await resendCasePhoto(chatId, session.caseId);
      await Promise.all([
        setSession(editedSession, session.rowIndex),
        sendMessage(chatId, buildSummary(questions, answers), {
          reply_markup: keyboardForConfirm(),
        }),
      ]);
      return;
    }
    if (nextIndex >= questions.length) {
      const nextSession: BotSession = {
        ...session,
        answersJson: JSON.stringify(answers),
        currentQ: questions.length - 1,
        state: 'confirming',
        updatedAt: nowIsoUtc(),
      };
      await resendCasePhoto(chatId, session.caseId);
      await Promise.all([
        setSession(nextSession, session.rowIndex),
        sendMessage(chatId, buildSummary(questions, answers), {
          reply_markup: keyboardForConfirm(),
        }),
      ]);
    } else {
      const nextSession: BotSession = {
        ...session,
        answersJson: JSON.stringify(answers),
        currentQ: nextIndex,
        updatedAt: nowIsoUtc(),
      };
      await Promise.all([
        setSession(nextSession, session.rowIndex),
        askQuestion(chatId, questions, nextIndex),
      ]);
    }
    return;
  }

  if (data === 'back') {
    const prev = Math.max(0, session.currentQ - 1);
    const next: BotSession = {
      ...session,
      currentQ: prev,
      state: 'asking',
      updatedAt: nowIsoUtc(),
    };
    await Promise.all([
      setSession(next, session.rowIndex),
      askQuestion(chatId, questions, prev),
    ]);
    return;
  }

  if (data === 'edit') {
    await sendMessage(chatId, 'Оберіть питання для редагування:', {
      reply_markup: keyboardForEdit(questions),
    });
    return;
  }

  if (data.startsWith('edit:')) {
    const idx = parseInt(data.split(':')[1], 10) || 0;
    // 'editing' — після відповіді одразу повернемось у підтвердження.
    const next: BotSession = { ...session, currentQ: idx, state: 'editing', updatedAt: nowIsoUtc() };
    await Promise.all([
      setSession(next, session.rowIndex),
      askQuestion(chatId, questions, idx, answers[idx]),
    ]);
    return;
  }

  if (data === 'confirm') {
    // Атомарний клейм (state → 'submitting'): два конкурентні кліки «Підтвердити»
    // читають сесію паралельно й обидва проходять guard вище — а клейм пройде
    // лише один. Другий отримує notice замість дубля submission.
    if (!(await claimSessionForSubmit(tgId))) {
      await sendMessage(chatId, T.alreadySavingNotice);
      return;
    }
    // Миттєвий фідбек — щоб користувач не натискав знову поки йдуть Sheets/Telegram запити.
    // Тут же прокидаємо нижнє меню (див. коментар у collab:confirm) — заразом
    // оновлюємо клавіатуру після змін у наборі кнопок.
    await sendMessage(chatId, T.savingNotice, { reply_markup: mainMenuKeyboard(cbUser) });
    try {
      await confirmAndSubmit(chatId, tgId, session, questions, answers);
    } catch (e) {
      // Сабміт упав — повертаємо стан, з якого клеймили, щоб «Підтвердити» можна
      // було натиснути повторно, а сесія не зависла в 'submitting'.
      await releaseSessionSubmit(tgId, session.caseId, session.state).catch(() => {});
      throw e;
    }
    return;
  }
}

// --------- commands ---------

async function cmdNext(chatId: number, tgId: string, existing: BotSession | null) {
  // Спершу ШІ-перевірка — основний режим. Розпочату справу старого режиму даємо закінчити.
  if (!existing || existing.mode === 'ai_check' || existing.state === 'submitting') {
    const user = await getUser(tgId);
    if (user && (await dispatchAiCase(user, existing?.mode === 'ai_check' ? existing.caseId : ''))) return;
    if (existing?.mode === 'ai_check') existing = null; // її справу вже закрито або прибрано
  }
  // Миттєвий фідбек поки шукаємо/відкриваємо. Не чекаємо його одразу: запит у
  // Telegram летить паралельно з читаннями з БД (кандидати, преференси), а перед
  // кожним наступним повідомленням дочікуємось — порядок у чаті той самий.
  // Збій «Обробляю…» не фатальний — справу все одно видаємо.
  const notice: Promise<unknown> = sendMessage(chatId, T.processingNotice)
    .catch(e => console.error('processingNotice failed', e?.message || e));
  try {
    await cmdNextInner(chatId, tgId, existing, notice);
  } finally {
    // Не віддаємо відповідь вебхуку, поки повідомлення не пішло (після відповіді
    // інстанс можуть заморозити).
    await notice;
  }
}

async function cmdNextInner(
  chatId: number,
  tgId: string,
  existing: BotSession | null,
  notice: Promise<unknown>
) {
  // 'submitting' — попередня справа якраз зберігається (паралельний виклик).
  // Це НЕ «відкрита справа»: не показуємо її знову, а одразу видаємо нову —
  // dispatch перезапише рядок сесії, а хвіст сабміту його не зачепить
  // (deleteSession там умовний, по case_id старої справи).
  if (existing && existing.state !== 'submitting') {
    const [questions] = await Promise.all([getQuestions(), notice]);
    if (existing.state === 'confirming') {
      const answers: string[] = JSON.parse(existing.answersJson || '[]');
      await sendMessage(chatId, T.sessionAlreadyOpen);
      await resendCasePhoto(chatId, existing.caseId);
      await sendMessage(chatId, buildSummary(questions, answers), {
        reply_markup: keyboardForConfirm(),
      });
    } else if (existing.state === 'previewing') {
      const answers: string[] = JSON.parse(existing.answersJson || '[]');
      await sendMessage(chatId, T.sessionAlreadyOpen);
      await resendCasePhoto(chatId, existing.caseId);
      await sendMessage(chatId, buildSummary(questions, answers), {
        reply_markup: keyboardForCollabPreview(),
      });
    } else {
      await Promise.all([
        sendMessage(chatId, T.sessionAlreadyOpen),
        askQuestion(chatId, questions, existing.currentQ),
      ]);
    }
    return;
  }
  // Справа, чий сабміт ще летить: submission могла ще не записатись, тож фільтр
  // «не сабмітив» у RPC кандидатів її не відсіє — виключаємо явно.
  const excludeCaseId = existing?.state === 'submitting' ? existing.caseId : undefined;
  // Кожну 20-ту справу юзеру з «Ні» пропонуємо складну — але ЛИШЕ якщо складна справа
  // реально доступна цьому юзеру. Немає складних → не набридаємо, даємо звичайну
  // (лічильник не скидаємо — запропонуємо, щойно складна зʼявиться).
  const hardPref = LEGACY ? await getUserHardPref(tgId) : null;
  if (hardPref && !hardPref.sendHardCases && hardPref.casesSinceHardOffer >= HARD_OFFER_EVERY) {
    const hardAvailable = await hasCandidateForUser(tgId, { forceHard: true, excludeCaseId });
    if (hardAvailable) {
      await notice;
      await sendMessage(chatId, T.hardOfferPrompt, {
        reply_markup: {
          inline_keyboard: [[
            { text: T.hardOfferYes, callback_data: 'hardoffer:yes' },
            { text: T.hardOfferNo, callback_data: 'hardoffer:no' },
          ]],
        },
      });
      return;
    }
  }
  // Ручне «Нова справа» — іґноруємо paused, бо опція розсилки тільки для авторозсилок.
  await dispatchCaseToUser(tgId, true, false, excludeCaseId, notice, /*tryAi*/ false);
}

// @deprecated Кожну N-ту видану справу пропонуємо складну юзеру, який їх не отримує за замовч.
const HARD_OFFER_EVERY = 20;

async function cmdStats(chatId: number, tgId: string, user: BotUser) {
  const today = kyivDateString();
  const month = kyivMonthString();
  const [todayCount, monthly] = await Promise.all([
    getDailyCount(tgId, today),
    getMonthlyLeaderboard(month),
  ]);
  // Догоняюча перевірка: видати бейджі, які користувач уже заслужив раніше
  // (для існуючих до фічі — тихо). Бейджі рахуються від lifetime total_points.
  await evaluateBadges({
    chatId,
    tgId,
    totalPoints: user.totalPoints,
    todayCount,
    badgesSeededAt: user.badgesSeededAt,
  });
  const badges = await countEarnedInCatalog(tgId);
  // Місце й (підтверджені) бали — за поточний місяць. Денних «балів» не показуємо:
  // частина сьогоднішніх дій — непідтверджені, тож одне число вводило б в оману.
  const myIdx = monthly.findIndex(u => u.tgId === tgId);
  const monthPoints = myIdx >= 0 ? pts2(monthly[myIdx].points) : 0;
  const rank = myIdx >= 0 ? myIdx + 1 : monthly.length + 1;
  let body = fmt(T.statsLine, {
    name: user.displayName,
    monthPoints,
    todayCount,
    rank,
    totalUsers: monthly.length,
  });
  // Якщо сьогодні марафон — додаємо рядок із нагадуванням і коефіцієнтом.
  const marathon = getActiveMarathon();
  if (marathon) {
    body += '\n\n' + fmt(T.marathonStatsLine, {
      name: marathon.name,
      actionWord: marathonActionWord(marathon),
      coef: marathon.coefficient,
      endDate: marathon.endDateLocal,
    });
  }
  // Inline-кнопки під «Мої бали»: досягнення (якщо є каталог) + «Мій Описовий пазл».
  // Reply-меню внизу лишається (воно is_persistent), тож inline тут не конфліктує.
  const rows: any[] = [];
  if (badges.total > 0) {
    body += '\n' + fmt(T.badgesStatsLine, { earned: badges.earned, total: badges.total });
    rows.push([{ text: T.menuBadges, callback_data: 'badges' }]);
  }
  // Непідтверджені бали + вхід до списку справ без балів.
  const [unconfirmed, ai] = await Promise.all([
    oldPending(tgId),
    getAiMy(tgId).catch(e => {
      console.error('ai_my failed', e?.message || e);
      return null;
    }),
  ]);
  if (ai && (ai.pending_cases > 0 || ai.recent.length > 0)) {
    rows.push([{ text: T.aiMyButton, callback_data: 'ai:my' }]);
  }
  const pending = ai && pendingLine(ai, unconfirmed);
  if (pending) body += `\n${pending}`;
  rows.push([{ text: T.nopointsButton, callback_data: 'nopoints' }]);
  if (LEGACY) rows.push([{ text: T.puzzleResultsButton, callback_data: 'puzzle:me' }]);
  await sendMessage(chatId, body, { reply_markup: { inline_keyboard: rows } });
}

// Список справ за 24 год, за які бали не нараховано, з деталізацією відмінностей.
async function sendNoPointsList(chatId: number | string, tgId: string) {
  const items = await getRecentForfeited(tgId, 24);
  if (items.length === 0) {
    await sendMessage(chatId, `${T.nopointsTitle}\n\n${T.nopointsEmpty}`);
    return;
  }
  await sendMessage(chatId, T.nopointsTitle);
  for (const it of items) {
    const diffs = it.fields.length
      ? it.fields
          .map(f => fmt(T.nopointsField, { label: escapeHtml(f.label), theirs: escapeHtml(f.theirs || '—'), final: escapeHtml(f.final || '—') }))
          .join('\n')
      : '—';
    await sendMessage(
      chatId,
      fmt(T.nopointsItem, { opys: escapeHtml(it.opysLabel), sprava: escapeHtml(it.spravaNo), diffs })
    );
  }
}

async function cmdSite(chatId: number, user: BotUser) {
  const url = siteUrl();
  if (!url) return void (await sendMessage(chatId, T.helpText, { reply_markup: mainMenuKeyboard(user) }));
  await sendMessage(chatId, T.siteText, {
    reply_markup: {
      inline_keyboard: [
        [{ text: T.siteOpenButton, web_app: { url: `${url}/` } }],
        [{ text: T.siteBrowserButton, url: `${url}/` }],
      ],
    },
  });
}

async function cmdProgress(chatId: number, user: BotUser) {
  const { eta, doneCount: fullyDoneCount, open } = await getProgress();
  const etaLine =
    eta.remaining <= 0
      ? fmt(T.fundEtaDone, { fundNumber: eta.fundNumber })
      : eta.etaFromLocal
      ? fmt(T.fundEtaLine, {
          fundNumber: eta.fundNumber,
          remaining: eta.remaining,
          etaDate:
            eta.etaFromLocal === eta.etaToLocal
              ? eta.etaFromLocal
              : fmt(T.fundEtaRange, { from: eta.etaFromLocal, to: eta.etaToLocal }),
        })
      : fmt(T.fundEtaUnknown, {
          fundNumber: eta.fundNumber,
          remaining: eta.remaining,
          windowDays: eta.longWindowDays,
        });
  // Перші 3 НЕ повністю розпізнані описи (щоб мотивувати докрутити).
  const top = open.slice(0, 3);
  const header = fmt(T.progressTotalDescriptions, { count: fullyDoneCount });
  const blocks = top.map(d =>
    fmt(T.progressDescriptionLine, {
      name: escapeHtml(d.name),
      donePct: d.pct,
      doneCases: d.done,
      totalCases: d.total,
    })
  );
  // Якщо сьогодні марафон — додаємо рядок із датою завершення та коефіцієнтом.
  const marathon = getActiveMarathon();
  const marathonLine = marathon
    ? fmt(T.marathonProgressLine, {
        name: marathon.name,
        actionWord: marathonActionWord(marathon),
        coef: marathon.coefficient,
        endDate: marathon.endDateLocal,
      })
    : '';
  const body = [marathonLine, etaLine, header, ...blocks].filter(Boolean).join('\n\n');
  // Inline-кнопка гри «Описовий пазл». Reply-меню внизу лишається (is_persistent).
  await sendMessage(chatId, body, {
    reply_markup: LEGACY
      ? { inline_keyboard: [[{ text: T.menuPuzzle, callback_data: 'puzzle' }]] }
      : mainMenuKeyboard(user),
  });
}

// 'YYYY-MM' → «травень 2026». Форматер виносимо на module-level, щоб не платити
// ICU-лукапи на кожен виклик (а викликається в рейтингу й списку місяців).
const MONTH_UK_FMT = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'UTC', month: 'long', year: 'numeric',
});
function formatMonthUk(month: string): string {
  const d = new Date(`${month}-01T12:00:00Z`);
  return MONTH_UK_FMT.format(d);
}

function pts2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Текст місячного рейтингу: топ-10 + (якщо поза десяткою) сусіди — один над, сам, один під.
async function buildMonthlyLeaderboardText(month: string, tgId: string): Promise<string> {
  const [all, marks] = await Promise.all([getMonthlyLeaderboard(month), getMarks()]);
  // Значок і титул переможця біля імені.
  const who = (u: { tgId: string; displayName: string }) => {
    const m = marks.get(u.tgId);
    return `${m?.sign ? `${m.sign} ` : ''}${escapeHtml(u.displayName || '—')}${m?.title ? ' 🏆' : ''}`;
  };
  const header = fmt(T.leaderboardMonthHeader, { month: formatMonthUk(month) });
  const top = all.slice(0, 10);
  const lines = top.map(
    (u, i) => `${i + 1}. ${who(u)} — ${pts2(u.points)}`
  );
  let body = `${header}\n${lines.join('\n') || '—'}`;
  const myRank = all.findIndex(u => u.tgId === tgId);
  if (myRank >= 10) {
    body += '\n...';
    for (let i = myRank - 1; i <= myRank + 1; i++) {
      if (i < 10 || i >= all.length) continue;
      const u = all[i];
      body +=
        i === myRank
          ? fmt(T.leaderboardYou, { rank: i + 1, points: pts2(u.points) })
          : `\n${i + 1}. ${who(u)} — ${pts2(u.points)}`;
    }
  }
  return body;
}

// refreshMenu — людина натиснула кнопку старого меню: замість кнопки «Минулі місяці»
// надсилаємо нове меню (два набори кнопок в одному повідомленні Telegram не дозволяє).
async function cmdLeaderboard(chatId: number, tgId: string, user: BotUser, refreshMenu = false) {
  const body = await buildMonthlyLeaderboardText(kyivMonthString(), tgId);
  await sendMessage(chatId, body, {
    reply_markup: refreshMenu
      ? mainMenuKeyboard(user)
      : { inline_keyboard: [[{ text: T.ratingMonthsButton, callback_data: 'hof:pick' }]] },
  });
}

// Минулі місяці рейтингу: список кнопками. Вибір місяця → hof:<month>.
async function cmdHallOfFame(chatId: number) {
  const months = await getMonthlyMonths();
  if (months.length === 0) {
    await sendMessage(chatId, T.hallOfFameEmpty);
    return;
  }
  // Показуємо до 24 останніх місяців (новіші — першими).
  const rows = months
    .slice(0, 24)
    .map(m => [{ text: formatMonthUk(m), callback_data: `hof:${m}` }]);
  await sendMessage(chatId, T.hallOfFamePick, { reply_markup: { inline_keyboard: rows } });
}

// @deprecated Усе до кінця блоку стендапу працює лише з legacyGamification.
// ---------- РОЗВАГИ (спільне меню стрімових ігор) ----------
// Одна кнопка меню → inline-підменю: вікторина, стендап, посилання на зустріч.
// Ігри всередині показуються за власними перемикачами quiz/standup.enabled.

// Доступ до розділу «Розваги»: бали застосунку за весь час >= fun.minPoints.
// Бали вікторини/стендапу не рахуються — вони в окремій таблиці.
function hasFunAccess(user: BotUser | null): boolean {
  if (!user) return false;
  return pts2(user.totalPoints || 0) >= telegramBotConfig.fun.minPoints;
}

// Відмова з поясненням, скільки лишилось добрати. Спільна для всіх точок входу.
async function sendFunLocked(chatId: number, user: BotUser) {
  await sendMessage(
    chatId,
    fmt(T.funLocked, { min: telegramBotConfig.fun.minPoints, points: pts2(user.totalPoints || 0) }),
    { reply_markup: mainMenuKeyboard(user) }
  );
}

function funMenuKeyboard(): any {
  const rows: any[] = [];
  if (telegramBotConfig.quiz.enabled) rows.push([{ text: T.menuQuiz, callback_data: 'fun:quiz' }]);
  if (telegramBotConfig.standup.enabled) rows.push([{ text: T.menuStandup, callback_data: 'fun:standup' }]);
  rows.push([{ text: T.funMeetButton, callback_data: 'fun:meet' }]);
  return { inline_keyboard: rows };
}

async function cmdFun(chatId: number, user: BotUser) {
  if (!hasFunAccess(user)) return void (await sendFunLocked(chatId, user));
  await sendMessage(chatId, T.funMenuHeader, { reply_markup: funMenuKeyboard() });
}

// Посилання на зустріч — лише активним учасникам (бали застосунку за весь час).
// Поріг включний: рівно meetMinPoints балів уже дає доступ.
// Бали вікторини/стендапу тут не рахуються: вони лежать в окремій таблиці.
async function sendMeetLink(chatId: number, user: BotUser) {
  const min = telegramBotConfig.fun.minPoints;
  const points = pts2(user.totalPoints || 0);
  if (points >= min) {
    await sendMessage(chatId, fmt(T.funMeetGranted, { url: telegramBotConfig.fun.meetUrl }));
    return;
  }
  await sendMessage(chatId, fmt(T.funMeetDenied, { min, points }));
}

// ---------- ВІКТОРИНА ----------
// Питання в Telegram НЕ надсилаються — їх видно лише на екрані стріму. Тут лише
// статус («питання №N активне, лишилось X с») і прийом відповідей.

async function quizLeaderboardText(tgId: string): Promise<string> {
  const { getQuizLeaderboard, getQuizPoints } = await import('./storage.js');
  const [top, mine] = await Promise.all([getQuizLeaderboard(10), getQuizPoints(tgId)]);
  const lines = [T.quizScoreHeader];
  if (top.length === 0) {
    lines.push(T.quizScoreEmpty);
  } else {
    top.forEach((r, i) => {
      const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
      lines.push(`${medal} ${escapeHtml(r.displayName || '—')} — ${r.points}`);
    });
  }
  lines.push(fmt(T.quizScoreYou, { points: mine }));
  return lines.join('\n');
}

// Текст для випадку «вікторина зараз не йде»: залежить від дати стріму в конфігу.
async function quizOffAirText(status: 'idle' | 'finished'): Promise<string> {
  const { streamWindow } = await import('./quiz.js');
  const w = streamWindow();
  if (w.phase === 'before') {
    return fmt(T.quizBeforeStream, { date: w.startDate, time: w.startTime });
  }
  if (w.phase === 'after') return T.quizAfterStream;
  return status === 'finished' ? T.quizFinished : T.quizIdle;
}

async function cmdQuiz(chatId: number, user: BotUser) {
  if (!hasFunAccess(user)) return void (await sendFunLocked(chatId, user));
  const { getQuizState } = await import('./storage.js');
  const { publicState } = await import('./quiz.js');
  const state = await getQuizState();
  const pub = publicState(state);
  const scores = await quizLeaderboardText(user.tgId);

  if (pub.status === 'running') {
    // Тримаємо режим «квіз» навіть коли час поточного питання вийшов — щоб на
    // наступне питання можна було відповідати одразу, без повторного кліку.
    if (user.pendingAction !== 'quiz') {
      await patchUser(user.tgId, { pendingAction: 'quiz' });
      user.pendingAction = 'quiz';
    }
    const head = pub.open
      ? fmt(T.quizActive, { index: pub.qIndex + 1, total: pub.total, seconds: pub.secondsLeft })
      : fmt(T.quizClosed, { index: pub.qIndex + 1 });
    await sendMessage(chatId, `${head}\n\n${scores}`, { reply_markup: mainMenuKeyboard(user) });
    return;
  }

  if (user.pendingAction === 'quiz') {
    await patchUser(user.tgId, { pendingAction: '' });
    user.pendingAction = '';
  }
  const head = await quizOffAirText(pub.status === 'finished' ? 'finished' : 'idle');
  await sendMessage(chatId, `${head}\n\n${scores}`, { reply_markup: mainMenuKeyboard(user) });
}

async function processQuizAnswer(chatId: number, user: BotUser, rawText: string) {
  if (!hasFunAccess(user)) {
    await patchUser(user.tgId, { pendingAction: '' });
    user.pendingAction = '';
    return void (await sendFunLocked(chatId, user));
  }
  const { submitQuizAnswer } = await import('./quiz.js');
  const result = await submitQuizAnswer(user.tgId, user.displayName, rawText);
  switch (result.kind) {
    case 'win':
      await sendMessage(chatId, fmt(T.quizWin, { points: result.points, total: result.total }));
      return;
    case 'correct_late':
      await sendMessage(chatId, T.quizCorrectLate);
      return;
    case 'wrong':
      await sendMessage(chatId, T.quizWrong);
      return;
    case 'too_late':
      await sendMessage(chatId, fmt(T.quizTooLate, { index: result.qIndex + 1 }));
      return;
    case 'not_running':
    default: {
      // Вікторина скінчилась (або ще не почалась) — виходимо з режиму, щоб текст
      // користувача знову йшов у звичайний потік (відповіді на справу тощо).
      await patchUser(user.tgId, { pendingAction: '' });
      user.pendingAction = '';
      const head = await quizOffAirText('idle');
      await sendMessage(chatId, head, { reply_markup: mainMenuKeyboard(user) });
    }
  }
}

// ---------- АРХІВНИЙ СТЕНДАП ----------
// Тема — на екрані стріму. У боті лише дві дії: записатися в чергу на виступ
// і лайкнути того, хто зараз на сцені. Бали спільні з вікториною.

function standupKeyboard(opts: { canSignUp: boolean; canLike: boolean }): any {
  const rows: any[] = [];
  if (opts.canSignUp) rows.push([{ text: T.standupReadyButton, callback_data: 'su:ready' }]);
  if (opts.canLike) rows.push([{ text: T.standupLikeButton, callback_data: 'su:like' }]);
  rows.push([{ text: T.standupRefreshButton, callback_data: 'su:refresh' }]);
  return { inline_keyboard: rows };
}

// Текст+inline-кнопки поточного стану стендапу для конкретного користувача.
// Markup завжди inline (нижнє reply-меню persistent — його чіпати не треба,
// інакше editMessageText не зможе перемалювати повідомлення).
async function standupView(user: BotUser): Promise<{ text: string; markup: any }> {
  const tgId = user.tgId;
  const { getStandupState, listStandupSignups, countStandupVotes } = await import('./storage.js');
  const { publicState } = await import('./standup.js');
  const { streamWindow } = await import('./quiz.js');
  const state = await getStandupState();
  const pub = publicState(state);

  if (pub.status !== 'running') {
    const w = streamWindow();
    let head: string;
    if (w.phase === 'before') head = fmt(T.standupBeforeStream, { date: w.startDate, time: w.startTime });
    else if (w.phase === 'after') head = T.standupAfterStream;
    else head = pub.status === 'finished' ? T.standupFinished : T.standupIdle;
    const scores = await quizLeaderboardText(tgId);
    return { text: `${head}\n\n${scores}`, markup: { inline_keyboard: [] } };
  }

  const mine = await getStandupSignupSafe(state.sessionId, state.qIndex, tgId);
  const canSignUp = pub.signupOpen && !mine;

  // Кнопку лайку тримаємо в меню весь час, поки стендап іде, а не лише коли
  // хтось на сцені: повідомлення в чаті статичне і встигає застаріти (ведучий
  // викликає людину вже після того, як бот намалював екран). Чи зарахувати лайк —
  // вирішує сервер у момент кліку, тож фальшивих голосів це не додає.
  const canLike = pub.performerTgId !== tgId;

  if (pub.phase === 'performing' && pub.performerTgId) {
    const [signups, votes] = await Promise.all([
      listStandupSignups(state.sessionId, state.qIndex),
      countStandupVotes(state.sessionId, state.qIndex),
    ]);
    const performer = signups.find(s => s.tgId === pub.performerTgId);
    const onStageIsMe = pub.performerTgId === tgId;
    const text = onStageIsMe
      ? T.standupYouOnStage
      : fmt(T.standupOnStage, {
          name: escapeHtml(performer?.displayName || '—'),
          index: pub.qIndex + 1,
          likes: votes[pub.performerTgId] || 0,
        });
    // Не записаним пояснюємо, чому кнопки «Готовий жартувати» вже немає.
    const note = !mine && !onStageIsMe ? `\n\n${T.standupSignupClosed}` : '';
    return { text: text + note, markup: standupKeyboard({ canSignUp, canLike }) };
  }

  const text = fmt(T.standupThinking, {
    index: pub.qIndex + 1,
    total: pub.total,
    seconds: pub.secondsLeft,
  });
  const tail = mine ? `\n\n${T.standupSignedUp}` : '';
  return { text: text + tail, markup: standupKeyboard({ canSignUp, canLike }) };
}

async function getStandupSignupSafe(sessionId: string, qIndex: number, tgId: string) {
  if (!sessionId) return null;
  const { getStandupSignup } = await import('./storage.js');
  return getStandupSignup(sessionId, qIndex, tgId);
}

async function cmdStandup(chatId: number, user: BotUser) {
  if (!hasFunAccess(user)) return void (await sendFunLocked(chatId, user));
  const view = await standupView(user);
  await sendMessage(chatId, view.text, { reply_markup: view.markup });
}

// Обробка inline-кнопок стендапу: su:ready | su:like | su:refresh.
async function handleStandupCallback(cb: any, user: BotUser, data: string) {
  const chatId = cb.message.chat.id;
  // Кнопки могли лишитись у старому повідомленні — перевіряємо поріг і тут.
  if (!hasFunAccess(user)) {
    await answerCallbackQuery(cb.id, 'Розділ ще закритий');
    await sendFunLocked(chatId, user);
    return;
  }
  const messageId = cb.message?.message_id;
  const { signUp, vote } = await import('./standup.js');

  let notice = '';
  if (data === 'su:ready') {
    const res = await signUp(user.tgId, user.displayName, !!user.photoFileId);
    notice =
      res.kind === 'ok'
        ? 'Ти в черзі!'
        : res.kind === 'already'
          ? 'Ти вже в черзі'
          : res.kind === 'performed'
            ? 'Ти вже виступав у цьому раунді'
            : res.kind === 'late'
              ? 'Запізнився — виступи вже почались'
              : 'Зараз записатися не можна';
  } else if (data === 'su:like') {
    const res = await vote(user.tgId);
    notice =
      res.kind === 'ok'
        ? 'Зараховано! 😂'
        : res.kind === 'duplicate'
          ? 'Ти вже лайкнув цей виступ'
          : res.kind === 'self'
            ? 'Себе лайкати не можна 🙂'
            : res.kind === 'nobody'
              ? 'Зараз на сцені нікого — почекай'
              : 'Голосування за цей виступ закрито';
  }
  await answerCallbackQuery(cb.id, notice || undefined);

  // Перемальовуємо повідомлення актуальним станом (нова кількість лайків,
  // інший виступаючий тощо). Telegram ігнорує edit з ідентичним текстом — не біда.
  const view = await standupView(user);
  try {
    await editMessageText(chatId, messageId, view.text, { reply_markup: view.markup });
  } catch {
    await sendMessage(chatId, view.text, { reply_markup: view.markup });
  }
}

async function cmdSettings(chatId: number, user: BotUser) {
  await sendMessage(chatId, fmt(T.settingsHeader, { name: escapeHtml(user.displayName || '—') }), {
    reply_markup: settingsMenuKeyboard(),
  });
}

async function processRenameInput(chatId: number, user: BotUser, rawText: string) {
  const name = rawText.trim().slice(0, 32);
  if (!name) {
    await sendMessage(chatId, T.namePromptInvalid, {
      reply_markup: settingsRenameCancelKeyboard(),
    });
    return;
  }
  // Захист від випадкового кліку по кнопці меню — її текст не може бути імʼям.
  const menuTexts = new Set([
    T.menuNext, T.menuStats, T.menuProgress, T.menuLeaderboard, T.menuHallOfFame, T.oldMenuLeaderboard,
    T.menuPause, T.menuResume, T.menuHelp, T.menuSettings, T.menuFun, T.menuQuiz, T.menuStandup, T.menuSite, T.menuVillain,
  ]);
  if (menuTexts.has(rawText.trim())) {
    await sendMessage(chatId, T.nameIsMenuButton || T.namePromptInvalid, {
      reply_markup: settingsRenameCancelKeyboard(),
    });
    return;
  }
  // Те саме правило унікальності, що й при першій реєстрації.
  // Без getAllUsers — case-insensitive пошук по display_name через .ilike + neq tg_id.
  const { userExistsByDisplayNameCi } = await import('./storage.js');
  const taken =
    name.toLowerCase() !== (user.displayName || '').toLowerCase() &&
    (await userExistsByDisplayNameCi(name, user.tgId));
  if (taken) {
    await sendMessage(chatId, fmt(T.nameTaken, { name }), {
      reply_markup: settingsRenameCancelKeyboard(),
    });
    return;
  }
  const updated: BotUser = { ...user, displayName: name, pendingAction: '' };
  await Promise.all([
    upsertUser(updated, user.rowIndex),
    sendMessage(chatId, fmt(T.settingsRenameSaved, { name: escapeHtml(name) }), {
      reply_markup: mainMenuKeyboard(updated),
    }),
  ]);
}

// --------- Профіль ---------
async function sendProfileMenu(chatId: number | string, user: BotUser) {
  const text = fmt(T.profileMenuHeader, {
    name: escapeHtml(user.displayName || '—'),
    city: user.city ? escapeHtml(user.city) : T.profileFieldEmpty,
    photoStatus: user.photoFileId ? T.profilePhotoSet : T.profilePhotoNone,
    facebook: user.facebookUrl ? T.profileFieldHidden : T.profileFieldEmpty,
    contact: user.phoneNumber ? T.profileFieldHidden : T.profileFieldEmpty,
  });
  await sendMessage(chatId, text, { reply_markup: profileMenuKeyboard() });
}

async function processProfileCityInput(chatId: number, user: BotUser, rawText: string) {
  const v = rawText.trim().slice(0, 80);
  if (!v) {
    await sendMessage(chatId, T.profileCityPrompt, {
      reply_markup: profileEditCancelKeyboard('city', !!user.city),
    });
    return;
  }
  // Чистимо «область» — лишаємо тільки перший токен (на випадок, якщо ввели «Київ, Київська»).
  const city = v.split(/[,/]/).map(s => s.trim()).filter(Boolean)[0] || '';
  await Promise.all([
    patchUser(user.tgId, { city, region: '', pendingAction: '' }),
    sendMessage(chatId, T.profileCitySaved, {
      reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
    }),
  ]);
}

async function processProfileFacebookInput(chatId: number, user: BotUser, rawText: string) {
  const v = rawText.trim();
  if (!v) {
    await sendMessage(chatId, T.profileFacebookPrompt, {
      reply_markup: profileEditCancelKeyboard('facebook', !!user.facebookUrl),
    });
    return;
  }
  // Дозволяємо facebook.com, fb.com, m.facebook.com. Якщо без схеми — додамо https://.
  let url = v.slice(0, 256);
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const ok = /^https:\/\/(www\.|m\.)?(facebook|fb)\.com\/.+/i.test(url);
  if (!ok) {
    await sendMessage(chatId, T.profileFacebookInvalid, {
      reply_markup: profileEditCancelKeyboard('facebook', !!user.facebookUrl),
    });
    return;
  }
  await Promise.all([
    patchUser(user.tgId, { facebookUrl: url, pendingAction: '' }),
    sendMessage(chatId, T.profileFacebookSaved, {
      reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
    }),
  ]);
}

// Очищення поля по кліку «🗑 Видалити».
async function processProfileClear(
  chatId: number | string,
  user: BotUser,
  field: string
): Promise<void> {
  let patch: any = { pendingAction: '' };
  let confirm = '';
  let already = false;
  if (field === 'city') {
    if (!user.city && !user.region) already = true;
    patch.city = '';
    patch.region = '';
    confirm = T.profileCityCleared;
  } else if (field === 'facebook') {
    if (!user.facebookUrl) already = true;
    patch.facebookUrl = '';
    confirm = T.profileFacebookCleared;
  } else if (field === 'photo') {
    if (!user.photoFileId) already = true;
    patch.photoFileId = '';
    patch.photoMessageId = '';
    confirm = T.profilePhotoCleared;
  } else if (field === 'contact') {
    if (!user.phoneNumber) already = true;
    patch.phoneNumber = '';
    confirm = T.profileContactCleared;
  } else {
    return;
  }
  if (already) {
    await sendMessage(chatId, T.profileNothingToDelete, {
      reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
    });
    return;
  }
  await Promise.all([
    patchUser(user.tgId, patch),
    sendMessage(chatId, confirm, {
      reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
    }),
  ]);
}

async function processProfilePhotoInput(chatId: number, user: BotUser, photoSizes: any[]) {
  // Беремо найбільшу розмірність — остання у масиві.
  const biggest = photoSizes[photoSizes.length - 1];
  const fileId: string = biggest?.file_id || '';
  if (!fileId) {
    await sendMessage(chatId, T.profilePhotoNotPhoto, { reply_markup: profileEditCancelKeyboard() });
    return;
  }
  // Повторно вантажимо у приватний канал, щоб мати власне message_id (адмін зможе перейти).
  // Підпис — короткі публічні дані юзера.
  const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
  let photoMessageId = '';
  if (channelId) {
    try {
      const caption =
        `👤 Профіль\n` +
        `tg_id: <code>${escapeHtml(user.tgId)}</code>\n` +
        `Імʼя: ${escapeHtml(user.displayName || '—')}\n` +
        (user.city ? `Місто: ${escapeHtml(user.city)}\n` : '') +
        (user.tgUsername ? `Username: @${escapeHtml(user.tgUsername)}\n` : '');
      const res = await sendPhotoByFileId(channelId, fileId, caption);
      const arr = res?.photo || [];
      const newFid = arr.length ? arr[arr.length - 1].file_id : fileId;
      photoMessageId = String(res?.message_id || '');
      await patchUser(user.tgId, {
        photoFileId: newFid,
        photoMessageId,
        pendingAction: '',
      });
    } catch (e) {
      console.error('profile photo channel upload failed', e);
      // Fallback — збережемо хоча б отриманий file_id, щоб юзер міг показати аватар.
      await patchUser(user.tgId, { photoFileId: fileId, pendingAction: '' });
    }
  } else {
    await patchUser(user.tgId, { photoFileId: fileId, pendingAction: '' });
  }
  await sendMessage(chatId, T.profilePhotoSaved, {
    reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
  });
}

async function processProfileContactInput(chatId: number, user: BotUser, contact: any) {
  // Для безпеки приймаємо лише власний контакт юзера. Якщо поділилися чужим — ігноруємо.
  const sharedUserId = contact?.user_id ? String(contact.user_id) : '';
  if (sharedUserId && sharedUserId !== user.tgId) {
    await sendMessage(chatId, 'Поділіться, будь ласка, своїм контактом, а не чужим.', {
      reply_markup: profileContactReplyKeyboard(),
    });
    return;
  }
  const phone = String(contact?.phone_number || '').trim();
  if (!phone) {
    await sendMessage(chatId, T.profileContactPrompt, {
      reply_markup: profileContactReplyKeyboard(),
    });
    return;
  }
  await Promise.all([
    patchUser(user.tgId, { phoneNumber: phone, pendingAction: '' }),
    sendMessage(chatId, T.profileContactSaved, {
      reply_markup: mainMenuKeyboard({ ...user, pendingAction: '' }),
    }),
  ]);
}

// --------- dispatch / question flow ---------

export async function dispatchCaseToUser(
  tgId: string,
  // ignorePaused=true — ручний виклик (кнопка «Нова справа») іґнорує статус paused.
  // Опція «Зупинити розсилку» — тільки для авторозсилок за розкладом.
  ignorePaused = false,
  // forceHard=true — примусово складна справа (юзер прийняв пропозицію «хочеш складну?»).
  forceHard = false,
  // excludeCaseId — справа, чий сабміт ще в польоті: RPC-фільтр «не сабмітив» її
  // ще не бачить, тож без явного виключення видали б її ж повторно.
  excludeCaseId?: string,
  // Ще не доставлене «Обробляю…» (cmdNext): читання з БД ідуть паралельно з ним,
  // а перед першим власним повідомленням чекаємо, щоб не обігнати його в чаті.
  pendingNotice?: Promise<unknown>,
  // false — ШІ-справу для цієї людини вже шукали (cmdNext) або просили саме складну.
  tryAi = !forceHard
): Promise<boolean> {
  if (tryAi) {
    const u = await getUser(tgId);
    if (!u || u.banned || (!ignorePaused && u.status !== 'active')) return false;
    if (await dispatchAiCase(u, '', !ignorePaused)) return true;
  }
  // Паралельні незалежні читання.
  const [user, next, questions] = await Promise.all([
    getUser(tgId),
    selectNextCaseForUser(tgId, { forceHard, excludeCaseId }),
    getQuestions(),
  ]);
  if (!user) return false;
  if (user.banned) return false; // забаненим (перевірка доброчесності) не розсилаємо
  if (!ignorePaused && user.status !== 'active') return false;
  if (!next) {
    // Просили складну, але її немає — фолбек на звичайну (без «справ немає»).
    if (forceHard) return dispatchCaseToUser(tgId, ignorePaused, false, excludeCaseId, pendingNotice, false);
    await pendingNotice;
    await sendMessage(tgId, T.noCasesLeft);
    return false;
  }
  if (questions.length === 0) return false;

  // Один PATCH лише потрібних колонок (не upsert усього рядка: той переписав би
  // total_points значенням, прочитаним на початку апдейту).
  // Лічильник «справ від останньої пропозиції складної» — рахуємо будь-яку видану
  // справу юзерам, що НЕ отримують складні (для «кожну 20-ту пропонуємо складну»).
  const dispatchedPatch: Partial<BotUser> = {
    lastDispatchedCaseId: next.caseId,
    lastDispatchedAt: nowIsoUtc(),
    ...(!LEGACY || user.sendHardCases ? {} : { casesSinceHardOffer: (user.casesSinceHardOffer || 0) + 1 }),
  };

  // Спочатку фото — щоб користувач бачив документ ДО першого питання.
  // Під фото — кнопка «Показати опис» (PDF архівного опису) + дисклеймер.
  // AI-кнопку даємо лише у flow створення опису (не у collab-перегляді чужого варіанту).
  // Collab-лок ставимо паралельно з надсиланням фото (раніше — послідовно після):
  // це два незалежні мережеві виклики, а лок так стає навіть раніше.
  const isRecognition = !(next.mode === 'collaborative' && next.confirmationsCount > 0);
  const lockP = next.mode === 'collaborative'
    ? getCollabLockMinutes().then(m => lockCase(next.caseId, tgId, m))
    : Promise.resolve();
  await pendingNotice;
  await Promise.all([
    sendCasePhotoWithOpys(tgId, next, isRecognition ? next.caseId : undefined),
    lockP,
  ]);

  // ----- Collab-режим: якщо вже є current версія, показуємо preview замість опитування. -----
  if (next.mode === 'collaborative' && next.confirmationsCount > 0) {
    const summary = buildSummary(questions, next.currentAnswers);
    await Promise.all([
      setSession({
        tgId,
        caseId: next.caseId,
        // У previewing зберігаємо current_answers, щоб edit міг почати з них.
        answersJson: JSON.stringify(next.currentAnswers),
        currentQ: 0,
        startedAt: nowIsoUtc(),
        updatedAt: nowIsoUtc(),
        state: 'previewing',
        mode: next.mode,
      }),
      patchUser(tgId, dispatchedPatch),
      sendMessage(tgId, summary, { reply_markup: keyboardForCollabPreview() }),
    ]);
    return true;
  }

  // ----- Звичайний flow (parallel або collab без current версії — creation). -----
  await Promise.all([
    setSession({
      tgId,
      caseId: next.caseId,
      answersJson: '[]',
      currentQ: 0,
      startedAt: nowIsoUtc(),
      updatedAt: nowIsoUtc(),
      state: 'asking',
      mode: next.mode,
    }),
    patchUser(tgId, dispatchedPatch),
    askQuestion(tgId, questions, 0),
  ]);
  return true;
}

// Промт для Gemini: витягни значення полів у фіксованому порядку → JSON-масив.
// Поле «Коментар розпізнавача» (роль 'notes') не просимо — виключаємо з інструкції.
// includedIdx — індекси питань, що увійшли до промту (для мапінгу відповіді назад).
function buildRecognitionPrompt(questions: TableColumn[]): { prompt: string; includedIdx: number[] } {
  const includedIdx = questions.map((_, i) => i).filter(i => !isCommentField(questions[i]));
  const list = includedIdx.map((qi, k) => `${k + 1}. ${questions[qi].label}`).join('\n');
  const prompt =
    'На зображенні — один запис із аркуша архівного опису (одна справа). ' +
    'Витягни значення для таких полів, у цьому порядку:\n' +
    list +
    '\n\nПравила запису чисел:\n' +
    '• Усі числа записуй арабськими цифрами (1, 2, 3…).\n' +
    '• ВИНЯТОК — номер століття: його лишай як на зображенні — римськими (напр. XIX) або арабськими цифрами.\n' +
    `\nПоверни ЛИШЕ JSON-масив рядків — рівно ${includedIdx.length} елемент(и), ` +
    'по одному значенню на поле у вказаному порядку. ' +
    'Якщо значення не видно або його немає — порожній рядок "". Без жодних пояснень.';
  return { prompt, includedIdx };
}

// Парсить відповідь Gemini у масив відповідей довжини count. null — якщо не JSON-масив.
function parseAiAnswers(raw: string, count: number): string[] | null {
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const data = JSON.parse(cleaned);
    const arr: any[] | null = Array.isArray(data)
      ? data
      : Array.isArray(data?.fields)
        ? data.fields
        : null;
    if (!arr) return null;
    const out: string[] = [];
    // Та сама нормалізація пробілів, що й для ручних відповідей у processAnswer.
    for (let i = 0; i < count; i++) out.push(String(arr[i] ?? '').trim().replace(/\s+/g, ' '));
    return out;
  } catch {
    return null;
  }
}

// AI-розпізнавання справи ключами користувача. Результат → стандартна картка
// підтвердження (state 'confirming'): далі користувач підтверджує / виправляє / пропускає.
async function handleAiRecognition(chatId: number, tgId: string, caseId: string) {
  const [keys, session, questions, cse, modelChoice] = await Promise.all([
    getUserGeminiKeys(tgId),
    getSession(tgId),
    getQuestions(),
    getCase(caseId),
    getUserGeminiModel(tgId),
  ]);

  if (keys.length === 0) {
    await sendMessage(chatId, T.aiNoKeys, {
      reply_markup: { inline_keyboard: [[{ text: T.aiAddKeyButton, callback_data: 'settings:keys' }]] },
    });
    return;
  }
  // Розпізнаємо лише в межах активної сесії саме цієї справи (інакше — застаріла кнопка).
  if (!session || session.caseId !== caseId) {
    await sendMessage(chatId, T.sessionExpired);
    return;
  }
  if (!cse || !cse.tgFileId) {
    await sendMessage(chatId, T.aiImageGone);
    return;
  }
  if (questions.length === 0) return;

  await sendMessage(chatId, T.aiRecognizing);

  let img: { base64: string; mime: string } | null;
  try {
    img = await downloadTelegramFileBase64(cse.tgFileId);
  } catch (e) {
    console.error('[aiocr] download failed', e);
    img = null;
  }
  if (!img) {
    await sendMessage(chatId, T.aiImageGone);
    return;
  }

  const { prompt, includedIdx } = buildRecognitionPrompt(questions);
  const model = resolveGeminiModelId(modelChoice);

  let raw: string;
  try {
    const res = await recognizeWithRotation(keys, img.base64, img.mime, prompt, model);
    raw = res.text;
  } catch (e) {
    if (e instanceof AllKeysExhaustedError) {
      await sendMessage(chatId, T.aiExhausted);
    } else if (e instanceof NoValidKeyError) {
      // Показуємо технічну деталь помилки Gemini — для діагностики.
      const detail = e.detail ? `\n\n<code>${escapeHtml(e.detail)}</code>` : '';
      await sendMessage(chatId, T.aiFailed + detail);
    } else {
      console.error('[aiocr] recognize failed', e);
      await sendMessage(chatId, T.aiFailed);
    }
    return;
  }

  const aiArr = parseAiAnswers(raw, includedIdx.length);
  if (!aiArr) {
    await sendMessage(chatId, T.aiBadResponse);
    return;
  }
  // Мапимо відповідь назад на повні позиції питань; поле «Коментар» лишаємо порожнім.
  const answers: string[] = new Array(questions.length).fill('');
  includedIdx.forEach((qi, k) => { answers[qi] = aiArr[k] ?? ''; });

  // Переходимо до підтвердження. У стані 'confirming' ручний ввід уже блокується
  // (processAnswer віддає підказку натиснути кнопку) — як і вимагалось.
  const next: BotSession = {
    ...session,
    answersJson: JSON.stringify(answers),
    currentQ: questions.length - 1,
    state: 'confirming',
    updatedAt: nowIsoUtc(),
  };
  await setSession(next, session.rowIndex);
  await resendCasePhoto(chatId, caseId);
  await sendMessage(chatId, buildSummary(questions, answers), {
    reply_markup: keyboardForConfirm(),
  });
  await sendMessage(chatId, T.aiReviewHint);
}

function pickRandom<T>(arr: T[]): T | undefined {
  if (!arr || arr.length === 0) return undefined;
  return arr[Math.floor(Math.random() * arr.length)];
}

// Надсилає випадкове привітання перед розсилкою справи за розкладом.
// Викликається з cron-tick перед dispatchCaseToUser.
export async function sendScheduledGreeting(tgId: string): Promise<void> {
  const greeting = pickRandom(telegramBotConfig.scheduledGreetings);
  if (!greeting) return;
  await sendMessage(tgId, greeting);
}

async function askQuestion(
  chatId: number | string,
  questions: TableColumn[],
  index: number,
  prefilledAnswer?: string
) {
  const q = questions[index];
  if (!q) {
    console.warn('[askQuestion] no question at index', { chatId, index, total: questions.length });
    return;
  }
  const hasPrefill = !!(prefilledAnswer && prefilledAnswer.trim());
  await sendMessage(chatId, questionPromptText(q, index, questions.length), {
    reply_markup: keyboardForQuestion(index, hasPrefill),
  });
  if (hasPrefill) {
    // Підказка для копіювання + сама поточна відповідь окремим повідомленням
    // (на мобілці long-press → Copy → вставити у поле і відредагувати).
    await sendMessage(
      chatId,
      '💡 Поточна відповідь нижче. Затисніть її → Скопіювати → вставте у поле вводу і відредагуйте. Або тисніть «Залишити поточну» щоб не міняти.'
    );
    await sendMessage(chatId, prefilledAnswer!);
  }
}

async function processAnswer(chatId: number, tgId: string, session: BotSession, text: string) {
  // Сабміт у процесі — текст не є відповіддю на питання, інакше setSession нижче
  // «воскресив» би сесію, яку сабміт от-от видалить.
  if (session.state === 'submitting') {
    await sendMessage(chatId, T.alreadySavingNotice);
    return;
  }
  if (session.state === 'confirming') {
    await sendMessage(chatId, 'Натисніть кнопку Підтвердити або Виправити.');
    return;
  }
  if (session.state === 'previewing') {
    await sendMessage(chatId, 'Натисніть Підтвердити, Редагувати або Скасувати.');
    return;
  }

  const questions = await getQuestions();
  const answers: string[] = JSON.parse(session.answersJson || '[]');
  const q = questions[session.currentQ];
  if (!q) return;

  const err = validateAnswer(q.role, text);
  if (err) {
    await sendMessage(chatId, err);
    return;
  }

  // Схлопуємо послідовні пробіли/переноси в один — відповіді це однорядкові
  // значення полів, подвійні пробіли в них лише сміття від копіпасти.
  answers[session.currentQ] = text.trim().replace(/\s+/g, ' ');
  const nextIndex = session.currentQ + 1;

  // Якщо це режим редагування одного поля — після відповіді одразу
  // повертаємось до підтвердження зі зведенням.
  if (session.state === 'editing') {
    const next: BotSession = {
      ...session,
      answersJson: JSON.stringify(answers),
      state: 'confirming',
      updatedAt: nowIsoUtc(),
    };
    await resendCasePhoto(chatId, session.caseId);
    await Promise.all([
      setSession(next, session.rowIndex),
      sendMessage(chatId, buildSummary(questions, answers), {
        reply_markup: keyboardForConfirm(),
      }),
    ]);
    return;
  }

  if (nextIndex >= questions.length) {
    const next: BotSession = {
      ...session,
      answersJson: JSON.stringify(answers),
      currentQ: questions.length - 1,
      state: 'confirming',
      updatedAt: nowIsoUtc(),
    };
    await resendCasePhoto(chatId, session.caseId);
    await Promise.all([
      setSession(next, session.rowIndex),
      sendMessage(chatId, buildSummary(questions, answers), {
        reply_markup: keyboardForConfirm(),
      }),
    ]);
  } else {
    const next: BotSession = {
      ...session,
      answersJson: JSON.stringify(answers),
      currentQ: nextIndex,
      updatedAt: nowIsoUtc(),
    };
    await Promise.all([
      setSession(next, session.rowIndex),
      askQuestion(chatId, questions, nextIndex),
    ]);
  }
}

async function confirmAndSubmit(
  chatId: number,
  tgId: string,
  session: BotSession,
  questions: TableColumn[],
  answers: string[]
) {
  // user і case — паралельно
  const [user, cse] = await Promise.all([getUser(tgId), getCase(session.caseId)]);
  if (!user) return;
  if (!cse) {
    await sendMessage(chatId, 'Справу видалено. Скасовано.');
    await deleteSession(tgId, session.caseId);
    return;
  }

  // Collab-режим: розгалуження на create vs edit.
  if (cse.mode === 'collaborative') {
    const alreadyEdit = await hasUserTouchedCase(cse.caseId, tgId);
    // Без події юзера це розпізнавання з нуля (правка пише 'edit' ще на кнопці
    // «Редагувати»). Якщо справа на момент сабміту вже МАЄ версію — хтось інший
    // устиг розпізнати її, поки юзер відповідав (лок протух). Тоді не перезаписуємо
    // його роботу мовчки, а показуємо перевірку/пропозицію іншої. Стан сесії тут
    // не перевіряємо: сабміт завжди йде з 'confirming'/'editing', не з 'asking'.
    if (!alreadyEdit && cse.confirmationsCount > 0) {
      return handleCaseStolenWhileAnswering(chatId, tgId, cse, questions);
    }
    return collabSubmit(chatId, tgId, cse, user, questions, answers, alreadyEdit);
  }

  const sourceLinkEnabled = telegramBotConfig.sheets.sourceLink.mode !== 'none';
  const sourceLink = sourceLinkEnabled ? buildSourceLink(cse) : '';

  // Спочатку записуємо submission, потім інше паралельно. ВАЖЛИВО:
  // recomputeCaseSubmissionCount читає кількість submissions з БД — якщо запустити
  // паралельно з appendSubmission, він побачить стару кількість і лічильник
  // зросте на 1 менше за фактичне. Через це справи з 3 підтвердженнями могли
  // залишатися "open" з count=2.
  const today = kyivDateString();
  await appendSubmission({
    caseId: cse.caseId,
    tgId,
    displayName: user.displayName,
    answers: questions.map((_, i) => answers[i] ?? ''),
    sourceLink,
    archive: cse.archive,
    fund: cse.fund,
    opys: cse.opys,
    sprava: cse.sprava,
    sourcePdf: cse.sourcePdf,
    page: cse.page,
  });
  const [, newCaseCount, todayCount, todayDone] = await Promise.all([
    // Умовно (по case_id): якщо юзер уже встиг узяти нову справу через «Нова
    // справа», рядок сесії тепер про неї — його не чіпаємо.
    deleteSession(tgId, session.caseId),
    recomputeCaseSubmissionCount(cse.caseId, cse.targetSubmissions),
    incDailyCount(tgId, today),
    getTodayProcessedCases(),
  ]);
  const target = cse.targetSubmissions ?? telegramBotConfig.cases.targetSubmissions;
  if (newCaseCount >= target) {
    try {
      const { maybeAnnounceDescriptionDone } = await import('./groupAnnounce.js');
      await maybeAnnounceDescriptionDone(cse.archive, cse.fund, cse.opys);
    } catch (e) {
      console.error('maybeAnnounceDescriptionDone (tg-parallel) failed', e);
    }
  }

  const pts = computePointsForToday(todayCount, cse.pointsRecognition ?? undefined);
  const prevPts = todayCount > 1 ? computePointsForToday(todayCount - 1, cse.pointsRecognition ?? undefined) : { multiplier: 1 };
  // Марафон: розпізнавання (parallel-сабміт). Коефіцієнт — поверх денного множника.
  const bonus = applyMarathonBonus(pts.pointsEarned, 'recognition');
  const earned = bonus.points;
  const newTotal = Math.round((user.totalPoints + earned) * 100) / 100;

  // Мотиваційне повідомлення:
  // • при переході в tier1 або tier2 (множник зріс) — одне повідомлення з відповідного списку;
  // • на найвищому рівні (tier2) — повідомлення після КОЖНОГО підтвердження.
  const cfgPts = telegramBotConfig.points;
  const tierMsgs = telegramBotConfig.tierMessages;
  let tierMsg: string | undefined;
  const reachedTier2 = pts.multiplier === cfgPts.tier2.multiplier;
  const reachedTier1Now =
    pts.multiplier === cfgPts.tier1.multiplier && prevPts.multiplier !== cfgPts.tier1.multiplier;
  if (reachedTier2) {
    tierMsg = pickRandom(tierMsgs.tier2);
  } else if (reachedTier1Now) {
    tierMsg = pickRandom(tierMsgs.tier1);
  }

  let finalText = fmt(T.pointsEarned, {
    points: earned,
    todayCount,
    total: newTotal,
    todayDone,
    goal: telegramBotConfig.cases.dailyGoal,
  });
  if (bonus.marathon) {
    finalText += '\n' + fmt(T.marathonConfirmLine, {
      name: bonus.marathon.name,
      coef: bonus.marathon.coefficient,
    });
  }
  await Promise.all([
    upsertUser(
      { ...user, totalPoints: newTotal, consecutiveMisses: 0 },
      user.rowIndex
    ),
    // Місячний рейтинг: ті самі бали — у рядок поточного київського місяця.
    incMonthlyPoints(kyivMonthString(), tgId, earned, user.displayName),
    // Фінальний текст — НОВИМ повідомленням, без спроби редагувати «Зберігаю…»:
    // те несе нижнє меню (reply keyboard), а такі повідомлення Telegram редагувати
    // не дає («message can't be edited») — edit падав щоразу й лише додавав запит.
    sendMessage(chatId, finalText, { reply_markup: mainMenuKeyboard(user) }),
  ]);

  if (tierMsg) {
    await sendMessage(chatId, tierMsg);
  }

  await evaluateBadges({
    chatId,
    tgId,
    totalPoints: newTotal,
    todayCount,
    badgesSeededAt: user.badgesSeededAt,
  });
}

// Поки юзер відповідав на питання (сесія 'asking' — справа була порожня на момент
// видачі), хтось інший устиг розпізнати ту саму справу (лок протух і бот віддав
// її далі). Не перезаписуємо чужу роботу мовчки: показуємо перевірку поточної
// версії (якщо справа ще не завершена) або пропонуємо взяти іншу (якщо завершена).
async function handleCaseStolenWhileAnswering(
  chatId: number,
  tgId: string,
  cse: BotCase,
  questions: TableColumn[]
) {
  if (cse.status === 'done') {
    await Promise.all([deleteSession(tgId, cse.caseId), sendMessage(chatId, T.caseStolenDone)]);
    return;
  }
  // Поки сабміт летів, юзер міг устигнути взяти нову справу («Нова справа» під час
  // 'submitting') — тоді рядок сесії вже про неї, і setSession нижче перезаписав би
  // її прев'ю старої. Юзер уже рухається далі — тихо виходимо.
  const cur = await getSession(tgId);
  if (cur && cur.caseId !== cse.caseId) return;
  const summary = buildSummary(questions, cse.currentAnswers);
  await Promise.all([
    // mode: 'collaborative' → setSession сам продовжить лок за юзером на цю справу.
    setSession({
      tgId,
      caseId: cse.caseId,
      answersJson: JSON.stringify(cse.currentAnswers),
      currentQ: 0,
      startedAt: nowIsoUtc(),
      updatedAt: nowIsoUtc(),
      state: 'previewing',
      mode: cse.mode,
    }),
    sendMessage(chatId, T.caseStolenReview),
    sendMessage(chatId, summary, { reply_markup: keyboardForCollabPreview() }),
  ]);
}

// ----- Collaborative submit: спільна логіка для create і edit. -----
// Викликається з confirmAndSubmit коли case.mode === 'collaborative'.
// alreadyEdit — чи юзер уже фігурує в bot_case_confirmations (порахований раніше
// у confirmAndSubmit, щоб не робити той самий запит двічі).
async function collabSubmit(
  chatId: number,
  tgId: string,
  cse: BotCase,
  user: BotUser,
  questions: TableColumn[],
  answers: string[],
  alreadyEdit: boolean
) {
  const finalAnswers = questions.map((_, i) => answers[i] ?? '');

  if (alreadyEdit) {
    // EDIT: якщо змінився лише «Коментар розпізнавача» (технічне поле) — не рвемо
    // коло підтверджень (лічильник лишається як був); інакше звична поведінка —
    // оновлюємо current_answers і скидаємо лічильник до 1.
    // Перезаписуємо edit-подію зі снапшотом фактичних відповідей (recordCaseEvent
    // при натисканні collab:edit ще не знав, що саме введе користувач).
    const commentOnly = onlyCommentFieldChanged(cse.currentAnswers || [], finalAnswers, questions);
    await Promise.all([
      commentOnly
        ? updateCaseCommentOnly(cse.caseId, finalAnswers)
        : setCaseEdited(cse.caseId, tgId, finalAnswers),
      recordCaseEvent(cse.caseId, tgId, 'edit', finalAnswers),
    ]);
  } else {
    // CREATE: перша версія справи.
    await Promise.all([
      setCaseCreated(cse.caseId, tgId, finalAnswers),
      recordCaseEvent(cse.caseId, tgId, 'create', finalAnswers),
    ]);
    // Описовий пазл: збираємо слова заголовка для фрази дня (тільки на розпізнаванні).
    await collectPuzzleWordsOnCreate(tgId, cse.caseId, questions, finalAnswers);
  }

  // Розпізнавання (create) — 3 бали база; редагування — 1 (це перевірка з правкою).
  // Обидва можуть бути перевизначені per-опис (cse.pointsRecognition/pointsVerification).
  const actionBase = alreadyEdit ? (cse.pointsVerification ?? 1) : (cse.pointsRecognition ?? 3);
  const action: MarathonAction = alreadyEdit ? 'verification' : 'recognition';
  // Розпізнавання/редагування — бали тримаємо як «непідтверджені» до закриття справи.
  await deliverCollabPoints(chatId, tgId, user, /*closed*/ false, actionBase, action, /*held*/ true, cse.caseId);
  await deleteSession(tgId, cse.caseId);
}

// Обробка натискання "Підтвердити" на preview.
async function collabConfirm(
  chatId: number,
  tgId: string,
  caseId: string
) {
  const [user, cse] = await Promise.all([getUser(tgId), getCase(caseId)]);
  if (!user) return;
  if (!cse) {
    await sendMessage(chatId, 'Справу видалено. Скасовано.');
    await deleteSession(tgId, caseId);
    return;
  }
  const min = await getMinConfirmations(cse.targetSubmissions);
  // Снапшот того, що користувач підтвердив — поточні current_answers справи.
  // Клейм ДО інкременту: повторне підтвердження (старе прев'ю, гонитва поза
  // клеймом сесії) не рахується в confirmations_count і не дає балів удруге.
  if (!(await claimConfirmEvent(caseId, tgId, cse.currentAnswers || []))) {
    await deleteSession(tgId, caseId);
    await sendMessage(chatId, T.alreadyConfirmedCase, { reply_markup: mainMenuKeyboard(user) });
    return;
  }
  const { closed } = await confirmCase(caseId, min);
  // Перевірка — 1 бал база (нараховується одразу, не «непідтверджені»).
  await deliverCollabPoints(chatId, tgId, user, closed, cse.pointsVerification ?? 1, 'verification');
  // Справу закрито — розраховуємо непідтверджені бали її розпізнавача/редакторів.
  if (closed) {
    try {
      await settleCaseAtClose(caseId, cse.currentAnswers || []);
    } catch (e) {
      console.error('settleCaseAtClose (tg) failed', e);
    }
  }
  await deleteSession(tgId, caseId);
  // Описовий пазл: зараховуємо слова (для розпізнавача). Чи на кожне підтвердження,
  // чи лише на повне закриття — вирішує config.puzzle.confirmMode.
  await onCollabCaseConfirmed(caseId, closed);
  if (closed) {
    try {
      const { maybeAnnounceDescriptionDone } = await import('./groupAnnounce.js');
      await maybeAnnounceDescriptionDone(cse.archive, cse.fund, cse.opys);
    } catch (e) {
      console.error('maybeAnnounceDescriptionDone (tg-collab) failed', e);
    }
  }
}

// Спільна частина для collab create/edit/confirm: бали, повідомлення.
async function deliverCollabPoints(
  chatId: number,
  tgId: string,
  user: BotUser,
  closed: boolean,
  actionBase: number,
  action: MarathonAction,
  // held=true (розпізнавання/редагування): бали тримаємо як «непідтверджені» до
  // закриття справи — потрібен caseId, на рядок якого їх запишемо.
  held = false,
  caseId?: string
) {
  const today = kyivDateString();
  const [todayCount, todayDone] = await Promise.all([
    incDailyCount(tgId, today),
    getTodayProcessedCases(),
  ]);
  const pts = computePointsForToday(todayCount, actionBase);
  const prevPts = todayCount > 1 ? computePointsForToday(todayCount - 1, actionBase) : { multiplier: 1 };
  // Марафон: коефіцієнт поверх денного множника, якщо ця дія бере участь.
  const bonus = applyMarathonBonus(pts.pointsEarned, action);
  const earned = bonus.points;

  // ----- Непідтверджені бали: записуємо й виходимо (не чіпаємо total/місячний/бейджі) -----
  if (held && caseId) {
    await Promise.all([
      recordPendingPoints(caseId, tgId, earned),
      patchUser(tgId, { consecutiveMisses: 0 }),
    ]);
    const pendingText =
      fmt(T.pointsPending, { points: earned, todayCount, todayDone, goal: telegramBotConfig.cases.dailyGoal }) +
      (bonus.marathon ? '\n' + fmt(T.marathonConfirmLine, { name: bonus.marathon.name, coef: bonus.marathon.coefficient }) : '');
    await sendMessage(chatId, pendingText, { reply_markup: mainMenuKeyboard(user) });
    return;
  }

  const newTotal = Math.round((user.totalPoints + earned) * 100) / 100;

  const cfgPts = telegramBotConfig.points;
  const tierMsgs = telegramBotConfig.tierMessages;
  let tierMsg: string | undefined;
  const reachedTier2 = pts.multiplier === cfgPts.tier2.multiplier;
  const reachedTier1Now =
    pts.multiplier === cfgPts.tier1.multiplier && prevPts.multiplier !== cfgPts.tier1.multiplier;
  if (reachedTier2) tierMsg = pickRandom(tierMsgs.tier2);
  else if (reachedTier1Now) tierMsg = pickRandom(tierMsgs.tier1);

  const finalText =
    fmt(T.pointsEarned, {
      points: earned,
      todayCount,
      total: newTotal,
      todayDone,
      goal: telegramBotConfig.cases.dailyGoal,
    }) +
    (bonus.marathon
      ? '\n' + fmt(T.marathonConfirmLine, {
          name: bonus.marathon.name,
          coef: bonus.marathon.coefficient,
        })
      : '') +
    (closed ? '\n\n✅ Справу зведено — дякую за допомогу!' : '');

  await Promise.all([
    upsertUser({ ...user, totalPoints: newTotal, consecutiveMisses: 0 }, user.rowIndex),
    // Місячний рейтинг: ті самі бали — у поточний київський місяць.
    incMonthlyPoints(kyivMonthString(), tgId, earned, user.displayName),
    sendMessage(chatId, finalText, { reply_markup: mainMenuKeyboard(user) }),
  ]);

  if (tierMsg) await sendMessage(chatId, tierMsg);

  await evaluateBadges({
    chatId,
    tgId,
    totalPoints: newTotal,
    todayCount,
    badgesSeededAt: user.badgesSeededAt,
  });
}

function buildSourceLink(cse: any): string {
  const cfg = telegramBotConfig.sheets.sourceLink;
  if (cfg.mode === 'none') return '';
  const channelId = String(cse.tgChatId || '');
  const channelIdShort = channelId.startsWith('-100') ? channelId.slice(4) : channelId.replace(/^-/, '');
  return cfg.template
    .replace('{channelId}', channelId)
    .replace('{channelIdShort}', channelIdShort)
    .replace('{messageId}', String(cse.tgMessageId || ''))
    .replace('{caseId}', cse.caseId)
    .replace('{pdfUrl}', cse.sourcePdf || '')
    .replace('{page}', String(cse.page || ''));
}
