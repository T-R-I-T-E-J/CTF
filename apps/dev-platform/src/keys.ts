// THROWAWAY: replaced by apps/platform in Phase 1
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto';

export interface DevKeys {
  flagMasterKey: Buffer;
  /** Signs entry passes. Only the page has it. */
  entryKey: KeyObject;
  controllerToken: string;
}

/** The text of a new key file. */
export function createKeys(): string {
  const entryKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' });
  return JSON.stringify({
    flagMasterKey: randomBytes(32).toString('base64'),
    entryKey: entryKey.toString('base64'),
    controllerToken: randomBytes(32).toString('base64url'),
  });
}

/** The error never repeats any of the text. */
export function parseKeys(text: string): DevKeys {
  try {
    const { flagMasterKey, entryKey, controllerToken } = JSON.parse(text);
    const master = Buffer.from(flagMasterKey, 'base64');
    const key = createPrivateKey({ key: Buffer.from(entryKey, 'base64'), format: 'der', type: 'pkcs8' });
    if (master.length >= 32 && key.asymmetricKeyType === 'ed25519' && /^[\w-]{32,}$/.test(controllerToken)) {
      return { flagMasterKey: master, entryKey: key, controllerToken };
    }
  } catch {
    // Refused below.
  }
  throw new Error('The key file is damaged. Run ./dev down, delete .dev-secrets/keys.json and start again.');
}

/** What the gateway needs to check passes, in the form of GATE_PUBLIC_KEY. */
export function publicKeyOf({ entryKey }: DevKeys): string {
  return createPublicKey(entryKey).export({ format: 'der', type: 'spki' }).toString('base64');
}
