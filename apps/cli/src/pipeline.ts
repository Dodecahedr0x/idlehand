/**
 * The board runner. Each pass:
 *   1. publishes tickets a human approved, and undoes reservations of canceled ones;
 *   2. turns new GitHub work into Backlog tickets (data sources);
 *   3. triage agent: Backlog → Todo or Canceled;
 *   4. prioritizer agent: orders Todo;
 *   5. with free capacity: reviewer agents on Agent review, implementer agents on the top of Todo.
 * Every agent run is recorded with its cost, and no agent starts past the subscription's daily or weekly limit.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkBudget, checkLimits, ticketBrief, usdCap,
  type AgentRole, type Budget, type BudgetUsage, type BoardSettings, type NewTicket, type OutboxAction, type RunReport, type TaskKind, type Ticket,
} from '@idlehand/shared';
import type { Board } from './board.ts';
import type { Config } from './config.ts';
import { currentLogin, repoInfo, type RepoInfo } from './gh.ts';
import { Outbox, executeAll } from './outbox.ts';
import type { AgentProvider, AgentRunRequest, AgentRunResult } from './providers/index.ts';
import { planCandidates, type RepoScan, type SchedulerEvent } from './scheduler.ts';
import { isStopped } from './shell.ts';
import type { State } from './state.ts';
import { addressPrComments, closeFailedPr, reviewPr, squashReadyPr } from './tasks/reviewPr.ts';
import { fixIssue } from './tasks/fixIssue.ts';
import { reviewCodebase } from './tasks/reviewCodebase.ts';
import type { Candidate, TaskContext, TaskResult } from './tasks/common.ts';
import {
  PRIORITIZE_SCHEMA, REVIEW_SCHEMA, TRIAGE_SCHEMA, prioritizePrompt, reviewPrompt, triagePrompt,
  type PrioritizeAnswer, type ReviewAnswer, type TriageAnswer,
} from './tasks/boardAgents.ts';

/** Implementer attempts before a ticket goes to the human anyway (after review) or is canceled (after failures). */
export const MAX_ATTEMPTS = 3;
const TRIAGE_BATCH = 15;
const AGENT_BACKOFF_MS = 5 * 60_000;
/** Below this, an agent cannot do useful work; wait for the limit window to roll instead. */
const MIN_RUN_USD = 0.05;

export interface PipelineOptions {
  repos: string[];
  budget: Budget;
  cfg: Config;
  provider: AgentProvider;
  state: State;
  board: Board;
  only?: TaskKind[];
  dryRun?: boolean;
  /** Stop after one implementer task. */
  once?: boolean;
  /** Implementer and reviewer agents at once. Defaults to the board's capacity setting. */
  jobs?: number;
  /** Keep going when there is nothing to do or a limit is reached. */
  continuous?: boolean;
  /** Between scans of GitHub, and between passes while idle. Default 60s. */
  pollMs?: number;
  report?: (r: RunReport) => Promise<void>;
  /** For tests: GitHub scans. */
  scan?: (repos: string[]) => Promise<{ login: string; scans: RepoScan[] }>;
  /** For tests: running a ticket's task. */
  runTask?: (c: Candidate, ctx: TaskContext) => Promise<TaskResult>;
  /** For tests: publishing held actions. */
  publish?: (a: OutboxAction) => Promise<string | null>;
}

export function ticketFromCandidate(c: Candidate): NewTicket {
  const base = { repo: c.repo, source: c.kind, sourceKey: c.target, payload: c };
  if (c.kind === 'review-pr') {
    const what = c.squash ? 'Merge' : c.close ? 'Close (CI failed)' : c.address ? 'Address review comments on' : 'Review';
    return { ...base, sourceUrl: c.pr.url, title: `${what} PR #${c.pr.number}: ${c.pr.title}`, description: `${what} pull request #${c.pr.number} by @${c.pr.author?.login ?? 'unknown'} (+${c.pr.additions} −${c.pr.deletions}${c.pr.labels.length ? `, labels: ${c.pr.labels.map((l) => l.name).join(', ')}` : ''}).` };
  }
  if (c.kind === 'fix-issue') {
    return { ...base, sourceUrl: c.issue.url, title: `Fix #${c.issue.number}: ${c.issue.title}`, description: `Fix issue #${c.issue.number}${c.issue.labels.length ? ` (labels: ${c.issue.labels.map((l) => l.name).join(', ')})` : ''}.\n\n${(c.issue.body ?? '').trim().slice(0, 4000)}`.trim() };
  }
  return { ...base, sourceUrl: `https://github.com/${c.repo}`, title: `Review the ${c.repo} codebase for bugs`, description: `Hunt for real, reproducible defects in ${c.repo}. Each finding is re-verified on a clean checkout and, once approved, filed as an issue.` };
}

function runTaskDefault(c: Candidate, ctx: TaskContext): Promise<TaskResult> {
  if (c.kind === 'review-pr') return c.close ? closeFailedPr(ctx, c.pr) : c.squash ? squashReadyPr(ctx, c.pr) : c.address ? addressPrComments(ctx, c.pr) : reviewPr(ctx, c.pr);
  if (c.kind === 'fix-issue') return fixIssue(ctx, c.issue);
  return reviewCodebase(ctx);
}

const label = (t: Ticket) => `#${t.id} ${t.title}`;
const pseudo = (t: Ticket, role: AgentRole | 'publish'): Candidate => ({ kind: 'review-codebase', repo: t.repo, target: `${role}:${t.id}`, label: `${role} · ${label(t)}` });

export class Pipeline extends EventEmitter {
  private stopped = false;
  private abort = new AbortController();
  private busy = new Set<number>();
  /** Tickets whose review failed: when to retry, and how many failures so far. */
  private cooldown = new Map<number, { until: number; failures: number }>();
  private reserved = 0;
  private backoff: Partial<Record<AgentRole, number>> = {};
  private orderedTodo = '';
  private infoByRepo = new Map<string, RepoInfo>();
  private login = '';
  private index = 0;
  readonly usage: BudgetUsage = { spentUsd: 0, tasksCompleted: 0, elapsedMs: 0, providerExhausted: false };
  readonly reports: RunReport[] = [];
  private startedAt = Date.now();
  private settings!: BoardSettings;
  private stopReason: string | null = null;

  constructor(private opts: PipelineOptions) { super(); }

  emitEvent(e: SchedulerEvent) { this.emit('event', e); }
  private info(message: string) { this.emitEvent({ type: 'info', message }); }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    this.info('stopping; tickets in progress go back to Todo on the next run');
  }

  private note(reason: string) { this.stopReason ??= reason; }

  /** Dollars an agent may spend now, or a reason it may not start. */
  private async allowance(): Promise<{ ok: true; capUsd: number | null } | { ok: false; reason: string }> {
    const { budget, cfg, provider } = this.opts;
    const sub = cfg.subscription.monthlyUsd ?? undefined;
    this.usage.elapsedMs = Date.now() - this.startedAt;
    const b = checkBudget(budget, this.usage, sub);
    if (!b.ok) return { ok: false, reason: `budget reached: ${b.reason}` };
    if (this.usage.costUnknown) return { ok: false, reason: 'provider cost unavailable; stopped to avoid untracked spending' };
    if (this.usage.providerExhausted) return { ok: false, reason: 'the provider refused to continue' };
    const limits = this.settings.limits[provider.name];
    const spent = await this.opts.board.usage(provider.name);
    const v = checkLimits(limits, spent);
    if (!v.ok) return { ok: false, reason: v.reason };
    const caps: number[] = [];
    if (v.remainingUsd != null) caps.push(v.remainingUsd);
    const budgetCap = usdCap(budget, sub);
    if (budgetCap != null) caps.push(budgetCap - this.usage.spentUsd);
    if (!caps.length) return { ok: true, capUsd: null };
    const cap = Math.min(...caps) - this.reserved;
    if (cap < MIN_RUN_USD) return { ok: false, reason: v.remainingUsd != null && v.remainingUsd - this.reserved < MIN_RUN_USD ? `${provider.name} limit nearly reached; waiting for agents in flight` : 'budget nearly spent by agents in flight' };
    return { ok: true, capUsd: cap };
  }

  /** A provider wrapper that records every agent run on the board and in this run's usage. */
  private tracked(role: AgentRole, ticket: Ticket | null, capUsd: number | null, extraPrompt = ''): { provider: AgentProvider; spent: () => { costUsd: number; costEstimated: boolean; costUnknown: boolean; exhausted: boolean } } {
    const { provider, board } = this.opts;
    const total = { costUsd: 0, costEstimated: false, costUnknown: false, exhausted: false };
    const wrapped: AgentProvider = {
      name: provider.name,
      supportsUsdBudget: provider.supportsUsdBudget,
      check: () => provider.check(),
      run: async (req: AgentRunRequest): Promise<AgentRunResult> => {
        const remaining = capUsd == null ? null : Math.max(0, capUsd - total.costUsd);
        const { fresh: _fresh, resumeSessionId: _resume, onSession: _onSession, ...rest } = req;
        const result = await provider.run({
          ...rest,
          prompt: extraPrompt ? `${req.prompt}\n\n${extraPrompt}` : req.prompt,
          maxBudgetUsd: provider.supportsUsdBudget === false ? null : remaining,
          signal: this.abort.signal,
        });
        total.costUsd += result.costUsd;
        total.costEstimated ||= result.costEstimated;
        total.costUnknown ||= !!result.costUnknown;
        total.exhausted ||= result.exhausted;
        this.usage.spentUsd += result.costUsd;
        this.usage.providerExhausted ||= result.exhausted;
        if (result.costUnknown) this.usage.costUnknown = true;
        await board.recordRun({ ticketId: ticket?.id ?? null, role, provider: provider.name, repo: ticket?.repo ?? null, costUsd: result.costUsd, costEstimated: result.costEstimated, costUnknown: !!result.costUnknown, durationMs: result.durationMs })
          .catch((e) => this.info(`could not record agent cost on the board: ${(e as Error).message}`));
        return result;
      },
    };
    return { provider: wrapped, spent: () => total };
  }

  private scratch(): { path: string; remove: () => void } {
    const path = mkdtempSync(join(tmpdir(), 'idlehand-board-'));
    return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
  }

  async run(): Promise<{ reports: RunReport[]; usage: BudgetUsage; reason: string }> {
    const { board, provider } = this.opts;
    this.startedAt = Date.now();
    const finish = (reason: string) => {
      this.usage.elapsedMs = Date.now() - this.startedAt;
      this.emitEvent({ type: 'done', reason, usage: this.usage, reports: this.reports });
      return { reports: this.reports, usage: this.usage, reason };
    };
    try {
      this.settings = await board.settings();
    } catch (e) {
      return finish(`could not read the board on ${board.where}: ${(e as Error).message}`);
    }
    this.info(`board on ${board.where} · ${provider.name} limits: ${fmtLimit(this.settings.limits[provider.name].dailyUsd)}/day, ${fmtLimit(this.settings.limits[provider.name].weeklyUsd)}/week`);

    if (this.opts.dryRun) {
      const { scans, login } = await this.scanAll();
      if (this.stopped) return finish('stopped by user');
      const known = new Set(await board.keys(this.opts.repos).catch(() => [] as string[]));
      const candidates = planCandidates(scans, { login, cfg: this.opts.cfg, state: this.opts.state, only: this.opts.only, continuous: this.opts.continuous !== false, all: true }).filter((c) => !known.has(`${c.repo}\0${c.target}`));
      this.emitEvent({ type: 'plan', candidates });
      this.info(`${candidates.length} new backlog ticket(s) would be created`);
      return finish('dry run: nothing executed');
    }

    // Tickets left In progress by a run that stopped go back to Todo.
    for (const t of await board.list(['in_progress'])) {
      if (!this.opts.repos.includes(t.repo)) continue;
      await board.update(t.id, { status: 'todo' }, { expect: 'in_progress', note: { author: 'runner', text: 'The run working on this stopped. Back to Todo; the next implementer continues from the notes.' } });
    }

    const inFlight = new Set<Promise<void>>();
    const pollMs = this.opts.pollMs ?? 60_000;
    let lastScan = 0;
    const track = (p: Promise<void>) => {
      const t: Promise<void> = p.catch((e) => { if (!isStopped(e)) this.info(`error: ${(e as Error).message}`); }).finally(() => inFlight.delete(t));
      inFlight.add(t);
    };

    while (!this.stopped && !this.stopReason) {
      try {
        this.settings = await board.settings();
      } catch (e) {
        this.info(`could not refresh settings: ${(e as Error).message}`);
      }
      const capacity = this.opts.once ? 1 : Math.max(1, this.opts.jobs ?? this.settings.capacity);

      await this.publishApproved();
      if (Date.now() - lastScan >= pollMs) {
        await this.intake();
        lastScan = Date.now();
      }
      if (this.stopped) break;

      let allowed = await this.allowance();
      if (allowed.ok) await this.triage(allowed.capUsd);
      allowed = await this.allowance();
      if (allowed.ok) await this.prioritize(allowed.capUsd);

      // Fill free capacity: agent reviews first, since they are cheaper and free up the board.
      let started = 0;
      while (!this.stopped && !this.stopReason && inFlight.size < capacity) {
        const a = await this.allowance();
        if (!a.ok) {
          if (!inFlight.size) {
            if (this.opts.continuous === false) this.note(a.reason);
            else this.info(`${a.reason}; checking again in ${Math.round(pollMs / 1000)}s`);
          }
          break;
        }
        const next = await this.nextWork();
        if (!next) break;
        this.busy.add(next.ticket.id);
        // Split what is left between the free slots, so agents running at once cannot overshoot the limit together.
        const share = a.capUsd == null ? null : a.capUsd / Math.max(1, capacity - inFlight.size);
        if (share != null) this.reserved += share;
        const job = next.kind === 'review' ? this.review(next.ticket, share) : this.implement(next.ticket, share);
        track(job.finally(() => { this.busy.delete(next.ticket.id); if (share != null) this.reserved -= share; }));
        started++;
      }

      if (this.stopReason || this.stopped) break;
      if (!inFlight.size && !started) {
        if (this.opts.once && this.usage.tasksCompleted >= 1) { this.note('--once: stopped after one ticket'); break; }
        const open = (await board.list(['backlog', 'todo', 'review', 'approved'])).filter((t) => this.opts.repos.includes(t.repo) && (!this.opts.only || this.opts.only.includes(t.source)));
        if (this.opts.continuous === false && !open.length) { this.note('all available work done; tickets waiting for you are on the board'); break; }
      }
      await this.wait(inFlight, pollMs);
    }
    await Promise.all(inFlight);
    return finish(this.stopReason ?? 'stopped by user');
  }

  private async wait(inFlight: Set<Promise<void>>, pollMs: number) {
    const deadline = Date.now() + pollMs;
    const n = inFlight.size;
    while (!this.stopped && !this.stopReason && Date.now() < deadline && inFlight.size === n) {
      await Bun.sleep(Math.max(1, Math.min(250, deadline - Date.now())));
    }
  }

  private async scanAll(): Promise<{ login: string; scans: RepoScan[] }> {
    if (this.opts.scan) return this.opts.scan(this.opts.repos);
    const { listOpenIssues, listOpenPrs } = await import('./gh.ts');
    const login = await currentLogin();
    const scans: RepoScan[] = [];
    for (const repo of this.opts.repos) {
      if (this.stopped) break;
      try {
        this.info(`scanning ${repo}…`);
        const [info, prs, issues] = await Promise.all([repoInfo(repo), listOpenPrs(repo), listOpenIssues(repo)]);
        scans.push({ repo, info, prs, issues });
      } catch (e) {
        this.info(`skipping ${repo}: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    return { login, scans };
  }

  /** Data sources: new GitHub work becomes Backlog tickets. */
  private async intake() {
    const { board, cfg, state } = this.opts;
    const { login, scans } = await this.scanAll();
    this.login = login;
    for (const s of scans) this.infoByRepo.set(s.repo, s.info);
    const known = new Set(await board.keys(this.opts.repos));
    const fresh = planCandidates(scans, { login, cfg, state, only: this.opts.only, continuous: this.opts.continuous !== false, all: true }).filter((c) => !known.has(`${c.repo}\0${c.target}`));
    if (!fresh.length) return;
    const created = await board.create(fresh.map(ticketFromCandidate));
    if (created.length) this.info(`${created.length} new backlog ticket(s)`);
  }

  private async triage(capUsd: number | null) {
    if ((this.backoff.triage ?? 0) > Date.now()) return;
    const { board } = this.opts;
    const backlog = (await board.list(['backlog'])).filter((t) => this.opts.repos.includes(t.repo)).slice(0, TRIAGE_BATCH);
    if (!backlog.length) return;
    const answer = await this.ask<TriageAnswer>('triage', null, capUsd, triagePrompt(backlog, this.settings.instructions.triage), TRIAGE_SCHEMA, `triage ${backlog.length} backlog ticket(s)`);
    if (!answer) return;
    const byId = new Map((Array.isArray(answer.tickets) ? answer.tickets : []).map((d) => [d.id, d]));
    for (const t of backlog) {
      const d = byId.get(t.id);
      if (!d) {
        await board.update(t.id, { status: 'todo' }, { expect: 'backlog', note: { author: 'triage', text: 'Accepted as written; triage returned no decision for it.' } });
        continue;
      }
      if (d.decision === 'cancel') {
        await board.update(t.id, { status: 'canceled' }, { expect: 'backlog', note: { author: 'triage', text: `Canceled: ${d.reason}` } });
        continue;
      }
      await board.update(t.id, {
        status: 'todo',
        title: d.title?.trim() || t.title,
        description: d.description?.trim() || t.description,
        priority: clampPriority(d.priority),
      }, { expect: 'backlog', note: { author: 'triage', text: `Accepted: ${d.reason}` } });
    }
  }

  private async prioritize(capUsd: number | null) {
    if ((this.backoff.prioritizer ?? 0) > Date.now()) return;
    const { board } = this.opts;
    const todo = (await board.list(['todo'])).filter((t) => this.opts.repos.includes(t.repo));
    const signature = todo.map((t) => t.id).sort((a, b) => a - b).join(',');
    if (todo.length < 2 || signature === this.orderedTodo) return;
    const answer = await this.ask<PrioritizeAnswer>('prioritizer', null, capUsd, prioritizePrompt(todo, this.settings.instructions.prioritizer), PRIORITIZE_SCHEMA, `order ${todo.length} Todo ticket(s)`);
    if (!answer) return;
    this.orderedTodo = signature;
    const order = Array.isArray(answer.order) ? answer.order.filter((o) => todo.some((t) => t.id === o.id)) : [];
    const ranked = new Set(order.map((o) => o.id));
    const rest = todo.filter((t) => !ranked.has(t.id));
    let rank = 1;
    for (const o of order) await board.update(o.id, { rank: rank++, priority: clampPriority(o.priority) }, { expect: 'todo' });
    for (const t of rest) await board.update(t.id, { rank: rank++ }, { expect: 'todo' });
  }

  /** One agent call outside a ticket's own work (triage, prioritizer). Returns null on failure. */
  private async ask<T>(role: AgentRole, ticket: Ticket | null, capUsd: number | null, prompt: string, schema: object, what: string): Promise<T | null> {
    const index = this.index++;
    const c: Candidate = { kind: 'review-codebase', repo: ticket?.repo ?? 'board', target: `${role}:${index}`, label: `${role} · ${what}` };
    this.emitEvent({ type: 'task-start', candidate: c, index });
    const dir = this.scratch();
    const { provider, spent } = this.tracked(role, ticket, capUsd);
    const started = Date.now();
    try {
      const result = await provider.run({ cwd: dir.path, prompt, schema, maxBudgetUsd: capUsd, timeoutMs: 10 * 60_000, onLog: (line) => this.emitEvent({ type: 'log', candidate: c, index, line }) });
      const ok = !result.error && result.output;
      if (!ok) this.backoff[role] = Date.now() + AGENT_BACKOFF_MS;
      this.done(c, index, { outcome: ok ? 'reviewed' : 'failed', summary: ok ? `${role} done` : `${role} failed: ${result.error ?? 'no output'}`, started, spent: spent() });
      return ok ? (result.output as T) : null;
    } catch (e) {
      this.backoff[role] = Date.now() + AGENT_BACKOFF_MS;
      this.done(c, index, { outcome: 'failed', summary: (e as Error).message, started, spent: spent() });
      if (isStopped(e)) return null;
      return null;
    } finally {
      dir.remove();
    }
  }

  private done(c: Candidate, index: number, r: { outcome: TaskResult['outcome']; summary: string; url?: string | null; started: number; spent: { costUsd: number; costEstimated: boolean; costUnknown: boolean; exhausted: boolean } }) {
    const result: TaskResult = { kind: c.kind, outcome: r.outcome, url: r.url ?? null, summary: r.summary, costUsd: r.spent.costUsd, costEstimated: r.spent.costEstimated, costUnknown: r.spent.costUnknown, durationMs: Date.now() - r.started, exhausted: r.spent.exhausted };
    this.usage.elapsedMs = Date.now() - this.startedAt;
    this.emitEvent({ type: 'task-done', candidate: c, index, result, usage: this.usage });
  }

  /** Reviews before implementation; within Todo, the prioritizer's order. */
  private async nextWork(): Promise<{ kind: 'review' | 'implement'; ticket: Ticket } | null> {
    const mine = (t: Ticket) => this.opts.repos.includes(t.repo) && !this.busy.has(t.id) && (!this.opts.only || this.opts.only.includes(t.source)) && (this.cooldown.get(t.id)?.until ?? 0) <= Date.now();
    const review = (await this.opts.board.list(['review'])).find(mine);
    if (review) return { kind: 'review', ticket: review };
    if (this.opts.once && this.usage.tasksCompleted >= 1) return null;
    const todo = (await this.opts.board.list(['todo'])).find(mine);
    return todo ? { kind: 'implement', ticket: todo } : null;
  }

  private async implement(ticket: Ticket, capUsd: number | null) {
    const { board, cfg, state } = this.opts;
    const attempt = ticket.attempts + 1;
    const claimed = await board.update(ticket.id, { status: 'in_progress', attempts: attempt }, { expect: 'todo', note: { author: 'implementer', text: `Started attempt ${attempt} with ${this.opts.provider.name}.` } });
    if (!claimed) return;
    const c = { ...(ticket.payload as Candidate), label: label(ticket) } as Candidate;
    const index = this.index++;
    this.emitEvent({ type: 'task-start', candidate: c, index });
    const log = (line: string) => this.emitEvent({ type: 'log', candidate: c, index, line });
    const brief = [
      '## Ticket context',
      'This work comes from a ticket on a board. Earlier attempts and review notes are below; continue from them rather than starting over.',
      ticketBrief(claimed),
      this.settings.instructions.implementer.trim() ? `\n## Standing instructions from the person who runs you\n${this.settings.instructions.implementer.trim()}` : '',
    ].join('\n');
    const { provider, spent } = this.tracked('implementer', ticket, capUsd, brief);
    const outbox = new Outbox(true, this.opts.publish);
    let checkpoint = ticket.checkpoint;
    const started = Date.now();
    const taskId = state.startTask({ repo: c.repo, kind: c.kind, target: c.target, provider: provider.name });
    let result: TaskResult;
    try {
      const info = this.infoByRepo.get(c.repo) ?? await repoInfo(c.repo);
      this.infoByRepo.set(c.repo, info);
      const login = this.login || await currentLogin();
      const ctx: TaskContext = {
        repo: c.repo, info, login, cfg, provider, state, log, maxBudgetUsd: capUsd,
        resume: checkpoint ? { worktree: checkpoint.worktree, branch: checkpoint.branch } : undefined,
        saveWorkspace: (w) => { checkpoint = w; },
        outbox,
        keepWorkspace: true,
      };
      result = await (this.opts.runTask ?? runTaskDefault)(c, ctx);
    } catch (e) {
      const s = spent();
      result = { kind: c.kind, outcome: 'failed', url: null, summary: (e as Error).message, costUsd: s.costUsd, costEstimated: s.costEstimated, costUnknown: s.costUnknown, durationMs: Date.now() - started, exhausted: s.exhausted };
      if (isStopped(e)) {
        state.finishTask(taskId, { ...result, summary: 'stopped' });
        await board.update(ticket.id, { status: 'todo', checkpoint: liveCheckpoint(checkpoint) }, { expect: 'in_progress', note: { author: 'runner', text: 'Stopped before finishing. Back to Todo.' } });
        return;
      }
      log(`error: ${(e as Error).message}`);
    }
    const s = spent();
    result.costUsd = s.costUsd;
    result.costEstimated = s.costEstimated;
    result.costUnknown = s.costUnknown;
    state.finishTask(taskId, result);
    this.usage.tasksCompleted += 1;
    this.done(c, index, { outcome: result.outcome, summary: result.summary, url: result.url, started, spent: s });
    await this.reportResult(c, result, started);

    const cp = liveCheckpoint(checkpoint);
    const cleanup = dedupe([...ticket.cleanup, ...outbox.cleanup]);
    if (outbox.held.length) {
      await board.update(ticket.id, { status: 'review', actions: outbox.held, cleanup, result: { summary: result.summary, url: result.url }, checkpoint: cp }, { expect: 'in_progress', note: { author: 'implementer', text: `${result.summary}\n\nHeld for approval: ${outbox.held.length} GitHub action(s).` } });
      return;
    }
    if (result.outcome === 'failed' || result.outcome === 'unverified') {
      const giveUp = attempt >= MAX_ATTEMPTS;
      await board.update(ticket.id, { status: giveUp ? 'canceled' : 'todo', cleanup: giveUp ? cleanup : ticket.cleanup, checkpoint: giveUp ? null : cp }, {
        expect: 'in_progress',
        note: { author: 'implementer', text: `${result.outcome === 'failed' ? 'Failed' : 'Could not verify the result'}: ${result.summary}${giveUp ? `\n\nGave up after ${attempt} attempts.` : ''}` },
      });
      if (giveUp) removeCheckpoint(cp);
      return;
    }
    await board.update(ticket.id, { status: 'done', result: { summary: result.summary, url: result.url }, checkpoint: null }, { expect: 'in_progress', note: { author: 'implementer', text: `${result.summary}\n\nNothing to publish.` } });
    removeCheckpoint(cp);
  }

  private async review(ticket: Ticket, capUsd: number | null) {
    const { board } = this.opts;
    const cp = ticket.checkpoint && existsSync(ticket.checkpoint.worktree) ? ticket.checkpoint : null;
    const scratch = cp ? null : this.scratch();
    const c = pseudo(ticket, 'reviewer');
    const index = this.index++;
    this.emitEvent({ type: 'task-start', candidate: c, index });
    const { provider, spent } = this.tracked('reviewer', ticket, capUsd);
    const started = Date.now();
    try {
      const prompt = reviewPrompt(ticket, { instructions: this.settings.instructions.reviewer, defaultBranch: this.infoByRepo.get(ticket.repo)?.default_branch ?? null, inCheckout: !!cp });
      const result = await provider.run({ cwd: cp?.worktree ?? scratch!.path, prompt, schema: REVIEW_SCHEMA, maxBudgetUsd: capUsd, timeoutMs: this.opts.cfg.policy.taskTimeoutMin * 60_000, onLog: (line) => this.emitEvent({ type: 'log', candidate: c, index, line }) });
      const answer = result.output as ReviewAnswer | null;
      if (result.error || !answer) {
        this.done(c, index, { outcome: 'failed', summary: `review failed: ${result.error ?? 'no output'}`, started, spent: spent() });
        const failures = (this.cooldown.get(ticket.id)?.failures ?? 0) + 1;
        this.cooldown.set(ticket.id, { until: Date.now() + AGENT_BACKOFF_MS, failures });
        const giveUp = failures >= MAX_ATTEMPTS;
        await board.update(ticket.id, giveUp ? { status: 'human_review' } : {}, { expect: 'review', note: { author: 'reviewer', text: `Review did not finish: ${result.error ?? 'no output'}. ${giveUp ? 'Passing it to you without an agent review.' : 'It will be retried in a few minutes.'}` } });
        return;
      }
      this.done(c, index, { outcome: 'reviewed', summary: `${answer.decision}: ${answer.summary}`, started, spent: spent() });
      const changes = (answer.changes ?? []).filter((x) => x.trim()).map((x) => `- ${x.trim()}`).join('\n');
      if (answer.decision === 'approve' || (answer.decision === 'request_changes' && ticket.attempts >= MAX_ATTEMPTS)) {
        const escalated = answer.decision !== 'approve';
        await board.update(ticket.id, { status: 'human_review' }, { expect: 'review', note: { author: 'reviewer', text: escalated ? `Still not right after ${ticket.attempts} attempts, so it is yours to decide. ${answer.summary}\n${changes}` : `Approved: ${answer.summary}` } });
      } else if (answer.decision === 'request_changes') {
        await board.update(ticket.id, { status: 'todo', actions: [], result: null }, { expect: 'review', note: { author: 'reviewer', text: `Changes requested: ${answer.summary}\n${changes}` } });
      } else {
        const updated = await board.update(ticket.id, { status: 'canceled', actions: [] }, { expect: 'review', note: { author: 'reviewer', text: `Rejected: ${answer.summary}` } });
        if (updated) await this.runCleanup(updated);
      }
    } finally {
      scratch?.remove();
    }
  }

  /** Publish tickets a human approved; undo reservations of canceled ones. */
  private async publishApproved() {
    const { board } = this.opts;
    const tickets = (await board.list(['approved', 'canceled'])).filter((t) => this.opts.repos.includes(t.repo) && !this.busy.has(t.id));
    for (const t of tickets) {
      if (this.stopped) return;
      if (t.status === 'canceled') { if (t.cleanup.length) await this.runCleanup(t); continue; }
      const c = pseudo(t, 'publish');
      const index = this.index++;
      this.emitEvent({ type: 'task-start', candidate: c, index });
      const log = (line: string) => this.emitEvent({ type: 'log', candidate: c, index, line });
      const started = Date.now();
      const r = await executeAll(t.actions, log, this.opts.publish);
      const none = { costUsd: 0, costEstimated: false, costUnknown: false, exhausted: false };
      if (r.error) {
        this.done(c, index, { outcome: 'failed', summary: r.error, started, spent: none });
        await board.update(t.id, { status: 'human_review', actions: t.actions.slice(r.done) }, { expect: 'approved', note: { author: 'runner', text: `Publishing stopped at step ${r.done + 1} of ${t.actions.length}: ${r.error}${r.urls.length ? `\nAlready published: ${r.urls.join(' ')}` : ''}\nApprove again to retry the remaining step(s).` } });
        continue;
      }
      const url = r.urls.at(-1) ?? t.result?.url ?? null;
      this.done(c, index, { outcome: 'reviewed', summary: `published ${t.actions.length} action(s)`, url, started, spent: none });
      await board.update(t.id, { status: 'done', actions: [], cleanup: [], checkpoint: null, result: { summary: t.result?.summary ?? 'Published.', url } }, { expect: 'approved', note: { author: 'runner', text: `Published ${t.actions.length} action(s).${r.urls.length ? `\n${[...new Set(r.urls)].join('\n')}` : ''}` } });
      removeCheckpoint(t.checkpoint);
    }
  }

  private async runCleanup(t: Ticket) {
    const r = await executeAll(t.cleanup, (line) => this.info(line), this.opts.publish);
    await this.opts.board.update(t.id, { cleanup: t.cleanup.slice(r.done), checkpoint: null }, { expect: 'canceled', note: { author: 'runner', text: r.error ? `Could not undo the reservation: ${r.error}` : 'Closed the draft reservation.' } });
    removeCheckpoint(t.checkpoint);
  }

  private async reportResult(c: Candidate, result: TaskResult, started: number) {
    const [owner, name] = c.repo.split('/') as [string, string];
    const report: RunReport = {
      repo: { owner, name, fullName: c.repo }, kind: c.kind, provider: this.opts.provider.name, outcome: result.outcome, url: result.url,
      summary: result.summary, costUsd: result.costUsd, costEstimated: result.costEstimated, costUnknown: result.costUnknown, durationMs: result.durationMs, startedAt: new Date(started).toISOString(),
    };
    this.reports.push(report);
    if (this.opts.report) await this.opts.report(report).catch((e) => this.info(`could not report to server: ${(e as Error).message}`));
  }
}

function clampPriority(p: unknown): number {
  return typeof p === 'number' && Number.isFinite(p) ? Math.min(4, Math.max(0, Math.round(p))) : 0;
}

function fmtLimit(v: number | null): string {
  return v == null ? 'no limit' : `$${v}`;
}

function liveCheckpoint(cp: { worktree: string; branch?: string } | null | undefined) {
  return cp && cp.worktree && existsSync(cp.worktree) ? { worktree: cp.worktree, ...(cp.branch ? { branch: cp.branch } : {}) } : null;
}

function removeCheckpoint(cp: { worktree: string } | null | undefined) {
  if (cp?.worktree && existsSync(cp.worktree)) rmSync(cp.worktree, { recursive: true, force: true });
}

function dedupe(actions: OutboxAction[]): OutboxAction[] {
  const seen = new Set<string>();
  return actions.filter((a) => { const k = JSON.stringify(a); if (seen.has(k)) return false; seen.add(k); return true; });
}
