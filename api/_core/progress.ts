// Прогрес описів і прогноз завершення фонду — спільне для бота й сайту.
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import { getDescriptionProgressViaRpc, getFundEtaStats } from '../_telegram/storage.js';
import { computeFundEtaFromStats, FundEta } from '../_telegram/scheduler.js';

export interface DescriptionProgressRow { name: string; total: number; done: number; pct: number }

export async function getProgress(): Promise<{ eta: FundEta; doneCount: number; open: DescriptionProgressRow[] }> {
  const target = telegramBotConfig.cases.targetSubmissions;
  const { short, long } = telegramBotConfig.fund.rateWindowsDays;
  const [rows, stats] = await Promise.all([
    getDescriptionProgressViaRpc(target),
    getFundEtaStats(target, short, long),
  ]);
  const open = rows
    .filter(d => d.doneCases < d.totalCases)
    .sort((a, b) => a.earliestCreatedAt.localeCompare(b.earliestCreatedAt))
    .map(d => ({
      name: `${d.archive} ${d.fund}-${d.opys}`,
      total: d.totalCases,
      done: d.doneCases,
      pct: Math.round((d.doneCases / d.totalCases) * 1000) / 10,
    }));
  return { eta: computeFundEtaFromStats(stats), doneCount: rows.length - open.length, open };
}
