import { expect, it } from 'vitest';
import { BLOCK_SIZE, BLOCKS, FIRST_USER, freeUsers, parseUsers } from '../src/users.ts';

const LAST = FIRST_USER + (BLOCKS - 1) * BLOCK_SIZE;

it('ends below the highest number that Docker accepts', () => {
  expect(LAST + BLOCK_SIZE).toBeLessThan(2 ** 31);
});

it('offers every free block once', () => {
  const all = [...freeUsers(new Set())];
  expect(all.length).toBe(4_096);
  expect(new Set(all).size).toBe(4_096);
  expect([all[0], all.at(-1)]).toEqual([FIRST_USER, LAST]);
  expect(all.every((users) => parseUsers(String(users)) === users)).toBe(true);
  expect([...freeUsers(new Set(all.slice(1)))]).toEqual([FIRST_USER]);
  expect([...freeUsers(new Set(all))]).toEqual([]);
});

it.each([undefined, '', '0', '10000', '65534', 'x', '-1', '2e9', ` ${FIRST_USER}`, String(FIRST_USER + 1),
  String(FIRST_USER - BLOCK_SIZE), String(LAST + BLOCK_SIZE)])('does not accept %j as a block', (text) => {
  expect(parseUsers(text)).toBeUndefined();
});
