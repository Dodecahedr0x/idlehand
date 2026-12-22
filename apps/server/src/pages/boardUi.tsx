import type { FC } from 'hono/jsx';
import { PRIORITY_LABEL, PROVIDERS, type BoardSettings, type Provider, type TaskKind, type TicketStatus, type UsageSummary } from '@idlehand/shared';

export const STATUS_LABEL: Record<TicketStatus, string> = {
  backlog: 'Backlog', todo: 'Todo', in_progress: 'In progress', review: 'Agent review', human_review: 'Your review',
  approved: 'Approved, publishing', done: 'Done', canceled: 'Canceled',
};

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' };

export const SOURCE_LABEL: Record<TaskKind, string> = { 'review-pr': 'PR', 'fix-issue': 'Issue', 'review-codebase': 'Codebase' };
export const SOURCE_LONG: Record<TaskKind, string> = { 'review-pr': 'Pull request', 'fix-issue': 'Issue', 'review-codebase': 'Codebase review' };

/** `$3`, `$0.42`, `≈$1.20`. */
export function usd(v: number, estimated = false): string {
  const s = Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`;
  return estimated ? `≈${s}` : s;
}

export const StatusIcon: FC<{ status: TicketStatus | 'done'; label?: boolean }> = ({ status, label }) => (
  <span class={`si si-${status}`} role={label ? 'img' : undefined} aria-label={label ? STATUS_LABEL[status] : undefined} aria-hidden={label ? undefined : 'true'} />
);

/** Linear-style bars: urgent is a filled square with "!", then 3/2/1 lit bars, none is a dash. */
export const PriorityIcon: FC<{ priority: number }> = ({ priority }) => {
  const p = Math.max(0, Math.min(4, Math.floor(priority)));
  const label = PRIORITY_LABEL[p];
  if (p === 1) return <span class="prio prio-urgent" role="img" aria-label={`Priority: ${label}`} title={label}>!</span>;
  const lit = p === 0 ? 0 : 5 - p;
  return (
    <span class={`prio${p === 0 ? ' prio-none' : ''}`} role="img" aria-label={`Priority: ${label}`} title={label}>
      <i class={lit >= 1 ? 'on' : ''} /><i class={lit >= 2 ? 'on' : ''} /><i class={lit >= 3 ? 'on' : ''} />
    </span>
  );
};

export function relTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return iso.slice(0, 10);
}

const isDefault = (s: BoardSettings, p: Provider) => s.limits[p].dailyUsd === 3 && s.limits[p].weeklyUsd === 20;

/** "Claude · $0.42 of $3 today · $5.10 of $20 this week", for subscriptions with runs or custom limits. */
export const UsageStrip: FC<{ usage: Record<Provider, UsageSummary>; settings: BoardSettings }> = ({ usage, settings }) => {
  const shown = PROVIDERS.filter((p) => usage[p].runs > 0 || !isDefault(settings, p));
  if (!shown.length) return null;
  return (
    <ul class="usage-strip" id="usage-strip" aria-label="Spending per subscription">
      {shown.map((p) => {
        const u = usage[p], l = settings.limits[p];
        const part = (spent: number, limit: number | null, when: string) => {
          const ratio = limit ? Math.min(1, spent / limit) : 0;
          return (
            <span class={`usage-part${limit != null && spent >= limit ? ' over' : ''}`}>
              <span class="meter" aria-hidden="true"><span style={`width:${Math.round(ratio * 100)}%`} /></span>
              <strong>{usd(spent, u.estimated)}</strong>{limit == null ? ` ${when}, no limit` : ` of ${usd(limit)} ${when}`}
            </span>
          );
        };
        return (
          <li>
            <span class="usage-name">{PROVIDER_LABEL[p]}</span>
            {part(u.dayUsd, l.dailyUsd, 'today')}
            {part(u.weekUsd, l.weeklyUsd, 'this week')}
          </li>
        );
      })}
    </ul>
  );
};
