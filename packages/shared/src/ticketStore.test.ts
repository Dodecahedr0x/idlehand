import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { TicketStore } from './ticketStore.ts';
import { checkLimits, normalizeSettings, ticketBrief } from './board.ts';

const fresh = (user = 1) => new TicketStore(new Database(':memory:'), user);
const input = { repo: 'o/r', source: 'fix-issue' as const, sourceKey: 'issue:4', sourceUrl: null, title: 'Crash', description: 'It crashes', payload: { n: 4 } };

describe('TicketStore', () => {
  test('creates backlog tickets once per source key', () => {
    const s = fresh();
    const t = s.create(input)!;
    expect(t.status).toBe('backlog');
    expect(t.payload).toEqual({ n: 4 });
    expect(s.create(input)).toBeNull();
    expect(s.keys(['o/r'])).toEqual(['o/r\0issue:4']);
  });

  test('scopes tickets per user', () => {
    const db = new Database(':memory:');
    const a = new TicketStore(db, 1), b = new TicketStore(db, 2);
    const t = a.create(input)!;
    expect(b.get(t.id)).toBeNull();
    expect(b.create(input)).not.toBeNull();
  });

  test('update with expect does not overwrite a human decision', () => {
    const s = fresh();
    const t = s.create(input)!;
    s.update(t.id, { status: 'human_review', actions: [{ op: 'pr-ready', repo: 'o/r', number: 1 }] });
    expect(s.decide(t.id, 'approve')!.status).toBe('approved');
    expect(s.update(t.id, { status: 'todo' }, { expect: 'human_review' })).toBeNull();
    expect(s.get(t.id)!.status).toBe('approved');
  });

  test('requesting changes sends the ticket back to todo with the comment and clears actions', () => {
    const s = fresh();
    const t = s.create(input)!;
    s.update(t.id, { status: 'human_review', actions: [{ op: 'pr-ready', repo: 'o/r', number: 1 }] });
    const back = s.decide(t.id, 'changes', 'add a test')!;
    expect(back.status).toBe('todo');
    expect(back.actions).toEqual([]);
    expect(back.notes.at(-1)).toMatchObject({ author: 'human', text: 'Changes requested: add a test' });
    expect(ticketBrief(back)).toContain('add a test');
    expect(s.decide(t.id, 'approve')).toBeNull();
  });

  test('records agent runs against the ticket and per-subscription usage', () => {
    const s = fresh();
    const t = s.create(input)!;
    s.recordRun({ ticketId: t.id, role: 'implementer', provider: 'claude', repo: 'o/r', costUsd: 1.25, costEstimated: false, costUnknown: false, durationMs: 10 });
    s.recordRun({ ticketId: null, role: 'triage', provider: 'codex', repo: null, costUsd: 0.5, costEstimated: true, costUnknown: false, durationMs: 10 });
    expect(s.get(t.id)!.costUsd).toBe(1.25);
    expect(s.usage('claude')).toMatchObject({ dayUsd: 1.25, weekUsd: 1.25, runs: 1, estimated: false });
    expect(s.usage('codex')).toMatchObject({ dayUsd: 0.5, estimated: true });
    expect(s.usage('claude', new Date(Date.now() + 2 * 86_400_000)).dayUsd).toBe(0);
  });

  test('settings default to $3 a day and $20 a week and round-trip', () => {
    const s = fresh();
    expect(s.settings().limits.claude).toEqual({ dailyUsd: 3, weeklyUsd: 20 });
    const saved = s.saveSettings({ instructions: { triage: 'Only bugs.' }, limits: { claude: { dailyUsd: 1, weeklyUsd: null } }, capacity: 99 });
    expect(saved.instructions.triage).toBe('Only bugs.');
    expect(saved.limits.claude).toEqual({ dailyUsd: 1, weeklyUsd: null });
    expect(saved.capacity).toBe(8);
    expect(s.settings()).toEqual(saved);
  });
});

describe('limits', () => {
  test('stop at the tighter limit', () => {
    expect(checkLimits({ dailyUsd: 3, weeklyUsd: 20 }, { dayUsd: 1, weekUsd: 19.5 })).toMatchObject({ ok: true, remainingUsd: 0.5 });
    expect(checkLimits({ dailyUsd: 3, weeklyUsd: 20 }, { dayUsd: 3, weekUsd: 4 }).ok).toBe(false);
    expect(checkLimits({ dailyUsd: null, weeklyUsd: null }, { dayUsd: 100, weekUsd: 100 })).toMatchObject({ ok: true, remainingUsd: null });
    expect(normalizeSettings({ limits: { claude: { dailyUsd: -1 } } }).limits.claude.dailyUsd).toBe(3);
  });
});
