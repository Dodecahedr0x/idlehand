/** SQLite storage for the board. The web service scopes it per user; the CLI's local board uses user 0. */
import type { Database } from 'bun:sqlite';
import type { Provider } from './api.ts';
import {
  humanTransition, normalizeSettings,
  type AgentRunRecord, type BoardSettings, type HumanDecision, type NewTicket, type StoredAgentRun, type Ticket, type TicketNote, type TicketPatch, type TicketStatus, type UsageSummary,
} from './board.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  repo TEXT NOT NULL,
  source TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_url TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog',
  priority INTEGER NOT NULL DEFAULT 0,
  rank REAL NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]',
  cleanup TEXT NOT NULL DEFAULT '[]',
  result TEXT,
  checkpoint TEXT,
  payload TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, repo, source_key)
);
CREATE INDEX IF NOT EXISTS idx_tickets_user_status ON tickets(user_id, status);
CREATE TABLE IF NOT EXISTS agent_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  ticket_id INTEGER,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  repo TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_estimated INTEGER NOT NULL DEFAULT 0,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_user ON agent_runs(user_id, provider, at);
CREATE TABLE IF NOT EXISTS board_settings (
  user_id INTEGER PRIMARY KEY,
  settings TEXT NOT NULL
);
`;

interface TicketRow {
  id: number; user_id: number; repo: string; source: string; source_key: string; source_url: string | null;
  title: string; description: string; status: string; priority: number; rank: number; attempts: number;
  notes: string; actions: string; cleanup: string; result: string | null; checkpoint: string | null; payload: string | null;
  cost_usd: number; created_at: string; updated_at: string;
}

function parse<T>(raw: string | null, fallback: T): T {
  if (raw == null) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function toTicket(r: TicketRow): Ticket {
  return {
    id: r.id, repo: r.repo, source: r.source as Ticket['source'], sourceKey: r.source_key, sourceUrl: r.source_url,
    title: r.title, description: r.description, status: r.status as TicketStatus, priority: r.priority, rank: r.rank, attempts: r.attempts,
    notes: parse(r.notes, []), actions: parse(r.actions, []), cleanup: parse(r.cleanup, []),
    result: parse(r.result, null), checkpoint: parse(r.checkpoint, null), payload: parse(r.payload, null),
    costUsd: r.cost_usd, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const JSON_FIELDS = new Set(['actions', 'cleanup', 'result', 'checkpoint']);
const COLUMN: Record<string, string> = { status: 'status', title: 'title', description: 'description', priority: 'priority', rank: 'rank', attempts: 'attempts', actions: 'actions', cleanup: 'cleanup', result: 'result', checkpoint: 'checkpoint' };

export class TicketStore {
  constructor(readonly db: Database, readonly userId: number) {
    db.exec(SCHEMA);
  }

  list(opts: { statuses?: TicketStatus[]; limit?: number } = {}): Ticket[] {
    const where = opts.statuses?.length ? `AND status IN (${opts.statuses.map(() => '?').join(',')})` : '';
    const rows = this.db.query(`SELECT * FROM tickets WHERE user_id=? ${where} ORDER BY rank ASC, priority = 0, priority ASC, id ASC LIMIT ?`)
      .all(this.userId, ...(opts.statuses ?? []), opts.limit ?? 1000) as TicketRow[];
    return rows.map(toTicket);
  }

  get(id: number): Ticket | null {
    const r = this.db.query(`SELECT * FROM tickets WHERE id=? AND user_id=?`).get(id, this.userId) as TicketRow | null;
    return r ? toTicket(r) : null;
  }

  /** Keys of every ticket for these repos, so a data source does not file the same thing twice. */
  keys(repos: string[]): string[] {
    if (!repos.length) return [];
    const rows = this.db.query(`SELECT repo, source_key FROM tickets WHERE user_id=? AND repo IN (${repos.map(() => '?').join(',')})`)
      .all(this.userId, ...repos) as { repo: string; source_key: string }[];
    return rows.map((r) => `${r.repo}\0${r.source_key}`);
  }

  /** Returns null when a ticket with that source key already exists. */
  create(t: NewTicket): Ticket | null {
    const now = new Date().toISOString();
    const note: TicketNote = { at: now, author: 'source', text: `Found by the ${t.source} data source.` };
    const r = this.db.query(
      `INSERT INTO tickets (user_id, repo, source, source_key, source_url, title, description, notes, payload, rank, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, repo, source_key) DO NOTHING RETURNING *`,
    ).get(this.userId, t.repo, t.source, t.sourceKey, t.sourceUrl, t.title.slice(0, 300), t.description.slice(0, 20_000), JSON.stringify([note]), JSON.stringify(t.payload ?? null), Date.now(), now, now) as TicketRow | null;
    return r ? toTicket(r) : null;
  }

  /**
   * Apply a patch and optionally a note. With `expect`, only applies while the ticket is still in that status,
   * so a runner never overwrites a decision a human made meanwhile. Returns the updated ticket, or null.
   */
  update(id: number, patch: TicketPatch, opts: { note?: Omit<TicketNote, 'at'>; expect?: TicketStatus | TicketStatus[]; addCost?: number } = {}): Ticket | null {
    const current = this.get(id);
    if (!current) return null;
    const expect = opts.expect == null ? null : Array.isArray(opts.expect) ? opts.expect : [opts.expect];
    if (expect && !expect.includes(current.status)) return null;
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COLUMN[k];
      if (!col || v === undefined) continue;
      sets.push(`${col}=?`);
      values.push(JSON_FIELDS.has(k) ? JSON.stringify(v) : (v as string | number));
    }
    if (opts.note) {
      const notes = [...current.notes, { at: new Date().toISOString(), ...opts.note, text: opts.note.text.slice(0, 8000) }].slice(-60);
      sets.push('notes=?');
      values.push(JSON.stringify(notes));
    }
    if (opts.addCost) { sets.push('cost_usd = cost_usd + ?'); values.push(opts.addCost); }
    sets.push('updated_at=?');
    values.push(new Date().toISOString());
    const statusGuard = expect ? `AND status IN (${expect.map(() => '?').join(',')})` : '';
    const res = this.db.query(`UPDATE tickets SET ${sets.join(', ')} WHERE id=? AND user_id=? ${statusGuard}`).run(...values, id, this.userId, ...(expect ?? []));
    return res.changes ? this.get(id) : null;
  }

  /** A human's decision from the board. Returns the ticket, or null when the decision does not apply. */
  decide(id: number, decision: HumanDecision, comment = ''): Ticket | null {
    const t = this.get(id);
    if (!t) return null;
    const next = humanTransition(t.status, decision);
    if (!next) return null;
    const text = decision === 'approve'
      ? `Approved. The runner publishes ${t.actions.length} action(s) next.${comment ? ` ${comment}` : ''}`
      : decision === 'changes'
        ? `Changes requested: ${comment || '(no comment)'}`
        : `Canceled.${comment ? ` ${comment}` : ''}`;
    const patch: TicketPatch = { status: next };
    if (decision === 'changes') { patch.actions = []; patch.result = null; }
    return this.update(id, patch, { note: { author: 'human', text }, expect: t.status });
  }

  settings(): BoardSettings {
    const r = this.db.query(`SELECT settings FROM board_settings WHERE user_id=?`).get(this.userId) as { settings: string } | null;
    return normalizeSettings(parse(r?.settings ?? null, {}));
  }

  saveSettings(s: unknown): BoardSettings {
    const clean = normalizeSettings(s);
    this.db.query(`INSERT INTO board_settings (user_id, settings) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET settings=excluded.settings`).run(this.userId, JSON.stringify(clean));
    return clean;
  }

  recordRun(r: AgentRunRecord): StoredAgentRun {
    const at = new Date().toISOString();
    const row = this.db.query(
      `INSERT INTO agent_runs (user_id, ticket_id, role, provider, repo, cost_usd, cost_estimated, cost_unknown, duration_ms, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).get(this.userId, r.ticketId, r.role, r.provider, r.repo, r.costUsd, r.costEstimated ? 1 : 0, r.costUnknown ? 1 : 0, r.durationMs, at) as { id: number };
    if (r.ticketId != null && r.costUsd) this.db.query(`UPDATE tickets SET cost_usd = cost_usd + ? WHERE id=? AND user_id=?`).run(r.costUsd, r.ticketId, this.userId);
    return { ...r, id: row.id, at };
  }

  runs(limit = 50): StoredAgentRun[] {
    const rows = this.db.query(`SELECT * FROM agent_runs WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(this.userId, limit) as {
      id: number; ticket_id: number | null; role: string; provider: string; repo: string | null; cost_usd: number; cost_estimated: number; cost_unknown: number; duration_ms: number; at: string;
    }[];
    return rows.map((r) => ({
      id: r.id, ticketId: r.ticket_id, role: r.role as StoredAgentRun['role'], provider: r.provider as Provider, repo: r.repo,
      costUsd: r.cost_usd, costEstimated: !!r.cost_estimated, costUnknown: !!r.cost_unknown, durationMs: r.duration_ms, at: r.at,
    }));
  }

  usage(provider: Provider, now = new Date()): UsageSummary {
    const since = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const r = this.db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN at >= ? THEN cost_usd END), 0) AS day,
         COALESCE(SUM(CASE WHEN at >= ? THEN cost_usd END), 0) AS week,
         COALESCE(SUM(cost_usd), 0) AS month,
         COUNT(*) AS n,
         COALESCE(MAX(cost_estimated), 0) AS est
       FROM agent_runs WHERE user_id=? AND provider=? AND at >= ?`,
    ).get(since(86_400_000), since(7 * 86_400_000), this.userId, provider, since(30 * 86_400_000)) as { day: number; week: number; month: number; n: number; est: number };
    return { provider, dayUsd: r.day, weekUsd: r.week, monthUsd: r.month, runs: r.n, estimated: !!r.est };
  }
}
