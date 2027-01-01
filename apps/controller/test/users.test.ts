import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { BLOCK_SIZE, BLOCKS, FIRST_USER, freeUsers, parseUsers, botUser } from '../src/users.ts';

const LAST = FIRST_USER + (BLOCKS - 1) * BLOCK_SIZE;

it('is the range that the start-up program of a copy accepts', () => {
  const init = readFileSync(new URL('../../../targets/nexus/init.py', import.meta.url), 'utf8');
  const constant = (name: string) => Number(new RegExp(`^${name} = ([\\d_]+)$`, 'm').exec(init)![1]!.replaceAll('_', ''));
  expect([constant('FIRST_USER'), constant('BLOCK_SIZE'), constant('BLOCKS')]).toEqual([FIRST_USER, BLOCK_SIZE, BLOCKS]);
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

it('gives each bot a number that no service and no other bot has, with the group of the sockets', () => {
  const blocks = [FIRST_USER, FIRST_USER + BLOCK_SIZE, FIRST_USER + (BLOCKS - 1) * BLOCK_SIZE];
  const bots = blocks.map((users) => botUser(users).split(':').map(Number) as [number, number]);
  expect(new Set(bots.map(([user]) => user)).size).toBe(blocks.length);
  bots.forEach(([user, group], index) => {
    const place = user - blocks[index]!;
    expect(place).toBeGreaterThan(4); // 1 to 4 are the copy's own processes
    expect(place).toBeLessThan(BLOCK_SIZE);
    expect(group).toBe(1000);
  });
});
