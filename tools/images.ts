import { docker } from './docker-checks.ts';

const ROOT = new URL('..', import.meta.url).pathname;
/** The services see the whole repository as context, but only what the ignore file next to their Dockerfile allows. */
const IMAGES = {
  nexus: { tag: 'nexus-target:dev', file: 'targets/nexus/Dockerfile', context: 'targets/nexus' },
  controller: { tag: 'nexus-controller:dev', file: 'apps/controller/Dockerfile', context: '.' },
  gateway: { tag: 'nexus-gateway:dev', file: 'apps/gateway/Dockerfile', context: '.' },
  bot: { tag: 'nexus-bot:dev', file: 'bot/Dockerfile', context: '.' },
};
export type ImageName = keyof typeof IMAGES;

/** Never throws for a failed build, as docker(). With `fresh`, nothing comes from an earlier build. */
export function buildImage(name: ImageName, { tag = IMAGES[name].tag, fresh = false } = {}) {
  const { file, context } = IMAGES[name];
  const options = ['--quiet', ...(fresh ? ['--no-cache'] : [])];
  return docker(['build', ...options, '--tag', tag, '--file', ROOT + file, ROOT + context]);
}
