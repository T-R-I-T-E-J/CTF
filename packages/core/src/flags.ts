import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { type ChallengeCode, flagSchema } from '@nexus/contracts';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const MIN_KEY = 32;

export function deriveEventKey(master: Buffer, eventId: string): Buffer {
  requireLength(master);
  const info = JSON.stringify(['nexus-event-key', eventId]);
  return Buffer.from(hkdfSync('sha256', master, '', info, 32));
}

export function makeFlag(
  eventKey: Buffer,
  { eventId, teamId, code, version }: { eventId: string; teamId: string; code: ChallengeCode; version: number },
): string {
  requireLength(eventKey);
  // A JSON array keeps the fields apart, so text cannot shift from one to the next.
  const mac = createHmac('sha256', eventKey).update(JSON.stringify([eventId, teamId, code, version])).digest();
  return `NEXUS{${base32(mac.subarray(0, 16))}}`;
}

/** The standard form of a pasted flag, or null when the shape is wrong. */
export function normaliseFlag(input: string): string | null {
  if (typeof input !== 'string') return null;
  const flag = input.trim().toLowerCase().replace(/^nexus\{/, 'NEXUS{');
  return flagSchema.safeParse(flag).success ? flag : null;
}

export function fingerprint(flag: string): Buffer {
  return createHash('sha256').update(flag).digest();
}

/** A short key could be guessed, and with it every flag. */
function requireLength(key: Buffer): void {
  if (key.length < MIN_KEY) throw new RangeError(`the flag key must have at least ${MIN_KEY} bytes`);
}

// RFC 4648 base32 in lowercase, without padding.
function base32(bytes: Buffer): string {
  let text = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += ALPHABET[(buffer >> bits) & 31];
    }
  }
  return bits ? text + ALPHABET[(buffer << (5 - bits)) & 31] : text;
}
