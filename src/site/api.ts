// Клієнт API сайту (/api/site) і сесія. Людину впізнаємо лише через бота.

export interface CaseField { label: string; role: string; comment: boolean; value: string; orig?: string }
export interface SiteCase {
  id: string; version: number; title: string; page: string; image: string; opys_url: string;
  fields: CaseField[]; first: boolean;
}
export type AnswerKind = 'ok' | 'edit' | 'no_case' | 'skip';
export interface AnswerResult {
  result: 'accepted' | 'duplicate' | 'closed' | 'stale' | 'empty' | 'blank' | 'gone';
  kind: AnswerKind; case: SiteCase | null;
}
export interface Me {
  name: string; paused: boolean; total: number; month: number; rank: number; users: number; today: number;
  villain: { name: string; hp: number; max_hp: number } | null;
  ready: number;   // бонуси, які ще не ввімкнено
}
export interface Points {
  pending_cases: number; pending_points: number;
  recent: Array<{
    title: string; number: string; kind: AnswerKind; points: number; damage: number | null; is_case: boolean;
    diffs: Array<{ label: string; mine: string; final: string }>;
  }>;
}
export interface Rating { month: string; months: string[]; total: number; top: Array<{ name: string; points: number; sign: string; title: string }> }
export interface SiteBonus {
  id: number; kind: string; name: string; description: string; charges: number | null; hours: number | null;
  active: boolean; expires_at: string | null; progress: number; choice: string | null;
}
export interface VillainState {
  villain: { name: string; description: string; photo: string; hp: number; max_hp: number } | null;
  fighters: number;
  top: Array<{ name: string; damage: number }>;
  my: { damage: number; place: number } | null;
  charging: number; my_charging: number;
  rewards: Array<{ from: number; to: number | null; bonuses: string[] }>;
  defeated: Array<{ name: string; photo: string; at: string; winner: string | null; my_place: number | null }>;
  bonuses: SiteBonus[];
  catalog?: Array<Pick<SiteBonus, 'kind' | 'name' | 'description' | 'charges' | 'hours'>>;
}
export interface Progress {
  fund: { number: string; total: number; done: number; remaining: number; eta_from: string | null; eta_to: string | null };
  done_count: number;
  open: Array<{ name: string; total: number; done: number; pct: number }>;
}
export interface Profile {
  name: string; city: string; region: string; facebook: string; paused: boolean; has_photo: boolean; has_contact: boolean;
}
export interface Keywords { blocks: Array<{ id: number; variants: string[]; active: boolean }>; max: number; matched?: number }
export interface LoginCode { code: string; secret: string; number: number; link: string; at: number }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const TOKEN_KEY = 'site_token';
const OLD_TOKEN_KEY = 'verif_session_token'; // стара сесія «ніком»: її бали переходять людині

// Сховище може бути закрите (приватний режим) — тоді сесія живе до закриття вкладки.
let memoryToken = '';
export const storage = {
  get(k: string): string { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* лишається в пам'яті */ } },
  del(k: string) { try { localStorage.removeItem(k); } catch { /* нічого видаляти */ } },
};
export const session = {
  get: () => memoryToken || storage.get(TOKEN_KEY),
  set(t: string) { memoryToken = t; storage.set(TOKEN_KEY, t); },
  clear() { memoryToken = ''; storage.del(TOKEN_KEY); },
};

let onExpired: () => void = () => {};
export const setOnExpired = (fn: () => void) => { onExpired = fn; };

async function call<T>(path: string, o: { method?: string; body?: unknown; open?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  // Спільні для всіх дані просимо без токена: інакше CDN їх не закешує.
  if (!o.open) headers.Authorization = `Bearer ${session.get()}`;
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`/api/site${path}`, {
      method: o.method || (o.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'offline', 'Немає зв’язку. Перевірте інтернет і спробуйте ще раз.');
  }
  const data = await res.json().catch(() => null);
  if (res.ok && data) return data as T;
  const code = data?.error || 'internal';
  if (res.status === 401 && !o.open) {
    session.clear();
    onExpired();
  }
  throw new ApiError(res.status, code,
    data?.message && data.message !== code ? data.message : 'Щось пішло не так. Спробуйте ще раз.');
}

export const api = {
  loginStart: () => call<Omit<LoginCode, 'at'>>('/auth/start', { body: {}, open: true }),
  async loginStatus(c: LoginCode): Promise<'pending' | 'expired' | 'ok'> {
    const r = await call<{ status: 'pending' | 'expired' | 'ok'; token?: string }>('/auth/status', {
      body: { code: c.code, secret: c.secret, old_token: storage.get(OLD_TOKEN_KEY) || undefined }, open: true,
    });
    if (r.status === 'ok' && r.token) {
      session.set(r.token);
      storage.del(OLD_TOKEN_KEY);
    }
    return r.status;
  },
  async loginWebApp(initData: string) {
    const r = await call<{ token: string }>('/auth/webapp', { body: { init_data: initData }, open: true });
    session.set(r.token);
  },
  me: () => call<Me>('/me'),
  next: () => call<{ case: SiteCase | null }>('/next', { body: {} }),
  answer: (b: { case_id: string; version: number; kind: AnswerKind; answers?: string[] }) =>
    call<AnswerResult>('/answer', { body: b }),
  points: () => call<Points>('/points'),
  villain: () => call<VillainState>('/villain'),
  partners: () => call<{ people: Array<{ id: string; name: string }> }>('/partners'),
  activateBonus: (id: number, choice: string) => call<VillainState>(`/bonuses/${id}`, { body: { choice } }),
  rating: (month: string) => call<Rating>(`/rating${month ? `?month=${month}` : ''}`, { open: true }),
  progress: () => call<Progress>('/progress', { open: true }),
  profile: () => call<Profile>('/profile'),
  saveProfile: (p: Partial<Pick<Profile, 'name' | 'city' | 'region' | 'facebook' | 'paused'>>) =>
    call<{ ok: boolean }>('/profile', { body: p }),
  keywords: () => call<Keywords>('/keywords'),
  addKeywords: (variants: string[]) => call<Keywords>('/keywords', { body: { variants } }),
  removeKeywords: (id: number) => call<Keywords>(`/keywords/${id}`, { method: 'DELETE' }),
};
