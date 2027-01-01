// THROWAWAY: replaced by apps/platform in Phase 1
import { createHash, createHmac } from 'node:crypto';
import type { ChallengeCode, CopySettings, EventAccess } from '@nexus/contracts';
import { deriveEventKey, makeFlag, ratingToPoints } from '@nexus/core';

export const DEV_EVENT_ID = '6c0c7f3e-52a4-4b0e-8d0e-3f0f5a1b9c27';
/** The game is always open. */
export const EVENT_ACCESS: EventAccess = { open: true, alwaysTeams: [], maxCopies: 30, idleSleepMinutes: 30 };
const IMAGE = 'nexus-target:dev';
const FLAG_VERSION = 1;

export interface Team {
  /** Names the team in forms and logs. */
  slug: string;
  name: string;
  teamId: string;
  /** The one player of the team, since nobody signs in. */
  userId: string;
  copyId: string;
}

// Titles and ratings as in targets/nexus/manifest.yaml.
export const CHALLENGES = [
  {
    code: 'C02',
    title: "Someone else's parcel",
    brief: 'Merchants should only see their own consignments. Check.',
    rating: { finding: 1, knowledge: 0, steps: 0, obstacles: 0, tooling: 1 },
  },
  {
    code: 'C05',
    title: 'Lost and found',
    brief: 'Undeliverable parcels move to a restricted archive. Show that the public search cannot reach it.',
    rating: { finding: 1, knowledge: 2, steps: 1, obstacles: 0, tooling: 1 },
  },
  {
    code: 'C09',
    title: 'Money back guarantee',
    brief: 'Finance says no customer can receive more than they paid. Prove them wrong.',
    rating: { finding: 3, knowledge: 1, steps: 2, obstacles: 1, tooling: 1 },
  },
].map((challenge) => ({ ...challenge, points: ratingToPoints(challenge.rating).points }));
export type Challenge = (typeof CHALLENGES)[number];

export type DevEvent = ReturnType<typeof makeEvent>;

/** The two fixed teams. The same event ID always gives the same IDs, so ./dev down knows which copies to remove. */
export function makeTeams(eventId: string): Team[] {
  return ['Falcon', 'Otter'].map((name) => {
    const slug = name.toLowerCase();
    const id = (kind: string) => makeUuid(JSON.stringify([eventId, slug, kind]));
    return { slug, name, teamId: id('team'), userId: id('user'), copyId: id('copy') };
  });
}

export function makeEvent(eventId: string, flagMasterKey: Buffer) {
  const eventKey = deriveEventKey(flagMasterKey, eventId);

  function settingsFor({ copyId, teamId }: Team): CopySettings {
    const flags: Record<ChallengeCode, string> = {};
    const switches: CopySettings['switches'] = {};
    const flagVersions: CopySettings['flagVersions'] = {};
    for (const { code } of CHALLENGES) {
      switches[code] = 'vulnerable';
      flags[code] = makeFlag(eventKey, { eventId, teamId, code, version: FLAG_VERSION });
      flagVersions[code] = FLAG_VERSION;
    }
    // From the key, so that nobody can work out another team's data.
    const seed = createHmac('sha256', eventKey).update(JSON.stringify(['seed', teamId])).digest('hex');
    return { copyId, eventId, teamId, image: IMAGE, switches, seed, flags, flagVersions };
  }

  return { eventId, teams: makeTeams(eventId), challenges: CHALLENGES, settingsFor };
}

/** A lower-case UUID of version 8, which is meant for IDs made from other data. */
function makeUuid(text: string): string {
  const bytes = createHash('sha256').update(text).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
