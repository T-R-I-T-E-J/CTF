/**
 * Linux counts some limits for each user number, in all containers of the computer together. If two copies had the same
 * numbers, one could use up the other's share. So each copy gets a block of its own, for users and groups alike.
 *
 * The range is far above people, services, "nobody" (65534) and the usual sub-user ranges, and below 2^31, which is the
 * highest number that Docker accepts. targets/nexus/init.py checks the same range.
 */
export const FIRST_USER = 2_000_000_000;
export const BLOCK_SIZE = 16;
export const BLOCKS = 4_096;
/** The place in a copy's block for the browser that reads its tickets. 1 to 4 are the copy's own processes. */
const BOT_PLACE = 5;
/** The group of the gateway's user. Only it and root may open a copy's web.sock. See targets/nexus/init.py. */
const SOCKET_GROUP = 1000;

/**
 * The user of a copy's bot, as Docker takes it. No service and no other bot has this number, so what a broken-out
 * browser uses up of the limits that Linux counts for each user number is only its own. Docker's own user of the
 * image, 1000, is that of the gateway.
 */
export const botUser = (users: number): string => `${users + BOT_PLACE}:${SOCKET_GROUP}`;

/** Reads the first number of a block. Returns undefined for anything that is not one. */
export function parseUsers(text: string | undefined): number | undefined {
  if (!/^\d{1,10}$/.test(text ?? '')) return undefined;
  const block = (Number(text) - FIRST_USER) / BLOCK_SIZE;
  return Number.isInteger(block) && block >= 0 && block < BLOCKS ? Number(text) : undefined;
}

/** Every block that is not taken, the lowest first. */
export function* freeUsers(taken: ReadonlySet<number>): Generator<number> {
  for (let block = 0; block < BLOCKS; block++) {
    const users = FIRST_USER + block * BLOCK_SIZE;
    if (!taken.has(users)) yield users;
  }
}
