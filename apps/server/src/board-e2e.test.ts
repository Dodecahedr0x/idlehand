/** The CLI's board runner against the real web service API: a ticket goes from a data source to published. */
import { expect, test } from 'bun:test';
import { parseBudget, type OutboxAction } from '@idlehand/shared';
import { createApp } from './app.ts';
import { Store } from './db.ts';
import type { ServerConfig } from './config.ts';
import { ServerClient } from '../../cli/src/server.ts';
import { RemoteBoard } from '../../cli/src/board.ts';
import { Pipeline } from '../../cli/src/pipeline.ts';
import { State } from '../../cli/src/state.ts';
import { DEFAULT_CONFIG } from '../../cli/src/config.ts';
import { REVIEW_SCHEMA, TRIAGE_SCHEMA } from '../../cli/src/tasks/boardAgents.ts';
import type { AgentProvider } from '../../cli/src/providers/index.ts';

const config: ServerConfig = { port: 0, baseUrl: 'http://localhost', githubClientId: 'x', githubClientSecret: 'x', githubScopes: 'read:user', sessionSecret: 's'.repeat(32), dbPath: ':memory:', devLogin: false, devRepos: [] };

test('the runner works a ticket through the web board, and publishes only after the person approves', async () => {
  const store = new Store(':memory:');
  store.upsertUser({ id: 1, login: 'alice', name: 'Alice', avatarUrl: null, accessToken: 't' });
  const token = store.createCliToken(1, 'test');
  const app = createApp({ config, store, github: {} as never });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  try {
    const board = new RemoteBoard(new ServerClient(`http://127.0.0.1:${server.port}`, token));
    const provider: AgentProvider = {
      name: 'claude', check: async () => ({ ok: true, detail: '' }),
      run: async (req) => {
        const ids = [...req.prompt.matchAll(/### Ticket (\d+)/g)].map((m) => Number(m[1]));
        const output = req.schema === TRIAGE_SCHEMA ? { tickets: ids.map((id) => ({ id, decision: 'accept', title: 'Fix the crash on empty input', description: 'Done when empty input no longer crashes.', priority: 1, reason: 'real bug' })) }
          : req.schema === REVIEW_SCHEMA ? { decision: 'approve', summary: 'Correct and tested.', changes: [] } : {};
        return { output, costUsd: 0.25, costEstimated: false, durationMs: 1, exhausted: false, error: null, sessionId: null, rawTail: '' };
      },
    };
    const published: OutboxAction[] = [];
    const info = { full_name: 'o/r', default_branch: 'main', private: false, fork: false, archived: false, permissions: { admin: false, push: true, pull: true }, html_url: '', clone_url: '' };
    const issue = { number: 4, title: 'crash', body: 'empty input crashes', author: { login: 'x' }, labels: [], assignees: [], url: 'https://github.com/o/r/issues/4', createdAt: '2026-01-01T00:00:00Z', updatedAt: '', comments: { totalCount: 0 }, state: 'OPEN' };
    const state = new State(':memory:');
    const make = () => new Pipeline({
      repos: ['o/r'], budget: parseBudget('remaining'), cfg: DEFAULT_CONFIG, provider, state, board, only: ['fix-issue'], continuous: false, pollMs: 5,
      scan: async () => ({ login: 'me', scans: [{ repo: 'o/r', info, prs: [], issues: [issue] }] }),
      publish: async (a) => { published.push(a); return 'https://github.com/o/r/pull/9'; },
      runTask: async (c, ctx) => {
        await ctx.provider.run({ cwd: '/tmp', prompt: 'fix', schema: {}, maxBudgetUsd: null, timeoutMs: 1, onLog: () => {} });
        await ctx.outbox!.do({ op: 'pr-ready', repo: 'o/r', number: 9 });
        return { kind: c.kind, outcome: 'pr-opened', url: 'https://github.com/o/r/pull/9', summary: 'Fixed.', costUsd: 0, costEstimated: false, durationMs: 1, exhausted: false };
      },
    });
    await make().run();
    const tickets = store.tickets(1);
    const t = tickets.list()[0]!;
    expect(t.status).toBe('human_review');
    expect(t.title).toBe('Fix the crash on empty input');
    expect(published).toEqual([]);
    expect(tickets.usage('claude').dayUsd).toBeCloseTo(0.75);

    // The person approves in the browser; the CLI token could not have.
    tickets.decide(t.id, 'approve');
    await make().run();
    expect(published).toEqual([{ op: 'pr-ready', repo: 'o/r', number: 9 }]);
    expect(tickets.get(t.id)!.status).toBe('done');
  } finally {
    server.stop(true);
  }
});
