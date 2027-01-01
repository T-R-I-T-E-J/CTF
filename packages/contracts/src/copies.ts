import { z } from 'zod';
import { challengeCodeSchema } from './challenges.ts';
import { uuid } from './uuid.ts';

export const switchStateSchema = z.enum(['vulnerable', 'fixed']);
export type SwitchState = z.infer<typeof switchStateSchema>;

export const copyStateSchema = z.enum(['creating', 'ready', 'asleep', 'resetting', 'failed', 'deleted']);
export type CopyState = z.infer<typeof copyStateSchema>;

export const flagSchema = z.string().regex(/^NEXUS\{[a-z2-7]{26}\}$/);

export const copySettingsSchema = z
  .strictObject({
    copyId: uuid,
    eventId: uuid,
    teamId: uuid,
    image: z.string().min(1),
    switches: z.record(challengeCodeSchema, switchStateSchema),
    seed: z.string().min(1),
    flags: z.record(challengeCodeSchema, flagSchema),
    /** Raised to replace a flag. */
    flagVersions: z.record(challengeCodeSchema, z.int().min(1)),
  })
  // Exactly the vulnerable challenges have a flag, and exactly the flags have a version.
  .superRefine(({ switches, flags, flagVersions }, ctx) => {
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
    for (const code of new Set([...Object.keys(flags), ...Object.keys(flagVersions)])) {
      const needsVersion = Object.hasOwn(flags, code);
      if (needsVersion !== Object.hasOwn(flagVersions, code)) {
        ctx.addIssue({
          code: 'custom',
          path: ['flagVersions', code],
          message: needsVersion ? 'flag needs a version' : 'version without a flag',
        });
      }
    }
  });
export type CopySettings = z.infer<typeof copySettingsSchema>;

export const copyStatusSchema = z.strictObject({
  copyId: uuid,
  state: copyStateSchema,
  lastActiveAt: z.iso.datetime().nullable(),
  memoryBytes: z.int().nonnegative().nullable(),
});
export type CopyStatus = z.infer<typeof copyStatusSchema>;
