import type { FC } from 'hono/jsx';
import type { TaskOutcome } from '@idlehand/shared';

/** First-run checklist: include a repo, install and connect the CLI, run it. */
export const Setup: FC<{ baseUrl: string; selectedCount: number; cliConnected: boolean; contributionOutcome: TaskOutcome | null; open?: boolean }> = ({ baseUrl, selectedCount, cliConnected, contributionOutcome, open }) => {
  const contributed = contributionOutcome !== null && !['failed', 'unverified', 'nothing-found'].includes(contributionOutcome);
  return (
    <details class="setup panel" id="setup-title" open={open}>
      <summary>
        <span class="setup-label"><span class="eyebrow">Start here</span><h2>Your first contribution.</h2></span>
      </summary>
      <div class="setup-body">
        <div>
          <ol class="checklist">
            <li><span class="check" id="choose-step">{selectedCount ? '✓' : '1'}</span><span><a href="/repos#included">Choose a repository</a><br />Include your own project or find a public one on the Repos page.</span></li>
            <li><span class="check">{cliConnected ? '✓' : '2'}</span><span><a href="/install">Install the CLI</a><br />Build Idlehand for your machine with our installation guide.</span></li>
            <li><span class="check">{cliConnected ? '✓' : '3'}</span><span><strong>{cliConnected ? 'CLI connected' : 'CLI not connected yet'}</strong><br />{cliConnected ? 'A CLI has authenticated with this account. This does not mean it is running now.' : 'Run the login command, then run idlehand doctor. Login uses the GitHub CLI already signed in on that machine.'}</span></li>
            <li><span class="check">{contributed ? '✓' : '4'}</span><span><strong>{contributed ? 'First contribution completed' : contributionOutcome === 'nothing-found' ? 'First check completed' : 'Preview, then contribute'}</strong><br />{contributed ? 'Your local runner has reported a verified contribution.' : contributionOutcome === 'failed' ? 'Your last task failed. Check its terminal output, run idlehand doctor, and try again.' : contributionOutcome === 'unverified' ? 'Your last result could not be verified. No contribution was published; try another task.' : contributionOutcome === 'nothing-found' ? 'Your runner found nothing actionable. Include another repository or try again later.' : 'Check the plan before starting with a small budget.'}</span></li>
          </ol>
          <a class="text-link" href="/board#setup-title">Refresh setup status →</a>
        </div>
        <div>
          <p class="fine-print">After <a href="/install">installing Idlehand</a>, connect and check your setup:</p>
          <div class="command"><code>{`idlehand login --server ${baseUrl}`}</code><button class="btn small" type="button" data-copy={`idlehand login --server ${baseUrl}`} aria-label="Copy CLI login command">Copy</button></div>
          <div class="command"><code>idlehand doctor</code><button class="btn small" type="button" data-copy="idlehand doctor" aria-label="Copy setup check command">Copy</button></div>
          <div class="command"><code>idlehand run --dry-run</code><button class="btn small" type="button" data-copy="idlehand run --dry-run" aria-label="Copy preview command">Copy</button></div>
          <p class="fine-print">First contribution with Claude Code:</p>
          <div class="command"><code>idlehand run --provider claude --budget '$2' --once</code><button class="btn small" type="button" data-copy="idlehand run --provider claude --budget '$2' --once" aria-label="Copy Claude contribution command">Copy</button></div>
          <p class="fine-print">Or one task with Codex or the Cursor CLI:</p>
          <div class="command"><code>idlehand run --provider codex --budget '1 task' --once</code><button class="btn small" type="button" data-copy="idlehand run --provider codex --budget '1 task' --once" aria-label="Copy Codex contribution command">Copy</button></div>
          <div class="command"><code>idlehand run --provider cursor --budget '1 task' --once</code><button class="btn small" type="button" data-copy="idlehand run --provider cursor --budget '1 task' --once" aria-label="Copy Cursor contribution command">Copy</button></div>
          <p class="fine-print">Claude dollar budgets use an estimated spending threshold; in-flight calls can exceed it, so leave headroom. Codex and Cursor spending is estimated and has no dollar cap; one task can vary in cost. Setup status updates when you refresh, using reports from your account.</p>
        </div>
      </div>
    </details>
  );
};
