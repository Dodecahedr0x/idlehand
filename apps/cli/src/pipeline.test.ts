import { describe, expect, test } from 'bun:test';
import { parseBudget, type OutboxAction } from '@idlehand/shared';
import { DEFAULT_CONFIG } from './config.ts';
import { LocalBoard } from './board.ts';
import { State } from './state.ts';
import { Pipeline } from './pipeline.ts';
import { PRIORITIZE_SCHEMA, REVIEW_SCHEMA, TRIAGE_SCHEMA, type ReviewAnswer } from './tasks/boardAgents.ts';
import type { AgentProvider, AgentRunRequest } from './providers/index.ts';
import type { RepoScan } from './scheduler.ts';
import type { Candidate, TaskContext, TaskResult } from './tasks/common.ts';

const info = { full_name: 'o/r', default_branch: 'main', private: false, fork: false, archived: false, permissions: { admin: false, push: true, pull: true }, html_url: '', clone_url: '' };
const issue = (number: number, title: string) => ({ number, title, body: 'steps to reproduce', author: { login: 'x' }, labels: [], assignees: [], url: `https://github.com/o/r/issues/${number}`, createdAt: '2026-01-01T00:00:00Z', updatedAt: '', comments: { totalCount: 0 }, state: 'OPEN' });

function harness(opts: { issues?: ReturnType<typeof issue>[]; reviews?: ReviewAnswer['decision'][]; triage?: 'accept' | 'cancel'; cost?: number } = {}) {
  const state = new State(':memory:');
  const board = new LocalBoard(state.db);
  const prompts: { schema: object; prompt: string }[] = [];
  const reviews = [...(opts.reviews ?? ['approve'])];
  const provider: AgentProvider = {
    name: 'claude',
    check: async () => ({ ok: true, detail: '' }),
    run: async (req: AgentRunRequest) => {
      prompts.push({ schema: req.schema, prompt: req.prompt });
      let output: unknown = { ok: true };
      if (req.schema === TRIAGE_SCHEMA) {
        const ids = [...req.prompt.matchAll(/### Ticket (\d+)/g)].map((m) => Number(m[1]));
        output = { tickets: ids.map((id) => ({ id, decision: opts.triage ?? 'accept', title: `Clear title ${id}`, description: 'Do the thing; done when the test passes.', priority: 2, reason: 'real bug' })) };
      } else if (req.schema === PRIORITIZE_SCHEMA) {
        const ids = [...req.prompt.matchAll(/### Ticket (\d+)/g)].map((m) => Number(m[1]));
        output = { order: ids.reverse().map((id) => ({ id, priority: 2, reason: 'ok' })) };
      } else if (req.schema === REVIEW_SCHEMA) {
        const decision = reviews.shift() ?? 'approve';
        output = { decision, summary: decision === 'approve' ? 'Looks right.' : 'Close, but missing a test.', changes: decision === 'request_changes' ? ['Add a regression test for the crash'] : [] };
      }
      return { output, costUsd: opts.cost ?? 0.1, costEstimated: false, durationMs: 1, exhausted: false, error: null, sessionId: null, rawTail: '' };
    },
  };
  const published: OutboxAction[] = [];
  const implemented: string[] = [];
  const scans: RepoScan[] = [{ repo: 'o/r', info, prs: [], issues: opts.issues ?? [issue(4, 'crash on empty input')] }];
  const make = () => new Pipeline({
    repos: ['o/r'], budget: parseBudget('remaining'), cfg: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy } }, provider, state, board,
    only: ['fix-issue'], continuous: false, pollMs: 5,
    scan: async () => ({ login: 'me', scans }),
    publish: async (a) => { published.push(a); return 'https://github.com/o/r/pull/9'; },
    runTask: async (c: Candidate, ctx: TaskContext): Promise<TaskResult> => {
      const run = await ctx.provider.run({ cwd: '/tmp', prompt: `fix ${c.target}`, schema: {}, maxBudgetUsd: ctx.maxBudgetUsd, timeoutMs: 1000, onLog: () => {} });
      implemented.push(run ? c.target : '');
      await ctx.outbox!.do({ op: 'pr-ready', repo: c.repo, number: 9 });
      ctx.outbox!.onCancel({ op: 'close-pr', repo: c.repo, number: 9, body: 'not approved', deleteBranch: true });
      return { kind: c.kind, outcome: 'pr-opened', url: 'https://github.com/o/r/pull/9', summary: 'Fixed the crash.', costUsd: 0, costEstimated: false, durationMs: 1, exhausted: false };
    },
  });
  return { state, board, prompts, published, implemented, make };
}

describe('board pipeline', () => {
  test('a data source ticket goes through triage, implementation and agent review to your review, and nothing is published before you approve', async () => {
    const h = harness();
    const r = await h.make().run();
    expect(r.reason).toContain('all available work done');
    const [t] = h.board.store.list();
    expect(t!.status).toBe('human_review');
    expect(t!.title).toBe(`Clear title ${t!.id}`);
    expect(t!.actions).toEqual([{ op: 'pr-ready', repo: 'o/r', number: 9 }]);
    expect(t!.notes.map((n) => n.author)).toEqual(['source', 'triage', 'implementer', 'implementer', 'reviewer']);
    expect(h.published).toEqual([]);
    // Every agent run is recorded against the subscription: triage, implementer, reviewer.
    expect(h.board.store.runs().map((x) => x.role).sort()).toEqual(['implementer', 'reviewer', 'triage']);
    expect(h.board.store.usage('claude').dayUsd).toBeCloseTo(0.3);
    expect(t!.costUsd).toBeCloseTo(0.2);

    // You approve; the next pass publishes the held action and closes the ticket.
    expect(h.board.decide(t!.id, 'approve')!.status).toBe('approved');
    await h.make().run();
    expect(h.published).toEqual([{ op: 'pr-ready', repo: 'o/r', number: 9 }]);
    const done = h.board.store.get(t!.id)!;
    expect(done.status).toBe('done');
    expect(done.result?.url).toBe('https://github.com/o/r/pull/9');
  });

  test('changes requested by the reviewer go back to Todo, and the next implementer sees them', async () => {
    const h = harness({ reviews: ['request_changes', 'approve'] });
    await h.make().run();
    const t = h.board.store.list()[0]!;
    expect(t.status).toBe('human_review');
    expect(t.attempts).toBe(2);
    expect(h.implemented).toHaveLength(2);
    const implementerPrompts = h.prompts.filter((p) => p.prompt.startsWith('fix '));
    expect(implementerPrompts[0]!.prompt).not.toContain('Add a regression test');
    expect(implementerPrompts[1]!.prompt).toContain('Add a regression test for the crash');
    expect(t.notes.some((n) => n.author === 'reviewer' && n.text.startsWith('Changes requested'))).toBe(true);
  });

  test('changes you request go back to Todo with your comment for the next implementer', async () => {
    const h = harness();
    await h.make().run();
    const t = h.board.store.list()[0]!;
    h.board.decide(t.id, 'changes', 'Use the existing parser instead of a new one.');
    await h.make().run();
    const last = h.prompts.filter((p) => p.prompt.startsWith('fix ')).at(-1)!;
    expect(last.prompt).toContain('Use the existing parser instead of a new one.');
    expect(h.board.store.get(t.id)!.status).toBe('human_review');
    expect(h.published).toEqual([]);
  });

  test('canceling a ticket undoes its reservation', async () => {
    const h = harness();
    await h.make().run();
    const t = h.board.store.list()[0]!;
    h.board.decide(t.id, 'cancel');
    await h.make().run();
    expect(h.published).toEqual([{ op: 'close-pr', repo: 'o/r', number: 9, body: 'not approved', deleteBranch: true }]);
    expect(h.board.store.get(t.id)!.cleanup).toEqual([]);
  });

  test('triage can cancel a ticket before any implementer runs', async () => {
    const h = harness({ triage: 'cancel' });
    await h.make().run();
    expect(h.board.store.list()[0]!.status).toBe('canceled');
    expect(h.implemented).toEqual([]);
  });

  test('the prioritizer orders Todo and the top ticket is worked first', async () => {
    const h = harness({ issues: [issue(1, 'one'), issue(2, 'two')] });
    const p = h.make();
    await p.run();
    expect(h.prompts.some((x) => x.schema === PRIORITIZE_SCHEMA)).toBe(true);
    // The fake prioritizer reverses the order, so issue 2 is implemented first.
    expect(h.implemented[0]).toBe('issue:2');
  });

  test('no agent starts once the daily limit for the subscription is reached', async () => {
    const h = harness();
    h.board.store.saveSettings({ limits: { claude: { dailyUsd: 3, weeklyUsd: 20 } } });
    h.board.store.recordRun({ ticketId: null, role: 'implementer', provider: 'claude', repo: 'o/r', costUsd: 3, costEstimated: false, costUnknown: false, durationMs: 1 });
    const r = await h.make().run();
    expect(r.reason).toContain('daily limit reached');
    expect(h.prompts).toEqual([]);
    expect(h.board.store.list()[0]!.status).toBe('backlog');
  });

  test('a Claude agent never gets more than the limit has left', async () => {
    const h = harness();
    h.board.store.saveSettings({ limits: { claude: { dailyUsd: 3, weeklyUsd: 20 } }, capacity: 1 });
    h.board.store.recordRun({ ticketId: null, role: 'implementer', provider: 'claude', repo: 'o/r', costUsd: 2, costEstimated: false, costUnknown: false, durationMs: 1 });
    const caps: (number | null)[] = [];
    const p = h.make();
    const inner = (p as unknown as { opts: { provider: AgentProvider } }).opts.provider;
    const run = inner.run.bind(inner);
    inner.run = async (req) => { caps.push(req.maxBudgetUsd); return run(req); };
    await p.run();
    expect(caps.length).toBeGreaterThan(0);
    expect(Math.max(...caps.map((c) => c ?? Infinity))).toBeLessThanOrEqual(1);
  });
});
