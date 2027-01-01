import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { activityItemSchema } from '@nexus/contracts';
import { Activity, areaOf } from '../src/activity.ts';

const [copyId, userId] = [randomUUID(), randomUUID()];
const second = (n: number) => new Date(Date.UTC(2026, 11, 31, 10) + n * 1000).toISOString();
const item = (n: number, copy = copyId) =>
  ({ at: second(n), copyId: copy, userId, method: 'GET', area: 'track', status: 200 });
const numbers = (activity: Activity, after: number) => activity.after(after).items.map(({ seq }) => seq);

describe('Activity', () => {
  it('forgets the oldest activity first and says where to continue', () => {
    const activity = new Activity(3);
    expect(activity.after(0)).toEqual({ next: 0, items: [] });
    for (let n = 1; n <= 5; n++) activity.add(item(n));
    expect(activity.after(0)).toEqual({ next: 5, items: [3, 4, 5].map((n) => ({ seq: n, ...item(n) })) });
    expect(numbers(activity, 4)).toEqual([5]);
    expect(activity.after(5)).toEqual({ next: 5, items: [] });
    activity.add(item(6));
    expect(numbers(activity, 5)).toEqual([6]);
  });

  it('gives at most 5,000 items at once, without a gap between the pages', () => {
    const activity = new Activity();
    for (let n = 1; n <= 50_001; n++) activity.add(item(1));
    const first = activity.after(0);
    expect([first.items.length, first.items[0]!.seq, first.next]).toEqual([5_000, 2, 5_001]);
    expect(activity.after(first.next).items[0]!.seq).toBe(5_002);
  });

  it('leads a reader who is ahead of it back to its own end', () => {
    const activity = new Activity();
    activity.add(item(1));
    expect(activity.after(900)).toEqual({ next: 1, items: [] });
  });

  it('knows when each copy was last used, also after the items are forgotten', () => {
    const activity = new Activity(1);
    const other = randomUUID();
    activity.add(item(1));
    activity.add(item(2));
    activity.add(item(3, other));
    expect(activity.lastActive()).toEqual({ [copyId]: second(2), [other]: second(3) });
  });
});

describe('areaOf', () => {
  const flagBody = 'abcdefghijklmnopqrstuvwxyz'; // 26 letters, like the inside of a flag
  it.each([
    ['/', 'home'],
    ['/?q=1', 'home'],
    ['/track', 'track'],
    ['/track/', 'track'],
    ['/track?q=NEXUS{secret}', 'track'],
    ['/api-v2/users/7', 'api-v2'],
    [`/${'a'.repeat(30)}`, 'a'.repeat(30)],
    [`/${'a'.repeat(31)}`, 'other'],
    ['/Track', 'other'],
    ['/NEXUS%7Babc%7D', 'other'],
    ['/a_b', 'other'],
    ['//track', 'other'],
    [`/${flagBody}`, 'other'],
    [`/${flagBody}/x?y`, 'other'],
    [`/${'234567'.repeat(4)}ab`, 'other'],
    [`/${flagBody.slice(1)}`, flagBody.slice(1)],
    [`/${flagBody.slice(1)}1`, `${flagBody.slice(1)}1`], // flags have no 1
  ])('reads %s as %s', (url, area) => {
    expect(areaOf(url)).toBe(area);
    expect(activityItemSchema.safeParse({ seq: 1, ...item(1), area }).success).toBe(true);
  });
});
