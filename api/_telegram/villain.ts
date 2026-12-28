// Архівний поганець у боті: екран боротьби, бонуси, сповіщення про удар і перемогу.
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import { BONUS_HOWTO, BONUS_KINDS, BonusKind, SIGNS, hoursLabel, leftLabel, placeLabel, ukNum } from '../../src/lib/villains.js';
import {
  Activation, BONUS_ERRORS, Strike, UserBonus, VillainState, activateBonus, claimVictoryNotices, getPartners,
  getVillainState, isSign,
} from '../_core/villains.js';
import { RICH_PHOTO, answerCallbackQuery, sendMessage, sendPhotoByFileId, sendRich } from './tg-api.js';
import { quoteEsc } from './aiCheck.js';
import { escapeHtml, fmt } from './bot.js';

const T = telegramBotConfig.texts;
type ChatId = number | string;

export function hpBar(hp: number, max: number): string {
  // Живий поганець завжди має хоч одну поділку.
  const full = hp <= 0 ? 0 : Math.max(1, Math.round((hp / max) * 10));
  return '🟥'.repeat(full) + '⬜'.repeat(10 - full);
}

// ---------- екран поганця ----------

const HELP_ROW = [{ text: T.bonusesHelpButton, callback_data: 'vl:help' }];

// Назва бонусу в нагородах разом із тим, що він дає.
function prize(s: VillainState, name: string, esc: (t: string) => string): string {
  const info = s.catalog?.find(b => b.name === name)?.description;
  return `<b>${esc(name)}</b>${info ? ` – ${esc(info.replace(/\.$/, ''))}` : ''}`;
}

function villainText(s: VillainState): string {
  const v = s.villain;
  if (!v) return s.defeated.length ? T.villainAllDefeated : T.villainNone;
  const parts = [`👹 <b>${escapeHtml(v.name)}</b>`];
  if (v.description) parts.push(escapeHtml(v.description));
  parts.push(`${hpBar(v.hp, v.max_hp)}\n${fmt(T.villainHp, { hp: ukNum(v.hp), max: ukNum(v.max_hp) })}`);
  const mine = [s.my ? fmt(T.villainMine, { damage: ukNum(s.my.damage), place: s.my.place }) : T.villainMineNone];
  if (s.my_charging > 0) mine.push(fmt(T.villainMyCharging, { damage: ukNum(s.my_charging) }));
  parts.push(mine.join('\n'));
  if (s.top.length) {
    parts.push(`<b>${T.villainTop}</b>\n` +
      s.top.slice(0, 5).map((t, i) => `${i + 1}. ${escapeHtml(t.name || '—')} — ${ukNum(t.damage)}`).join('\n'));
  }
  if (s.rewards.length) {
    parts.push(`<b>${T.villainRewards}</b>\n` +
      s.rewards.map(r => `${placeLabel(r.from, r.to)}: ${r.bonuses.map(n => prize(s, n, escapeHtml)).join('; ')}`).join('\n'));
  }
  parts.push(`<i>${T.villainHow}</i>`);
  return parts.join('\n\n');
}

// Та сама картка таблицями. Нагороди згорнуто: список буває довгим.
function villainRichHtml(s: VillainState): string {
  const v = s.villain!;
  const line = (a: string, b: string) => `<tr><td align="left">${a}</td><td align="right"><b>${b}</b></td></tr>`;
  return (
    (v.photo ? RICH_PHOTO : '') +
    `<h2>${quoteEsc(v.name)}</h2>` +
    `<p>${hpBar(v.hp, v.max_hp)}</p><p>${fmt(T.villainHp, { hp: ukNum(v.hp), max: ukNum(v.max_hp) })}</p>` +
    (v.description ? `<blockquote>${quoteEsc(v.description)}</blockquote>` : '') +
    '<table bordered>' +
    line(T.villainMyDamage, ukNum(s.my?.damage ?? 0)) +
    (s.my ? line(T.villainMyRank, String(s.my.place)) : '') +
    (s.my_charging > 0 ? line(T.villainWaiting, ukNum(s.my_charging)) : '') +
    '</table>' +
    (s.top.length
      ? `<h4>${T.villainTop}</h4><table striped>` +
        s.top.slice(0, 5).map((t, i) => line(`${['🥇', '🥈', '🥉'][i] || `${i + 1}.`} ${quoteEsc(t.name || '—')}`, ukNum(t.damage))).join('') +
        '</table>'
      : '') +
    (s.rewards.length
      ? `<details><summary>${T.villainRewards}</summary><ul>` +
        s.rewards.map(r => `<li><b>${placeLabel(r.from, r.to)}</b>: ${r.bonuses.map(n => prize(s, n, quoteEsc)).join('; ')}</li>`).join('') +
        '</ul></details>'
      : '') +
    `<footer>${T.villainHow}</footer>`
  );
}

export async function sendVillain(chatId: ChatId, tgId: string, plain = false): Promise<void> {
  const s = await getVillainState(tgId);
  const text = villainText(s);
  const ready = s.bonuses.filter(b => !b.active).length;
  const reply_markup = {
    inline_keyboard: [
      [{ text: ready ? `${T.bonusesButton} (${ready})` : T.bonusesButton, callback_data: 'vl:bonuses' }],
      HELP_ROW,
      ...(s.defeated.length ? [[{ text: T.villainDefeatedButton, callback_data: 'vl:defeated' }]] : []),
    ],
  };
  const photo = s.villain?.photo;
  if (s.villain && !plain && (await sendRich(chatId, villainRichHtml(s), photo || undefined, reply_markup))) return;
  if (photo) {
    const fits = text.replace(/<[^>]+>/g, '').length <= 1000;   // ліміт підпису — 1024
    try {
      await sendPhotoByFileId(chatId, photo, fits ? text : undefined, fits ? { reply_markup } : {});
      if (fits) return;
    } catch (e: any) {
      console.error('villain photo failed', e?.message || e);
    }
  }
  await sendMessage(chatId, text, { reply_markup });
}

async function sendDefeated(chatId: ChatId, tgId: string) {
  const { defeated } = await getVillainState(tgId);
  const lines = defeated.map(d => {
    const date = new Date(d.at).toLocaleDateString('uk-UA', { timeZone: telegramBotConfig.dispatch.timezone });
    return `<b>${escapeHtml(d.name)}</b>, ${date}` +
      (d.winner ? `\n   ${fmt(T.villainWinner, { name: escapeHtml(d.winner) })}` : '') +
      (d.my_place ? `\n   ${fmt(T.villainMyPlace, { place: d.my_place })}` : '');
  });
  await sendMessage(chatId, `${T.villainDefeatedHeader}\n\n${lines.join('\n\n') || '—'}`);
}

// ---------- бонуси ----------

function bonusBlock(b: UserBonus): string {
  const info: string[] = [];
  if (b.active) info.push(leftLabel(b.expires_at));
  else info.push(fmt(T.bonusLasts, { time: hoursLabel(b.hours) }));
  if (b.charges !== null) info.push(fmt(T.bonusCharges, { n: b.charges }));
  if (b.active && b.kind === 'streak') info.push(fmt(T.bonusStreak, { n: b.progress }));
  if (b.active && b.kind === 'partner' && b.choice) info.push(fmt(T.bonusPartner, { name: escapeHtml(b.choice) }));
  if (b.active && b.kind === 'sign' && b.choice) info.push(b.choice);
  return `${b.active ? '🟢' : '⚪️'} <b>${escapeHtml(b.name)}</b>\n${escapeHtml(b.description)}\n<i>${info.join(' · ')}</i>`;
}

export async function sendBonuses(chatId: ChatId, tgId: string): Promise<void> {
  const { bonuses } = await getVillainState(tgId);
  if (!bonuses.length) return void (await sendMessage(chatId, T.bonusesEmpty, { reply_markup: { inline_keyboard: [HELP_ROW] } }));
  // Повідомлення Telegram — до 4096 символів; 15 бонусів точно влазять.
  const shown = bonuses.slice(0, 15);
  const more = bonuses.length - shown.length;
  await sendMessage(
    chatId,
    [T.bonusesHeader, ...shown.map(bonusBlock), ...(more ? [fmt(T.bonusesMore, { n: more })] : [])].join('\n\n'),
    {
      reply_markup: {
        inline_keyboard: [
          ...shown.filter(b => !b.active)
            .map(b => [{ text: fmt(T.bonusOn, { name: b.name }), callback_data: `vl:on:${b.id}` }]),
          HELP_ROW,
        ],
      },
    }
  );
}

// Що дає кожен бонус і як ним скористатися — те саме, що на сайті.
async function sendBonusHelp(chatId: ChatId, tgId: string): Promise<void> {
  const { catalog = [] } = await getVillainState(tgId);
  const blocks = [
    `${T.bonusesHowTitle}\n${BONUS_HOWTO.map((t, i) => `${i + 1}. ${t}`).join('\n')}`,
    ...catalog.map((b, i) => {
      const how = BONUS_KINDS[b.kind as BonusKind]?.how;
      const info = [fmt(T.bonusLasts, { time: hoursLabel(b.hours) })];
      if (b.charges !== null) info.push(fmt(T.bonusCharges, { n: b.charges }));
      return `${i ? '' : `${T.bonusesCatalogTitle}\n\n`}🎁 <b>${escapeHtml(b.name)}</b>\n${escapeHtml(b.description)}` +
        `${how ? `\n${how}` : ''}\n<i>${info.join(' · ')}</i>`;
    }),
  ];
  // Довгий список ділимо на повідомлення: у Telegram ліміт 4096 символів.
  let text = '';
  for (const b of blocks) {
    if (text && text.length + b.length > 3900) {
      await sendMessage(chatId, text);
      text = '';
    }
    text += `${text && '\n\n'}${b}`;
  }
  await sendMessage(chatId, text);
}

// Вмикає бонус і, якщо це «Напарник», пише другій людині. Спільне для бота й сайту.
export async function activate(tgId: string, id: number, choice = ''): Promise<Activation> {
  const r = await activateBonus(tgId, id, choice);
  if (r.ok && r.kind === 'partner') {
    await sendMessage(choice, fmt(T.partnerNotice, {
      name: escapeHtml(r.me || 'Учасник'), power: ukNum(r.power || 1), time: leftLabel(r.expires_at),
    })).catch(e => console.error('partner notice failed', e?.message || e));
  }
  return r;
}

export async function handleVillainCallback(cb: any, tgId: string, plain = false): Promise<void> {
  const chatId = cb.message.chat.id;
  const [, action, idStr, choice = ''] = String(cb.data).split(':');
  const id = Number(idStr);
  await answerCallbackQuery(cb.id);
  if (action === 'show') return sendVillain(chatId, tgId, plain);
  if (action === 'bonuses') return sendBonuses(chatId, tgId);
  if (action === 'help') return sendBonusHelp(chatId, tgId);
  if (action === 'defeated') return sendDefeated(chatId, tgId);
  if (action !== 'on' || !Number.isInteger(id)) return;

  // Значок у кнопці передаємо номером: так callback_data короткий і без емодзі.
  const value = choice.startsWith('s') ? SIGNS[Number(choice.slice(1))] || '' : choice;
  if (choice.startsWith('s') && !isSign(value)) return;
  const r = await activate(tgId, id, value);
  if (r.ok) {
    await sendMessage(chatId, fmt(T.bonusActivated, { name: escapeHtml(r.name), time: leftLabel(r.expires_at) }));
    return;
  }
  if (r.error !== 'choice') return void (await sendMessage(chatId, BONUS_ERRORS[r.error!] || T.aiToastError));

  // База попросила вибір: напарник чи значок.
  const { bonuses } = await getVillainState(tgId);
  const kind = bonuses.find(b => b.id === id)?.kind;
  if (kind === 'sign') {
    const buttons = SIGNS.map((s, i) => ({ text: s, callback_data: `vl:on:${id}:s${i}` }));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
    await sendMessage(chatId, T.signPick, { reply_markup: { inline_keyboard: rows } });
    return;
  }
  const people = await getPartners(tgId);
  if (!people.length) return void (await sendMessage(chatId, T.partnerNobody));
  await sendMessage(chatId, T.partnerPick, {
    reply_markup: { inline_keyboard: people.map(p => [{ text: p.name, callback_data: `vl:on:${id}:${p.tg_id}` }]) },
  });
}

// ---------- удар і перемога ----------

export const strikeText = (s: Strike) =>
  fmt(s.defeated ? T.strikeLast : T.strikeLine, {
    name: escapeHtml(s.name), damage: ukNum(s.damage), hp: ukNum(s.hp), max: ukNum(s.max_hp), bar: hpBar(s.hp, s.max_hp),
  });

export function victoryText(s: Strike): string {
  const medals = ['🥇', '🥈', '🥉'];
  let text = fmt(T.victoryHeader, { name: escapeHtml(s.name) });
  if (s.top?.length) {
    text += `\n\n${s.top.map((t, i) => `${medals[i]} ${escapeHtml(t.name || '—')} — ${ukNum(t.damage)}`).join('\n')}`;
  }
  return `${text}\n\n${s.next ? fmt(T.victoryNext, { name: escapeHtml(s.next.name) }) : T.victoryNoNext}`;
}

// Особисті підсумки перемоги. Хвіст, що не вклався в час, добирає щогодинний крон.
export async function sendVictoryNotices(budgetMs: number): Promise<number> {
  const until = Date.now() + budgetMs;
  let sent = 0;
  while (Date.now() < until) {
    const batch = await claimVictoryNotices(20);
    await Promise.all(batch.map(n =>
      sendMessage(n.tg_id, fmt(n.bonuses.length ? T.victoryPersonal : T.victoryPersonalNoBonus, {
        name: escapeHtml(n.villain), place: n.place, damage: ukNum(n.damage),
        bonuses: n.bonuses.map(b => `• ${escapeHtml(b)}`).join('\n'),
      }), n.bonuses.length
        ? { reply_markup: { inline_keyboard: [[{ text: T.bonusesButton, callback_data: 'vl:bonuses' }]] } }
        : {}
      ).then(() => { sent++; }, e => console.error('victory notice failed', n.tg_id, e?.message || e))
    ));
    if (batch.length < 20) break;
    await new Promise(r => setTimeout(r, 1000));   // Telegram: до ~30 повідомлень на секунду
  }
  return sent;
}
