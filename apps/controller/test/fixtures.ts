import { randomUUID } from 'node:crypto';
import type { CopySettings } from '@nexus/contracts';

export const FLAGS = {
  C02: `NEXUS{${'a2'.repeat(13)}}`,
  C05: `NEXUS{${'b3'.repeat(13)}}`,
  C09: `NEXUS{${'c4'.repeat(13)}}`,
};
export const TOKEN = 'token-for-tests-token-for-tests-0123';

export function makeSettings(changes: Partial<CopySettings> = {}): CopySettings {
  return {
    copyId: randomUUID(),
    eventId: randomUUID(),
    teamId: randomUUID(),
    image: 'nexus-target:dev',
    switches: { C02: 'vulnerable', C05: 'vulnerable', C09: 'vulnerable' },
    seed: 'seed-for-tests',
    flags: FLAGS,
    flagVersions: Object.fromEntries(Object.keys(changes.flags ?? FLAGS).map((code) => [code, 1])),
    ...changes,
  };
}
