import { randomBytes, type KeyObject } from 'node:crypto';
import { errors, jwtVerify, type JWTPayload } from 'jose';
import { entryPassSchema, type EntryPass } from '@nexus/contracts';

const PASS_SECONDS = 60;
const SESSION_MS = 12 * 60 * 60 * 1000;

/** Lower case only: the same ID in capitals would name a second copy, or an event that nobody can close. */
const id = entryPassSchema.shape.copyId.lowercase();
const passSchema = entryPassSchema.extend({ eventId: id, teamId: id, userId: id, copyId: id });

/** A spent pass is genuine, but expired or already used. */
export interface CheckedPass {
  state: 'fresh' | 'spent';
  pass: EntryPass;
}

/** Checks entry passes and lets each one through once. */
export class PassChecker {
  #publicKey: KeyObject | CryptoKey;
  /** When each used pass expires, in seconds. */
  #used = new Map<string, number>();

  constructor(publicKey: KeyObject | CryptoKey) {
    this.#publicKey = publicKey;
  }

  get remembered(): number {
    return this.#used.size;
  }

  /** Returns nothing for a pass that the platform did not make for this gateway. */
  async check(token: string): Promise<CheckedPass | undefined> {
    const verified = await this.#verify(token);
    if (!verified) return undefined;
    const { iss, aud, ...claims } = verified.payload;
    const { success, data: pass } = passSchema.safeParse(claims);
    if (!success || pass.exp - pass.iat > PASS_SECONDS) return undefined;
    // Nothing waits from here on, so two identical passes cannot both be new.
    if (verified.expired || this.#used.has(pass.jti)) return { state: 'spent', pass };
    const now = Date.now() / 1000;
    for (const [jti, exp] of this.#used) if (exp <= now) this.#used.delete(jti);
    this.#used.set(pass.jti, pass.exp);
    return { state: 'fresh', pass };
  }

  async #verify(token: string): Promise<{ payload: JWTPayload; expired: boolean } | undefined> {
    try {
      const options = { algorithms: ['EdDSA'], issuer: 'platform', audience: 'gateway' };
      return { payload: (await jwtVerify(token, this.#publicKey, options)).payload, expired: false };
    } catch (error) {
      // jose looks at the expiry last, after the signature, issuer and audience.
      if (error instanceof errors.JWTExpired) return { payload: error.payload, expired: true };
      if (error instanceof errors.JOSEError) return undefined;
      throw error; // a fault of the gateway, not of the pass
    }
  }
}

export interface Session {
  eventId: string;
  copyId: string;
  teamId: string;
  userId: string;
}

export interface ActiveSession extends Session {
  /** Aborted when the session ends. */
  ended: AbortSignal;
}

/** Remembers who may use which copy. All sessions last equally long, so the oldest comes first. */
export class Sessions {
  #total: number;
  #perPlayer: number;
  #sessions = new Map<string, Session & { expiresAt: number; end: () => void; ended: AbortSignal }>();

  constructor({ total = 5_000, perPlayer = 5 } = {}) {
    this.#total = total;
    this.#perPlayer = perPlayer;
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** Returns the new session's ID. Ends the player's sessions in every other copy. */
  create({ eventId, copyId, teamId, userId }: Session): string {
    const now = Date.now();
    const own: string[] = [];
    for (const [id, session] of this.#sessions) {
      const moved = session.userId === userId && session.copyId !== copyId;
      if (session.expiresAt <= now || moved) this.remove(id);
      else if (session.userId === userId) own.push(id);
    }
    if (own.length >= this.#perPlayer) this.remove(own[0]!);
    if (this.#sessions.size >= this.#total) this.remove(this.#sessions.keys().next().value!);
    const id = randomBytes(32).toString('base64url');
    const ending = new AbortController();
    const timer = setTimeout(() => this.remove(id), SESSION_MS).unref();
    const end = () => {
      clearTimeout(timer);
      ending.abort();
    };
    this.#sessions.set(id, { eventId, copyId, teamId, userId, expiresAt: now + SESSION_MS, end, ended: ending.signal });
    return id;
  }

  find(id: string): ActiveSession | undefined {
    const session = this.#sessions.get(id);
    if (session && session.expiresAt > Date.now()) return session;
    this.remove(id);
    return undefined;
  }

  remove(id: string): void {
    this.#sessions.get(id)?.end();
    this.#sessions.delete(id);
  }

  /** Ends all sessions that match, and returns how many. */
  removeWhere(match: (session: Session) => boolean): number {
    let removed = 0;
    for (const [id, session] of this.#sessions) {
      if (!match(session)) continue;
      this.remove(id);
      removed++;
    }
    return removed;
  }
}

/** Returns nothing when there are two different values, because then a copy's page planted one of them. */
export function readGateCookie(header: string | undefined, cookieName: string): string | undefined {
  const values = new Set<string>();
  for (const cookie of (header ?? '').split(';')) {
    const [name, ...value] = cookie.split('=');
    if (name!.trim() === cookieName) values.add(value.join('=').trim());
  }
  return values.size === 1 ? [...values][0] : undefined;
}
