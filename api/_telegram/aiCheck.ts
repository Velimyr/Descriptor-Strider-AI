// Режим «ШІ-перевірка» в боті: картка справи, кнопки, виправлення, непідтверджені бали.
//
// Кнопки під карткою несуть id справи й версію тексту, тож «Усе вірно» чи «Це не
// справа» спрацюють і на старій картці — актуальність перевіряє SQL (ai_submit).
// Сесія потрібна лише для правок: її разом із видачею справи пише SQL (ai_next).
// На одну дію йде 2 запити до бази: юзер із сесією + ai_submit, що одразу дає наступну.
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import { AI_RULES } from '../../src/lib/aiRules.js';
import { DiffPart, wordDiff } from '../../src/lib/wordDiff.js';
import { EMPTY_MARK, blankMessage, canBeEmpty, isBlank, isMarkedEmpty, unmark } from '../../src/lib/emptyField.js';
import {
  AiAction, AiCase, AiMy, AiSubmitResult, alignCase, getAiMy, hasOpenAiDescriptions, nextAiCase, submitAiCase,
} from '../_core/aiDescriptions.js';
import { isCommentField } from '../_core/pendingPoints.js';
import { BotSession, BotUser, setSession } from './storage.js';
import { siteUrl } from './botHost.js';
import {
  RICH_PHOTO, answerCallbackQuery, editMessageText, sendMessage, sendPhotoByFileId, sendRich, tg,
} from './tg-api.js';
// Лише функції: цикл bot.ts ⇄ aiCheck.ts безпечний, бо викликаємо їх у рантаймі.
import { buildOpysUrl, escapeHtml, fmt, mainMenuKeyboard } from './bot.js';

const T = telegramBotConfig.texts;
type ChatId = number | string;

const MAX_ANSWER = 2000;
const CAPTION_LIMIT = 1024; // підпис до фото в Telegram

// ---------- вигляд картки ----------

const caseTitle = (c: { archive: string; fund: string; opys: string }) => `${c.archive} ${c.fund}-${c.opys}`.trim();
const hasText = (c: AiCase) => c.answers.some((a, i) => unmark(a).trim() && !isCommentField(c.questions[i]));
// Чи змінено сам текст, а не лише поставлено позначки «порожнє».
const textEdited = (c: AiCase) => !!c.edited && c.answers.some((a, i) => unmark(a) !== unmark(c.orig?.[i] ?? ''));
const changed = (c: AiCase, i: number) => !!c.edited && c.answers[i] !== (c.orig?.[i] ?? '');
export const quoteEsc = (s: string) => escapeHtml(s).replace(/"/g, '&quot;');

// Показуємо всі поля, і порожні теж: людина має бачити, чого ШІ не прочитав.
const visibleFields = (c: AiCase) =>
  c.questions
    .map((q, i) => ({
      label: q.label, value: unmark(c.answers[i]), before: unmark(c.orig?.[i] ?? ''), changed: changed(c, i),
      // Що показати замість тексту: позначку або нагадування, що поле не заповнене.
      empty: isMarkedEmpty(c.answers[i]) ? T.aiEmptyValue : isBlank(q, c.answers[i]) ? T.aiBlankValue : '—',
    }));

function hint(c: AiCase, plain = false): string {
  const text = textEdited(c) ? (plain ? T.aiHintEditedPlain : T.aiHintEdited) : hasText(c) ? T.aiHintCheck : T.aiHintNoText;
  const blank = c.questions.some((q, i) => canBeEmpty(q) && isBlank(q, c.answers[i]));
  return blank ? `${text} ${T.aiHintBlank}` : text;
}

const marked = (parts: DiffPart[]) =>
  parts.map(p => (p.changed ? `<mark>${quoteEsc(p.text)}</mark>` : quoteEsc(p.text))).join(' ');

// Коротке значення — поруч із назвою поля, довге — окремим рядком на всю ширину.
const row = (label: string, value: string, short: boolean) =>
  short
    ? `<tr><th align="left">${label}</th><td align="left">${value}</td></tr>`
    : `<tr><th colspan="2" align="left">${label}</th></tr><tr><td colspan="2" align="left">${value}</td></tr>`;

export function richCardHtml(c: AiCase): string {
  const rows = visibleFields(c).map(f => {
    const label = quoteEsc(f.label);
    const d = f.changed ? wordDiff(f.before, f.value) : null;
    // Виділяємо лише змінені слова; під текстом — що в них було до виправлення.
    const text = d ? marked(d.after) : quoteEsc(f.value.trim());
    const shown = text || (f.changed ? `<mark>${f.empty}</mark>` : f.empty);
    // Поле лише позначили порожнім: тексту в ньому й раніше не було.
    const old = d && !f.before.trim()
      ? (f.value.trim() ? T.aiWasEmpty : '')
      : d?.before.filter(p => p.changed).map(p => `<s>${quoteEsc(p.text)}</s>`).join(' … ');
    const was = old ? `<tr><td colspan="2" align="left">${T.aiWas} ${old}</td></tr>` : '';
    return row(label, shown, f.value.length <= 24 && f.label.length <= 24) + was;
  });
  const page = String(c.page || '').trim();
  return (
    RICH_PHOTO +
    `<h4>${quoteEsc(caseTitle(c))}${page ? `, ${T.aiPage} ${quoteEsc(page)}` : ''}</h4>` +
    `<table bordered>${rows.join('')}</table>` +
    `<footer>${quoteEsc(hint(c))}</footer>`
  );
}

export function plainCardText(c: AiCase): string {
  const lines = visibleFields(c).map(
    f => `<b>${escapeHtml(f.label)}${f.changed ? ' ✏' : ''}</b>: ${f.value.trim() ? escapeHtml(f.value) : f.empty}`
  );
  return `<b>${escapeHtml(caseTitle(c))}</b>\n\n${lines.join('\n')}\n\n<i>${escapeHtml(hint(c, true))}</i>`;
}

const cbData = (action: string, c: AiCase) => `ai:${action}:${c.version}:${c.case_id}`;

// Поля, які лишилися порожніми від попередніх: їх позначають однією кнопкою.
const emptyFields = (c: AiCase): number[] =>
  c.questions.flatMap((q, i) =>
    canBeEmpty(q) && !unmark(c.answers[i]).trim() && !((c.orig ?? c.answers)[i] ?? '').trim() ? [i] : []);

function emptyRow(c: AiCase): any[][] {
  const at = emptyFields(c);
  if (at.length === 0) return [];
  const names = at.map(i => c.questions[i].label).join(', ');
  const what = at.length === 1 || names.length <= 34 ? `${T.aiMarkEmpty}: ${names}` : `${T.aiMarkEmptyMany}: ${at.length}`;
  return [[{ text: `${at.every(i => isMarkedEmpty(c.answers[i])) ? '☑' : '☐'} ${what}`, callback_data: cbData('m', c) }]];
}

// Колір кнопки малюють нові версії Telegram, старі показують звичайну.
const btn = (c: AiCase, text: string, action: string, style?: 'success' | 'primary' | 'danger') =>
  ({ text, callback_data: cbData(action, c), ...(style ? { style } : {}) });

export function cardKeyboard(c: AiCase): any {
  if (c.edited) return editKeyboard(c);
  const url = buildOpysUrl({ tgFileId: c.tg_file_id, sourcePdf: c.source_pdf, page: c.page });
  return {
    inline_keyboard: [
      ...emptyRow(c),
      // Порожній текст підтверджувати нічого.
      ...(hasText(c) ? [[btn(c, T.aiOkButton, 'ok', 'success')]] : []),
      [btn(c, hasText(c) ? T.aiEditButton : T.aiEnterButton, 'edit', 'primary'), btn(c, T.aiNoCaseButton, 'no', 'danger')],
      [btn(c, T.aiSkipButton, 'skip'), ...(url ? [{ text: T.opysButton, url }] : [])],
    ],
  };
}

// Виправлення: зберегти, позначити порожні або взяти інше поле — усе під однією карткою.
function editKeyboard(c: AiCase): any {
  const rows: any[][] = [];
  let half: any = null;   // короткі назви стають по дві в ряд
  c.questions.forEach((q, i) => {
    const b = { text: `✏ ${q.label}`, callback_data: cbData(`f${i}`, c) };
    if (q.label.length > 18) return void rows.push([b]);
    if (half) { half.push(b); half = null; }
    else rows.push((half = [b]));
  });
  return {
    inline_keyboard: [
      ...emptyRow(c),
      // Самі лише позначки «порожнє» тексту не міняють: це те саме «Усе вірно».
      ...(c.edited ? [[btn(c, textEdited(c) || !hasText(c) ? T.aiSaveButton : T.aiOkButton, 'save', 'success')]] : []),
      ...rows,
      [
        c.edited ? btn(c, T.aiResetButton, 'reset') : btn(c, T.aiBackButton, 'menu'),
        // Mini App: довгу назву зручніше правити в полі, ніж окремим повідомленням.
        ...(siteUrl() ? [{ text: T.aiSiteEditButton, web_app: { url: `${siteUrl()}/` } }] : []),
      ],
    ],
  };
}

// Картка одним повідомленням: rich-таблиця, а якщо Telegram її не прийняв або людина
// обрала простий вигляд — фото з підписом.
export async function sendCard(chatId: ChatId, c: AiCase, plain = false): Promise<void> {
  const reply_markup = cardKeyboard(c);
  if (!plain && (await sendRich(chatId, richCardHtml(c), c.tg_file_id, reply_markup))) return;
  const text = plainCardText(c);
  const visible = text.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt);/g, '_').length;
  try {
    if (visible <= CAPTION_LIMIT) {
      await sendPhotoByFileId(chatId, c.tg_file_id, text, { reply_markup });
      return;
    }
    await sendPhotoByFileId(chatId, c.tg_file_id);
  } catch (e: any) {
    if (e?.code !== 400) throw e;
    // Картинку не показати — справу все одно можна пропустити, а не застрягти на ній.
    await sendMessage(chatId, `${T.aiPhotoFailed}\n\n${text}`, { reply_markup });
    return;
  }
  await sendMessage(chatId, text, { reply_markup });
}

async function setMarkup(chatId: ChatId, messageId: number | undefined, reply_markup: any): Promise<boolean> {
  if (!messageId) return false;
  try {
    await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup });
    return true;
  } catch {
    return false; // старе або вже змінене повідомлення — не критично
  }
}

// ---------- видача ----------

// Надсилає людині ШІ-справу. false — таких справ для неї немає.
export async function dispatchAiCase(user: BotUser, openCaseId = ''): Promise<boolean> {
  let c: AiCase | null;
  try {
    c = (await hasOpenAiDescriptions()) ? await nextAiCase(user.tgId) : null;
  } catch (e: any) {
    // Збій тут не має відбирати в людини справи старих режимів.
    console.error('ai_next failed', user.tgId, e?.message || e);
    return false;
  }
  if (!c) return false;
  if (c.first) {
    await sendMessage(user.tgId, T.aiIntro, {
      reply_markup: { inline_keyboard: [[{ text: T.aiRulesButton, callback_data: 'ai:rules' }]] },
    });
  } else if (openCaseId && openCaseId === c.case_id) {
    await sendMessage(user.tgId, T.aiSameCase);
  }
  await sendCard(user.tgId, c, user.plainCards);
  return true;
}

export async function skipAiCase(tgId: string, session: BotSession): Promise<void> {
  const c = sessionCase(session);
  await submitAiCase({ caseId: session.caseId, tgId, kind: 'skip', version: c?.version ?? 0, next: false });
}

// ---------- кнопки ----------

function sessionCase(s: BotSession | null): AiCase | null {
  if (s?.mode !== 'ai_check') return null;
  try {
    return alignCase(JSON.parse(s.answersJson));
  } catch {
    return null;
  }
}

const saveSession = (s: BotSession, c: AiCase, state: BotSession['state'], currentQ = 0) =>
  setSession({ ...s, answersJson: JSON.stringify(c), state, currentQ, updatedAt: new Date().toISOString() });

export async function handleAiCallback(cb: any, user: BotUser, session: BotSession | null): Promise<void> {
  const chatId = cb.message.chat.id;
  const messageId: number | undefined = cb.message.message_id;
  const data: string = cb.data || '';
  const toast = (text?: string) =>
    answerCallbackQuery(cb.id, text).catch(e => console.error('ai toast failed', e?.message || e));
  // Вікно, яке треба закрити: коротке спливне повідомлення легко не помітити.
  const alert = (text: string) =>
    answerCallbackQuery(cb.id, text, true).catch(e => console.error('ai alert failed', e?.message || e));

  if (data === 'ai:rules') {
    await Promise.all([toast(), sendMessage(chatId, aiRulesText())]);
    return;
  }
  if (data === 'ai:my') {
    await toast();
    await sendAiMy(chatId, user.tgId, user.plainCards);
    return;
  }

  const m = /^ai:([a-z]+)(\d*):(\d+):(\w+)$/.exec(data);
  if (!m || m[1] === 'x') return void (await toast());
  const [, action, idx, version, caseId] = m;
  const current = sessionCase(session);
  const c = current && session!.caseId === caseId ? current : null;

  const kinds: Record<string, AiAction> = { ok: 'ok', no: 'no_case', skip: 'skip' };
  if (kinds[action]) {
    // Незаповнене видно й без бази; SQL перевіряє те саме ще раз.
    const blank = action === 'ok' && c?.version === Number(version) ? blankMessage(c.questions, c.orig ?? c.answers) : '';
    if (blank) return void (await alert(blank));
    // Наступну справу не видаємо, якщо в людини відкрита інша: не затерти її правки.
    await submit(chatId, messageId, user, toast, {
      caseId, kind: kinds[action], version: Number(version), next: !session || !!c,
    });
    return;
  }

  // Далі — виправлення: потрібна відкрита справа саме цієї картки й версії.
  if (!c || c.version !== Number(version)) {
    if (session) return void (await toast(T.aiOtherOpen));
    await toast(T.aiReopen);
    if (!(await dispatchAiCase(user))) await sendNoMore(chatId, user);
    return;
  }

  if (action === 'save') {
    if (!c.edited) return void (await toast());
    const blank = blankMessage(c.questions, c.answers);
    if (blank) {
      // Клавіатура могла відстати від сесії, якщо натискали дуже швидко.
      await Promise.all([alert(blank), setMarkup(chatId, messageId, cardKeyboard(c))]);
      return;
    }
    await submit(chatId, messageId, user, toast, {
      caseId, kind: 'edit', version: c.version, answers: c.answers, next: true, marksOnly: !textEdited(c),
    });
    return;
  }
  if (action === 'edit') {
    await toast();
    const kb = editKeyboard(c);
    if (!(await setMarkup(chatId, messageId, kb))) await sendMessage(chatId, T.aiPickField, { reply_markup: kb });
    return;
  }
  if (action === 'menu') {
    await Promise.all([toast(), setMarkup(chatId, messageId, cardKeyboard(c))]);
    return;
  }
  if (action === 'm') {
    const at = emptyFields(c);
    if (at.length === 0) return void (await toast(T.aiFieldDone));
    const on = !at.every(i => isMarkedEmpty(c.answers[i]));
    const next = at.reduce((x, i) => withAnswer(x, i, on ? EMPTY_MARK : ''), c);
    // Картку не надсилаємо заново: міняються лише кнопки під нею.
    await Promise.all([
      toast(on ? T.aiMarkedEmpty : T.aiUnmarkedEmpty),
      saveSession(session!, next, 'previewing'),
      setMarkup(chatId, messageId, cardKeyboard(next)),
    ]);
    return;
  }
  if (action === 'f') {
    const i = Number(idx);
    const q = c.questions[i];
    if (!q) return void (await toast());
    const value = unmark(c.answers[i]).trim();
    // Обов'язкове поле порожнім не лишити, коментар просто стирають.
    const clear = canBeEmpty(q) ? (isMarkedEmpty(c.answers[i]) ? '' : T.aiMarkEmptyButton)
      : isCommentField(q) && value ? T.fieldEmptyButton : '';
    await Promise.all([
      toast(),
      saveSession(session!, { ...c, card: messageId }, 'editing', i),
      sendMessage(
        chatId,
        fmt(value ? T.aiEditPrompt : T.aiEnterPrompt, { label: escapeHtml(q.label), value: escapeHtml(value) }),
        {
          reply_markup: {
            inline_keyboard: [
              // Кнопка копіювання в Telegram бере щонайбільше 256 символів.
              ...(value && value.length <= 256 ? [[{ text: T.aiCopyButton, copy_text: { text: value } }]] : []),
              ...(clear ? [[{ text: clear, callback_data: cbData('clear', c) }]] : []),
              [{ text: T.aiKeepButton, callback_data: cbData('keep', c) }],
            ],
          },
        }
      ),
    ]);
    return;
  }
  if (action === 'clear' || action === 'keep') {
    if (session!.state !== 'editing') return void (await toast(T.aiFieldDone));
    await toast();
    if (action === 'clear') {
      return applyValue(chatId, user, session!, c, canBeEmpty(c.questions[session!.currentQ]) ? EMPTY_MARK : '');
    }
    await Promise.all([
      saveSession(session!, c, 'previewing'),
      messageId ? editMessageText(chatId, messageId, T.aiKept).catch(() => {}) : null,
    ]);
    return;
  }
  if (action === 'reset') {
    const clean: AiCase = { ...c, answers: c.orig ?? c.answers, orig: undefined, edited: undefined };
    await Promise.all([toast(T.aiResetDone), saveSession(session!, clean, 'previewing')]);
    await setMarkup(chatId, messageId, { inline_keyboard: [] });
    await sendCard(chatId, clean, user.plainCards);
    return;
  }
  await toast();
}

// ---------- виправлення ----------

// Звичайне повідомлення, поки відкрита ШІ-справа.
export async function handleAiText(chatId: ChatId, user: BotUser, session: BotSession, raw: string): Promise<void> {
  const c = sessionCase(session);
  if (!c || session.state !== 'editing' || !raw.trim() || raw.trim().startsWith('/')) {
    await sendMessage(chatId, session.state === 'editing' ? T.aiNeedText : T.aiUseButtons);
    return;
  }
  // Значення поля — один рядок: переноси й подвійні пробіли лишаються від копіювання.
  const value = raw.trim().replace(/\s+/g, ' ');
  if (value.length > MAX_ANSWER) {
    await sendMessage(chatId, fmt(T.aiTooLong, { max: MAX_ANSWER }));
    return;
  }
  await applyValue(chatId, user, session, c, value);
}

function withAnswer(c: AiCase, i: number, value: string): AiCase {
  const orig = c.orig ?? c.answers;
  const answers = c.answers.map((a, k) => (k === i ? value : a));
  const edited = answers.some((a, k) => a !== orig[k]);
  return { ...c, answers, orig: edited ? orig : undefined, edited: edited || undefined };
}

async function applyValue(chatId: ChatId, user: BotUser, session: BotSession, c: AiCase, value: string) {
  const next: AiCase = { ...withAnswer(c, session.currentQ, value), card: undefined };
  await saveSession(session, next, 'previewing');
  // На старій картці лишилися б кнопки зі старим текстом.
  await setMarkup(chatId, c.card, { inline_keyboard: [] });
  await sendCard(chatId, next, user.plainCards);
}

// ---------- відповідь ----------

const RESULT_TOAST: Record<Exclude<AiSubmitResult['result'], 'accepted'>, string> = {
  duplicate: 'aiToastDuplicate',
  closed: 'aiToastClosed',
  stale: 'aiToastStale',
  empty: 'aiToastEmpty',
  blank: 'aiToastBlank',
  gone: 'aiToastGone',
};
const ACCEPT_TOAST: Record<AiAction, string> = {
  ok: 'aiToastOk', edit: 'aiToastEdit', no_case: 'aiToastNoCase', skip: 'aiToastSkip',
};

async function submit(
  chatId: ChatId,
  messageId: number | undefined,
  user: BotUser,
  toast: (text?: string) => Promise<unknown>,
  a: { caseId: string; kind: AiAction; version: number; answers?: string[]; next: boolean; marksOnly?: boolean }
): Promise<void> {
  let r: AiSubmitResult;
  try {
    const { marksOnly: _marks, ...answer } = a;
    r = await submitAiCase({ ...answer, tgId: user.tgId });
  } catch (e: any) {
    // База відкочує дію повністю, тож натиснути ще раз безпечно.
    console.error('ai_submit failed', a.caseId, e?.message || e);
    await toast(T.aiToastError);
    return;
  }
  const accepted = r.result === 'accepted';
  // Людина правила, але різниці для балів немає: пояснюємо, чому це «Усе вірно».
  const text = accepted
    ? T[a.kind === 'edit' && r.kind === 'ok' && !a.marksOnly ? 'aiToastSameText' : ACCEPT_TOAST[r.kind]]
    : T[RESULT_TOAST[r.result as keyof typeof RESULT_TOAST]];
  // Справа лишилася за людиною: кнопки потрібні, щоб дописати.
  const unfinished = r.result === 'empty' || r.result === 'blank';
  const label = accepted ? T[`aiDone_${r.kind}`] : T.aiDoneOld;
  await Promise.all([
    toast(text),
    unfinished
      ? null
      : setMarkup(chatId, messageId, { inline_keyboard: [[{ text: label, callback_data: `ai:x:0:${a.caseId}` }]] }),
  ]);
  // Закриття опису й ключові слова не мають загубитись, якщо картка не надішлеться.
  try {
    if (r.next) await sendCard(chatId, r.next, user.plainCards);
    else if (a.next && !unfinished && r.result !== 'duplicate') await sendNoMore(chatId, user);
  } finally {
    await afterClose(r);
  }
}

const sendNoMore = (chatId: ChatId, user: BotUser) =>
  sendMessage(chatId, T.aiNoMore, { reply_markup: mainMenuKeyboard(user) });

// Наслідки закритої справи. Кожен — best-effort: відповідь людини вже збережено.
export async function afterClose(r: AiSubmitResult): Promise<void> {
  const run = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e: any) {
      console.error(`ai afterClose: ${name} failed`, e?.message || e);
    }
  };
  if (r.final || r.crossed.length) {
    const kw = await import('./keywords.js');
    for (const tgId of r.crossed) await run('keyword catch-up', () => kw.runKeywordCatchUp(tgId));
    const f = r.final;
    if (f) {
      await run('keywords', () =>
        kw.evaluateKeywordMatches({
          caseId: f.case_id, source: 'ai', questions: f.questions as any, answers: f.answers.map(unmark),
        })
      );
    }
  }
  const d = r.description_closed;
  if (d) {
    const { maybeAnnounceDescriptionDone, announceVictory } = await import('./groupAnnounce.js');
    const { sendVictoryNotices, strikeText, victoryText } = await import('./villain.js');
    const s = r.strike;
    await run('announce', () =>
      maybeAnnounceDescriptionDone(d.archive, d.fund, d.opys, d.total, s ? strikeText(s) : ''));
    if (s?.defeated) {
      await run('victory', () => announceVictory(s.id, victoryText(s)));
      await run('victory notices', () => sendVictoryNotices(5_000));
    }
  }
}

// ---------- правила й бали ----------

export const aiRulesText = () =>
  `${T.aiRulesHeader}\n\n${AI_RULES.map((r, i) => `<b>${i + 1}. ${r.title}.</b> ${r.text}`).join('\n\n')}`;

export const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

// Так само порівнює SQL (ai_norm): лише літери й цифри, без регістру.
const norm = (s: string) => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// Уривок навколо першої відмінності, щоб довга назва не ховала помилку.
function around(s: string, other: string): string {
  let p = 0;
  while (p < s.length && s[p] === other[p]) p++;
  const from = Math.max(0, p - 25);
  const cut = s.slice(from, from + 70);
  return `${from ? '…' : ''}${cut}${from + 70 < s.length ? '…' : ''}` || '—';
}

// Що людина пропустила чи зіпсувала — для справ, де бали зняли.
export function recentDiffs(r: AiMy['recent'][number]): Array<{ label: string; mine: string; final: string }> {
  if (!r.is_case || r.points >= 0 || r.kind === 'no_case') return [];
  return r.questions
    .map((q, i) => ({ q, mine: unmark(r.mine[i] || ''), final: unmark(r.final[i] || '') }))
    .filter(d => !isCommentField(d.q) && norm(d.mine) !== norm(d.final))
    .slice(0, 3)
    .map(d => ({ label: d.q.label, mine: around(d.mine, d.final), final: around(d.final, d.mine) }));
}

function myRichHtml(my: AiMy): string {
  const rows = my.recent.map(r => {
    const note = !r.is_case ? T.aiMyNoCase : r.points < 0 && r.kind === 'no_case' ? T.aiMyWasCase : '';
    const dmg = r.damage === null || r.damage === undefined ? '' : `, шкода ${signed(Number(r.damage))}`;
    const no = caseNumber(r);
    const wide = [
      ...(note ? [quoteEsc(note)] : []),
      ...recentDiffs(r).map(d => `${quoteEsc(d.label)}: <s>${quoteEsc(d.mine)}</s> → <mark>${quoteEsc(d.final)}</mark>`),
    ].map(s => `<tr><td colspan="2" align="left">${s}</td></tr>`).join('');
    return `<tr><td align="right"><b>${signed(Number(r.points))}</b></td>` +
      `<td align="left"><b>${quoteEsc(caseTitle(r))}${no ? `, № ${quoteEsc(no)}` : ''}</b> · ${T[`aiKind_${r.kind}`]}${dmg}</td></tr>${wide}`;
  });
  return (
    `<h3>${T.aiMyHeader.replace(/<[^>]+>/g, '')}</h3>` +
    (my.pending_cases > 0 ? `<p>${pendingLine(my)}</p>` : '') +
    (rows.length ? `<h5>${T.aiMyRecent}</h5><table bordered>${rows.join('')}</table>` : `<p>${T.aiMyEmpty}</p>`)
  );
}

const caseNumber = (r: AiMy['recent'][number]) => {
  const no = r.questions.findIndex(q => q.role === 'order_no' || q.role === 'case_no');
  return no >= 0 ? unmark(r.final[no] || '').trim() : '';
};

export async function sendAiMy(chatId: ChatId, tgId: string, plain = false): Promise<void> {
  const my = await getAiMy(tgId);
  const reply_markup = { inline_keyboard: [[{ text: T.aiRulesButton, callback_data: 'ai:rules' }]] };
  if (!plain && (await sendRich(chatId, myRichHtml(my), undefined, reply_markup))) return;
  let body = T.aiMyHeader;
  if (my.pending_cases > 0) body += `\n\n${pendingLine(my)}`;
  if (!my.recent.length) body += `\n\n${T.aiMyEmpty}`;
  else body += `\n\n${T.aiMyRecent}`;
  for (const r of my.recent) {
    const num = caseNumber(r);
    const dmg = r.damage === null || r.damage === undefined ? '' : ` (шкода ${signed(Number(r.damage))})`;
    let line = `\n\n<b>${signed(Number(r.points))}</b>${dmg} · ${escapeHtml(caseTitle(r))}${num ? `, № ${escapeHtml(num)}` : ''} · ${T[`aiKind_${r.kind}`]}`;
    if (!r.is_case) line += `\n${T.aiMyNoCase}`;
    else if (r.points < 0 && r.kind === 'no_case') line += `\n${T.aiMyWasCase}`;
    else if (r.points < 0) {
      const diffs = recentDiffs(r).map(d =>
        fmt(T.aiMyDiff, { label: escapeHtml(d.label), mine: escapeHtml(d.mine), final: escapeHtml(d.final) })
      );
      if (diffs.length && body.length + line.length + diffs.join('\n').length < 3800) line += `\n${diffs.join('\n')}`;
    }
    body += line;
  }
  await sendMessage(chatId, body, { reply_markup });
}

export const pendingLine = (my: { pending_cases: number; pending_points: number }) =>
  fmt(T.aiPendingLine, { cases: my.pending_cases, points: signed(Number(my.pending_points)) });
