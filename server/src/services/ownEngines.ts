import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

/** The owner's own model servers: every engines/autostart/*.sh in the data folder runs with HiveMind, and starts again
 *  when it stops. Each logs to <name>.log beside it; the provider that uses it is added on the AI providers page. */
export function startOwnEngines(dir = join(config.dataDir, 'engines', 'autostart'), againMs = 60_000): string[] {
  if (process.platform === 'win32' || !existsSync(dir)) return [];
  const names = readdirSync(dir).filter((f) => f.endsWith('.sh'));
  const run = (f: string) => {
    if (!existsSync(join(dir, f))) return;
    const log = openSync(join(dir, `${f.slice(0, -3)}.log`), 'w');
    const p = spawn('sh', [join(dir, f)], { cwd: dir, stdio: ['ignore', log, log], env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    closeSync(log);
    const again = () => setTimeout(run, againMs, f).unref();
    p.once('error', () => {}).once('close', again);
  };
  names.forEach(run);
  return names;
}
