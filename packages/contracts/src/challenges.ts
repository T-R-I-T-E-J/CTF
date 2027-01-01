import { z } from 'zod';

const text = z.string().min(1);

export const challengeCodeSchema = z.string().regex(/^C\d{2}$/);
export type ChallengeCode = z.infer<typeof challengeCodeSchema>;

const score = z.int().min(0).max(3);
const ratingSchema = z.strictObject({
  finding: score,
  knowledge: score,
  steps: score,
  obstacles: score,
  tooling: score,
});

/** A company's manifest.yaml, as in docs/08 section 7. */
export const manifestSchema = z
  .strictObject({
    name: text,
    version: text,
    memory_mb: z.int().positive(),
    health_path: z.string().startsWith('/'),
    challenges: z.array(
      z.strictObject({
        code: challengeCodeSchema,
        title: text,
        category: text,
        rating: ratingSchema,
        flag_mode: z.enum(['per_team', 'static']),
        needs: z.array(challengeCodeSchema),
      }),
    ),
  })
  .superRefine(({ challenges }, ctx) => {
    const codes = new Set(challenges.map(({ code }) => code));
    const seen = new Set<string>();
    challenges.forEach(({ code, needs }, index) => {
      if (seen.has(code)) {
        ctx.addIssue({ code: 'custom', path: ['challenges', index, 'code'], message: 'two challenges with one code' });
      }
      seen.add(code);
      needs.forEach((needed, position) => {
        if (!codes.has(needed)) {
          const path = ['challenges', index, 'needs', position];
          ctx.addIssue({ code: 'custom', path, message: 'needs an unknown challenge' });
        }
      });
    });
  });
export type Manifest = z.infer<typeof manifestSchema>;

export const hintSchema = z.strictObject({ body: text, cost_percent: z.literal([10, 15, 25]) });
export type Hint = z.infer<typeof hintSchema>;

/** The hint at one of the three positions, which fixes its cost. */
const hintCosting = (percent: 10 | 15 | 25) => hintSchema.extend({ cost_percent: z.literal(percent) });

export const challengeTextSchema = z.strictObject({
  code: challengeCodeSchema,
  brief: text,
  hints: z.tuple([hintCosting(10), hintCosting(15), hintCosting(25)]),
  explanation: text,
  fix: text,
});
export type ChallengeText = z.infer<typeof challengeTextSchema>;

export const appReleaseSchema = z.strictObject({
  name: text,
  version: text,
  image: text,
  commit: text,
  testsPassedAt: z.iso.datetime().nullable(),
});
export type AppRelease = z.infer<typeof appReleaseSchema>;
