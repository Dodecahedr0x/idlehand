import type { FC } from 'hono/jsx';
import { AGENT_ROLES, PROVIDERS, ROLE_HELP, ROLE_LABEL, formatCost, type BoardSettings, type Me, type Provider, type StoredAgentRun, type UsageSummary } from '@idlehand/shared';
import { Layout } from './Layout.tsx';
import { PROVIDER_LABEL, relTime, usd } from './boardUi.tsx';

const limitValue = (v: number | null) => (v == null ? '' : String(v));

export const Settings: FC<{
  me: Me;
  settings: BoardSettings;
  usage: Record<Provider, UsageSummary>;
  runs: StoredAgentRun[];
  saved: boolean;
}> = ({ me, settings, usage, runs, saved }) => (
  <Layout me={me} title="Settings" active="settings">
    <div class="page-heading compact">
      <h1>Settings</h1>
      <p class="lead">How your agents work, and how much they may spend. Your local runner reads these before every pass.</p>
    </div>
    {saved ? <p class="flash" role="status">Settings saved. Your runner picks them up on its next pass.</p> : null}
    <form method="post" action="/settings" class="settings">
      <section class="set-section" aria-labelledby="instr-title">
        <div class="set-intro">
          <h2 id="instr-title">Standing instructions</h2>
          <p class="small muted">Added to every prompt for that agent. Keep them short and specific: house style, areas to avoid, what counts as done.</p>
        </div>
        <div class="set-fields">
          {AGENT_ROLES.map((role) => (
            <div class="field">
              <label for={`instr-${role}`}>{ROLE_LABEL[role]}</label>
              <p class="hint" id={`instr-${role}-hint`}>{ROLE_HELP[role]}</p>
              <textarea id={`instr-${role}`} name={`instructions.${role}`} rows={3} maxlength={4000} aria-describedby={`instr-${role}-hint`}>{settings.instructions[role]}</textarea>
            </div>
          ))}
        </div>
      </section>

      <section class="set-section" aria-labelledby="limits-title">
        <div class="set-intro">
          <h2 id="limits-title">Spending limits</h2>
          <p class="small muted">Per subscription, over a rolling day and a rolling week. Leave a box empty for no limit.</p>
          <p class="small muted">Codex and Cursor report tokens, not dollars, so their limits are checked between runs from estimates. Claude also gets the remaining amount as a hard stop on each run.</p>
        </div>
        <div class="set-fields">
          <table class="limits">
            <thead><tr><th scope="col">Subscription</th><th scope="col">Per day</th><th scope="col">Per week</th></tr></thead>
            <tbody>
              {PROVIDERS.map((p) => (
                <tr>
                  <th scope="row">{PROVIDER_LABEL[p]}</th>
                  <td><span class="money-input"><span aria-hidden="true">$</span><input type="number" inputmode="decimal" min="0" step="0.01" name={`limits.${p}.daily`} value={limitValue(settings.limits[p].dailyUsd)} placeholder="No limit" aria-label={`${PROVIDER_LABEL[p]} daily limit in dollars`} /></span></td>
                  <td><span class="money-input"><span aria-hidden="true">$</span><input type="number" inputmode="decimal" min="0" step="0.01" name={`limits.${p}.weekly`} value={limitValue(settings.limits[p].weeklyUsd)} placeholder="No limit" aria-label={`${PROVIDER_LABEL[p]} weekly limit in dollars`} /></span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section class="set-section" aria-labelledby="cap-title">
        <div class="set-intro">
          <h2 id="cap-title">Capacity</h2>
          <p class="small muted">How many implementer and reviewer agents may run at once.</p>
        </div>
        <div class="set-fields">
          <div class="field inline">
            <label for="capacity">Agents at once</label>
            <input id="capacity" name="capacity" type="number" min="1" max="8" step="1" value={String(settings.capacity)} required />
          </div>
        </div>
      </section>

      <div class="set-save"><button class="btn primary" type="submit">Save settings</button></div>
    </form>

    <section class="section" aria-labelledby="usage-title">
      <div class="section-heading"><h2 id="usage-title">Usage</h2><span class="muted">≈ marks estimates</span></div>
      <div class="table-wrap">
        <table class="data">
          <thead><tr><th scope="col">Subscription</th><th scope="col" class="num">Last 24 hours</th><th scope="col" class="num">Last 7 days</th><th scope="col" class="num">Last 30 days</th><th scope="col" class="num">Runs</th></tr></thead>
          <tbody>
            {PROVIDERS.map((p) => {
              const u = usage[p];
              return <tr><th scope="row">{PROVIDER_LABEL[p]}</th><td class="num">{usd(u.dayUsd, u.estimated)}</td><td class="num">{usd(u.weekUsd, u.estimated)}</td><td class="num">{usd(u.monthUsd, u.estimated)}</td><td class="num">{u.runs}</td></tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section" aria-labelledby="runs-title">
      <div class="section-heading"><h2 id="runs-title">Recent agent runs</h2><span class="muted">Last 30</span></div>
      {runs.length ? (
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th scope="col">When</th><th scope="col">Agent</th><th scope="col">Subscription</th><th scope="col">Repository</th><th scope="col">Ticket</th><th scope="col" class="num">Cost</th></tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr>
                  <td><time dateTime={r.at} title={r.at}>{relTime(r.at)}</time></td>
                  <td>{ROLE_LABEL[r.role] ?? r.role}</td>
                  <td>{PROVIDER_LABEL[r.provider] ?? r.provider}</td>
                  <td>{r.repo ?? '—'}</td>
                  <td>{r.ticketId != null ? <a href={`/board/tickets/${r.ticketId}`}>#{r.ticketId}</a> : '—'}</td>
                  <td class="num">{formatCost(r.costUsd, r.costEstimated, r.costUnknown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <div class="empty">No agent runs yet. They appear here as your local runner works the board.</div>}
    </section>
  </Layout>
);
