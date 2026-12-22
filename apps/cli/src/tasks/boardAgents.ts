/** Prompts and answer schemas for the board's own agents: triage, prioritizer and reviewer. */
import { actionBody, describeAction, ticketBrief, type Ticket } from '@idlehand/shared';

function standing(text: string): string {
  return text.trim() ? `\n## Standing instructions from the person who runs you\n${text.trim()}\n` : '';
}

const ANSWER = 'Do not modify files, run git push, or run any gh command. Your FINAL message must be only the JSON object matching the required schema.';

function ticketBlock(t: Ticket): string {
  return [`### Ticket ${t.id} · ${t.repo} · ${t.source}${t.sourceUrl ? ` · ${t.sourceUrl}` : ''}`, `Title: ${t.title}`, t.description.trim().slice(0, 3000) || '(no description)'].join('\n');
}

export const TRIAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tickets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer' },
          decision: { type: 'string', enum: ['accept', 'cancel'] },
          title: { type: 'string', maxLength: 120, description: 'A clear, specific title. Keep the original if it is already good.' },
          description: { type: 'string', description: 'What needs doing and how to tell it is done, for the agent that will work it. Keep every fact from the original.' },
          priority: { type: 'integer', minimum: 0, maximum: 4, description: '1 urgent, 2 high, 3 medium, 4 low, 0 unsure.' },
          reason: { type: 'string', description: 'One sentence: why accept or cancel.' },
        },
        required: ['id', 'decision', 'title', 'description', 'priority', 'reason'],
      },
    },
  },
  required: ['tickets'],
} as const;

export interface TriageAnswer {
  tickets: { id: number; decision: 'accept' | 'cancel'; title: string; description: string; priority: number; reason: string }[];
}

export function triagePrompt(tickets: Ticket[], instructions: string): string {
  return `You triage a backlog of open-source contribution tickets. Each ticket was created automatically from GitHub: a pull request to review, an issue to fix, or a codebase to review for bugs. Another agent will work every ticket you accept, spending real money, and a human approves the result before anything is published.

For each ticket decide:
- accept: it is worth an agent's time and specific enough to act on. Rewrite the title and description so the implementer knows exactly what to do and how to tell it is done. Keep every fact from the original; do not invent details.
- cancel: a duplicate of another ticket here, spam, a question rather than a task, a feature request too large for one change, or something an agent cannot verify.
Give every ticket a priority: 1 urgent (security, data loss, broken main), 2 high (real bugs users hit), 3 medium, 4 low (polish).
${standing(instructions)}
## Tickets
${tickets.map(ticketBlock).join('\n\n')}

Return one entry per ticket id above. ${ANSWER}`;
}

export const PRIORITIZE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    order: {
      type: 'array',
      description: 'Every ticket id, most important first.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer' },
          priority: { type: 'integer', minimum: 0, maximum: 4 },
          reason: { type: 'string', description: 'Short reason for this position.' },
        },
        required: ['id', 'priority', 'reason'],
      },
    },
  },
  required: ['order'],
} as const;

export interface PrioritizeAnswer {
  order: { id: number; priority: number; reason: string }[];
}

export function prioritizePrompt(tickets: Ticket[], instructions: string): string {
  return `You order a Todo column of open-source contribution tickets. Agents pick them up from the top when there is capacity, and every ticket costs money, so the order decides what gets done.

Prefer, in order: work that unblocks others (finishing pull requests that are nearly done), security and data-loss bugs, bugs users hit, then everything else. Tickets that came back from review with requested changes are usually cheap to finish; keep them near the top. Smaller, well-specified tickets beat vague ones at the same importance.
${standing(instructions)}
## Todo
${tickets.map((t) => `${ticketBlock(t)}\nCurrent priority: ${t.priority} · attempts so far: ${t.attempts}`).join('\n\n')}

Return every id above exactly once, most important first. ${ANSWER}`;
}

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision: { type: 'string', enum: ['approve', 'request_changes', 'reject'], description: 'approve: ready for the human. request_changes: the implementer should try again with your notes. reject: the ticket should be dropped.' },
    summary: { type: 'string', description: 'Two or three sentences for the human: what was done and whether it is right.' },
    changes: { type: 'array', items: { type: 'string' }, description: 'Each change the implementer must make. Empty unless request_changes.' },
  },
  required: ['decision', 'summary', 'changes'],
} as const;

export interface ReviewAnswer {
  decision: 'approve' | 'request_changes' | 'reject';
  summary: string;
  changes: string[];
}

export function reviewPrompt(t: Ticket, opts: { instructions: string; defaultBranch: string | null; inCheckout: boolean }): string {
  const actions = t.actions.map((a, i) => {
    const body = actionBody(a).trim();
    return `${i + 1}. ${describeAction(a)}${body ? `\n\`\`\`markdown\n${body.slice(0, 6000).replaceAll('```', "'''")}\n\`\`\`` : ''}`;
  });
  const where = opts.inCheckout && opts.defaultBranch
    ? `You are in a checkout of the implementer's branch. Inspect the change with \`git diff origin/${opts.defaultBranch}...HEAD\` and read the surrounding code. You may run the tests.`
    : 'There is no checkout for this ticket; judge the text that would be published.';
  return `You review another agent's work on an open-source contribution ticket before a human sees it. The actions below are held: nothing has been published yet, and nothing will be unless you and then the human approve.

${ticketBrief(t)}

## Implementer's result
${t.result?.summary?.trim() || '(no summary)'}${t.result?.url ? `\n${t.result.url}` : ''}

## Held GitHub actions
${actions.join('\n\n') || '(none)'}

${where}

Approve only if the work does what the ticket asks, is correct, and the text is accurate, specific and polite to the maintainers. Request changes when it is close: list each change precisely, since a new agent will continue from these notes. Reject only when the ticket should be dropped entirely (for example, the work would be wrong to publish at all).
${standing(opts.instructions)}
${ANSWER}`;
}
