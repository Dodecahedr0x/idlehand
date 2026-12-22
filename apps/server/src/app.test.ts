import { describe, expect, test, beforeEach } from 'bun:test';
import type { BoardSettings, DeviceCodePoll, DeviceCodeStart, NewTicket, PopularRepo, RunReport, SelectedRepo, StoredAgentRun, StoredRunReport, Ticket, UsageSummary } from '@idlehand/shared';
import { createApp } from './app.ts';
import { Store, type RepoInput } from './db.ts';
import { GitHubError, type GitHubClient, type GitHubUser } from './github.ts';
import type { ServerConfig } from './config.ts';
import { safeNext, signValue, SESSION_COOKIE, STATE_COOKIE } from './session.ts';

const config: ServerConfig = {
  port: 0,
  baseUrl: 'http://localhost:8787',
  githubClientId: 'id',
  githubClientSecret: 'secret',
  githubScopes: 'read:user',
  sessionSecret: 'test-secret',
  dbPath: ':memory:',
  devLogin: false,
  devRepos: [],
};

const REPOS: RepoInput[] = [
  { owner: 'acme', name: 'rocket', description: 'Goes up', htmlUrl: 'https://github.com/acme/rocket', private: false, defaultBranch: 'main', language: 'Rust', stars: 10 },
  { owner: 'acme', name: 'anvil', description: null, htmlUrl: 'https://github.com/acme/anvil', private: false, defaultBranch: 'main', language: 'Go', stars: 3 },
  { owner: 'other', name: 'lib', description: 'A lib', htmlUrl: 'https://github.com/other/lib', private: false, defaultBranch: 'master', language: 'TypeScript', stars: 99 },
  { owner: 'alice', name: 'secret', description: 'do not leak this private repo', htmlUrl: 'https://github.com/alice/secret', private: true, defaultBranch: 'main', language: 'TypeScript', stars: 1 },
];

class FakeGitHub implements GitHubClient {
  users: Record<string, GitHubUser> = {
    'tok-alice': { id: 1, login: 'alice', name: 'Alice', avatarUrl: null },
    'tok-bob': { id: 2, login: 'bob', name: null, avatarUrl: null },
  };
  revoked: string[] = [];
  revokeError: Error | null = null;
  async exchangeCode(code: string) {
    return `tok-${code}`;
  }
  async getUser(token: string) {
    const u = this.users[token];
    if (!u) throw new Error('bad token');
    return u;
  }
  async revokeAccessToken(token: string) {
    if (this.revokeError) throw this.revokeError;
    this.revoked.push(token);
  }
  async listUserRepos(_token: string, page: number) {
    return page === 1 ? REPOS.slice(0, 2) : [];
  }
  async listPublicReposFor(_login: string, page: number) {
    return page === 1 ? REPOS.slice(0, 1) : [];
  }
  async getRepo(owner: string, name: string, _token?: string | null) {
    return REPOS.find((r) => r.owner === owner && r.name === name) ?? null;
  }
  async searchRepos(q: string, _token?: string | null) {
    return REPOS.filter((r) => `${r.owner}/${r.name}`.includes(q));
  }
}

let store: Store;
let github: FakeGitHub;
let app: ReturnType<typeof createApp>;

async function cookieFor(userId: number, issuedAt = Date.now()) {
  const version = store.getUser(userId)?.session_version ?? 0;
  return `${SESSION_COOKIE}=${await signValue(config.sessionSecret, `${userId}:${issuedAt}:${version}`)}`;
}

function req(path: string, init: RequestInit & { cookie?: string; bearer?: string; json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.bearer) headers.set('authorization', `Bearer ${init.bearer}`);
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    headers.set('x-requested-with', 'fetch');
  }
  if (init.method && init.method !== 'GET' && !headers.has('x-requested-with')) headers.set('x-requested-with', 'fetch');
  return app.request(`http://localhost${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
}

beforeEach(() => {
  store = new Store(':memory:', config.sessionSecret);
  github = new FakeGitHub();
  app = createApp({ config, store, github });
  store.upsertUser({ id: 1, login: 'alice', name: 'Alice', avatarUrl: null, accessToken: 'tok-alice' });
  store.upsertUser({ id: 2, login: 'bob', name: null, avatarUrl: null, accessToken: 'tok-bob' });
});

describe('auth basics', () => {
  test('/api/me without a session is 401', async () => {
    const res = await req('/api/me');
    expect(res.status).toBe(401);
  });
  test('/api/me with a session', async () => {
    const res = await req('/api/me', { cookie: await cookieFor(1) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 1, login: 'alice' });
  });
  test('dev login is disabled by default', async () => {
    const res = await req('/auth/dev?login=octocat');
    expect(res.status).toBe(404);
  });
  test('dev login works when enabled', async () => {
    const devApp = createApp({ config: { ...config, devLogin: true }, store, github: new FakeGitHub() });
    const res = await devApp.request('http://localhost/auth/dev?login=octocat', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/board');
    expect(res.headers.get('set-cookie')).toContain(SESSION_COOKIE);
  });
  test('dev login is refused on an https BASE_URL even when enabled', async () => {
    const prodApp = createApp({ config: { ...config, baseUrl: 'https://idlehand.example', devLogin: true }, store, github: new FakeGitHub() });
    const res = await prodApp.request('http://localhost/auth/dev?login=octocat', { redirect: 'manual' });
    expect(res.status).toBe(404);
  });
  test('dev login preloads the configured repository', async () => {
    const devApp = createApp({ config: { ...config, devLogin: true, devRepos: ['acme/rocket'] }, store, github: new FakeGitHub() });
    const res = await devApp.request('http://localhost/auth/dev?login=octocat', { redirect: 'manual' });
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const selections = await devApp.request('http://localhost/api/selections', { headers: { cookie } });
    expect(selections.status).toBe(200);
    expect(await selections.json()).toMatchObject([{ fullName: 'acme/rocket', selected: true }]);
  });
  test('mutations without the fetch header are rejected', async () => {
    const res = await app.request('http://localhost/api/selections', {
      method: 'POST',
      headers: { cookie: await cookieFor(1), 'content-type': 'application/json' },
      body: JSON.stringify({ owner: 'acme', name: 'rocket' }),
    });
    expect(res.status).toBe(403);
  });
  test('signed-in pages redirect anonymous users to sign-in', async () => {
    for (const path of ['/board', '/repos', '/settings', '/board/tickets/1']) {
      const res = await app.request(`http://localhost${path}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`/login?next=${encodeURIComponent(path)}`);
    }
  });
  test('/healthz', async () => {
    expect(await (await req('/healthz')).json()).toEqual({ ok: true });
  });
});

describe('selections and popular', () => {
  test('add, list, popular counts across users, delete', async () => {
    const alice = await cookieFor(1);
    const bob = await cookieFor(2);

    let res = await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'rocket' } });
    expect(res.status).toBe(201);
    const sel = (await res.json()) as SelectedRepo;
    expect(sel.fullName).toBe('acme/rocket');
    expect(sel.selected).toBe(true);
    expect(sel.selectedBy).toBe(1);

    await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'other', name: 'lib' } });
    await req('/api/selections', { method: 'POST', cookie: bob, json: { owner: 'acme', name: 'rocket' } });

    res = await req('/api/selections', { cookie: alice });
    expect(((await res.json()) as SelectedRepo[]).map((s) => s.fullName).sort()).toEqual(['acme/rocket', 'other/lib']);

    res = await req('/api/repos/popular');
    const popular = (await res.json()) as PopularRepo[];
    expect(popular[0]).toMatchObject({ fullName: 'acme/rocket', selectedBy: 2 });
    expect(popular[1]).toMatchObject({ fullName: 'other/lib', selectedBy: 1 });
    expect(popular[0]!.selected).toBeUndefined();

    res = await req('/api/repos/popular', { cookie: bob });
    const popBob = (await res.json()) as PopularRepo[];
    expect(popBob.find((p) => p.fullName === 'other/lib')!.selected).toBe(false);
    expect(popBob.find((p) => p.fullName === 'acme/rocket')!.selected).toBe(true);

    res = await req('/api/selections/acme/rocket', { method: 'DELETE', cookie: alice });
    expect(res.status).toBe(200);
    res = await req('/api/selections/acme/rocket', { method: 'DELETE', cookie: alice });
    expect(res.status).toBe(404);
    res = await req('/api/repos/popular');
    const after = (await res.json()) as PopularRepo[];
    expect(after.find((p) => p.fullName === 'acme/rocket')!.selectedBy).toBe(1);
    // tie on count is broken by stars, so other/lib (99 stars) now leads
    expect(after[0]!.fullName).toBe('other/lib');
  });

  test('selected private repository stays off the public popular list', async () => {
    const alice = await cookieFor(1);
    expect((await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'alice', name: 'secret' } })).status).toBe(201);
    expect((await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'rocket' } })).status).toBe(201);

    const popular = (await (await req('/api/repos/popular')).json()) as PopularRepo[];
    expect(popular.map((p) => p.fullName)).toEqual(['acme/rocket']);
    expect(popular.some((p) => p.private || p.fullName === 'alice/secret')).toBe(false);

    const landing = await (await req('/')).text();
    expect(landing).toContain('acme/rocket');
    expect(landing).not.toContain('alice/secret');
    expect(landing).not.toContain('do not leak this private repo');

    const popularPage = await (await req('/popular')).text();
    expect(popularPage).toContain('acme/rocket');
    expect(popularPage).not.toContain('alice/secret');
  });

  test('unknown repo is 404; bad body is 400', async () => {
    const alice = await cookieFor(1);
    expect((await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'nope', name: 'nope' } })).status).toBe(404);
    expect((await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: '' } })).status).toBe(400);
  });

  test('/api/me/repos flags selections and search decorates', async () => {
    const alice = await cookieFor(1);
    await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'anvil' } });
    const mine = (await (await req('/api/me/repos', { cookie: alice })).json()) as SelectedRepo[];
    expect(mine.map((r) => [r.fullName, r.selected])).toEqual([
      ['acme/rocket', false],
      ['acme/anvil', true],
    ]);
    const found = (await (await req('/api/repos/search?q=anvil', { cookie: alice })).json()) as SelectedRepo[];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ fullName: 'acme/anvil', selected: true, selectedBy: 1 });
    const anon = (await (await req('/api/repos/search?q=anvil')).json()) as SelectedRepo[];
    expect(anon[0]!.selected).toBeUndefined();
  });

  test('a rejected GitHub token still lists public repos and public search results', async () => {
    const github = new FakeGitHub();
    const calls: Array<string | null | undefined> = [];
    github.listUserRepos = async () => {
      throw new GitHubError('GitHub /user/repos -> 403', 403);
    };
    github.listPublicReposFor = async () => [REPOS[2]!];
    github.searchRepos = async (q, token) => {
      calls.push(token);
      if (token) throw new GitHubError('GitHub /search/repositories -> 422', 422);
      return REPOS.filter((r) => `${r.owner}/${r.name}`.includes(q));
    };
    const local = createApp({ config, store, github });
    const alice = await cookieFor(1);
    const headers = { cookie: alice };
    const mine = (await (await local.request('http://localhost/api/me/repos', { headers })).json()) as SelectedRepo[];
    expect(mine.map((r) => r.fullName)).toEqual(['other/lib']);
    const html = await (await local.request('http://localhost/repos', { headers })).text();
    expect(html).toContain('other/lib');
    expect(html).not.toContain('GitHub repositories are unavailable');
    const found = (await (await local.request('http://localhost/api/repos/search?q=lib', { headers })).json()) as SelectedRepo[];
    expect(found.map((r) => r.fullName)).toEqual(['other/lib']);
    expect(calls).toEqual(['tok-alice', null]);
  });

  test('a rejected GitHub token can still include a public repository', async () => {
    const github = new FakeGitHub();
    const calls: Array<string | null | undefined> = [];
    github.getRepo = async (owner, name, token) => {
      calls.push(token);
      if (token) throw new GitHubError('GitHub /repos/other/lib -> 403', 403);
      return REPOS.find((r) => r.owner === owner && r.name === name) ?? null;
    };
    const local = createApp({ config, store, github });
    const alice = await cookieFor(1);
    const res = await local.request('http://localhost/api/selections', {
      method: 'POST',
      headers: { cookie: alice, 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ owner: 'other', name: 'lib' }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ fullName: 'other/lib', selected: true });
    expect(calls).toEqual(['tok-alice', null]);
  });

  test('a token that cannot see a public repository still includes it', async () => {
    const github = new FakeGitHub();
    const calls: Array<string | null | undefined> = [];
    github.getRepo = async (owner, name, token) => {
      calls.push(token);
      if (token) return null;
      return REPOS.find((r) => r.owner === owner && r.name === name) ?? null;
    };
    const local = createApp({ config, store, github });
    const alice = await cookieFor(1);
    const res = await local.request('http://localhost/api/selections', {
      method: 'POST',
      headers: { cookie: alice, 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ owner: 'acme', name: 'rocket' }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ fullName: 'acme/rocket', selected: true });
    expect(calls).toEqual(['tok-alice', null]);
  });
});

describe('CLI device flow + bearer API', () => {
  test('end to end', async () => {
    const alice = await cookieFor(1);

    let res = await req('/api/cli/codes', { method: 'POST' });
    expect(res.status).toBe(201);
    const start = (await res.json()) as DeviceCodeStart;
    expect(start.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(start.verificationUrl).toBe(`http://localhost:8787/cli/approve?code=${start.userCode}`);

    res = await req(`/api/cli/codes/${start.deviceCode}`);
    expect((await res.json()) as DeviceCodePoll).toEqual({ status: 'pending' });

    // approval page renders for the signed-in user
    res = await req(`/cli/approve?code=${start.userCode}`, { cookie: alice });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(start.userCode);

    // anonymous approve page redirects to login
    res = await app.request(`http://localhost/cli/approve?code=${start.userCode}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('/login?next=');

    // approve with the form
    const form = new URLSearchParams({ userCode: start.userCode.toLowerCase(), decision: 'approve' });
    res = await app.request('http://localhost/cli/approve', {
      method: 'POST',
      headers: { cookie: alice, 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Return to your terminal');

    res = await req(`/api/cli/codes/${start.deviceCode}`);
    const poll = (await res.json()) as DeviceCodePoll;
    expect(poll.status).toBe('approved');
    if (poll.status !== 'approved') throw new Error('unreachable');
    expect(poll.login).toBe('alice');
    expect(poll.token).toMatch(/^[0-9a-f]{64}$/);

    // token only handed out once
    res = await req(`/api/cli/codes/${start.deviceCode}`);
    expect(res.status).toBe(404);

    // bearer-authed endpoints
    res = await req('/api/cli/me', { bearer: poll.token });
    expect(await res.json()).toMatchObject({ login: 'alice' });
    expect((await req('/api/cli/me', { bearer: 'nope' })).status).toBe(401);
    expect((await req('/api/cli/me')).status).toBe(401);

    await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'rocket' } });
    res = await req('/api/cli/repos', { bearer: poll.token });
    expect(((await res.json()) as SelectedRepo[]).map((r) => r.fullName)).toEqual(['acme/rocket']);

    const report: RunReport = {
      repo: { owner: 'acme', name: 'rocket', fullName: 'acme/rocket' },
      kind: 'review-pr',
      provider: 'claude',
      outcome: 'reviewed',
      url: 'https://github.com/acme/rocket/pull/1',
      summary: 'Looked fine. '.repeat(500),
      costUsd: 0.42,
      costEstimated: false,
      durationMs: 12345,
      startedAt: '2026-10-30T10:00:00.000Z',
    };
    res = await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: { ...report, provider: 'nope' } });
    expect(res.status).toBe(400);
    res = await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: report });
    expect(res.status).toBe(201);
    const stored = (await res.json()) as StoredRunReport;
    expect(stored).toMatchObject({ login: 'alice', outcome: 'reviewed', costUsd: 0.42, kind: 'review-pr' });
    expect(stored.summary.length).toBe(2000);

    res = await req('/api/cli/runs', { bearer: poll.token });
    expect(((await res.json()) as StoredRunReport[]).map((r) => r.id)).toEqual([stored.id]);
    res = await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: { ...report, provider: 'cursor' } });
    expect(res.status).toBe(201);
    expect((await res.json()) as StoredRunReport).toMatchObject({ provider: 'cursor' });

    expect((await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: { ...report, kind: 'dance' } })).status).toBe(400);
    expect((await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: { ...report, costUnknown: 'true' } })).status).toBe(400);
    res = await req('/api/cli/runs', { method: 'POST', bearer: poll.token, json: { ...report, costUnknown: true, costUsd: 0, costEstimated: true } });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ costUsd: 0, costUnknown: true });
    res = await req('/api/cli/runs', { bearer: poll.token });
    expect((await res.json() as StoredRunReport[]).some((r) => r.costUnknown === true)).toBe(true);

    // reports show up on the Repos page under the repo
    res = await req('/repos', { cookie: alice });
    const html = await res.text();
    expect(html).toContain('acme/rocket');
    expect(html).toContain('Reviewed');
    expect(html).toContain('unknown (reported ≈$0.00)');
  });

  test('denied code', async () => {
    const alice = await cookieFor(1);
    const start = (await (await req('/api/cli/codes', { method: 'POST' })).json()) as DeviceCodeStart;
    await app.request('http://localhost/cli/approve', {
      method: 'POST',
      headers: { cookie: alice, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ userCode: start.userCode, decision: 'deny' }).toString(),
    });
    expect(await (await req(`/api/cli/codes/${start.deviceCode}`)).json()).toEqual({ status: 'denied' });
    expect((await req(`/api/cli/codes/${start.deviceCode}`)).status).toBe(404);
  });

  test('expired code', async () => {
    const start = (await (await req('/api/cli/codes', { method: 'POST' })).json()) as DeviceCodeStart;
    store.db.query('UPDATE device_codes SET expires_at = ? WHERE device_code = ?').run('2000-01-01T00:00:00.000Z', start.deviceCode);
    expect(await (await req(`/api/cli/codes/${start.deviceCode}`)).json()).toEqual({ status: 'expired' });
  });

  test('unknown code', async () => {
    expect((await req('/api/cli/codes/deadbeef')).status).toBe(404);
  });

  test('a GitHub CLI token logs in without a browser approval and is not stored', async () => {
    const github = new FakeGitHub();
    github.users['gho_carol'] = { id: 3, login: 'carol', name: 'Carol', avatarUrl: null };
    github.users['gho_alice_broad'] = { id: 1, login: 'alice', name: 'Alice', avatarUrl: null };
    const local = new Store(':memory:');
    local.upsertUser({ id: 1, login: 'alice', name: 'Alice', avatarUrl: null, accessToken: 'tok-alice' });
    const localApp = createApp({ config, store: local, github });
    const call = (token: unknown) => localApp.request('http://localhost/api/cli/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });

    const created = await call('gho_carol');
    expect(created.status).toBe(201);
    const body = (await created.json()) as { token: string; login: string };
    expect(body).toMatchObject({ login: 'carol' });
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(body)).not.toContain('gho_carol');
    expect(local.getUser(3)?.access_token).toBeNull();
    const me = await localApp.request('http://localhost/api/cli/me', { headers: { authorization: `Bearer ${body.token}` } });
    expect(await me.json()).toMatchObject({ id: 3, login: 'carol' });

    const kept = await call('gho_alice_broad');
    expect(kept.status).toBe(201);
    expect(local.getUser(1)?.access_token).toBe('tok-alice');

    github.getUser = async () => { throw new GitHubError('GitHub /user -> 401', 401); };
    const rejected = await call('gho_rejected');
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'GitHub rejected the token' });

    expect((await call('')).status).toBe(400);
    expect((await call('not a token')).status).toBe(400);
  });
});

describe('anonymous search and device-code bounds', () => {
  test('search does not store a repository until it is included', async () => {
    const found = (await (await req('/api/repos/search?q=rocket')).json()) as SelectedRepo[];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ fullName: 'acme/rocket', selectedBy: 0 });
    expect(found[0]!.selected).toBeUndefined();
    expect(store.getRepoByFullName('acme/rocket')).toBeNull();

    const alice = await cookieFor(1);
    expect((await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'rocket' } })).status).toBe(201);
    expect(store.getRepoByFullName('acme/rocket')?.full_name).toBe('acme/rocket');
  });

  test('anonymous search and device-code minting are rate-limited per client', async () => {
    const a = { 'x-forwarded-for': '203.0.113.10' };
    const b = { 'x-forwarded-for': '203.0.113.11' };
    let searchStatus = 200;
    for (let i = 0; i < 20; i++) {
      searchStatus = (await req('/api/repos/search?q=rocket', { headers: a })).status;
      if (searchStatus === 429) break;
    }
    expect(searchStatus).toBe(429);
    expect((await req('/api/repos/search?q=rocket', { headers: b })).status).toBe(200);
    expect((await req('/api/repos/search?q=rocket', { cookie: await cookieFor(1), headers: a })).status).toBe(200);

    let codeStatus = 201;
    for (let i = 0; i < 20; i++) {
      codeStatus = (await req('/api/cli/codes', { method: 'POST', headers: a })).status;
      if (codeStatus === 429) break;
    }
    expect(codeStatus).toBe(429);
    expect((await req('/api/cli/codes', { method: 'POST', headers: b })).status).toBe(201);
  });

  test('abandoned and expired device codes are deleted', async () => {
    const abandoned = store.createDeviceCode(-1000);
    store.createDeviceCode(60_000);
    expect(store.db.query('SELECT 1 AS x FROM device_codes WHERE device_code = ?').get(abandoned.device_code)).toBeNull();

    const start = (await (await req('/api/cli/codes', { method: 'POST' })).json()) as DeviceCodeStart;
    store.db.query('UPDATE device_codes SET expires_at = ? WHERE device_code = ?').run('2000-01-01T00:00:00.000Z', start.deviceCode);
    expect(await (await req(`/api/cli/codes/${start.deviceCode}`)).json()).toEqual({ status: 'expired' });
    expect(store.getDeviceCode(start.deviceCode)).toBeNull();
  });
});

describe('pages', () => {
  test('included-repo activity lists only the signed-in account', async () => {
    const alice = await cookieFor(1);
    const bob = await cookieFor(2);
    await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'acme', name: 'rocket' } });
    await req('/api/selections', { method: 'POST', cookie: bob, json: { owner: 'acme', name: 'rocket' } });
    const report: RunReport = {
      repo: { owner: 'acme', name: 'rocket', fullName: 'acme/rocket' },
      kind: 'fix-issue',
      provider: 'claude',
      outcome: 'pr-opened',
      url: 'https://github.com/acme/rocket/pull/1111',
      summary: 'alice-own-account-summary-xyz',
      costUsd: 1.23,
      costEstimated: false,
      durationMs: 100,
      startedAt: '2026-10-30T10:00:00.000Z',
    };
    store.addRunReport(1, report);
    store.addRunReport(2, {
      ...report,
      url: 'https://github.com/acme/rocket/issues/9999',
      summary: 'bob-other-account-summary-xyz',
      costUsd: 9.87,
    });

    const aliceHtml = await (await req('/repos', { cookie: alice })).text();
    expect(aliceHtml).toContain('alice-own-account-summary-xyz');
    expect(aliceHtml).toContain('https://github.com/acme/rocket/pull/1111');
    expect(aliceHtml).toContain('$1.23');
    expect(aliceHtml).not.toContain('bob-other-account-summary-xyz');
    expect(aliceHtml).not.toContain('https://github.com/acme/rocket/issues/9999');
    expect(aliceHtml).not.toContain('$9.87');

    const bobHtml = await (await req('/repos', { cookie: bob })).text();
    expect(bobHtml).toContain('bob-other-account-summary-xyz');
    expect(bobHtml).toContain('https://github.com/acme/rocket/issues/9999');
    expect(bobHtml).toContain('$9.87');
    expect(bobHtml).not.toContain('alice-own-account-summary-xyz');
    expect(bobHtml).not.toContain('https://github.com/acme/rocket/pull/1111');
    expect(bobHtml).not.toContain('$1.23');
  });

  test('landing shows popular and sign-in', async () => {
    const alice = await cookieFor(1);
    await req('/api/selections', { method: 'POST', cookie: alice, json: { owner: 'other', name: 'lib' } });
    const html = await (await req('/')).text();
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('Sign in with GitHub');
    expect(html).toContain('other/lib');
    const popular = await (await req('/popular', { cookie: alice })).text();
    expect(popular).toContain('Included ✓');
  });

  test('public data page states what is stored, how long it lasts, and is linked from sign-in and the footer', async () => {
    const res = await req('/data');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('What Idlehand stores');
    expect(html).toContain('GitHub user id');
    expect(html).toContain('login');
    expect(html).toContain('name');
    expect(html).toContain('avatar URL');
    expect(html).toContain('OAuth access token');
    expect(html).toContain('CLI tokens');
    expect(html).toContain('does not store that token');
    expect(html).toContain('repository selections');
    expect(html).toContain('run-report summaries');
    expect(html).toContain('30 days');
    expect(html).toContain('session cookie');
    expect(html).toContain('CLI tokens expire 30 days');
    expect(html).toContain('Signing out ends that session');
    expect(html).toContain('asks GitHub to revoke it');
    expect(html).toContain('does not revoke your CLI tokens');
    const login = await (await req('/login')).text();
    expect(login).toContain('href="/data"');
    expect(await (await req('/')).text()).toContain('href="/data"');
  });

  test('logout clears the session cookie and GitHub token but keeps CLI tokens', async () => {
    const token = store.approveDeviceCode(store.createDeviceCode(60_000).device_code, 1, 'cli');
    const res = await req('/logout', { method: 'POST', cookie: await cookieFor(1) });
    expect(res.status).toBe(302);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`) && /Max-Age=0/i.test(c))).toBe(true);
    expect(store.getUser(1)?.access_token).toBeNull();
    expect(store.userForCliToken(token)?.id).toBe(1);
  });
});

describe('first contribution setup', () => {
  test('installation is available before sign-in and the board provides runnable first steps', async () => {
    const install = await req('/install');
    expect(install.status).toBe(200);
    const guide = await install.text();
    expect(guide).toContain('git clone https://github.com/Dodecahedr0x/idlehand.git');
    expect(guide).toContain('bun run --cwd apps/cli build');
    expect(guide).toContain('apps/cli/dist/idlehand');
    expect(guide).toContain('gh auth login');
    expect(guide).toContain('shell profile');
    expect(await (await req('/')).text()).toContain('href="/install"');
    const dashboard = await (await req('/board', { cookie: await cookieFor(1) })).text();
    expect(dashboard).toContain('href="/install"');
    expect(dashboard).toContain('idlehand login --server http://localhost:8787');
    expect(dashboard).toContain('GitHub CLI already signed in');
    expect(dashboard).not.toContain('browser code');
    expect(dashboard).toContain('idlehand doctor');
    expect(dashboard).toContain("idlehand run --provider codex --budget &#39;1 task&#39; --once");
    expect(dashboard).toContain("idlehand run --provider cursor --budget &#39;1 task&#39; --once");
    expect(dashboard).toContain('no dollar cap');
    expect(dashboard).toContain('CLI not connected yet');
    // Open on an empty board until a CLI connects, collapsed once the board has tickets.
    expect(dashboard).toContain('<details class="setup panel" id="setup-title" open');
    store.tickets(1).create({ repo: 'acme/rocket', source: 'fix-issue', sourceKey: 'issue:1', sourceUrl: null, title: 'A ticket', description: '', payload: null });
    const withTickets = await (await req('/board', { cookie: await cookieFor(1) })).text();
    expect(withTickets).toContain('<details class="setup panel" id="setup-title">');
    expect(withTickets).toContain('CLI not connected yet');
  });

  test('connection requires actual token use and never leaks another account or stale approval', async () => {
    const alice = await cookieFor(1);
    const dashboard = async () => (await req('/board', { cookie: alice })).text();
    const pending = store.createDeviceCode(60000);
    expect(await dashboard()).toContain('CLI not connected yet');
    const token = store.approveDeviceCode(pending.device_code, 1, 'test');
    expect(await dashboard()).toContain('CLI not connected yet');
    await req('/api/cli/me', { bearer: token });
    expect(await dashboard()).toContain('CLI connected');
    expect(await (await req('/board', { cookie: await cookieFor(2) })).text()).toContain('CLI not connected yet');

    store.db.query('DELETE FROM cli_tokens WHERE token = ?').run(token);
    expect((await req('/api/cli/me', { bearer: token })).status).toBe(401);
    expect(await dashboard()).toContain('CLI not connected yet');
    const expired = store.createDeviceCode(-1000);
    expect(store.getDeviceCode(expired.device_code)?.status).toBe('expired');
    const denied = store.createDeviceCode(60000);
    store.denyDeviceCode(denied.device_code);
    expect(await dashboard()).toContain('CLI not connected yet');
  });

  test('task failures and empty results are distinguished from a completed contribution', async () => {
    const alice = await cookieFor(1);
    const dashboard = async () => (await req('/board', { cookie: alice })).text();
    const report: RunReport = {
      repo: { owner: 'acme', name: 'rocket', fullName: 'acme/rocket' },
      kind: 'fix-issue', provider: 'claude', outcome: 'failed', url: null,
      summary: 'A result', costUsd: 0.1, costEstimated: false, durationMs: 100,
      startedAt: '2026-10-30T10:00:00.000Z',
    };
    store.addRunReport(2, { ...report, outcome: 'pr-opened' });
    expect(await dashboard()).not.toContain('First contribution completed');
    store.addRunReport(1, report);
    expect(await dashboard()).toContain('Your last task failed');
    expect(await dashboard()).not.toContain('First contribution completed');
    store.addRunReport(1, { ...report, outcome: 'unverified' });
    expect(await dashboard()).toContain('Your last result could not be verified');
    store.addRunReport(1, { ...report, outcome: 'nothing-found' });
    expect(await dashboard()).toContain('First check completed');
    expect(await dashboard()).not.toContain('First contribution completed');
    store.addRunReport(1, { ...report, outcome: 'pr-opened' });
    expect(await dashboard()).toContain('First contribution completed');
    store.addRunReport(1, report);
    expect(await dashboard()).toContain('First contribution completed');
  });
});


describe('sign-in recovery', () => {
  async function start(next = '/cli/approve?code=ABCD-EFGH') {
    const res = await req(`/auth/github?next=${encodeURIComponent(next)}`);
    const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(STATE_COOKIE))!.split(';')[0]!;
    return { state, cookie, next };
  }

  test('OAuth round trip preserves the CLI code and clears the state cookie', async () => {
    const flow = await start();
    const res = await req(`/auth/github/callback?code=alice&state=${flow.state}`, { cookie: flow.cookie });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(flow.next);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${STATE_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);
  });

  test('cancelled and failed sign-ins keep a safe retry destination', async () => {
    for (const suffix of ['error=access_denied', 'code=unknown', '']) {
      const flow = await start();
      const res = await req(`/auth/github/callback?state=${flow.state}&${suffix}`, { cookie: flow.cookie });
      expect([400, 502]).toContain(res.status);
      const html = await res.text();
      expect(html).toContain(`/login?next=${encodeURIComponent(flow.next)}`);
      expect(html).toContain('Try sign-in again');
      expect(html).not.toContain('bad token');
      expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    }
  });

  test('invalid state never signs in or trusts its next destination', async () => {
    const flow = await start();
    const res = await req('/auth/github/callback?code=alice&state=wrong', { cookie: flow.cookie });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('another browser session');
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });

  test('unconfigured OAuth has a useful recovery page', async () => {
    const unconfigured = createApp({ config: { ...config, githubClientSecret: '' }, store, github: new FakeGitHub() });
    const res = await unconfigured.request('http://localhost/auth/github');
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Explore repositories');
  });

  test('redirects stay on this site, including browser-normalized backslashes', async () => {
    for (const value of ['https://example.com', '//example.com', '/\\example.com', '/ /example.com', '/\n/example.com', '']) {
      expect(safeNext(value)).toBe('/board');
    }
    expect(safeNext('/repos?page=2#your-repos')).toBe('/repos?page=2#your-repos');
    const res = await req('/repos?page=2');
    expect(res.headers.get('location')).toBe('/login?next=%2Frepos%3Fpage%3D2');
    const html = await (await req('/login?next=%2Fcli%2Fapprove%3Fcode%3DABCD-EFGH')).text();
    expect(html).toContain('After sign-in');
    expect(html).toContain('/auth/github?next=%2Fcli%2Fapprove%3Fcode%3DABCD-EFGH');
  });

  test('session expiry during CLI confirmation preserves the code without approving it', async () => {
    const start = store.createDeviceCode(60000);
    const res = await req('/cli/approve', { method: 'POST', body: new URLSearchParams({ userCode: start.user_code, decision: 'approve' }) });
    expect(res.headers.get('location')).toBe(`/login?next=${encodeURIComponent(`/cli/approve?code=${start.user_code}`)}`);
    expect(store.getDeviceCode(start.device_code)?.status).toBe('pending');
    const invalid = await req('/cli/approve', { method: 'POST', cookie: await cookieFor(1), body: new URLSearchParams({ userCode: start.user_code, decision: 'unknown' }) });
    expect(invalid.status).toBe(400);
    expect(store.getDeviceCode(start.device_code)?.status).toBe('pending');
  });

  test('CLI code entry and expired-code recovery are available', async () => {
    const cookie = await cookieFor(1);
    const entry = await (await req('/cli/approve', { cookie })).text();
    expect(entry).toContain('Terminal code');
    const code = store.createDeviceCode(-1000);
    const expired = await (await req(`/cli/approve?code=${code.user_code}`, { cookie })).text();
    expect(expired).toContain('This code has expired.');
  });
});

describe('session lifetime and logout', () => {
  test('copied session cookie is rejected after its server-side lifetime', async () => {
    const stale = await cookieFor(1, Date.now() - 31 * 24 * 60 * 60 * 1000);
    expect((await req('/api/me', { cookie: stale })).status).toBe(401);
    expect((await req('/api/me', { cookie: await cookieFor(1) })).status).toBe(200);
  });

  test('logout invalidates the current session so a copied cookie is rejected', async () => {
    const cookie = await cookieFor(1);
    expect((await req('/api/me', { cookie })).status).toBe(200);
    const res = await app.request('http://localhost/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect((await req('/api/me', { cookie })).status).toBe(401);
    expect((await req('/api/me', { cookie: await cookieFor(1) })).status).toBe(200);
  });

  test('logout revokes the GitHub token when GitHub still accepts revocation', async () => {
    const cookie = await cookieFor(1);
    await app.request('http://localhost/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' });
    expect(github.revoked).toEqual(['tok-alice']);
    expect(store.getUser(1)?.access_token).toBeNull();
  });

  test('logout still clears the token when GitHub rejects revocation', async () => {
    github.revokeError = new Error('GitHub revoke -> 503');
    const cookie = await cookieFor(1);
    const res = await app.request('http://localhost/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(store.getUser(1)?.access_token).toBeNull();
  });

  test('a copy of the database does not yield a usable GitHub access token', () => {
    const raw = store.db.query<{ access_token: string | null }, [number]>('SELECT access_token FROM users WHERE id = ?').get(1);
    expect(raw?.access_token).not.toBe('tok-alice');
    expect(raw?.access_token).toBeTruthy();
    expect(store.getUser(1)?.access_token).toBe('tok-alice');
  });
});

describe('CLI token expiry and revocation', () => {
  test('revoked CLI token gets 401 from /api/cli/me', async () => {
    const token = store.approveDeviceCode(store.createDeviceCode(60000).device_code, 1, 'test');
    expect((await req('/api/cli/me', { bearer: token })).status).toBe(200);
    expect(store.revokeCliToken(token)).toBe(true);
    expect((await req('/api/cli/me', { bearer: token })).status).toBe(401);
  });

  test('expired CLI token gets 401 from /api/cli/me', async () => {
    const token = store.approveDeviceCode(store.createDeviceCode(60000).device_code, 1, 'test');
    expect((await req('/api/cli/me', { bearer: token })).status).toBe(200);
    store.db.query('UPDATE cli_tokens SET expires_at = ? WHERE token = ?').run('2000-01-01T00:00:00.000Z', token);
    expect((await req('/api/cli/me', { bearer: token })).status).toBe(401);
  });
});

describe('ticket board', () => {
  const tokenFor = (userId: number) => store.approveDeviceCode(store.createDeviceCode(60_000).device_code, userId, 'cli');
  const issue = (n: number, extra: Partial<NewTicket> = {}): NewTicket => ({
    repo: 'acme/rocket', source: 'fix-issue', sourceKey: `issue:${n}`, sourceUrl: `https://github.com/acme/rocket/issues/${n}`,
    title: `Crash ${n}`, description: 'It crashes', payload: { number: n }, ...extra,
  });
  const form = (fields: Record<string, string>, cookie: string, origin?: string) => app.request(`http://localhost${fields.__path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...(origin ? { origin } : {}) },
    body: new URLSearchParams(Object.entries(fields).filter(([k]) => k !== '__path')).toString(),
  });

  test('the CLI creates, lists, and patches tickets', async () => {
    const bearer = tokenFor(1);
    let res = await req('/api/cli/tickets', { method: 'POST', bearer, json: { tickets: [issue(1), issue(2, { source: 'review-pr', sourceKey: 'pr:2' })] } });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Ticket[];
    expect(created.map((t) => [t.sourceKey, t.status])).toEqual([['issue:1', 'backlog'], ['pr:2', 'backlog']]);

    // Only new tickets come back.
    res = await req('/api/cli/tickets', { method: 'POST', bearer, json: { tickets: [issue(1), issue(3)] } });
    expect(((await res.json()) as Ticket[]).map((t) => t.sourceKey)).toEqual(['issue:3']);

    expect(await (await req('/api/cli/tickets/keys?repo=acme/rocket&repo=acme/anvil', { bearer })).json()).toHaveLength(3);
    expect((await req('/api/cli/tickets', { method: 'POST', bearer, json: { tickets: [{ ...issue(9), sourceUrl: 'javascript:alert(1)' }] } })).status).toBe(400);
    expect((await req('/api/cli/tickets', { method: 'POST', bearer, json: { tickets: [{ ...issue(9), repo: 'nope' }] } })).status).toBe(400);
    expect((await req('/api/cli/tickets', { method: 'POST', bearer, json: { tickets: Array.from({ length: 201 }, (_, i) => issue(100 + i)) } })).status).toBe(400);

    const id = created[0]!.id;
    res = await req(`/api/cli/tickets/${id}`, { method: 'PATCH', bearer, json: { patch: { status: 'todo', priority: 2, title: 'Crash on empty input' }, note: { author: 'triage', text: 'Accepted.' }, expect: 'backlog', addCost: 0.05 } });
    expect(res.status).toBe(200);
    const patched = (await res.json()) as Ticket;
    expect(patched).toMatchObject({ status: 'todo', priority: 2, title: 'Crash on empty input', costUsd: 0.05 });
    expect(patched.notes.at(-1)).toMatchObject({ author: 'triage', text: 'Accepted.' });

    res = await req('/api/cli/tickets?status=todo,review', { bearer });
    expect(((await res.json()) as Ticket[]).map((t) => t.id)).toEqual([id]);
    expect(((await (await req('/api/cli/tickets', { bearer })).json()) as Ticket[])).toHaveLength(3);
    expect((await req('/api/cli/tickets?status=nope', { bearer })).status).toBe(400);
    expect((await req('/api/cli/tickets')).status).toBe(401);

    expect((await req('/api/cli/tickets/99999', { method: 'PATCH', bearer, json: { patch: { priority: 1 } } })).status).toBe(404);
    expect((await req(`/api/cli/tickets/${id}`, { method: 'PATCH', bearer, json: { patch: { costUsd: 0 } } })).status).toBe(400);
    expect((await req(`/api/cli/tickets/${id}`, { method: 'PATCH', bearer, json: { patch: { status: 'nope' } } })).status).toBe(400);
    expect((await req(`/api/cli/tickets/${id}`, { method: 'PATCH', bearer, json: { patch: {}, note: { author: 'human', text: 'Approved by me' } } })).status).toBe(400);
    expect((await req(`/api/cli/tickets/${id}`, { method: 'PATCH', bearer, json: { patch: { result: { summary: 'x', url: 'javascript:alert(1)' } } } })).status).toBe(400);
  });

  test('the CLI cannot approve, and a stale expect is a conflict', async () => {
    const bearer = tokenFor(1);
    const t = store.tickets(1).create(issue(1))!;
    store.tickets(1).update(t.id, { status: 'review' });
    let res = await req(`/api/cli/tickets/${t.id}`, { method: 'PATCH', bearer, json: { patch: { status: 'approved' } } });
    expect(res.status).toBe(400);
    expect(store.tickets(1).get(t.id)!.status).toBe('review');

    res = await req(`/api/cli/tickets/${t.id}`, { method: 'PATCH', bearer, json: { patch: { status: 'human_review' }, expect: ['todo', 'in_progress'] } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('review');
    expect(store.tickets(1).get(t.id)!.status).toBe('review');
  });

  test('a person approves or requests changes from the ticket page', async () => {
    const alice = await cookieFor(1);
    const tickets = store.tickets(1);
    const a = tickets.create(issue(1, { description: '<script>alert("x")</script>' }))!;
    tickets.update(a.id, { status: 'human_review', actions: [{ op: 'comment', repo: 'acme/rocket', number: 1, body: 'Fixed in <b>#2</b>' }, { op: 'pr-ready', repo: 'acme/rocket', number: 2 }] });

    let html = await (await req(`/board/tickets/${a.id}`, { cookie: alice })).text();
    expect(html).toContain('Approve and publish');
    expect(html).toContain('Request changes');
    expect(html).toContain('Comment on #1');
    expect(html).toContain('Mark pull request #2 ready for review');
    expect(html).toContain('Fixed in &lt;b&gt;#2&lt;/b&gt;');
    expect(html).not.toContain('<script>alert');

    let res = await form({ __path: `/board/tickets/${a.id}/decide`, decision: 'approve' }, alice, 'https://evil.example');
    expect(res.status).toBe(403);
    res = await form({ __path: `/board/tickets/${a.id}/decide`, decision: 'approve' }, alice);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/board/tickets/${a.id}?done=approve`);
    expect(tickets.get(a.id)!.status).toBe('approved');
    html = await (await req('/board', { cookie: alice })).text();
    expect(html).toContain('Publishing…');

    const b = tickets.create(issue(2))!;
    tickets.update(b.id, { status: 'human_review', actions: [{ op: 'pr-ready', repo: 'acme/rocket', number: 3 }] });
    expect((await form({ __path: `/board/tickets/${b.id}/decide`, decision: 'changes', comment: '' }, alice)).status).toBe(400);
    res = await form({ __path: `/board/tickets/${b.id}/decide`, decision: 'changes', comment: 'Add a regression test first.' }, alice);
    expect(res.status).toBe(303);
    const back = tickets.get(b.id)!;
    expect(back.status).toBe('todo');
    expect(back.actions).toEqual([]);
    expect(back.notes.at(-1)).toMatchObject({ author: 'human' });
    expect(back.notes.at(-1)!.text).toContain('Add a regression test first.');
    html = await (await req(`/board/tickets/${b.id}`, { cookie: alice })).text();
    expect(html).toContain('Add a regression test first.');
    expect(html).not.toContain('Approve and publish');
    expect(html).toContain('Cancel ticket');

    res = await form({ __path: `/board/tickets/${b.id}/decide`, decision: 'cancel' }, alice);
    expect(tickets.get(b.id)!.status).toBe('canceled');
    // A decision that no longer applies changes nothing.
    res = await form({ __path: `/board/tickets/${b.id}/decide`, decision: 'approve' }, alice);
    expect(res.headers.get('location')).toBe(`/board/tickets/${b.id}?done=stale`);
    expect(tickets.get(b.id)!.status).toBe('canceled');
  });

  test('another account cannot see or decide a ticket', async () => {
    const t = store.tickets(1).create(issue(1, { title: 'alice-private-ticket' }))!;
    store.tickets(1).update(t.id, { status: 'human_review' });
    const bob = await cookieFor(2);
    expect((await req(`/board/tickets/${t.id}`, { cookie: bob })).status).toBe(404);
    expect((await form({ __path: `/board/tickets/${t.id}/decide`, decision: 'approve' }, bob)).status).toBe(404);
    expect(store.tickets(1).get(t.id)!.status).toBe('human_review');
    expect(await (await req('/board', { cookie: bob })).text()).not.toContain('alice-private-ticket');
    expect((await req(`/api/cli/tickets/${t.id}`, { method: 'PATCH', bearer: tokenFor(2), json: { patch: { status: 'canceled' } } })).status).toBe(404);
    expect((await req('/api/cli/agent-runs', { method: 'POST', bearer: tokenFor(2), json: { ticketId: t.id, role: 'implementer', provider: 'claude', repo: null, costUsd: 1, costEstimated: false, costUnknown: false, durationMs: 1 } })).status).toBe(400);
    expect(await (await req('/board', { cookie: await cookieFor(1) })).text()).toContain('alice-private-ticket');
  });

  test('settings round-trip from the form to the CLI', async () => {
    const alice = await cookieFor(1);
    const res = await form({
      __path: '/settings',
      'instructions.triage': 'Skip dependency bumps.',
      'instructions.reviewer': 'Insist on a test.',
      'limits.claude.daily': '5',
      'limits.claude.weekly': '',
      'limits.codex.daily': '1.5',
      'limits.codex.weekly': '10',
      'limits.cursor.daily': 'abc',
      'limits.cursor.weekly': '20',
      capacity: '12',
    }, alice);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/settings?saved=1');
    const settings = (await (await req('/api/cli/settings', { bearer: tokenFor(1) })).json()) as BoardSettings;
    expect(settings.instructions).toMatchObject({ triage: 'Skip dependency bumps.', reviewer: 'Insist on a test.', implementer: '' });
    expect(settings.limits).toEqual({ claude: { dailyUsd: 5, weeklyUsd: null }, codex: { dailyUsd: 1.5, weeklyUsd: 10 }, cursor: { dailyUsd: 3, weeklyUsd: 20 } });
    expect(settings.capacity).toBe(8);
    const html = await (await req('/settings?saved=1', { cookie: alice })).text();
    expect(html).toContain('Settings saved');
    expect(html).toContain('Skip dependency bumps.');
    expect(html).toContain('Codex and Cursor report tokens');
    // Bob still has the defaults.
    expect(((await (await req('/api/cli/settings', { bearer: tokenFor(2) })).json()) as BoardSettings).limits.claude).toEqual({ dailyUsd: 3, weeklyUsd: 20 });
  });

  test('agent runs count toward usage and show on the board and settings', async () => {
    const bearer = tokenFor(1);
    const t = store.tickets(1).create(issue(1))!;
    const run = { ticketId: t.id, role: 'implementer', provider: 'claude', repo: 'acme/rocket', costUsd: 0.42, costEstimated: false, costUnknown: false, durationMs: 1000 };
    let res = await req('/api/cli/agent-runs', { method: 'POST', bearer, json: run });
    expect(res.status).toBe(201);
    expect((await res.json()) as StoredAgentRun).toMatchObject({ ticketId: t.id, role: 'implementer', costUsd: 0.42 });
    expect((await req('/api/cli/agent-runs', { method: 'POST', bearer, json: { ...run, ticketId: null, role: 'triage', costUsd: 0.1 } })).status).toBe(201);
    expect((await req('/api/cli/agent-runs', { method: 'POST', bearer, json: { ...run, role: 'boss' } })).status).toBe(400);
    expect((await req('/api/cli/agent-runs', { method: 'POST', bearer, json: { ...run, costUsd: -1 } })).status).toBe(400);

    const usage = (await (await req('/api/cli/usage/claude', { bearer })).json()) as UsageSummary;
    expect(usage).toMatchObject({ provider: 'claude', runs: 2 });
    expect(usage.dayUsd).toBeCloseTo(0.52);
    expect(((await (await req('/api/cli/usage/codex', { bearer })).json()) as UsageSummary).runs).toBe(0);
    expect((await req('/api/cli/usage/gpt', { bearer })).status).toBe(400);
    expect(store.tickets(1).get(t.id)!.costUsd).toBeCloseTo(0.42);

    const alice = await cookieFor(1);
    const board = await (await req('/board', { cookie: alice })).text();
    expect(board).toContain('Claude');
    expect(board).toContain('$0.52');
    expect(board).toContain('of $3 today');
    expect(board).toContain('of $20 this week');
    const settings = await (await req('/settings', { cookie: alice })).text();
    expect(settings).toContain(`href="/board/tickets/${t.id}"`);
    expect(settings).toContain('Implementer');
  });

  test('/dashboard redirects to the board and the nav is Board, Repos, Settings', async () => {
    const res = await req('/dashboard', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/board');
    const html = await (await req('/board', { cookie: await cookieFor(1) })).text();
    const nav = html.slice(html.indexOf('<nav aria-label="Main navigation">'), html.indexOf('</nav>'));
    expect([...nav.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => [m[1], m[2]])).toEqual([['/board', 'Board'], ['/repos', 'Repos'], ['/settings', 'Settings']]);
    expect(nav).toContain('<a href="/board" aria-current="page">Board</a>');
    expect(nav).not.toContain('/popular');
    expect(html).toContain('No tickets yet.');
    expect(html).toContain('idlehand run');
    const anon = await (await req('/')).text();
    const anonNav = anon.slice(anon.indexOf('<nav aria-label="Main navigation">'), anon.indexOf('</nav>'));
    expect(anonNav).toContain('Explore');
    expect(anonNav).toContain('Sign in with GitHub');
    expect(anonNav).not.toContain('/board');
    for (const t of [issue(1), issue(2), issue(3), issue(4)]) store.tickets(1).create(t);
    const board = await (await req('/board', { cookie: await cookieFor(1) })).text();
    for (const col of ['Backlog', 'Todo', 'In progress', 'Agent review', 'Your review', 'Done']) expect(board).toContain(col);
    expect(board).toContain('href="/board/tickets/1"');
  });
});
