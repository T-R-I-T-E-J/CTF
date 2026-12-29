import { spawnSync } from 'node:child_process';

const PORT_TAKEN = /already allocated|already in use|not available|forbidden by its access/i;

/** Runs a Docker command. Never throws for a failed command, so that the caller can say what it means. */
export function docker(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const { status, stdout, stderr } = spawnSync('docker', args, { env, encoding: 'utf8' });
  return { ok: status === 0, stdout, stderr };
}

function list(args: string[]): string[] {
  const { ok, stdout, stderr } = docker(args);
  if (!ok) throw new Error(`Docker could not list its objects: ${stderr.trim()}`);
  return stdout.split('\n').filter(Boolean);
}

/**
 * What belongs to a Compose project of this name but does not carry our label, such as "container shop-web-1".
 * Compose finds its objects by project name alone, so another project with the same name could lose them.
 */
export function findForeignObjects(project: string): string[] {
  const commands: [kind: string, args: string[]][] = [
    ['container', ['ps', '--all', '--format', '{{.Names}}\t{{.Label "app"}}']],
    ['network', ['network', 'ls', '--format', '{{.Name}}\t{{.Label "app"}}']],
    ['volume', ['volume', 'ls', '--format', '{{.Name}}\t{{.Label "app"}}']],
  ];
  return commands.flatMap(([kind, args]) =>
    list([...args, '--filter', `label=com.docker.compose.project=${project}`])
      .map((line) => line.split('\t'))
      .filter(([, app]) => app !== 'nexus-ctf')
      .map(([name]) => `${kind} ${name}`));
}

/** Whether services of the project are running. */
export function isRunning(project: string): boolean {
  return list(['ps', '--quiet', '--filter', `label=com.docker.compose.project=${project}`]).length > 0;
}

/** Whether 127.0.0.1 has this port free, or our own running services hold it. Asks Docker to publish it for a moment. */
export function isPortUsable(port: number, project: string): boolean {
  const own = list([
    'ps', '--format', '{{.Ports}}', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=app=nexus-ctf',
  ]);
  if (own.some((ports) => ports.includes(`127.0.0.1:${port}->`))) return true;
  const { ok, stderr } = docker([
    'run', '--rm', '--label', 'app=nexus-ctf', '--publish', `127.0.0.1:${port}:1`, 'nexus-toolbox', 'true',
  ]);
  if (!ok && !PORT_TAKEN.test(stderr)) throw new Error(`Docker could not try port ${port}: ${stderr.trim()}`);
  return ok;
}
