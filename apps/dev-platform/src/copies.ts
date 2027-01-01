// THROWAWAY: replaced by apps/platform in Phase 1
import {
  type CopySettings, type CopyState, type CopyStatus, copyStatusSchema, type EventAccess, labHealthSchema,
} from '@nexus/contracts';
import type { DevEvent, Team } from './event.ts';

/** Starting and resetting answer when the work is done, perhaps after waiting for other starts. */
const CHANGE_TIMEOUT_MS = 90_000;
const READ_TIMEOUT_MS = 5_000;
const ENTRY_PAUSE_MS = 2_000;
const RESET_PAUSE_MS = 300_000;

/** Carries only the controller's short code. */
export class ControllerError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** The controller's HTTP interface. */
export class ControllerClient {
  #url: string;
  #token: string;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
  }

  async ensure(settings: CopySettings): Promise<CopyState> {
    return this.#change('PUT', `/copies/${settings.copyId}`, settings);
  }

  async reset(settings: CopySettings): Promise<CopyState> {
    return this.#change('POST', `/copies/${settings.copyId}/reset`, settings);
  }

  async list(): Promise<CopyStatus[]> {
    return copyStatusSchema.array().parse(await this.#call('GET', '/copies', READ_TIMEOUT_MS));
  }

  /** Opens or closes the event. */
  async setAccess(eventId: string, access: EventAccess): Promise<void> {
    await this.#call('PUT', `/events/${eventId}/access`, READ_TIMEOUT_MS, access);
  }

  /** Fails when the controller, Docker or the gateway does not answer. */
  async check(): Promise<void> {
    const { status } = labHealthSchema.parse(await this.#call('GET', '/health', READ_TIMEOUT_MS));
    if (status !== 'ok') throw new ControllerError('lab_degraded');
  }

  async #change(method: string, path: string, settings: CopySettings): Promise<CopyState> {
    return copyStatusSchema.parse(await this.#call(method, path, CHANGE_TIMEOUT_MS, settings)).state;
  }

  async #call(method: string, path: string, timeoutMs: number, body?: unknown): Promise<unknown> {
    const response = await fetch(this.#url + path, {
      method,
      headers: { authorization: `Bearer ${this.#token}` },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return undefined;
    const answer = (await response.json()) as { error?: unknown };
    if (response.ok) return answer;
    const { error } = answer;
    throw new ControllerError(typeof error === 'string' && /^[a-z_]{1,40}$/.test(error) ? error : 'controller_error');
  }
}

export type Controller = Pick<ControllerClient, 'ensure' | 'reset' | 'list' | 'check' | 'setAccess'>;

/** Decides when the controller is asked. A result other than 'ready' means that the copy cannot be used. */
export class TeamCopies {
  #controller: Controller;
  #settingsFor: DevEvent['settingsFor'];
  #now: () => number;
  /** Teams whose copy was built since this page started. */
  #built = new Set<Team>();
  #entries = new Map<Team, { at: number; running: boolean; state: Promise<CopyState> }>();
  #resets = new Map<Team, Promise<CopyState>>();
  #lastReset = new Map<Team, number>();

  constructor(controller: Controller, settingsFor: DevEvent['settingsFor'], now: () => number) {
    this.#controller = controller;
    this.#settingsFor = settingsFor;
    this.#now = now;
  }

  /** One request to the controller per team every 2 seconds. Teammates who press Enter meanwhile share its answer. */
  enter(team: Team): Promise<CopyState> {
    const last = this.#entries.get(team);
    if (last && (last.running || this.#now() - last.at < ENTRY_PAUSE_MS)) return last.state;
    const entry = { at: this.#now(), running: true, state: this.#open(team) };
    this.#entries.set(team, entry);
    const finish = () => (entry.running = false);
    entry.state.then(finish, finish);
    return entry.state;
  }

  async #open(team: Team): Promise<CopyState> {
    await this.#resets.get(team)?.catch(() => {});
    // Points are lost when the page stops, so its first entry starts anew. This also picks up a new Nexus image.
    if (!this.#built.has(team)) return this.#build(team);
    return this.#controller.ensure(this.#settingsFor(team));
  }

  async #build(team: Team): Promise<CopyState> {
    const state = await this.#controller.reset(this.#settingsFor(team));
    if (state === 'ready') this.#built.add(team);
    return state;
  }

  /** The seconds until the team may reset again. A reset that is still running can be joined. */
  resetPause(team: Team): number {
    const last = this.#lastReset.get(team);
    if (last === undefined || this.#resets.has(team)) return 0;
    return Math.max(0, Math.ceil((last + RESET_PAUSE_MS - this.#now()) / 1000));
  }

  /** A second press while a reset runs joins it. */
  reset(team: Team): Promise<CopyState> {
    let reset = this.#resets.get(team);
    if (!reset) {
      const started = this.#now();
      this.#entries.delete(team); // its answer is out of date
      reset = this.#build(team).then((state) => {
        if (state === 'ready') this.#lastReset.set(team, started);
        return state;
      }).finally(() => this.#resets.delete(team));
      this.#resets.set(team, reset);
    }
    return reset;
  }

  /** The state of each copy that exists, by copy ID, or null when the controller does not answer. */
  async states(): Promise<Map<string, CopyState> | null> {
    try {
      return new Map((await this.#controller.list()).map(({ copyId, state }) => [copyId, state]));
    } catch {
      return null;
    }
  }

  check(): Promise<void> {
    return this.#controller.check();
  }
}
