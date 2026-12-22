/**
 * Final GitHub writes go through an outbox. On the board they are held on the ticket until a human approves;
 * in direct mode (`idlehand run --direct`) they run immediately, as before.
 * Reservations (a draft claim, pushing a branch) are not held: they are what lets an agent work at all.
 */
import type { OutboxAction } from '@idlehand/shared';

export class Outbox {
  readonly held: OutboxAction[] = [];
  readonly cleanup: OutboxAction[] = [];
  constructor(readonly deferred: boolean, private exec: (a: OutboxAction) => Promise<string | null> = executeAction) {}

  /** Run the action now, or hold it. Returns the URL it produced, or null when held. */
  async do(action: OutboxAction): Promise<string | null> {
    if (this.deferred) { this.held.push(action); return null; }
    return this.exec(action);
  }

  /** Something to undo if the held work is canceled, such as closing a draft claim. */
  onCancel(action: OutboxAction) {
    if (this.deferred) this.cleanup.push(action);
  }
}

export async function executeAction(a: OutboxAction, log: (line: string) => void = () => {}): Promise<string | null> {
  // Loaded on use, so tests that stub only some GitHub calls still load this module.
  const { closeIssue, closePr, commentOnIssue, createIssue, editPr, ensureLabel, markPrReady, mergePr, postPrReview, prDetail } = await import('./gh.ts');
  switch (a.op) {
    case 'comment':
      return commentOnIssue(a.repo, a.number, a.body);
    case 'close-issue':
      try {
        await closeIssue(a.repo, a.number, a.body);
        return `https://github.com/${a.repo}/issues/${a.number}`;
      } catch (e) {
        log(`could not close #${a.number}, commenting instead: ${(e as Error).message.split('\n')[0]}`);
        return commentOnIssue(a.repo, a.number, a.body);
      }
    case 'edit-pr':
      await editPr(a.repo, a.number, { title: a.title, body: a.body });
      return `https://github.com/${a.repo}/pull/${a.number}`;
    case 'pr-ready':
      await markPrReady(a.repo, a.number);
      return `https://github.com/${a.repo}/pull/${a.number}`;
    case 'review':
      return postPrReview(a.repo, a.number, a.event, a.body, a.inline);
    case 'merge': {
      if (a.expectHead) {
        const fresh = await prDetail(a.repo, a.number);
        if (fresh.headRefOid !== a.expectHead) throw new Error(`pull request #${a.number} changed since it was reviewed (${a.expectHead.slice(0, 7)} → ${fresh.headRefOid.slice(0, 7)}); not merging`);
      }
      await mergePr(a.repo, a.number, a.method);
      return `https://github.com/${a.repo}/pull/${a.number}`;
    }
    case 'close-pr':
      await closePr(a.repo, a.number, a.body, { deleteBranch: a.deleteBranch });
      return `https://github.com/${a.repo}/pull/${a.number}`;
    case 'create-issue': {
      const labels: string[] = [];
      for (const l of a.labels) if (await ensureLabel(a.repo, l, '6f42c1', 'Filed by an Idlehand node after re-verifying the reproduction')) labels.push(l);
      return createIssue(a.repo, a.title, a.body, labels);
    }
  }
}

/** Run held actions in order. Stops at the first failure and reports how far it got. */
export async function executeAll(actions: OutboxAction[], log: (line: string) => void, exec: (a: OutboxAction) => Promise<string | null> = (a) => executeAction(a, log)): Promise<{ done: number; urls: string[]; error: string | null }> {
  const urls: string[] = [];
  for (let i = 0; i < actions.length; i++) {
    try {
      const url = await exec(actions[i]!);
      if (url) urls.push(url);
    } catch (e) {
      return { done: i, urls, error: (e as Error).message.split('\n')[0]! };
    }
  }
  return { done: actions.length, urls, error: null };
}
