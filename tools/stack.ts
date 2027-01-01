// The inside of `./dev up` and `./dev down`. Runs in the toolbox, with the Docker socket.
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { CopyManager } from '../apps/controller/src/copies.ts';
import { DEV_EVENT_ID, makeTeams } from '../apps/dev-platform/src/event.ts';
import { createKeys, parseKeys, publicKeyOf } from '../apps/dev-platform/src/keys.ts';
import { docker, findForeignObjects, isPortUsable, isRunning } from './docker-checks.ts';
import { buildImage, type ImageName } from './images.ts';

/** As in compose.dev.yaml. */
const PROJECT = 'nexus-dev';
const COMPOSE = ['compose', '-f', 'compose.dev.yaml', '--progress', 'quiet'];
const NODE_USER = 1000;
/** Where ./dev mounts the nexus-dev-secrets volume. */
const SECRETS = '/secrets';
/** Where ./dev mounts the nexus-gate-control volume. */
const CONTROL = '/control';

async function up(): Promise<void> {
  const { PAGE_PORT, GATEWAY_PORT } = process.env;
  const [page, gateway] = [port('PAGE_PORT', PAGE_PORT), port('GATEWAY_PORT', GATEWAY_PORT)];
  if (page === gateway) fail('PAGE_PORT and GATEWAY_PORT must differ.');
  requireOwnProject();
  // Everything that can fail comes first, so that a running game is left alone.
  const taken = [page, gateway].find((number) => !isPortUsable(number, PROJECT));
  if (taken) {
    fail(`Port ${taken} is used by another program. Choose a free one, for example:\n` +
      '  PAGE_PORT=3001 GATEWAY_PORT=8090 ./dev up');
  }
  // Through standard input, so that no key is an argument, an environment variable or a file on the way.
  const text = readFileSync(0, 'utf8');
  const keys = parseKeys(text);

  console.log('Building the Nexus website …');
  build('nexus', 'The Nexus website');
  console.log('Building the controller and the gateway …');
  build('controller', 'The controller');
  build('gateway', 'The gateway');
  console.log('Building the support agent …');
  build('bot', 'The support agent');

  console.log('Starting the services …');
  const wasRunning = isRunning(PROJECT);
  writeSecret('controller', 'token', keys.controllerToken, 0);
  writeSecret('page', 'keys.json', text, NODE_USER);
  // The gateway makes its control socket there. A new volume belongs to root.
  chownSync(CONTROL, NODE_USER, NODE_USER);
  chmodSync(CONTROL, 0o700);
  const start = docker([...COMPOSE, 'up', '--detach', '--wait', '--wait-timeout', '90'], {
    ...process.env, GATE_PUBLIC_KEY: publicKeyOf(keys),
  });
  if (!start.ok) {
    console.error(lastLines(docker([...COMPOSE, 'logs', '--tail', '20']).stdout, 60));
    console.error(`The services did not start. Docker says:\n${lastLines(start.stderr)}`);
    if (wasRunning) fail('The two Nexus copies were kept. If the game does not work, run ./dev down and then ./dev up.');
    await down(); // rather than leave half of it running
    process.exit(1);
  }
  console.log(`\nReady. Open http://localhost:${page} in a browser.\nStop with ./dev down`);
}

function build(name: ImageName, title: string): void {
  const { ok, stderr } = buildImage(name);
  if (!ok) fail(`${title} could not be built. Docker says:\n${lastLines(stderr)}`);
}

async function down(): Promise<void> {
  requireOwnProject();
  const stop = docker([...COMPOSE, 'down']);
  if (!stop.ok) fail(`The services could not be stopped. Docker says:\n${lastLines(stop.stderr)}`);
  // This manager only removes copies, so it needs no real token.
  const copies = new CopyManager({ token: randomBytes(32).toString('hex'), socketsDir: '/sockets' });
  await Promise.all(makeTeams(DEV_EVENT_ID).map(({ copyId }) => copies.remove(copyId)));
  console.log('Stopped. The two development copies and their data are removed.');
}

/** Compose works by project name, so another project of the same name must never be touched. */
function requireOwnProject(): void {
  const foreign = findForeignObjects(PROJECT);
  if (foreign.length === 0) return;
  fail(`Another Compose project is also called ${PROJECT}. These objects are not ours:\n` +
    `${foreign.map((name) => `  ${name}`).join('\n')}\nNothing was changed. Rename or remove that project first.`);
}

const lastLines = (text: string, count = 8) => text.trim().split('\n').slice(-count).join('\n');

function port(name: string, text: string | undefined): number {
  const number = Number(text);
  if (!Number.isInteger(number) || number < 1 || number > 65_535) fail(`${name} must be a port number.`);
  return number;
}

/** Each service sees only its own folder. */
function writeSecret(folder: string, file: string, text: string, owner: number): void {
  const path = `${SECRETS}/${folder}`;
  rmSync(`${path}/${file}`, { force: true });
  mkdirSync(path, { recursive: true, mode: 0o500 });
  writeFileSync(`${path}/${file}`, text, { mode: 0o400 });
  for (const target of [path, `${path}/${file}`]) chownSync(target, owner, owner);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [command] = process.argv.slice(2);
try {
  if (command === 'keys') process.stdout.write(createKeys());
  else if (command === 'up') await up();
  else if (command === 'down') await down();
  else fail('usage: node tools/stack.ts keys | up | down');
} catch (error) {
  fail(`Something went wrong: ${(error as Error).message}`);
}
