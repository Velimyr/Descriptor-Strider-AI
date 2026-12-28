// Які колонки файлу ШІ-текстів бачать учасники і за які дають бали.
import React from 'react';
import { AiTextColumn } from '../../lib/aiTextFile';

export const AiFieldsTable: React.FC<{
  columns: AiTextColumn[];
  texts: Array<{ answers: string[] }>;
  show: boolean[];
  score: boolean[];
  onShow: (v: boolean[]) => void;
  onScore: (v: boolean[]) => void;
}> = ({ columns, texts, show, score, onShow, onScore }) => {
  const sample = (i: number) => texts.find(t => t.answers[i])?.answers[i];
  const set = (list: boolean[], i: number, v: boolean) => list.map((x, j) => (j === i ? v : x));
  return (
    <>
    <p className="text-xs text-slate-600 my-1">
      «Показувати» – учасники бачать це поле й можуть його виправити. «Дає бали» – за виправлення в ньому нараховуються бали.
    </p>
    <table className="w-full text-sm">
      <thead className="text-xs text-slate-500">
        <tr>
          <th className="text-left py-1">Поле</th>
          <th className="text-left py-1">Приклад</th>
          <th className="py-1 w-24">Показувати</th>
          <th className="py-1 w-24">Дає бали</th>
        </tr>
      </thead>
      <tbody>
        {columns.map((c, i) => (
          <tr key={i} className="border-t">
            <td className="py-1 pr-2">
              {c.label}
              {c.filled === 0 && <span className="text-xs text-slate-500"> (скрізь порожнє)</span>}
            </td>
            <td className="py-1 pr-2 text-xs text-slate-600 max-w-xs truncate">{sample(i)}</td>
            <td className="py-1 text-center">
              <input
                type="checkbox"
                aria-label={`Показувати: ${c.label}`}
                checked={show[i]}
                onChange={e => onShow(set(show, i, e.target.checked))}
              />
            </td>
            <td className="py-1 text-center">
              <input
                type="checkbox"
                aria-label={`Дає бали: ${c.label}`}
                disabled={!show[i]}
                checked={show[i] && score[i]}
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
