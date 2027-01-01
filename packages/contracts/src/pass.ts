import { z } from 'zod';
import { uuid } from './uuid.ts';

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
