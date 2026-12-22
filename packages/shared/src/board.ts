/**
 * The ticket board: data sources create backlog tickets, agents move them across columns,
 * and a human approves the final GitHub actions.
 *
 *   backlog --triage--> todo --implementer--> review --reviewer--> human_review --you--> approved --runner--> done
 *                        ^                        |                      |
 *                        +---- changes requested -+----------------------+
 */
import type { Provider, TaskKind } from './api.ts';

export const TICKET_STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'human_review', 'approved', 'done', 'canceled'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Board columns, left to right. `approved` shows in Done while the runner publishes it; `canceled` too. */
export const BOARD_COLUMNS: { key: string; title: string; statuses: TicketStatus[] }[] = [
  { key: 'backlog', title: 'Backlog', statuses: ['backlog'] },
  { key: 'todo', title: 'Todo', statuses: ['todo'] },
  { key: 'in_progress', title: 'In progress', statuses: ['in_progress'] },
  { key: 'review', title: 'Agent review', statuses: ['review'] },
  { key: 'human_review', title: 'Your review', statuses: ['human_review'] },
  { key: 'done', title: 'Done', statuses: ['approved', 'done', 'canceled'] },
];

export const AGENT_ROLES = ['triage', 'prioritizer', 'implementer', 'reviewer'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ROLE_LABEL: Record<AgentRole, string> = {
  triage: 'Triage',
  prioritizer: 'Prioritizer',
  implementer: 'Implementer',
  reviewer: 'Reviewer',
};

export const ROLE_HELP: Record<AgentRole, string> = {
  triage: 'Reads new backlog tickets, rewrites them so they make sense, and accepts them into Todo or cancels them.',
  prioritizer: 'Orders the Todo column. The top ticket is picked up when there is capacity.',
  implementer: 'Works one ticket: reviews the pull request, fixes the issue, or reviews the codebase.',
  reviewer: 'Checks the implementer’s result. Sends it back to Todo with notes, or on to your review.',
};

/** 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear's scale). */
export const PRIORITY_LABEL = ['No priority', 'Urgent', 'High', 'Medium', 'Low'] as const;

/** A GitHub write held until a human approves the ticket. */
export type OutboxAction =
  | { op: 'comment'; repo: string; number: number; body: string }
  | { op: 'close-issue'; repo: string; number: number; body: string }
  | { op: 'edit-pr'; repo: string; number: number; title: string; body: string }
  | { op: 'pr-ready'; repo: string; number: number }
  | { op: 'review'; repo: string; number: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body: string; inline: { path: string; line: number; body: string }[] }
  | { op: 'merge'; repo: string; number: number; method: 'squash' | 'merge' | 'rebase'; expectHead?: string }
  | { op: 'close-pr'; repo: string; number: number; body: string; deleteBranch?: boolean }
  | { op: 'create-issue'; repo: string; title: string; body: string; labels: string[] };

export function describeAction(a: OutboxAction): string {
  switch (a.op) {
    case 'comment': return `Comment on #${a.number}`;
    case 'close-issue': return `Close issue #${a.number} with an explanation`;
    case 'edit-pr': return `Update pull request #${a.number}: ${a.title}`;
    case 'pr-ready': return `Mark pull request #${a.number} ready for review`;
    case 'review': return `Post ${a.event === 'APPROVE' ? 'an approving review' : a.event === 'REQUEST_CHANGES' ? 'a change request' : 'a review comment'} on #${a.number}`;
    case 'merge': return `Merge pull request #${a.number} (${a.method})`;
    case 'close-pr': return `Close pull request #${a.number}`;
    case 'create-issue': return `File issue: ${a.title}`;
  }
}

/** The text an action would publish, for reviewers. */
export function actionBody(a: OutboxAction): string {
  return 'body' in a ? a.body : '';
}

export type NoteAuthor = AgentRole | 'human' | 'runner' | 'source';

export interface TicketNote {
  at: string;
  author: NoteAuthor;
  text: string;
}

export interface TicketCheckpoint {
  worktree: string;
  branch?: string;
}

export interface Ticket {
  id: number;
  repo: string;
  source: TaskKind;
  /** Dedupe key from the data source, e.g. "pr:12" or "issue:4". */
  sourceKey: string;
  sourceUrl: string | null;
  title: string;
  description: string;
  status: TicketStatus;
  priority: number;
  /** Order inside a column; lower first. */
  rank: number;
  attempts: number;
  notes: TicketNote[];
  /** Held GitHub writes, run when a human approves. */
  actions: OutboxAction[];
  /** Writes that undo a reservation if the ticket is canceled. */
  cleanup: OutboxAction[];
  result: { summary: string; url: string | null } | null;
  checkpoint: TicketCheckpoint | null;
  /** What the data source found, needed to run the ticket. */
  payload: unknown;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface NewTicket {
  repo: string;
  source: TaskKind;
  sourceKey: string;
  sourceUrl: string | null;
  title: string;
  description: string;
  payload: unknown;
}

export type TicketPatch = Partial<Pick<Ticket, 'status' | 'title' | 'description' | 'priority' | 'rank' | 'attempts' | 'actions' | 'cleanup' | 'result' | 'checkpoint'>>;

export interface SpendLimits {
  /** Rolling 24 hours. null = no limit. */
  dailyUsd: number | null;
  /** Rolling 7 days. null = no limit. */
  weeklyUsd: number | null;
}

export interface BoardSettings {
  instructions: Record<AgentRole, string>;
  /** Per subscription (provider CLI). */
  limits: Record<Provider, SpendLimits>;
  /** Implementer and reviewer agents at once. */
  capacity: number;
}

export const DEFAULT_LIMITS: SpendLimits = { dailyUsd: 3, weeklyUsd: 20 };

export function defaultSettings(): BoardSettings {
  return {
    instructions: { triage: '', prioritizer: '', implementer: '', reviewer: '' },
    limits: { claude: { ...DEFAULT_LIMITS }, codex: { ...DEFAULT_LIMITS }, cursor: { ...DEFAULT_LIMITS } },
    capacity: 2,
  };
}

/** Fill gaps from defaults and drop anything malformed. */
export function normalizeSettings(raw: unknown): BoardSettings {
  const d = defaultSettings();
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<BoardSettings>;
  for (const role of AGENT_ROLES) {
    const v = r.instructions?.[role];
    if (typeof v === 'string') d.instructions[role] = v.slice(0, 4000);
  }
  for (const p of Object.keys(d.limits) as Provider[]) {
    const l = r.limits?.[p];
    if (!l) continue;
    d.limits[p] = { dailyUsd: limitValue(l.dailyUsd, d.limits[p].dailyUsd), weeklyUsd: limitValue(l.weeklyUsd, d.limits[p].weeklyUsd) };
  }
  if (typeof r.capacity === 'number' && Number.isFinite(r.capacity)) d.capacity = Math.min(8, Math.max(1, Math.floor(r.capacity)));
  return d;
}

function limitValue(v: unknown, fallback: number | null): number | null {
  if (v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  return fallback;
}

export interface AgentRunRecord {
  ticketId: number | null;
  role: AgentRole;
  provider: Provider;
  repo: string | null;
  costUsd: number;
  costEstimated: boolean;
  costUnknown: boolean;
  durationMs: number;
}

export interface StoredAgentRun extends AgentRunRecord {
  id: number;
  at: string;
}

export interface UsageSummary {
  provider: Provider;
  dayUsd: number;
  weekUsd: number;
  monthUsd: number;
  runs: number;
  estimated: boolean;
}

export interface LimitVerdict {
  ok: boolean;
  /** Dollars left before the tighter limit. null = unlimited. */
  remainingUsd: number | null;
  reason: string;
}

export function checkLimits(limits: SpendLimits, usage: Pick<UsageSummary, 'dayUsd' | 'weekUsd'>): LimitVerdict {
  const left: number[] = [];
  if (limits.dailyUsd != null) {
    if (usage.dayUsd >= limits.dailyUsd) return { ok: false, remainingUsd: 0, reason: `daily limit reached ($${usage.dayUsd.toFixed(2)} of $${limits.dailyUsd.toFixed(2)} in the last 24 hours)` };
    left.push(limits.dailyUsd - usage.dayUsd);
  }
  if (limits.weeklyUsd != null) {
    if (usage.weekUsd >= limits.weeklyUsd) return { ok: false, remainingUsd: 0, reason: `weekly limit reached ($${usage.weekUsd.toFixed(2)} of $${limits.weeklyUsd.toFixed(2)} in the last 7 days)` };
    left.push(limits.weeklyUsd - usage.weekUsd);
  }
  return { ok: true, remainingUsd: left.length ? Math.min(...left) : null, reason: 'within limits' };
}

export type HumanDecision = 'approve' | 'changes' | 'cancel';

/** Statuses a human decision applies to, and where it sends the ticket. */
export function humanTransition(status: TicketStatus, decision: HumanDecision): TicketStatus | null {
  if (decision === 'approve') return status === 'human_review' ? 'approved' : null;
  if (decision === 'changes') return status === 'human_review' ? 'todo' : null;
  return status === 'done' || status === 'canceled' || status === 'approved' ? null : 'canceled';
}

/** Rendered once per ticket for the implementer and reviewer prompts. */
export function ticketBrief(t: Pick<Ticket, 'title' | 'description' | 'notes' | 'attempts'>): string {
  const history = t.notes.filter((n) => n.author !== 'source').map((n) => `- ${n.at.slice(0, 16).replace('T', ' ')} ${n.author}: ${n.text.trim()}`);
  return [
    `Ticket: ${t.title}`,
    t.description.trim() ? `\n${t.description.trim()}` : '',
    history.length ? `\nTicket history (newest last). If a review asked for changes, address every point:\n${history.join('\n')}` : '',
  ].join('\n').trim();
}
