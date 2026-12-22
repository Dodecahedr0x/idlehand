import type { FC } from 'hono/jsx';
import { BOARD_COLUMNS, type BoardSettings, type Me, type Provider, type TaskOutcome, type Ticket, type UsageSummary } from '@idlehand/shared';
import { Layout } from './Layout.tsx';
import { Setup } from './Setup.tsx';
import { PriorityIcon, SOURCE_LABEL, StatusIcon, UsageStrip, usd } from './boardUi.tsx';

const DONE_SHOWN = 40;

const TicketCard: FC<{ t: Ticket }> = ({ t }) => (
  <li>
    <a class={`tc tc-${t.status}`} href={`/board/tickets/${t.id}`}>
      <span class="tc-top">
        <span class="tc-ref"><span class="tc-repo">{t.repo}</span> <span class="tc-id">#{t.id}</span></span>
        <PriorityIcon priority={t.priority} />
      </span>
      <span class="tc-title">{t.title}</span>
      <span class="tc-meta">
        <span class={`chip chip-${t.source}`}>{SOURCE_LABEL[t.source] ?? t.source}</span>
        {t.status === 'approved' ? <span class="chip chip-publishing">Publishing…</span> : null}
        {t.status === 'canceled' ? <span class="chip">Canceled</span> : null}
        {t.attempts > 1 ? <span class="tc-attempts" title={`${t.attempts} attempts`}>↻ {t.attempts}</span> : null}
        {t.costUsd > 0 ? <span class="tc-cost" title="Spent on this ticket so far">{usd(t.costUsd)}</span> : null}
      </span>
    </a>
  </li>
);

export const BoardView: FC<{ tickets: Ticket[] }> = ({ tickets }) => (
  <div class="board" id="board" aria-label="Ticket board">
    {BOARD_COLUMNS.map((col) => {
      let items = tickets.filter((t) => col.statuses.includes(t.status));
      let hidden = 0;
      if (col.key === 'done') {
        // Publishing first, then most recently finished.
        items = items.sort((a, b) => Number(b.status === 'approved') - Number(a.status === 'approved') || b.updatedAt.localeCompare(a.updatedAt));
        hidden = Math.max(0, items.length - DONE_SHOWN);
        items = items.slice(0, DONE_SHOWN);
      }
      const count = items.length + hidden;
      return (
        <section class={`col col-${col.key}`} aria-labelledby={`col-${col.key}`}>
          <h2 class="col-head" id={`col-${col.key}`}>
            <StatusIcon status={col.key === 'done' ? 'done' : col.statuses[0]!} />
            <span class="col-title">{col.title}</span>
            <span class="col-count" aria-label={`${count} tickets`}>{count}</span>
          </h2>
          {items.length ? <ol class="col-list">{items.map((t) => <TicketCard t={t} />)}</ol> : <p class="col-empty">{col.key === 'human_review' ? 'Nothing waiting for you.' : 'No tickets'}</p>}
          {hidden ? <p class="col-more">{hidden} older not shown</p> : null}
        </section>
      );
    })}
  </div>
);

export const Board: FC<{
  me: Me;
  tickets: Ticket[];
  usage: Record<Provider, UsageSummary>;
  settings: BoardSettings;
  baseUrl: string;
  selectedCount: number;
  cliConnected: boolean;
  contributionOutcome: TaskOutcome | null;
}> = ({ me, tickets, usage, settings, baseUrl, selectedCount, cliConnected, contributionOutcome }) => {
  const waiting = tickets.filter((t) => t.status === 'human_review').length;
  return (
    <Layout me={me} title="Board" active="board" wide>
      <div class="board-bar">
        <h1 class="board-title">Board{waiting ? <span class="waiting">{waiting} waiting for your review</span> : null}</h1>
        <div data-refresh="usage"><UsageStrip usage={usage} settings={settings} /></div>
      </div>
      {tickets.length ? <div data-refresh="board"><BoardView tickets={tickets} /></div> : (
        <div data-refresh="board">
          <div class="board-empty">
            <div class="board-ghost" aria-hidden="true">
              {BOARD_COLUMNS.map((col) => <span><StatusIcon status={col.key === 'done' ? 'done' : col.statuses[0]!} />{col.title}</span>)}
            </div>
            <h2>No tickets yet.</h2>
            <p>Tickets appear here when your local runner finds work: open pull requests, open issues, and codebase reviews in the repositories you include. Agents triage, prioritize, implement and review them, then hand each one to you before anything reaches GitHub.</p>
            <ol class="board-steps">
              <li><a href="/repos">{selectedCount ? `${selectedCount} repo${selectedCount === 1 ? '' : 's'} included` : 'Include a repository'}</a></li>
              <li>Run <code>idlehand run</code> on your machine</li>
              <li>Approve the results in <strong>Your review</strong></li>
            </ol>
          </div>
        </div>
      )}
      <div class="board-setup">
        <Setup baseUrl={baseUrl} selectedCount={selectedCount} cliConnected={cliConnected} contributionOutcome={contributionOutcome} open={!tickets.length && !cliConnected ? true : undefined} />
      </div>
    </Layout>
  );
};
