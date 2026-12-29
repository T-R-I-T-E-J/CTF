import { z } from 'zod';

const uuid = z.uuid();

export const challengeCodeSchema = z.string().regex(/^C\d{2}$/);
export type ChallengeCode = z.infer<typeof challengeCodeSchema>;

export const switchStateSchema = z.enum(['vulnerable', 'fixed']);
export type SwitchState = z.infer<typeof switchStateSchema>;

export const copyStateSchema = z.enum(['creating', 'ready', 'asleep', 'resetting', 'failed', 'deleted']);
export type CopyState = z.infer<typeof copyStateSchema>;

export const flagSchema = z.string().regex(/^NEXUS\{[a-z2-7]{26}\}$/);

export const entryPassSchema = z.strictObject({
  jti: uuid,
  eventId: uuid,
  teamId: uuid,
  userId: uuid,
  copyId: uuid,
  iat: z.int(),
  exp: z.int(),
});
export type EntryPass = z.infer<typeof entryPassSchema>;

export const copySettingsSchema = z
  .strictObject({
    copyId: uuid,
    eventId: uuid,
    teamId: uuid,
    image: z.string().min(1),
    switches: z.record(challengeCodeSchema, switchStateSchema),
    seed: z.string().min(1),
    flags: z.record(challengeCodeSchema, flagSchema),
  })
  // Exactly the vulnerable challenges have a flag.
  .superRefine(({ switches, flags }, ctx) => {
    for (const code of new Set([...Object.keys(switches), ...Object.keys(flags)])) {
      const needsFlag = switches[code] === 'vulnerable';
      if (needsFlag !== Object.hasOwn(flags, code)) {
        ctx.addIssue({
          code: 'custom',
          path: ['flags', code],
          message: needsFlag ? 'vulnerable challenge needs a flag' : 'flag without a vulnerable challenge',
        });
      }
    }
  });
export type CopySettings = z.infer<typeof copySettingsSchema>;

export const copyStatusSchema = z.strictObject({
  copyId: uuid,
  state: copyStateSchema,
  lastActiveAt: z.iso.datetime().nullable(),
});
export type CopyStatus = z.infer<typeof copyStatusSchema>;
