// «Поганці»: хто зараз б'ється з учасниками, черга, нагороди за місця й самі бонуси.
import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { BonusDraft, BonusRow, VillainAdmin, VillainDraft, VillainRow, tgApi } from '../../services/telegramApi';
import { BONUS_KINDS, BonusKind, hoursLabel, placeLabel, ukNum } from '../../lib/villains';

const input = 'w-full border rounded px-2 py-1.5 text-sm bg-white';
const btn = 'px-3 py-1.5 bg-slate-200 rounded text-sm inline-flex items-center gap-1 disabled:opacity-50';
const btnMain = 'px-3 py-1.5 bg-indigo-600 text-white rounded text-sm inline-flex items-center gap-1 disabled:opacity-50';
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('uk-UA') : '—');

// Зменшуємо фото в браузері: Vercel приймає запит до 4,5 МБ.
async function toJpegBase64(file: File, max = 1280): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Не вдалося відкрити фото. Спробуйте JPG або PNG.'));
      i.src = url;
    });
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88).split(',')[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}

const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <label className="block text-sm">
    <span className="block text-slate-600 mb-1">{label}</span>
    {children}
    {hint && <span className="block text-xs text-slate-500 mt-1">{hint}</span>}
  </label>
);

export const VillainsView: React.FC = () => {
  const [data, setData] = useState<VillainAdmin | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [villain, setVillain] = useState<(VillainDraft & { photo_url: string }) | null>(null);
  const [bonus, setBonus] = useState<BonusDraft | null>(null);

  const load = async () => setData(await tgApi.villains());
  // Дія → перечитати список → повідомлення. true, якщо все вдалося.
  const run = async (fn: () => Promise<unknown>, done = '') => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
      await load();
      setMsg(done && `✅ ${done}`);
      return true;
    } catch (e: any) {
      setMsg('❌ ' + (e?.message || e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    run(async () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!data) return <div className="text-sm text-slate-500">{msg || 'Завантаження…'}</div>;

  const active = data.villains.find(v => v.status === 'active');
  const queue = data.villains.filter(v => v.status === 'queued');
  const defeated = data.villains.filter(v => v.status === 'defeated');
  const perCase = data.done_cases > 0 ? data.damage / data.done_cases : 0;

  const editVillain = (v: VillainRow) =>
    setVillain({
      id: v.id, name: v.name, description: v.description, photo: v.photo, photo_url: v.photo_url,
      max_hp: v.max_hp, rewards: v.rewards,
    });
  const newVillain = () => {
    // Нагороди попереднього — зручна заготовка: найчастіше вони повторюються.
    const last = queue[queue.length - 1] || active || defeated[0];
    setVillain({ id: null, name: '', description: '', photo: '', photo_url: '', max_hp: last?.max_hp || 1000, rewards: last?.rewards || [] });
  };
  const move = (i: number, by: number) => {
    const ids = queue.map(v => v.id);
    [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
    run(() => tgApi.orderVillains(ids));
  };

  const card = (v: VillainRow, extra?: React.ReactNode) => (
    <div key={v.id} className="border rounded-lg p-3 flex gap-3">
      {v.photo_url
        ? <img src={v.photo_url} alt="" className="w-24 h-24 object-cover rounded shrink-0" />
        : <div className="w-24 h-24 rounded bg-slate-100 text-xs text-slate-500 grid place-items-center shrink-0">без фото</div>}
      <div className="min-w-0 flex-1 space-y-1 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <b className="text-base">{v.name}</b>
          {v.status !== 'defeated' && (
            <button className="p-1 text-slate-500 hover:text-slate-900" title="Змінити" onClick={() => editVillain(v)}>
              <Pencil size={14} />
            </button>
          )}
          {extra}
        </div>
        {v.status === 'queued' ? <div>Здоров’я: {ukNum(v.max_hp)}</div> : (
          <div>
            Здоров’я: {ukNum(v.hp)} з {ukNum(v.max_hp)} · учасників: {v.fighters} · описів: {v.hits}
            <div className="h-2 bg-slate-200 rounded mt-1 max-w-md overflow-hidden">
              <div className="h-full bg-red-600" style={{ width: `${(v.hp / v.max_hp) * 100}%` }} />
            </div>
          </div>
        )}
        {v.status !== 'queued' && v.top.length > 0 && (
          <div className="text-slate-600">
            Найбільше шкоди: {v.top.slice(0, 5).map(t => `${t.name || '—'} (${ukNum(t.damage)})`).join(', ')}
          </div>
        )}
        <div className="text-slate-600">
          {v.rewards.length === 0 ? <span className="text-amber-700">Нагород не задано</span> : (
            <>Нагороди: {v.rewards.map(r =>
              `${placeLabel(r.from, r.to)} – ${data.bonuses.find(b => b.id === r.bonus_id)?.name || '?'}`).join('; ')}</>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="space-y-8 max-w-4xl">
      {msg && <div className="text-sm whitespace-pre-wrap" role="status">{msg}</div>}

      <section className="space-y-3">
        <h3 className="font-bold">Зараз б’ємося</h3>
        {active ? card(active) : (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded p-3">
            Активного архівного поганця немає. Шкода від описів, які закриють зараз, згорить: ні нагород, ні місць за неї не буде.
            {queue.length > 0 ? ' Почніть боротьбу з архівним поганцем із черги.' : ' Додайте архівного поганця.'}
          </p>
        )}
        {active && queue.length === 0 && (
          <p className="text-sm text-amber-800">Черга порожня: після перемоги наступного архівного поганця не буде.</p>
        )}
        <p className="text-xs text-slate-500">
          Чекає на удар у відкритих описах: {ukNum(data.charging)}.
          {perCase > 0 && ` У середньому одна перевірена справа дає ${ukNum(perCase)} шкоди.`}
        </p>
      </section>

      <section className="space-y-3">
        <div className="flex items-center gap-3">
          <h3 className="font-bold">Черга</h3>
          <button className={btn} disabled={busy} onClick={newVillain}><Plus size={14} /> Додати поганця</button>
        </div>
        {queue.length === 0 && <p className="text-sm text-slate-500">Поки порожньо.</p>}
        {queue.map((v, i) => card(v, (
          <span className="flex gap-1 ml-auto">
            {!active && (
              <button className={btnMain} disabled={busy} onClick={() => {
                if (window.confirm(`Почати боротьбу з «${v.name}»? Учасники побачать цього архівного поганця одразу.`)) {
                  run(() => tgApi.startVillain(v.id), `«${v.name}» виходить на бій.`);
                }
              }}><Play size={14} /> Почати</button>
            )}
            <button className={btn} title="Вище" disabled={busy || i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></button>
            <button className={btn} title="Нижче" disabled={busy || i === queue.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></button>
            <button className={btn} title="Прибрати" disabled={busy} onClick={() => {
              if (window.confirm(`Прибрати «${v.name}» із черги?`)) run(() => tgApi.deleteVillain(v.id), 'Прибрано.');
            }}><Trash2 size={14} /></button>
          </span>
        )))}
      </section>

      {villain && (
        <VillainForm
          key={villain.id ?? 'new'} draft={villain} bonuses={data.bonuses} perCase={perCase} busy={busy}
          onCancel={() => setVillain(null)}
          onSave={async v => { if (await run(() => tgApi.saveVillain(v), 'Збережено.')) setVillain(null); }}
        />
      )}

      <section className="space-y-3">
        <div className="flex items-center gap-3">
          <h3 className="font-bold">Бонуси</h3>
          <button className={btn} disabled={busy} onClick={() => setBonus({
            id: null, kind: 'double_ink', name: '', description: '', power: 2, charges: 10, hours: 72, enabled: true,
          })}><Plus size={14} /> Додати бонус</button>
        </div>
        <p className="text-xs text-slate-500">
          Зміни діють на майбутні нагороди. Уже видані бонуси лишаються такими, як були.
        </p>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-slate-500 border-b">
              <th className="py-1 pr-2 font-medium">Бонус</th><th className="pr-2 font-medium">Сила</th>
              <th className="pr-2 font-medium">Заряди</th><th className="pr-2 font-medium">Діє</th>
              <th className="pr-2 font-medium">Видано</th><th />
            </tr>
          </thead>
          <tbody>
            {data.bonuses.map((b: BonusRow) => (
              <tr key={b.id} className={`border-b align-top ${b.enabled ? '' : 'opacity-50'}`}>
                <td className="py-2 pr-2">
                  <b>{b.name}</b>{!b.enabled && ' (вимкнено)'}
                  <div className="text-slate-600">{b.description.replace('{power}', b.power === null ? '' : ukNum(b.power))}</div>
                </td>
                <td className="py-2 pr-2">{b.power === null ? '—' : ukNum(b.power)}</td>
                <td className="py-2 pr-2">{b.charges ?? 'без ліміту'}</td>
                <td className="py-2 pr-2 whitespace-nowrap">{hoursLabel(b.hours)}</td>
                <td className="py-2 pr-2">{b.issued}</td>
                <td className="py-2 whitespace-nowrap">
                  <button className="p-1.5 text-slate-500 hover:text-slate-900" title="Змінити"
                    onClick={() => setBonus({ ...b })}><Pencil size={14} /></button>
                  <button className="p-1.5 text-slate-500 hover:text-red-700 disabled:opacity-30" disabled={busy || b.in_rewards}
                    title={b.in_rewards ? 'Є в нагородах, прибрати не можна' : 'Прибрати'}
                    onClick={() => {
                      if (window.confirm(`Прибрати бонус «${b.name}»? У людей, які його вже мають, він лишиться.`)) {
                        run(() => tgApi.deleteBonus(b.id), 'Прибрано.');
                      }
                    }}><Trash2 size={14} /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {bonus && (
          <BonusForm
            key={bonus.id ?? 'new'} draft={bonus} busy={busy} onCancel={() => setBonus(null)}
            onSave={async b => { if (await run(() => tgApi.saveBonus(b), 'Збережено.')) setBonus(null); }}
          />
        )}
      </section>

      {defeated.length > 0 && (
        <section className="space-y-3">
          <h3 className="font-bold">Переможені</h3>
          {defeated.map(v => card(v, <span className="text-slate-500">{fmtDate(v.defeated_at)}</span>))}
        </section>
      )}
    </div>
  );
};

const VillainForm: React.FC<{
  draft: VillainDraft & { photo_url: string };
  bonuses: BonusRow[];
  perCase: number;
  busy: boolean;
  onSave: (v: VillainDraft) => void;
  onCancel: () => void;
}> = ({ draft, bonuses, perCase, busy, onSave, onCancel }) => {
  const [v, setV] = useState(draft);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const setReward = (i: number, patch: Partial<VillainDraft['rewards'][number]>) =>
    setV({ ...v, rewards: v.rewards.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const lastTo = v.rewards.length ? v.rewards[v.rewards.length - 1].to : 0;

  const pickPhoto = async (file?: File) => {
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      const r = await tgApi.uploadVillainPhoto(await toJpegBase64(file));
      setV(cur => ({ ...cur, photo: r.photo, photo_url: r.photo_url }));
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setUploading(false);
    }
  };

  return (
    <form
      className="border-2 border-indigo-200 rounded-lg p-4 space-y-4"
      onSubmit={e => {
        e.preventDefault();
        onSave({ id: v.id, name: v.name, description: v.description, photo: v.photo, max_hp: v.max_hp, rewards: v.rewards });
      }}
    >
      <h3 className="font-bold">{v.id ? 'Змінити архівного поганця' : 'Новий архівний поганець'}</h3>
      <div className="grid sm:grid-cols-2 gap-4">
        <Field label="Ім’я">
          <input id="villain-name" className={input} value={v.name} maxLength={60} required onChange={e => setV({ ...v, name: e.target.value })} />
        </Field>
        <Field label="Здоров’я"
          hint={perCase > 0 && v.max_hp > 0 ? `Приблизно ${Math.ceil(v.max_hp / perCase)} перевірених справ` : 'Одна справа зазвичай дає кілька балів шкоди'}>
          <input id="villain-hp" type="number" min={1} step={1} className={input} value={v.max_hp || ''} required
            onChange={e => setV({ ...v, max_hp: Number(e.target.value) })} />
        </Field>
      </div>
      <Field label={`Опис (${v.description.length} з 700)`}>
        <textarea id="villain-desc" className={input} rows={4} maxLength={700} value={v.description}
          onChange={e => setV({ ...v, description: e.target.value })} />
      </Field>
      <div className="flex items-center gap-3">
        {v.photo_url && <img src={v.photo_url} alt="" className="w-24 h-24 object-cover rounded" />}
        <Field label={uploading ? 'Завантажую фото…' : 'Фото'} hint="Фото зберігається в каналі бота.">
          <input type="file" accept="image/*" disabled={uploading} onChange={e => pickPhoto(e.target.files?.[0])} />
        </Field>
        {v.photo && <button type="button" className={btn} onClick={() => setV({ ...v, photo: '', photo_url: '' })}>Прибрати фото</button>}
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm text-slate-600 mb-1">Нагороди за місце в списку шкоди</legend>
        {v.rewards.map((r, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
            з <input aria-label="З місця" type="number" min={1} className={`${input} !w-20`} value={r.from || ''} required
              onChange={e => setReward(i, { from: Number(e.target.value) })} />
            по <input aria-label="По місце" type="number" min={r.from} className={`${input} !w-20`} value={r.to ?? ''} placeholder="усі"
              onChange={e => setReward(i, { to: e.target.value ? Number(e.target.value) : null })} />
            <select aria-label="Бонус" className={`${input} !w-64`} value={r.bonus_id} onChange={e => setReward(i, { bonus_id: Number(e.target.value) })}>
              {bonuses.map(b => <option key={b.id} value={b.id}>{b.name}{b.enabled ? '' : ' (вимкнено)'}</option>)}
            </select>
            <button type="button" className={btn} title="Прибрати нагороду"
              onClick={() => setV({ ...v, rewards: v.rewards.filter((_, j) => j !== i) })}><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" className={btn} disabled={!bonuses.length} onClick={() => {
          const from = lastTo === null ? 1 : lastTo + 1;
          setV({ ...v, rewards: [...v.rewards, { from, to: from, bonus_id: bonuses[0].id }] });
        }}><Plus size={14} /> Додати нагороду</button>
        <p className="text-xs text-slate-500">
          Одному місцю можна дати кілька бонусів: додайте кілька рядків. Порожнє «по» означає всіх, хто нижче.
        </p>
      </fieldset>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button className={btnMain} disabled={busy || uploading}>Зберегти</button>
        <button type="button" className={btn} onClick={onCancel}>Скасувати</button>
      </div>
    </form>
  );
};

const BonusForm: React.FC<{
  draft: BonusDraft; busy: boolean; onSave: (b: BonusDraft) => void; onCancel: () => void;
}> = ({ draft, busy, onSave, onCancel }) => {
  const [b, setB] = useState(draft);
  const kind = BONUS_KINDS[b.kind as BonusKind];
  const count = (v: string) => (v ? Number(v) : null);
  return (
    <form className="border-2 border-indigo-200 rounded-lg p-4 space-y-4" onSubmit={e => { e.preventDefault(); onSave(b); }}>
      <h3 className="font-bold">{b.id ? 'Змінити бонус' : 'Новий бонус'}</h3>
      <div className="grid sm:grid-cols-2 gap-4">
        <Field label="Що робить">
          <select id="bonus-kind" className={input} value={b.kind} onChange={e => setB({ ...b, kind: e.target.value })}>
            {Object.entries(BONUS_KINDS).map(([k, x]) => <option key={k} value={k}>{x.label}</option>)}
          </select>
        </Field>
        <Field label="Назва">
          <input id="bonus-name" className={input} value={b.name} maxLength={60} required onChange={e => setB({ ...b, name: e.target.value })} />
        </Field>
      </div>
      <Field label="Пояснення для учасників" hint={kind.power ? 'Замість {power} підставиться сила бонусу.' : undefined}>
        <textarea id="bonus-desc" className={input} rows={2} maxLength={300} value={b.description}
          onChange={e => setB({ ...b, description: e.target.value })} />
      </Field>
      <div className="grid grid-cols-3 gap-4">
        {kind.power && (
          <Field label={kind.power} hint={kind.multiplier ? 'Від 1 до 2. Разом множники дають не більше ×2.' : undefined}>
            <input id="bonus-power" type="number" min={1} max={kind.multiplier ? 2 : 1000} step={kind.multiplier ? 0.05 : 1} className={input}
              value={b.power ?? ''} required onChange={e => setB({ ...b, power: count(e.target.value) })} />
          </Field>
        )}
        <Field label="Заряди" hint="Порожньо – без ліміту">
          <input id="bonus-charges" type="number" min={1} className={input} value={b.charges ?? ''}
            onChange={e => setB({ ...b, charges: count(e.target.value) })} />
        </Field>
        <Field label="Діє, годин" hint="Порожньо – до наступної перемоги">
          <input id="bonus-hours" type="number" min={1} className={input} value={b.hours ?? ''}
            onChange={e => setB({ ...b, hours: count(e.target.value) })} />
        </Field>
      </div>
      <label className="text-sm flex items-center gap-1.5">
        <input type="checkbox" checked={b.enabled} onChange={e => setB({ ...b, enabled: e.target.checked })} />
        Видавати цей бонус
      </label>
      <div className="flex gap-2">
        <button className={btnMain} disabled={busy}>Зберегти</button>
        <button type="button" className={btn} onClick={onCancel}>Скасувати</button>
      </div>
    </form>
  );
};
