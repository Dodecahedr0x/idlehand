/** Where the runner keeps tickets: the web service when logged in, otherwise a local board in ~/.idlehand. */
import type { Database } from 'bun:sqlite';
import {
  TicketStore,
  type AgentRunRecord, type BoardSettings, type HumanDecision, type NewTicket, type Provider, type Ticket, type TicketNote, type TicketPatch, type TicketStatus, type UsageSummary,
} from '@idlehand/shared';
import { ServerError, type ServerClient } from './server.ts';

export interface UpdateOpts {
  note?: Omit<TicketNote, 'at'>;
  /** Only apply while the ticket is in one of these statuses. */
  expect?: TicketStatus | TicketStatus[];
}

export interface Board {
  readonly where: string;
  list(statuses?: TicketStatus[]): Promise<Ticket[]>;
  keys(repos: string[]): Promise<string[]>;
  create(tickets: NewTicket[]): Promise<Ticket[]>;
  /** Null when the ticket moved on meanwhile (for example a human canceled it). */
  update(id: number, patch: TicketPatch, opts?: UpdateOpts): Promise<Ticket | null>;
  settings(): Promise<BoardSettings>;
  usage(provider: Provider): Promise<UsageSummary>;
  recordRun(run: AgentRunRecord): Promise<void>;
}

export class LocalBoard implements Board {
  readonly where = 'this machine';
  readonly store: TicketStore;
  constructor(db: Database) { this.store = new TicketStore(db, 0); }
  async list(statuses?: TicketStatus[]) { return this.store.list({ statuses }); }
  async keys(repos: string[]) { return this.store.keys(repos); }
  async create(tickets: NewTicket[]) { return tickets.map((t) => this.store.create(t)).filter((t): t is Ticket => !!t); }
  async update(id: number, patch: TicketPatch, opts: UpdateOpts = {}) { return this.store.update(id, patch, opts); }
  async settings() { return this.store.settings(); }
  async usage(provider: Provider) { return this.store.usage(provider); }
  async recordRun(run: AgentRunRecord) { this.store.recordRun(run); }
  decide(id: number, decision: HumanDecision, comment?: string) { return this.store.decide(id, decision, comment); }
}

export class RemoteBoard implements Board {
  readonly where: string;
  constructor(private client: ServerClient) { this.where = client.baseUrl; }
  list(statuses?: TicketStatus[]) { return this.client.tickets(statuses); }
  keys(repos: string[]) { return repos.length ? this.client.ticketKeys(repos) : Promise.resolve([]); }
  create(tickets: NewTicket[]) { return tickets.length ? this.client.createTickets(tickets) : Promise.resolve([]); }
  async update(id: number, patch: TicketPatch, opts: UpdateOpts = {}) {
    try {
      return await this.client.updateTicket(id, { patch, ...opts });
    } catch (e) {
      if (e instanceof ServerError && (e.status === 409 || e.status === 404)) return null;
      throw e;
    }
  }
  settings() { return this.client.boardSettings(); }
  usage(provider: Provider) { return this.client.usage(provider); }
  async recordRun(run: AgentRunRecord) { await this.client.recordAgentRun(run); }
}
