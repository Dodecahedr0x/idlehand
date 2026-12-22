import type { FC } from 'hono/jsx';
import { PRIORITY_LABEL, ROLE_LABEL, actionBody, describeAction, type AgentRole, type Me, type NoteAuthor, type OutboxAction, type Ticket } from '@idlehand/shared';
import { Layout } from './Layout.tsx';
import { PriorityIcon, SOURCE_LONG, STATUS_LABEL, StatusIcon, relTime, usd } from './boardUi.tsx';

const AUTHOR_LABEL: Record<NoteAuthor, string> = { ...ROLE_LABEL, human: 'You', runner: 'Runner', source: 'Data source' } as Record<AgentRole | 'human' | 'runner' | 'source', string>;

const TERMINAL = new Set(['done', 'canceled', 'approved']);

function actionText(a: OutboxAction): string {
  const body = actionBody(a);
  if (a.op === 'review' && a.inline?.length) {
    return [body, ...a.inline.map((c) => `\n— ${c.path}:${c.line}\n${c.body}`)].filter(Boolean).join('\n');
  }
  if (a.op === 'create-issue' && a.labels?.length) return `${body}\n\nLabels: ${a.labels.join(', ')}`;
  return body;
}

export const TicketPage: FC<{ me: Me; t: Ticket; flash?: string | null }> = ({ me, t, flash }) => (
  <Layout me={me} title={`#${t.id} ${t.title}`} active="board" wide>
    <nav class="crumbs" aria-label="Breadcrumb"><a href="/board">Board</a><span aria-hidden="true">›</span><span>{t.repo}</span><span aria-hidden="true">›</span><span aria-current="page">#{t.id}</span></nav>
    {flash ? <p class="flash" role="status">{flash}</p> : null}
    <div class="issue">
      <article class="issue-main">
        <h1 class="issue-title">{t.title}</h1>
        {t.description.trim() ? <pre class="issue-desc">{t.description}</pre> : <p class="issue-desc muted">No description.</p>}

        {t.result ? (
          <section class="issue-section">
            <h2>Result</h2>
            <pre class="issue-desc">{t.result.summary}</pre>
            {t.result.url ? <a class="text-link" href={t.result.url} target="_blank" rel="noopener noreferrer">View on GitHub ↗</a> : null}
          </section>
        ) : null}

        <section class="issue-section" aria-labelledby="actions-title">
          <h2 id="actions-title">Held GitHub actions <span class="col-count">{t.actions.length}</span></h2>
          {t.actions.length ? (
            <ol class="actions-list">
              {t.actions.map((a) => {
                const text = actionText(a);
                return (
                  <li>
                    <span class="action-op">{a.op}</span>
                    <span class="action-desc">{describeAction(a)} <span class="muted">in {a.repo}</span></span>
                    {text ? <details><summary>Show what will be posted</summary><pre>{text}</pre></details> : null}
                  </li>
                );
              })}
            </ol>
          ) : <p class="muted small">Nothing is held for GitHub yet. Actions appear here after the implementer and reviewer finish.</p>}
          {t.status === 'approved' ? <p class="small muted">Approved. Your local runner publishes these on its next pass, then moves the ticket to Done.</p> : null}
        </section>

        <section class="issue-section" aria-labelledby="activity-title">
          <h2 id="activity-title">Activity</h2>
          <ol class="timeline">
            {t.notes.map((n) => (
              <li class={`note note-${n.author}`}>
                <span class="note-dot" aria-hidden="true" />
                <div class="note-head"><strong>{AUTHOR_LABEL[n.author] ?? n.author}</strong> <time dateTime={n.at} title={n.at.replace('T', ' ').slice(0, 19) + ' UTC'}>{relTime(n.at)}</time></div>
                <pre class="note-text">{n.text}</pre>
              </li>
            ))}
          </ol>
        </section>
      </article>

      <aside class="issue-side" aria-label="Ticket properties">
        <dl class="props">
          <dt>Status</dt><dd><StatusIcon status={t.status} /> {STATUS_LABEL[t.status]}</dd>
          <dt>Priority</dt><dd><PriorityIcon priority={t.priority} /> {PRIORITY_LABEL[t.priority] ?? 'No priority'}</dd>
          <dt>Repository</dt><dd><a href={`https://github.com/${t.repo}`} target="_blank" rel="noopener noreferrer">{t.repo}</a></dd>
          <dt>Source</dt><dd>{t.sourceUrl ? <a href={t.sourceUrl} target="_blank" rel="noopener noreferrer">{SOURCE_LONG[t.source] ?? t.source} ↗</a> : SOURCE_LONG[t.source] ?? t.source}</dd>
          <dt>Cost</dt><dd class="num">{usd(t.costUsd)}</dd>
          <dt>Attempts</dt><dd class="num">{t.attempts}</dd>
          <dt>Created</dt><dd><time dateTime={t.createdAt}>{relTime(t.createdAt)}</time></dd>
          <dt>Updated</dt><dd><time dateTime={t.updatedAt}>{relTime(t.updatedAt)}</time></dd>
        </dl>

        {t.status === 'human_review' ? (
          <section class="decide" aria-labelledby="decide-title">
            <h2 id="decide-title">Your review</h2>
            <p class="small muted">Approving lets your local runner publish the {t.actions.length} held action{t.actions.length === 1 ? '' : 's'}.</p>
            <form method="post" action={`/board/tickets/${t.id}/decide`}>
              <input type="hidden" name="decision" value="approve" />
              <button class="btn primary wide" type="submit">Approve and publish</button>
            </form>
            <form method="post" action={`/board/tickets/${t.id}/decide`} class="changes">
              <input type="hidden" name="decision" value="changes" />
              <label for="changes-comment">Request changes</label>
              <textarea id="changes-comment" name="comment" required maxlength={8000} rows={4} placeholder="What should the implementer do differently?" />
              <button class="btn wide" type="submit">Send back to Todo</button>
            </form>
          </section>
        ) : null}
        {!TERMINAL.has(t.status) ? (
          <form method="post" action={`/board/tickets/${t.id}/decide`} class="cancel-form">
            <input type="hidden" name="decision" value="cancel" />
            <button class="btn danger wide" type="submit">Cancel ticket</button>
          </form>
        ) : null}
      </aside>
    </div>
  </Layout>
);
