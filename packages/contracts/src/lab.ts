import { z } from 'zod';
import { uuid } from './uuid.ts';

const time = z.iso.datetime();
const count = z.int().nonnegative();

export const eventAccessSchema = z.strictObject({
  open: z.boolean(),
  /** Staff test teams: they may play while the event is closed. */
  alwaysTeams: z.array(uuid),
  maxCopies: z.int().min(1).max(100),
  idleSleepMinutes: z.int().min(5).max(1440),
});
export type EventAccess = z.infer<typeof eventAccessSchema>;

export const gateAccessSchema = eventAccessSchema.pick({ open: true, alwaysTeams: true });
export type GateAccess = z.infer<typeof gateAccessSchema>;

export const activityItemSchema = z.strictObject({
  seq: count,
  at: time,
  copyId: uuid,
  userId: uuid,
  method: z.string().min(1),
  /** The first part of the path, `home` or `other`. Never more of the address, which could hold a flag. */
  area: z.string().regex(/^[a-z0-9-]{1,30}$/),
  status: z.int(),
});
export type ActivityItem = z.infer<typeof activityItemSchema>;

export const activityPageSchema = z.strictObject({
  boot: z.string().min(1),
  next: count,
  items: z.array(activityItemSchema),
});
export type ActivityPage = z.infer<typeof activityPageSchema>;

export const gateStateSchema = z.strictObject({
  /** Differs after each start of the gateway. */
  boot: activityPageSchema.shape.boot,
  /** When each copy was last used, by copy ID. */
  lastActive: z.record(uuid, time),
});
export type GateState = z.infer<typeof gateStateSchema>;

export const labFaultSchema = z.strictObject({
  kind: z.enum(['copy_failed', 'copy_full', 'size_unknown', 'bot_failed', 'gate_unreachable']),
  copyId: uuid.nullable(),
  at: time,
});
export type LabFault = z.infer<typeof labFaultSchema>;

export const labHealthSchema = z.strictObject({
  status: z.enum(['ok', 'degraded']),
  gateBoot: z.string().min(1).nullable(),
  running: count,
  maxCopies: eventAccessSchema.shape.maxCopies,
  freeMemoryBytes: count,
  faults: z.array(labFaultSchema),
  orphans: z.array(z.string()),
});
export type LabHealth = z.infer<typeof labHealthSchema>;

export const labErrorCodeSchema = z.enum([
  'conflict',
  'docker_error',
  'image_missing',
  'image_not_allowed',
  'no_users_left',
  'not_found',
  'no_places',
  'start_paused',
  'copy_full',
  'gate_unreachable',
]);
export type LabErrorCode = z.infer<typeof labErrorCodeSchema>;

export const labErrorSchema = z.strictObject({
  /** A short code. Also holds codes of refused requests, such as `unauthorized`. */
  error: z.string().min(1),
  /** Seconds. */
  retryAfter: count.optional(),
});
export type LabError = z.infer<typeof labErrorSchema>;
