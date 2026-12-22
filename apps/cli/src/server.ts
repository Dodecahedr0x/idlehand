/** Client for the Idlehand web service (apps/server). */
import type { AgentRunRecord, BoardSettings, CliGitHubLogin, DeviceCodePoll, DeviceCodeStart, Me, NewTicket, Provider, RunReport, SelectedRepo, StoredAgentRun, StoredRunReport, Ticket, TicketNote, TicketPatch, TicketStatus, UsageSummary } from '@idlehand/shared';

export class ServerError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class ServerClient {
  constructor(readonly baseUrl: string, private token: string | null = null) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async req<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = { 'X-Requested-With': 'fetch', Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      throw new ServerError(`cannot reach ${this.baseUrl}: ${(e as Error).message}`, 0);
    }
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) throw new ServerError(json?.error ?? `${res.status} ${res.statusText}`, res.status);
    return json as T;
  }

  health() { return this.req<{ ok: boolean }>('GET', '/healthz', undefined, false); }
  loginWithGitHub(githubToken: string) { return this.req<CliGitHubLogin>('POST', '/api/cli/github', { token: githubToken }, false); }
  startDeviceCode() { return this.req<DeviceCodeStart>('POST', '/api/cli/codes', {}, false); }
  pollDeviceCode(deviceCode: string) { return this.req<DeviceCodePoll>('GET', `/api/cli/codes/${deviceCode}`, undefined, false); }
  me() { return this.req<Me>('GET', '/api/cli/me'); }
  repos() { return this.req<SelectedRepo[]>('GET', '/api/cli/repos'); }
  report(r: RunReport) { return this.req<StoredRunReport>('POST', '/api/cli/runs', r); }

  /* ---- board ---- */
  tickets(statuses?: TicketStatus[]) { return this.req<Ticket[]>('GET', `/api/cli/tickets${statuses?.length ? `?status=${statuses.join(',')}` : ''}`); }
  ticketKeys(repos: string[]) { return this.req<string[]>('GET', `/api/cli/tickets/keys?${repos.map((r) => `repo=${encodeURIComponent(r)}`).join('&')}`); }
  createTickets(tickets: NewTicket[]) { return this.req<Ticket[]>('POST', '/api/cli/tickets', { tickets }); }
  updateTicket(id: number, body: { patch: TicketPatch; note?: Omit<TicketNote, 'at'>; expect?: TicketStatus | TicketStatus[] }) { return this.req<Ticket>('PATCH', `/api/cli/tickets/${id}`, body); }
  boardSettings() { return this.req<BoardSettings>('GET', '/api/cli/settings'); }
  usage(provider: Provider) { return this.req<UsageSummary>('GET', `/api/cli/usage/${provider}`); }
  recordAgentRun(run: AgentRunRecord) { return this.req<StoredAgentRun>('POST', '/api/cli/agent-runs', run); }
}
