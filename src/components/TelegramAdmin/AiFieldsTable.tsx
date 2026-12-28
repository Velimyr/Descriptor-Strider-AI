// Поля, які побачать учасники (перелік — вкладка «Питання»), і за які з них дають бали.
import React from 'react';
import { AiTextColumn, isCommentLabel } from '../../lib/aiTextFile';
import { canBeEmpty } from '../../lib/emptyField';

export const AiFieldsTable: React.FC<{
  columns: AiTextColumn[];
  texts: Array<{ answers: string[] }>;
  score: boolean[];
  onScore: (v: boolean[]) => void;
  ask: boolean[];   // питати людей, навіть якщо в усіх справах опису порожньо
  onAsk: (v: boolean[]) => void;
}> = ({ columns, texts, score, onScore, ask, onAsk }) => {
  const sample = (i: number) => texts.find(t => t.answers[i])?.answers[i];
  const set = (list: boolean[], i: number, v: boolean) => columns.map((_, j) => (j === i ? v : !!list[j]));
  return (
    <>
    <p className="text-xs text-slate-600 my-1">
      Поля взято з вкладки «Питання». Учасники бачать їх усі й можуть виправити або дописати. «Дає бали» – за виправлення в цьому полі нараховуються бали.
      «Порожнє – не питати» – якщо поле порожнє в усіх справах опису, воно одразу матиме позначку «порожнє». Зніміть, якщо
      на сканах така графа є, а ШІ її не прочитав: тоді люди впишуть її з картинки.
    </p>
    <table className="w-full text-sm">
      <thead className="text-xs text-slate-500">
        <tr>
          <th className="text-left py-1">Поле</th>
          <th className="text-left py-1">Приклад</th>
          <th className="py-1 w-24">Дає бали</th>
          <th className="py-1 w-32">Порожнє – не питати</th>
        </tr>
      </thead>
      <tbody>
        {columns.map((c, i) => (
          <tr key={i} className="border-t">
            <td className="py-1 pr-2">
              {c.label}
            </td>
            <td className="py-1 pr-2 text-xs text-slate-600 max-w-xs truncate">
              {c.filled > 0 ? sample(i) : <span className="text-slate-500">{isCommentLabel(c.label) ? 'пише учасник, якщо треба' : 'у файлі немає, впише учасник'}</span>}
            </td>
            <td className="py-1 text-center">
              <input
                type="checkbox"
                aria-label={`Дає бали: ${c.label}`}
                disabled={isCommentLabel(c.label)}
                checked={!!score[i]}
                onChange={e => onScore(set(score, i, e.target.checked))}
              />
            </td>
            <td className="py-1 text-center">
              {canBeEmpty(c) && (
                <input
                  type="checkbox"
                  aria-label={`Порожнє – не питати: ${c.label}`}
                  checked={!ask[i]}
                  onChange={e => onAsk(set(ask, i, !e.target.checked))}
                />
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </>
  );
};
