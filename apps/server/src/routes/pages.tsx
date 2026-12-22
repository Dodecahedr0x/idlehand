import { Hono } from 'hono';
import type { Context } from 'hono';
import { AGENT_ROLES, PROVIDERS, type BoardSettings, type HumanDecision, type Provider, type UsageSummary } from '@idlehand/shared';
import type { AppEnv } from '../app.ts';
import { repoRowToCard, userToMe } from '../db.ts';
import { reposForUser } from './api.ts';
import { Landing } from '../pages/Landing.tsx';
import { Popular } from '../pages/Popular.tsx';
import { Repos } from '../pages/Repos.tsx';
import { Board } from '../pages/Board.tsx';
import { TicketPage } from '../pages/TicketPage.tsx';
import { Settings } from '../pages/Settings.tsx';
import { Data } from '../pages/Data.tsx';
import { Install } from '../pages/Install.tsx';
import { Message, SignIn } from '../pages/Message.tsx';
import { safeNext } from '../session.ts';
import { CliApprove } from '../pages/CliApprove.tsx';

export function pageRoutes() {
  const r = new Hono<AppEnv>();

  r.get('/login', (c) => {
    const user = c.get('user');
    return c.html(<SignIn next={safeNext(c.req.query('next'))} me={user ? userToMe(user) : null} />);
  });

  r.get('/', (c) => {
    const { store } = c.get('deps');
    const user = c.get('user');
    return c.html(<Landing me={user ? userToMe(user) : null} popular={store.listPopular(12, user?.id ?? null)} />);
  });

  r.get('/popular', (c) => {
    const { store } = c.get('deps');
    const user = c.get('user');
    return c.html(<Popular me={user ? userToMe(user) : null} popular={store.listPopular(200, user?.id ?? null)} />);
  });

  r.get('/install', (c) => {
    const user = c.get('user');
    return c.html(<Install me={user ? userToMe(user) : null} />);
  });

  r.get('/data', (c) => {
    const user = c.get('user');
    return c.html(<Data me={user ? userToMe(user) : null} />);
  });

  const toLogin = (c: Context<AppEnv>) => c.redirect(`/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`);

  // Old links keep working.
  r.get('/dashboard', (c) => c.redirect('/board', 302));

  r.get('/board', (c) => {
    const user = c.get('user');
    if (!user) return toLogin(c);
    const { store, config } = c.get('deps');
    const tickets = store.tickets(user.id);
    return c.html(
      <Board
        me={userToMe(user)}
        tickets={tickets.list()}
        usage={usageAll(tickets)}
        settings={tickets.settings()}
        baseUrl={config.baseUrl}
        selectedCount={store.listSelections(user.id).length}
        {...store.getSetupStatus(user.id)}
      />,
    );
  });

  r.get('/board/tickets/:id', (c) => {
    const user = c.get('user');
    if (!user) return toLogin(c);
    const t = ticketFor(c);
    if (!t) return c.html(<Message me={userToMe(user)} title="This ticket isn’t on your board." description="It may have been removed, or it belongs to another account." href="/board" action="Back to the board" />, 404);
    const flash = { approve: 'Approved. Your runner publishes it on its next pass.', changes: 'Sent back to Todo with your notes.', cancel: 'Ticket canceled.', stale: 'That decision no longer applies. The ticket moved on meanwhile.' }[c.req.query('done') ?? ''] ?? null;
    return c.html(<TicketPage me={userToMe(user)} t={t} flash={flash} />);
  });

  r.post('/board/tickets/:id/decide', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(`/board/tickets/${encodeURIComponent(id)}`)}`, 303);
    if (!sameOrigin(c)) return c.text('Cross-site request refused.', 403);
    const t = ticketFor(c);
    if (!t) return c.html(<Message me={userToMe(user)} title="This ticket isn’t on your board." description="It may have been removed, or it belongs to another account." href="/board" action="Back to the board" />, 404);
    const form = await c.req.parseBody();
    const decision = String(form.decision ?? '');
    if (decision !== 'approve' && decision !== 'changes' && decision !== 'cancel') return c.text('Choose approve, changes or cancel.', 400);
    const comment = String(form.comment ?? '').trim().slice(0, 8000);
    if (decision === 'changes' && !comment) return c.text('Say what should change.', 400);
    const done = c.get('deps').store.tickets(user.id).decide(t.id, decision as HumanDecision, comment);
    return c.redirect(`/board/tickets/${t.id}?done=${done ? decision : 'stale'}`, 303);
  });

  r.get('/settings', (c) => {
    const user = c.get('user');
    if (!user) return toLogin(c);
    const tickets = c.get('deps').store.tickets(user.id);
    return c.html(<Settings me={userToMe(user)} settings={tickets.settings()} usage={usageAll(tickets)} runs={tickets.runs(30)} saved={c.req.query('saved') === '1'} />);
  });

  r.post('/settings', async (c) => {
    const user = c.get('user');
    if (!user) return c.redirect('/login?next=%2Fsettings', 303);
    if (!sameOrigin(c)) return c.text('Cross-site request refused.', 403);
    const tickets = c.get('deps').store.tickets(user.id);
    const form = await c.req.parseBody();
    tickets.saveSettings(settingsFromForm(form, tickets.settings()));
    return c.redirect('/settings?saved=1', 303);
  });

  r.get('/repos', async (c) => {
    const user = c.get('user');
    if (!user) return toLogin(c);
    const { store } = c.get('deps');
    const page = Math.min(1000, Math.max(1, Math.floor(Number(c.req.query('page') ?? 1) || 1)));
    let mine: ReturnType<typeof repoRowToCard>[] = [];
    let reposError: string | null = null;
    try {
      const inputs = await reposForUser(c, user, page);
      mine = store.decorateCards(inputs.map((i) => repoRowToCard(store.upsertRepo(i))), user.id);
    } catch (e) {
      reposError = e instanceof Error ? e.message : String(e);
    }
    return c.html(
      <Repos
        me={userToMe(user)}
        selected={store.listSelections(user.id)}
        mine={mine}
        page={page}
        hasMore={mine.length >= 50}
        reposError={reposError}
        runsFor={(fullName) => store.listRunReportsForRepo(user.id, fullName, 5)}
      />,
    );
  });

  r.get('/cli/approve', (c) => {
    const user = c.get('user');
    const code = (c.req.query('code') ?? '').trim().toUpperCase();
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(`/cli/approve?code=${code}`)}`);
    const { store } = c.get('deps');
    const row = code ? store.getDeviceCodeByUserCode(code) : null;
    return c.html(<CliApprove me={userToMe(user)} userCode={code} status={row ? row.status : 'missing'} />);
  });

  r.post('/cli/approve', async (c) => {
    const user = c.get('user');
    const form = await c.req.parseBody();
    const code = String(form.userCode ?? '').trim().toUpperCase();
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(`/cli/approve?code=${code}`)}`);
    const { store } = c.get('deps');
    const decision = String(form.decision ?? '');
    if (decision !== 'approve' && decision !== 'deny') return c.text('Choose connect or deny.', 400);
    const row = code ? store.getDeviceCodeByUserCode(code) : null;
    if (!row || row.status !== 'pending') {
      return c.html(<CliApprove me={userToMe(user)} userCode={code} status={row ? row.status : 'missing'} />, 400);
    }
    if (decision === 'approve') {
      store.approveDeviceCode(row.device_code, user.id, `cli ${new Date().toISOString().slice(0, 10)}`);
      return c.html(<CliApprove me={userToMe(user)} userCode={code} status="approved" />);
    }
    store.denyDeviceCode(row.device_code);
    return c.html(<CliApprove me={userToMe(user)} userCode={code} status="denied" />);
  });

  return r;
}

function ticketFor(c: Context<AppEnv>) {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return c.get('deps').store.tickets(c.get('user')!.id).get(id);
}

function usageAll(tickets: { usage(p: Provider): UsageSummary }): Record<Provider, UsageSummary> {
  return Object.fromEntries(PROVIDERS.map((p) => [p, tickets.usage(p)])) as Record<Provider, UsageSummary>;
}

/** Form posts rely on the Lax session cookie; also refuse a browser-reported foreign Origin. */
function sameOrigin(c: Context<AppEnv>): boolean {
  const origin = c.req.header('origin');
  if (!origin || origin === 'null') return !origin;
  const allowed = new Set([new URL(c.req.url).origin, new URL(c.get('deps').config.baseUrl).origin]);
  return allowed.has(origin);
}

/** Empty limit = no limit. A malformed value keeps the current one. */
function settingsFromForm(form: Record<string, unknown>, current: BoardSettings): BoardSettings {
  const str = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined);
  const next: BoardSettings = structuredClone(current);
  for (const role of AGENT_ROLES) {
    const v = str(`instructions.${role}`);
    if (v !== undefined) next.instructions[role] = v.replace(/\r\n/g, '\n').trim();
  }
  const limit = (k: string, fallback: number | null): number | null => {
    const v = str(k);
    if (v === undefined) return fallback;
    if (!v.trim()) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fallback;
  };
  for (const p of PROVIDERS) {
    next.limits[p] = { dailyUsd: limit(`limits.${p}.daily`, current.limits[p].dailyUsd), weeklyUsd: limit(`limits.${p}.weekly`, current.limits[p].weeklyUsd) };
  }
  const cap = Number(str('capacity'));
  if (Number.isFinite(cap)) next.capacity = cap;
  return next;
}
