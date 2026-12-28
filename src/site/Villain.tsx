// Архівний поганець: боротьба, моя шкода, бонуси й нагороди. Те саме, що в боті.
import React, { useState } from 'react';
import { BONUS_HOWTO, BONUS_KINDS, BonusKind, SIGNS, hoursLabel, leftLabel, placeLabel } from '../lib/villains';
import { SiteBonus, VillainState, api } from './api';
import { Wait, num, useLoad } from './Sections';
import { Tip } from './Tip';

type Notify = (t: string, tone?: 'ok' | 'warn') => void;

export function HpBar({ hp, max }: { hp: number; max: number }) {
  return (
    <div className="bar hp" role="meter" aria-label="Здоров’я архівного поганця" aria-valuemin={0} aria-valuemax={max} aria-valuenow={hp}>
      <i style={{ width: `${Math.max(hp > 0 ? 2 : 0, (hp / max) * 100)}%` }} />
    </div>
  );
}

type BonusInfo = NonNullable<VillainState['catalog']>[number];

const howTo = (kind: string) => BONUS_KINDS[kind as BonusKind]?.how;
const limits = (b: BonusInfo) => `Діє ${hoursLabel(b.hours)}${b.charges === null ? '' : ` · зарядів: ${b.charges}`}`;

const Bonus: React.FC<{ b: SiteBonus; busy: boolean; activate: (b: SiteBonus, choice?: string) => void }> = ({ b, busy, activate }) => {
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<Array<{ id: string; name: string }> | null>(null);
  const [error, setError] = useState('');
  const start = () => {
    if (b.kind !== 'partner' && b.kind !== 'sign') return activate(b);
    setOpen(!open);
    setError('');
    if (b.kind === 'partner' && !people) api.partners().then(r => setPeople(r.people), e => setError(e.message));
  };
  const info = [b.active ? leftLabel(b.expires_at) : `діє ${hoursLabel(b.hours)}`];
  if (b.charges !== null) info.push(`зарядів: ${b.charges}`);
  if (b.active && b.kind === 'streak') info.push(`справ поспіль: ${b.progress} з 5`);
  if (b.active && b.kind === 'partner' && b.choice) info.push(`напарник: ${b.choice}`);
  return (
    <li className={b.active ? 'on' : ''}>
      <div>
        <h3>{b.kind === 'sign' && b.choice} {b.name}{b.active && <em>діє</em>}</h3>
        <p>{b.description}</p>
        <p className="muted">{howTo(b.kind)}</p>
        <p className="muted">{info.join(' · ')}</p>
      </div>
      {!b.active && <button className="btn" disabled={busy} aria-expanded={b.kind === 'partner' || b.kind === 'sign' ? open : undefined} onClick={start}>Увімкнути</button>}
      {open && !b.active && (
        <div className="choice">
          {b.kind === 'sign' ? (
            <>
              <p>Оберіть свій знак. Змінити його потім не можна.</p>
              <div className="signs">
                {SIGNS.map(s => <button key={s} className="btn" disabled={busy} onClick={() => activate(b, s)}>{s}</button>)}
              </div>
            </>
          ) : error ? <p className="error" role="alert">{error}</p> : !people ? <p className="muted">Шукаю учасників…</p>
            : people.length === 0 ? <p>Зараз немає вільних учасників. Спробуйте пізніше, бонус нікуди не дінеться.</p> : (
              <>
                <p>Кого взяти в напарники? Людина одразу отримає такий самий бонус.</p>
                <div className="people">
                  {people.map(p => <button key={p.id} className="btn" disabled={busy} onClick={() => activate(b, p.id)}>{p.name}</button>)}
                </div>
              </>
            )}
        </div>
      )}
    </li>
  );
};

export function VillainScreen({ notify, onChanged }: { notify: Notify; onChanged: () => void }) {
  const { data, setData, error, retry } = useLoad<VillainState>(api.villain);
  const [busy, setBusy] = useState(false);
  if (!data) return <><h1>Архівний поганець</h1><Wait error={error} retry={retry} /></>;
  const v = data.villain;

  const activate = async (b: SiteBonus, choice = '') => {
    setBusy(true);
    try {
      setData(await api.activateBonus(b.id, choice));
      notify(`«${b.name}» увімкнено`);
      onChanged();
    } catch (e: any) {
      notify(e.message, 'warn');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>{v ? v.name : 'Архівний поганець'}</h1>
      {v ? (
        <section className={`enemy${v.photo ? '' : ' bare'}`}>
          {v.photo && <img src={v.photo} alt={v.name} />}
          <div>
            <p className="big">{num(v.hp)} <span>з {num(v.max_hp)} здоров’я</span></p>
            <HpBar hp={v.hp} max={v.max_hp} />
            {v.description && <p className="about">{v.description}</p>}
          </div>
        </section>
      ) : (
        <p>{data.defeated.length ? 'Усіх архівних поганців переможено! Новий з’явиться згодом.' : 'Архівний поганець ще не з’явився.'} Бали за перевірку справ нараховуються як завжди.</p>
      )}

      {v && (
        <>
          <dl className="figures">
            <div><dt>Ваша шкода <Tip about="Ваша шкода">Скільки здоров’я ви вже зняли з цього архівного поганця. Число зростає, коли повністю перевірено опис, у якому ви працювали.</Tip></dt><dd>{num(data.my?.damage || 0)}</dd></div>
            <div><dt>Ваше місце <Tip about="Ваше місце">Ваше місце за шкодою серед учасників бою. Від нього залежить нагорода за перемогу. Риска означає, що ви ще не завдали шкоди.</Tip></dt><dd>{data.my ? data.my.place : '—'}</dd></div>
            <div><dt>Чекає на удар <Tip about="Чекає на удар">Ваша шкода за справи, які вже остаточно перевірено. Архівний поганець отримає її, коли перевірять решту справ опису.</Tip></dt><dd>{num(data.my_charging)}</dd></div>
            <div><dt>Усього учасників <Tip about="Усього учасників">Скільки людей уже завдали шкоди цьому архівному поганцю.</Tip></dt><dd>{num(data.fighters)}</dd></div>
          </dl>
          <p className="muted under">
            Підтверджені бали за опис стають шкодою, щойно весь опис перевірено. Доти вони чекають на удар.
          </p>
        </>
      )}

      <h2>Мої бонуси</h2>
      {data.bonuses.length === 0
        ? <p className="muted">Бонусів поки немає. Їх отримують за перемогу над архівним поганцем.</p>
        : (
          <>
            <p className="muted">Час починає йти, коли ви вмикаєте бонус.</p>
            <ul className="bonuses">
              {data.bonuses.map(b => <Bonus key={b.id} b={b} busy={busy} activate={activate} />)}
            </ul>
          </>
        )}
      <details className="more">
        <summary>Як користуватися бонусами</summary>
        <ol>{BONUS_HOWTO.map(t => <li key={t}>{t}</li>)}</ol>
      </details>
      {!!data.catalog?.length && (
        <details className="more">
          <summary>Які бувають бонуси</summary>
          <ul className="bonuses">
            {data.catalog.map((b, i) => (
              <li key={i}>
                <div>
                  <h3>{b.name}</h3>
                  <p>{b.description}</p>
                  <p className="muted">{howTo(b.kind)}</p>
                  <p className="muted">{limits(b)}</p>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}

      {data.rewards.length > 0 && (
        <>
          <h2>Нагороди за перемогу</h2>
          <dl className="rewards">
            {data.rewards.map((r, i) => (
              <div key={i}><dt>{placeLabel(r.from, r.to)}</dt><dd>
                {r.bonuses.map((name, j) => {
                  const b = data.catalog?.find(c => c.name === name);
                  return (
                    <span key={j} className="prize">
                      {name}{b && <> <Tip about={name}>{b.description} {limits(b)}.</Tip></>}{j < r.bonuses.length - 1 && ', '}
                    </span>
                  );
                })}
              </dd></div>
            ))}
          </dl>
        </>
      )}

      {data.top.length > 0 && (
        <>
          <h2>Найбільше шкоди</h2>
          <ol className="rating">
            {data.top.map((t, i) => {
              const mine = data.my?.place === i + 1;
              return (
                <li key={i} className={`${i < 3 ? 'top' : ''}${mine ? ' mine' : ''}`}>
                  <span className="place">{i + 1}</span>
                  <span className="name">{t.name || '—'}{mine && <em>ви</em>}</span>
                  <b>{num(t.damage)}</b>
                </li>
              );
            })}
          </ol>
        </>
      )}

      {data.defeated.length > 0 && (
        <>
          <h2>Кого вже перемогли</h2>
          <ul className="fallen">
            {data.defeated.map((d, i) => (
              <li key={i}>
                {d.photo && <img src={d.photo} alt="" loading="lazy" />}
                <div>
                  <h3>{d.name}</h3>
                  <p className="muted">
                    {new Date(d.at).toLocaleDateString('uk-UA')}
                    {d.winner && ` · найбільше шкоди: ${d.winner}`}
                    {d.my_place && ` · ваше місце: ${d.my_place}`}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
