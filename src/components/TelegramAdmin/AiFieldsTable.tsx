// Поля, які побачать учасники (перелік — вкладка «Питання»), і за які з них дають бали.
import React from 'react';
import { AiTextColumn, isCommentLabel } from '../../lib/aiTextFile';

export const AiFieldsTable: React.FC<{
  columns: AiTextColumn[];
  texts: Array<{ answers: string[] }>;
  score: boolean[];
  onScore: (v: boolean[]) => void;
}> = ({ columns, texts, score, onScore }) => {
  const sample = (i: number) => texts.find(t => t.answers[i])?.answers[i];
  const set = (list: boolean[], i: number, v: boolean) => list.map((x, j) => (j === i ? v : x));
  return (
    <>
    <p className="text-xs text-slate-600 my-1">
      Поля взято з вкладки «Питання». Учасники бачать їх усі й можуть виправити або дописати. «Дає бали» – за виправлення в цьому полі нараховуються бали.
    </p>
    <table className="w-full text-sm">
      <thead className="text-xs text-slate-500">
        <tr>
          <th className="text-left py-1">Поле</th>
          <th className="text-left py-1">Приклад</th>
          <th className="py-1 w-24">Дає бали</th>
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
          </tr>
        ))}
      </tbody>
    </table>
    </>
  );
};
