import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import {
  AGENT_ROLES, PROVIDERS, TICKET_STATUSES,
  type AgentRunRecord, type DeviceCodePoll, type DeviceCodeStart, type NewTicket, type NoteAuthor, type OutboxAction, type Provider, type RunReport, type TicketPatch, type TicketStatus,
} from '@idlehand/shared';
import type { AppEnv } from '../app.ts';
import { repoRowToCard, userToMe, type RepoInput, type UserRow } from '../db.ts';
import { GitHubError } from '../github.ts';

const DEVICE_CODE_TTL_MS = 15 * 60 * 1000;
const ANON_PER_MINUTE = 10;
const KINDS = new Set(['review-pr', 'fix-issue', 'review-codebase']);
const PROVIDER_NAMES = new Set<string>(PROVIDERS);
const OUTCOMES = new Set(['reviewed', 'merged', 'closed', 'pr-opened', 'issues-filed', 'nothing-found', 'unverified', 'failed']);

class WindowLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  allow(key: string): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

function clientKey(c: Context<AppEnv>): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const ip = forwarded.split(',')[0]?.trim();
    if (ip) return ip;
  }
  return c.req.header('x-real-ip')?.trim() || 'unknown';
}

/** Cookie-session guard with a cheap CSRF check for mutations. */
async function requireSession(c: Context<AppEnv>, next: Next) {
  const user = c.get('user');
  if (!user) return c.json({ error: 'unauthenticated' }, 401);
  if (c.req.method !== 'GET' && c.req.header('x-requested-with') !== 'fetch') {
    return c.json({ error: 'missing X-Requested-With: fetch header' }, 403);
  }
  await next();
}

/** Bearer CLI-token guard; sets `user`. */
async function requireBearer(c: Context<AppEnv>, next: Next) {
  const auth = c.req.header('authorization') ?? '';
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]+)$/i);
  if (!m) return c.json({ error: 'missing bearer token' }, 401);
  const user = c.get('deps').store.userForCliToken(m[1]!);
  if (!user) return c.json({ error: 'invalid token' }, 401);
  c.set('user', user);
  await next();
}

function tokenRejected(e: unknown): e is GitHubError {
  return e instanceof GitHubError;
}

/** Repos for a user. A read:user token cannot list private repos, so fall back to the public list. */
export async function reposForUser(c: Context<AppEnv>, user: UserRow, page: number): Promise<RepoInput[]> {
  const { github } = c.get('deps');
  if (!user.access_token) return github.listPublicReposFor(user.login, page);
  try {
    return await github.listUserRepos(user.access_token, page);
  } catch (e) {
    if (!tokenRejected(e)) throw e;
    return github.listPublicReposFor(user.login, page);
  }
}

export function apiRoutes() {
  const r = new Hono<AppEnv>();
  const searchLimiter = new WindowLimiter(ANON_PER_MINUTE, 60_000);
  const codeLimiter = new WindowLimiter(ANON_PER_MINUTE, 60_000);

  /* ---- browser (cookie) ---- */

  r.get('/api/me', requireSession, (c) => c.json(userToMe(c.get('user')!)));

  r.get('/api/me/repos', requireSession, async (c) => {
    const { store } = c.get('deps');
    const user = c.get('user')!;
    const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
    const inputs = await reposForUser(c, user, page);
    const cards = inputs.map((i) => repoRowToCard(store.upsertRepo(i)));
    return c.json(store.decorateCards(cards, user.id));
  });

  r.get('/api/selections', requireSession, (c) => {
    const { store } = c.get('deps');
    return c.json(store.listSelections(c.get('user')!.id));
  });

  r.post('/api/selections', requireSession, async (c) => {
    const { store, github } = c.get('deps');
    const user = c.get('user')!;
    const body = (await c.req.json().catch(() => null)) as { owner?: string; name?: string } | null;
    const owner = body?.owner?.trim();
    const name = body?.name?.trim();
    if (!owner || !name || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) return c.json({ error: 'owner and name required' }, 400);
    // A read:user token is rejected for repository reads. The public repo is still includeable.
    let input: RepoInput | null = null;
    try {
      input = await github.getRepo(owner, name, user.access_token);
    } catch (e) {
      if (!user.access_token || !tokenRejected(e)) throw e;
    }
    if (!input && user.access_token) input = await github.getRepo(owner, name, null);
    if (!input) return c.json({ error: `repo ${owner}/${name} not found on GitHub` }, 404);
    const row = store.upsertRepo(input);
    store.addSelection(user.id, row.id);
    const sel = store.listSelections(user.id).find((s) => s.fullName.toLowerCase() === row.full_name.toLowerCase());
    return c.json(sel, 201);
  });

  r.delete('/api/selections/:owner/:name', requireSession, (c) => {
    const { store } = c.get('deps');
    const row = store.getRepoByFullName(`${c.req.param('owner')}/${c.req.param('name')}`);
    if (!row) return c.json({ error: 'not found' }, 404);
    const removed = store.removeSelection(c.get('user')!.id, row.id);
    return removed ? c.json({ ok: true }) : c.json({ error: 'not selected' }, 404);
  });

  r.get('/api/repos/popular', (c) => {
    const { store } = c.get('deps');
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    return c.json(store.listPopular(limit, c.get('user')?.id ?? null));
  });

  r.get('/api/repos/search', async (c) => {
    const { store, github } = c.get('deps');
    const q = (c.req.query('q') ?? '').trim();
    if (!q) return c.json([]);
    const user = c.get('user');
    if (!user && !searchLimiter.allow(clientKey(c))) return c.json({ error: 'too many requests' }, 429);
    let inputs: RepoInput[];
    try {
      inputs = await github.searchRepos(q, user?.access_token);
    } catch (e) {
      if (!user?.access_token || !tokenRejected(e)) throw e;
      inputs = await github.searchRepos(q, null);
    }
    const cards = inputs.map((i) => ({
      owner: i.owner,
      name: i.name,
      fullName: `${i.owner}/${i.name}`,
      description: i.description,
      htmlUrl: i.htmlUrl,
      private: i.private,
      defaultBranch: i.defaultBranch,
      language: i.language,
      stars: i.stars,
    }));
    return c.json(store.decorateCards(cards, user?.id ?? null));
  });

  /* ---- CLI device flow (no auth) ---- */

  r.post('/api/cli/codes', (c) => {
    const { store, config } = c.get('deps');
    if (!codeLimiter.allow(clientKey(c))) return c.json({ error: 'too many requests' }, 429);
    const row = store.createDeviceCode(DEVICE_CODE_TTL_MS);
    const out: DeviceCodeStart = {
      deviceCode: row.device_code,
      userCode: row.user_code,
      verificationUrl: `${config.baseUrl}/cli/approve?code=${encodeURIComponent(row.user_code)}`,
      expiresAt: row.expires_at,
      interval: 3,
    };
    return c.json(out, 201);
  });

  r.get('/api/cli/codes/:deviceCode', (c) => {
    const { store } = c.get('deps');
    const row = store.getDeviceCode(c.req.param('deviceCode'));
    if (!row) return c.json({ error: 'unknown or already consumed device code' }, 404);
    let out: DeviceCodePoll;
    switch (row.status) {
      case 'pending':
        out = { status: 'pending' };
        break;
      case 'expired':
        store.consumeDeviceCode(row.device_code);
        out = { status: 'expired' };
        break;
      case 'denied':
        store.consumeDeviceCode(row.device_code);
        out = { status: 'denied' };
        break;
      case 'approved': {
        const user = row.user_id == null ? null : store.getUser(row.user_id);
        if (!row.token || !user) return c.json({ error: 'approval record incomplete' }, 500);
        store.consumeDeviceCode(row.device_code);
        out = { status: 'approved', token: row.token, login: user.login };
        break;
      }
    }
    return c.json(out);
  });

  /* ---- CLI login from an existing GitHub CLI session (no browser) ---- */

  r.post('/api/cli/github', async (c) => {
    const { store, github } = c.get('deps');
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!token || token.length > 2048 || /\s/.test(token)) return c.json({ error: 'GitHub token required' }, 400);
    let ghUser;
    try {
      ghUser = await github.getUser(token);
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 401 || e.status === 403)) return c.json({ error: 'GitHub rejected the token' }, 401);
      return c.json({ error: 'could not verify the GitHub token' }, 502);
    }
    // The GitHub CLI token can push code. Check it, then drop it. Keep a narrower OAuth token if one is already stored.
    const user = store.upsertUser({ id: ghUser.id, login: ghUser.login, name: ghUser.name, avatarUrl: ghUser.avatarUrl, accessToken: null });
    return c.json({ token: store.createCliToken(user.id, 'cli'), login: user.login }, 201);
  });

  /* ---- CLI (bearer) ---- */

  r.get('/api/cli/me', requireBearer, (c) => c.json(userToMe(c.get('user')!)));

  r.get('/api/cli/repos', requireBearer, (c) => c.json(c.get('deps').store.listSelections(c.get('user')!.id)));

  r.get('/api/cli/runs', requireBearer, (c) => {
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    return c.json(c.get('deps').store.listRunReportsForUser(c.get('user')!.id, limit));
  });

  r.post('/api/cli/runs', requireBearer, async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<RunReport> | null;
    const err = validateRunReport(body);
    if (err) return c.json({ error: err }, 400);
    const report = body as RunReport;
    const stored = c.get('deps').store.addRunReport(c.get('user')!.id, {
      ...report,
      repo: { ...report.repo, fullName: report.repo.fullName || `${report.repo.owner}/${report.repo.name}` },
      summary: report.summary.slice(0, 2000),
      url: report.url ?? null,
      costUsd: Number(report.costUsd) || 0,
      costEstimated: !!report.costEstimated,
      costUnknown: !!report.costUnknown,
      durationMs: Number(report.durationMs) || 0,
      startedAt: report.startedAt || new Date().toISOString(),
    });
    return c.json(stored, 201);
  });

  /* ---- CLI ticket board (bearer) ---- */

  r.get('/api/cli/tickets', requireBearer, (c) => {
    const raw = (c.req.queries('status') ?? []).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
    const bad = raw.find((s) => !STATUS_NAMES.has(s));
    if (bad) return c.json({ error: `unknown status ${bad}` }, 400);
    return c.json(tickets(c).list({ statuses: raw.length ? (raw as TicketStatus[]) : undefined }));
  });

  r.get('/api/cli/tickets/keys', requireBearer, (c) => {
    const repos = (c.req.queries('repo') ?? []).filter((x) => REPO_RE.test(x)).slice(0, 500);
    return c.json(tickets(c).keys(repos));
  });

  r.post('/api/cli/tickets', requireBearer, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { tickets?: unknown } | null;
    if (!body || !Array.isArray(body.tickets)) return c.json({ error: 'body must be {tickets: NewTicket[]}' }, 400);
    if (body.tickets.length > MAX_NEW_TICKETS) return c.json({ error: `at most ${MAX_NEW_TICKETS} tickets per call` }, 400);
    const clean: NewTicket[] = [];
    for (const [i, t] of body.tickets.entries()) {
      const err = validateNewTicket(t);
      if (err) return c.json({ error: `tickets[${i}]: ${err}` }, 400);
      const n = t as NewTicket;
      clean.push({ repo: n.repo, source: n.source, sourceKey: n.sourceKey, sourceUrl: n.sourceUrl ?? null, title: n.title, description: n.description, payload: n.payload ?? null });
    }
    const store = tickets(c);
    const created = clean.map((t) => store.create(t)).filter((t) => t !== null);
    return c.json(created, created.length ? 201 : 200);
  });

  r.patch('/api/cli/tickets/:id', requireBearer, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'body must be {patch, note?, expect?, addCost?}' }, 400);
    const parsed = validateTicketUpdate(body);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const store = tickets(c);
    const current = store.get(id);
    if (!current) return c.json({ error: 'not found' }, 404);
    const updated = store.update(id, parsed.patch, parsed.opts);
    if (!updated) {
      const now = store.get(id);
      return now ? c.json({ error: `ticket is ${now.status}, expected ${[parsed.opts.expect].flat().join(' or ')}` }, 409) : c.json({ error: 'not found' }, 404);
    }
    return c.json(updated);
  });

  r.get('/api/cli/settings', requireBearer, (c) => c.json(tickets(c).settings()));

  r.get('/api/cli/usage/:provider', requireBearer, (c) => {
    const provider = c.req.param('provider') ?? '';
    if (!PROVIDER_NAMES.has(provider)) return c.json({ error: `provider must be one of ${PROVIDERS.join(', ')}` }, 400);
    return c.json(tickets(c).usage(provider as Provider));
  });

  r.post('/api/cli/agent-runs', requireBearer, async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<AgentRunRecord> | null;
    const err = validateAgentRun(body);
    if (err) return c.json({ error: err }, 400);
    const store = tickets(c);
    const run = body as AgentRunRecord;
    if (run.ticketId != null && !store.get(run.ticketId)) return c.json({ error: 'ticketId does not belong to this account' }, 400);
    const stored = store.recordRun({
      ticketId: run.ticketId ?? null, role: run.role, provider: run.provider, repo: run.repo ?? null,
      costUsd: run.costUsd, costEstimated: !!run.costEstimated, costUnknown: !!run.costUnknown, durationMs: Math.round(run.durationMs),
    });
    return c.json(stored, 201);
  });

  return r;
}

/* ---- ticket validation ---- */

const MAX_NEW_TICKETS = 200;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const STATUS_NAMES = new Set<string>(TICKET_STATUSES);
const ROLE_NAMES = new Set<string>(AGENT_ROLES);
/** Note authors the CLI may write. `human` is reserved for decisions made in the browser. */
const CLI_AUTHORS = new Set<string>([...AGENT_ROLES, 'runner', 'source']);
const ACTION_OPS = new Set(['comment', 'close-issue', 'edit-pr', 'pr-ready', 'review', 'merge', 'close-pr', 'create-issue']);
const PATCH_FIELDS = new Set(['status', 'title', 'description', 'priority', 'rank', 'attempts', 'actions', 'cleanup', 'result', 'checkpoint']);
const UPDATE_FIELDS = new Set(['patch', 'note', 'expect', 'addCost']);

function tickets(c: Context<AppEnv>) {
  return c.get('deps').store.tickets(c.get('user')!.id);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown, max: number, min = 0): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
/** Links are rendered as hrefs, so only http(s) is accepted. */
const isUrl = (v: unknown): v is string => isStr(v, 2000, 1) && /^https?:\/\/[^\s]+$/i.test(v);
const isNum = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isInt = (v: unknown, min: number, max: number): v is number => isNum(v, min, max) && Number.isInteger(v);

function validateNewTicket(t: unknown): string | null {
  if (!isObj(t)) return 'must be an object';
  if (!isStr(t.repo, 200) || !REPO_RE.test(t.repo)) return 'repo must be owner/name';
  if (typeof t.source !== 'string' || !KINDS.has(t.source)) return `source must be one of ${[...KINDS].join(', ')}`;
  if (!isStr(t.sourceKey, 200, 1)) return 'sourceKey required';
  if (t.sourceUrl != null && !isUrl(t.sourceUrl)) return 'sourceUrl must be an http(s) URL or null';
  if (!isStr(t.title, 1000, 1) || !t.title.trim()) return 'title required';
  if (!isStr(t.description, 100_000)) return 'description must be a string';
  if (JSON.stringify(t.payload ?? null).length > 200_000) return 'payload too large';
  return null;
}

function validateAction(a: unknown): string | null {
  if (!isObj(a) || typeof a.op !== 'string' || !ACTION_OPS.has(a.op)) return `op must be one of ${[...ACTION_OPS].join(', ')}`;
  if (!isStr(a.repo, 200) || !REPO_RE.test(a.repo)) return 'repo must be owner/name';
  if (a.op !== 'create-issue' && !isInt(a.number, 1, Number.MAX_SAFE_INTEGER)) return 'number required';
  for (const k of ['body', 'title'] as const) if (a[k] !== undefined && !isStr(a[k], 100_000)) return `${k} must be a string`;
  if (a.op === 'review' && a.inline !== undefined && !Array.isArray(a.inline)) return 'inline must be an array';
  return null;
}

function validateActions(v: unknown, field: string): string | null {
  if (!Array.isArray(v)) return `${field} must be an array`;
  if (v.length > 50) return `${field}: at most 50 actions`;
  for (const [i, a] of v.entries()) {
    const err = validateAction(a);
    if (err) return `${field}[${i}]: ${err}`;
  }
  return null;
}

function validateStatus(v: unknown): v is TicketStatus {
  return typeof v === 'string' && STATUS_NAMES.has(v);
}

type ParsedUpdate = { patch: TicketPatch; opts: { note?: { author: NoteAuthor; text: string }; expect?: TicketStatus | TicketStatus[]; addCost?: number } };

function validateTicketUpdate(body: Record<string, unknown>): ParsedUpdate | { error: string } {
  const extra = Object.keys(body).find((k) => !UPDATE_FIELDS.has(k));
  if (extra) return { error: `unknown field ${extra}` };
  const p = body.patch ?? {};
  if (!isObj(p)) return { error: 'patch must be an object' };
  const unknown = Object.keys(p).find((k) => !PATCH_FIELDS.has(k));
  if (unknown) return { error: `patch.${unknown} cannot be changed` };
  const patch: TicketPatch = {};
  if (p.status !== undefined) {
    if (!validateStatus(p.status)) return { error: `patch.status must be one of ${TICKET_STATUSES.join(', ')}` };
    // Only a person in the browser approves. The CLI token cannot publish its own work.
    if (p.status === 'approved') return { error: 'only a person can approve a ticket, from the board' };
    patch.status = p.status;
  }
  if (p.title !== undefined) {
    if (!isStr(p.title, 1000, 1) || !p.title.trim()) return { error: 'patch.title must be a non-empty string' };
    patch.title = p.title.slice(0, 300);
  }
  if (p.description !== undefined) {
    if (!isStr(p.description, 100_000)) return { error: 'patch.description must be a string' };
    patch.description = p.description.slice(0, 20_000);
  }
  if (p.priority !== undefined) {
    if (!isInt(p.priority, 0, 4)) return { error: 'patch.priority must be 0 to 4' };
    patch.priority = p.priority;
  }
  if (p.rank !== undefined) {
    if (!isNum(p.rank, -Number.MAX_VALUE, Number.MAX_VALUE)) return { error: 'patch.rank must be a finite number' };
    patch.rank = p.rank;
  }
  if (p.attempts !== undefined) {
    if (!isInt(p.attempts, 0, 1000)) return { error: 'patch.attempts must be a nonnegative integer' };
    patch.attempts = p.attempts;
  }
  for (const k of ['actions', 'cleanup'] as const) {
    if (p[k] === undefined) continue;
    const err = validateActions(p[k], `patch.${k}`);
    if (err) return { error: err };
    patch[k] = p[k] as OutboxAction[];
  }
  if (p.result !== undefined) {
    const v = p.result;
    if (v !== null && (!isObj(v) || !isStr(v.summary, 20_000) || (v.url !== null && !isUrl(v.url)))) return { error: 'patch.result must be {summary, url: http(s) URL or null} or null' };
    patch.result = v === null ? null : { summary: v.summary as string, url: v.url as string | null };
  }
  if (p.checkpoint !== undefined) {
    const v = p.checkpoint;
    if (v !== null && (!isObj(v) || !isStr(v.worktree, 4000, 1) || (v.branch !== undefined && !isStr(v.branch, 500)))) return { error: 'patch.checkpoint must be {worktree, branch?} or null' };
    patch.checkpoint = v === null ? null : { worktree: v.worktree as string, ...(v.branch !== undefined ? { branch: v.branch as string } : {}) };
  }
  const opts: ParsedUpdate['opts'] = {};
  if (body.note !== undefined) {
    const n = body.note;
    if (!isObj(n) || typeof n.author !== 'string' || !CLI_AUTHORS.has(n.author)) return { error: `note.author must be one of ${[...CLI_AUTHORS].join(', ')}` };
    if (!isStr(n.text, 100_000, 1)) return { error: 'note.text required' };
    opts.note = { author: n.author as NoteAuthor, text: n.text };
  }
  if (body.expect !== undefined) {
    const e = body.expect;
    if (Array.isArray(e) ? !e.length || !e.every(validateStatus) : !validateStatus(e)) return { error: `expect must be a status or a list of ${TICKET_STATUSES.join(', ')}` };
    opts.expect = e as TicketStatus | TicketStatus[];
  }
  if (body.addCost !== undefined) {
    if (!isNum(body.addCost, 0, 10_000)) return { error: 'addCost must be a nonnegative number' };
    opts.addCost = body.addCost;
  }
  return { patch, opts };
}

function validateAgentRun(b: Partial<AgentRunRecord> | null): string | null {
  if (!isObj(b)) return 'body must be a JSON AgentRunRecord';
  if (b.ticketId != null && !isInt(b.ticketId, 1, Number.MAX_SAFE_INTEGER)) return 'ticketId must be a ticket id or null';
  if (typeof b.role !== 'string' || !ROLE_NAMES.has(b.role)) return `role must be one of ${AGENT_ROLES.join(', ')}`;
  if (typeof b.provider !== 'string' || !PROVIDER_NAMES.has(b.provider)) return `provider must be one of ${PROVIDERS.join(', ')}`;
  if (b.repo != null && (!isStr(b.repo, 200) || !REPO_RE.test(b.repo))) return 'repo must be owner/name or null';
  if (!isNum(b.costUsd, 0, 10_000)) return 'costUsd must be a finite nonnegative number';
  if (b.costEstimated !== undefined && typeof b.costEstimated !== 'boolean') return 'costEstimated must be a boolean';
  if (b.costUnknown !== undefined && typeof b.costUnknown !== 'boolean') return 'costUnknown must be a boolean';
  if (!isNum(b.durationMs, 0, 7 * 86_400_000)) return 'durationMs must be a nonnegative number';
  return null;
}

function validateRunReport(b: Partial<RunReport> | null): string | null {
  if (!b || typeof b !== 'object') return 'body must be a JSON RunReport';
  if (!b.repo || typeof b.repo.owner !== 'string' || typeof b.repo.name !== 'string') return 'repo.owner and repo.name required';
  if (!b.kind || !KINDS.has(b.kind)) return `kind must be one of ${[...KINDS].join(', ')}`;
  if (!b.provider || !PROVIDER_NAMES.has(b.provider)) return `provider must be one of ${PROVIDERS.join(', ')}`;
  if (!b.outcome || !OUTCOMES.has(b.outcome)) return `outcome must be one of ${[...OUTCOMES].join(', ')}`;
  if (typeof b.summary !== 'string') return 'summary required';
  if (b.costUnknown !== undefined && typeof b.costUnknown !== 'boolean') return 'costUnknown must be a boolean';
  if (typeof b.costUsd !== 'number' || !Number.isFinite(b.costUsd) || b.costUsd < 0) return 'costUsd must be a finite nonnegative number';
  if (b.url != null && typeof b.url !== 'string') return 'url must be a string or null';
  return null;
}
