// R179: ssh_run — one command on one host of a vault ssh item, from the HiveMind container.
// The key goes in a private temporary folder (0700, file 0600) that is always removed (also after a timeout or a crash:
// leftovers are swept at start); an encrypted OpenSSH key goes through a private ssh-agent instead. Never on the command
// line, never in the sandboxed shell. The host key is pinned: the first connection shows its fingerprint to confirm,
// after that StrictHostKeyChecking with only the pinned key, so a changed key stops. BatchMode, no agent or port
// forwarding, no local commands, a time limit and an output limit.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyForSsh, parsePrivateKey, publicKeyFingerprint } from './vaultKeys.js';

/** The programs used; tests swap them for fakes (a node script). */
export interface SshCommands {
  ssh: string[];
  keyscan: string[];
  agent: string[];
  add: string[];
  /** Where the private temporary folders go. */
  base: string;
}
const defaults = (): SshCommands => ({ ssh: ['ssh'], keyscan: ['ssh-keyscan'], agent: ['ssh-agent'], add: ['ssh-add'], base: join(tmpdir(), 'hivemind-vault-ssh') });
let cmds = defaults();
export const setSshCommands = (c: Partial<SshCommands> | undefined) => void (cmds = { ...defaults(), ...(c ?? {}) });

export const SSH_TIMEOUT_MS = 120_000;
export const SSH_OUTPUT_MAX = 64 * 1024;
const NULL_FILE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/** Removes every leftover temporary key folder (a crash or a kill during a run). Called at start. */
export function sweepSshTemp(): number {
  if (!existsSync(cmds.base)) return 0;
  let n = 0;
  for (const d of readdirSync(cmds.base)) {
    try {
      rmSync(join(cmds.base, d), { recursive: true, force: true });
      n++;
    } catch {
      /* in use on Windows: next start */
    }
  }
  return n;
}

function privateDir(): string {
  mkdirSync(cmds.base, { recursive: true, mode: 0o700 });
  const d = join(cmds.base, `run-${randomBytes(8).toString('hex')}`);
  mkdirSync(d, { mode: 0o700 });
  try {
    chmodSync(d, 0o700);
  } catch {
    /* Windows */
  }
  return d;
}

function writePrivate(path: string, data: string, mode = 0o600) {
  writeFileSync(path, data, { mode });
  try {
    chmodSync(path, mode);
  } catch {
    /* Windows */
  }
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

function run(cmd: string[], args: string[], o: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; max?: number }): Promise<Ran> {
  return new Promise((resolve) => {
    const max = o.max ?? SSH_OUTPUT_MAX;
    const child = spawn(cmd[0], [...cmd.slice(1), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: o.env ?? { PATH: process.env.PATH ?? '' }, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outN = 0;
    let errN = 0;
    let truncated = false;
    let timedOut = false;
    child.stdout.on('data', (b: Buffer) => {
      if (outN < max) out.push(b.subarray(0, max - outN));
      else truncated = true;
      if (outN + b.length > max) truncated = true;
      outN += b.length;
    });
    child.stderr.on('data', (b: Buffer) => {
      if (errN < max) err.push(b.subarray(0, max - errN));
      errN += b.length;
    });
    const kill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    const onAbort = () => kill();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const done = (code: number | null) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, truncated });
    };
    child.on('error', (e) => {
      err.push(Buffer.from(String(e.message)));
      done(null);
    });
    child.on('close', (code) => done(code));
  });
}

/** `host` or `[host]:port`, as known_hosts writes it. */
const khName = (host: string, port: number) => (port === 22 ? host : `[${host}]:${port}`);

const PREFER = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];

/** The host key a host shows now (for the owner to confirm before it is pinned). */
export async function scanHostKey(host: string, port: number, signal?: AbortSignal): Promise<{ key: string; fingerprint: string }> {
  const r = await run(cmds.keyscan, ['-T', '10', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host], { timeoutMs: 20_000, signal });
  const keys = r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 3 && !p[0].startsWith('#'))
    .map((p) => `${p[1]} ${p[2]}`);
  keys.sort((a, b) => PREFER.indexOf(a.split(' ')[0]) - PREFER.indexOf(b.split(' ')[0]));
  const key = keys.find((k) => PREFER.includes(k.split(' ')[0]));
  if (!key) throw new Error(`${host}:${port} did not answer with a host key${r.timedOut ? ' (timed out)' : ''}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);
  return { key, fingerprint: publicKeyFingerprint(key) };
}

export interface SshRunInput {
  host: string;
  port: number;
  user: string;
  privateKey: string;
  passphrase?: string;
  /** The pinned host key (`ssh-ed25519 AAAA…`). */
  hostKey: string;
  command: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SshRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  hostKeyChanged: boolean;
}

const HOST_KEY_CHANGED = /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key for .* has changed|No (?:ED25519|ECDSA|RSA) host key is known/i;

/** The ssh options, every one fixed by code (never from the model): exported for the tests. */
export function sshArgs(o: { dir: string; host: string; port: number; user: string; identity: string; agentSock?: string }): string[] {
  const opt = (s: string) => ['-o', s];
  return [
    '-F', NULL_FILE,
    ...opt('BatchMode=yes'),
    ...opt('StrictHostKeyChecking=yes'),
    ...opt(`UserKnownHostsFile=${join(o.dir, 'known_hosts')}`),
    ...opt(`GlobalKnownHostsFile=${NULL_FILE}`),
    ...opt('UpdateHostKeys=no'),
    ...opt('IdentitiesOnly=yes'),
    ...opt(`IdentityFile=${o.identity}`),
    ...opt(`IdentityAgent=${o.agentSock ?? 'none'}`),
    ...opt('ForwardAgent=no'),
    ...opt('ForwardX11=no'),
    ...opt('ClearAllForwardings=yes'),
    ...opt('PermitLocalCommand=no'),
    ...opt('ConnectTimeout=15'),
    ...opt('ServerAliveInterval=15'),
    ...opt('ServerAliveCountMax=2'),
    '-T',
    '-p', String(o.port),
    '-l', o.user,
    '--', o.host,
  ];
}

/** Runs one command. The temporary folder with the key is removed whatever happens. */
export async function runSsh(i: SshRunInput): Promise<SshRunResult> {
  if (i.host.startsWith('-') || i.user.startsWith('-')) throw new Error('Bad host or user');
  const dir = privateDir();
  let agent: ReturnType<typeof spawn> | undefined;
  try {
    writePrivate(join(dir, 'known_hosts'), `${khName(i.host, i.port)} ${i.hostKey.trim()}\n`);
    const plain = keyForSsh(i.privateKey, i.passphrase);
    let identity = join(dir, 'id');
    let agentSock: string | undefined;
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: dir };
    if (plain) writePrivate(identity, plain);
    else {
      // An encrypted OpenSSH key: a private ssh-agent opens it with the passphrase (read from a 0600 file by askpass),
      // then the key and passphrase files are removed before ssh runs.
      agentSock = join(dir, 'agent.sock');
      agent = spawn(cmds.agent[0], [...cmds.agent.slice(1), '-D', '-a', agentSock], { stdio: 'ignore', env, windowsHide: true });
      for (let t = 0; t < 60 && !existsSync(agentSock); t++) await new Promise((r) => setTimeout(r, 50));
      writePrivate(join(dir, 'key'), i.privateKey);
      writePrivate(join(dir, 'pass'), i.passphrase ?? '');
      writePrivate(join(dir, 'askpass'), `#!/bin/sh\ncat "${join(dir, 'pass')}"\n`, 0o700);
      const added = await run(cmds.add, [join(dir, 'key')], { timeoutMs: 15_000, env: { ...env, SSH_AUTH_SOCK: agentSock, SSH_ASKPASS: join(dir, 'askpass'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0' } });
      rmSync(join(dir, 'key'), { force: true });
      rmSync(join(dir, 'pass'), { force: true });
      if (added.code !== 0) throw new Error('The key could not be opened with its passphrase');
      // IdentitiesOnly + the public key file: ssh uses exactly this key from the agent.
      identity = join(dir, 'id.pub');
      writePrivate(identity, `${parsePrivateKey(i.privateKey).publicKey}\n`);
    }
    const r = await run(cmds.ssh, [...sshArgs({ dir, host: i.host, port: i.port, user: i.user, identity, ...(agentSock && { agentSock }) }), i.command], {
      timeoutMs: i.timeoutMs ?? SSH_TIMEOUT_MS,
      env: { ...env, ...(agentSock && { SSH_AUTH_SOCK: agentSock }) },
      ...(i.signal && { signal: i.signal }),
    });
    return { ...r, hostKeyChanged: HOST_KEY_CHANGED.test(r.stderr) };
  } finally {
    try {
      agent?.kill('SIGKILL');
    } catch {
      /* gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- reading or changing? -------------------------------------------------------------------------------------------
const READERS = new Set(
  'ls ll cat head tail grep egrep fgrep zgrep df du free uptime whoami id hostname uname ps pwd echo date which whereis stat wc sort uniq cut tr journalctl dmesg lsblk lscpu lsusb lspci nproc tree file md5sum sha1sum sha256sum ss netstat ping dig nslookup host w who last env printenv getent groups vmstat iostat sensors uptime'.split(
    ' ',
  ),
);
/** Programs that read with these first words only (`systemctl status`, `docker ps`, `git log`). */
const READ_SUB: Record<string, RegExp> = {
  systemctl: /^(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|show|cat)$/,
  docker: /^(ps|images|logs|inspect|stats|version|info|top|port|diff)$/,
  git: /^(status|log|diff|show|branch|remote|rev-parse|describe|blame)$/,
  ip: /^(a|addr|address|r|route|link|neigh|-br|-c|-s)$/,
  apt: /^(list|show|policy|search)$/,
  zpool: /^(status|list|iostat)$/,
  zfs: /^(list|get)$/,
  find: /.*/,
  top: /^-b/,
};

/** Reading programs that can also change something: with one of these words the owner is asked. */
const WRITES: Record<string, RegExp> = {
  sort: /^(-[a-zA-Z]*o|--o|--comp)/,
  tree: /^(-[a-zA-Z]*o|--output)/,
  date: /^(-[a-zA-Z]*s|--s|\d)/,
  hostname: /^([^-]|-[a-zA-Z]*[Fb]|--(file|boot))/,
  dmesg: /^(-[a-zA-Z]*[CcDEn]|--(clear|read-clear|console))/,
  journalctl: /^(-[a-zA-Z]*f|--(vacuum|rotate|flush|sync|relinquish|smart|setup|update|follow|cursor-file))/,
  ss: /^(-[a-zA-Z]*[KD]|--(kill|diag))/,
  file: /^(-[a-zA-Z]*C|--compile)/,
  sensors: /^(-[a-zA-Z]*s|--set)/,
  find: /^-(delete|exec|ok|fprint|fls)/,
  ip: /^(add|del|delete|set|change|replace|append|flush|save|restore|-b|-batch|-force)/,
  git: /^(-c|-C|--o|--ext-diff|--textconv|--exec|--config)/,
  zpool: /^-c/,
  docker: /^(-f|--follow)$/,
};

/**
 * Is this command clearly only reading? Every part (split at | ; && ||) must start with a known reading program, with
 * no writing to files, no sudo, no command substitution. When in doubt: false (the owner is asked).
 */
export function readOnlyCommand(command: string): boolean {
  const c = command.trim();
  if (!c || c.length > 2000) return false;
  if (/[`\n]|\$\(|<\(|>\(/.test(c)) return false;
  // Redirection is only fine as 2>&1 or to /dev/null.
  const noSafe = c.replace(/\d?>&\d/g, '').replace(/\d?>\s*\/dev\/null/g, '');
  if (/>/.test(noSafe)) return false;
  for (const part of noSafe.split(/\|\||&&|[|;&]/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const [prog, sub] = words;
    if (/^(sudo|su|doas|xargs|tee|sh|bash|zsh|env|nohup|timeout|nice|exec|eval|watch)$/.test(prog) && prog !== 'env') return false;
    if (prog === 'env' && words.length > 1) return false;
    // Quotes and backslashes can hide a word (`so"rt"`, `-\o`): the check below reads the words without them.
    const plain = words.slice(1).map((w) => w.replace(/["'\\]/g, ''));
    if (WRITES[prog] && plain.some((w) => WRITES[prog].test(w))) return false;
    // A variable can turn into any word (`sort $X`).
    if (WRITES[prog] && /\$/.test(part)) return false;
    // uniq IN OUT writes OUT; git branch/remote with a name makes, moves or removes it.
    if (prog === 'uniq' && plain.filter((w) => !w.startsWith('-')).length > 1) return false;
    if (prog === 'git' && (sub === 'branch' || sub === 'remote') && plain.slice(1).some((w) => !/^(-a|-r|-v|-vv|--all|--list|--show-current)$/.test(w))) return false;
    if (prog === 'tail' && /\s-f\b|--follow/.test(part)) return false;
    if (prog === 'ping' && !/\s-c\s*\d+/.test(part)) return false;
    if (READERS.has(prog)) continue;
    const re = READ_SUB[prog];
    if (re && sub !== undefined && re.test(sub)) continue;
    return false;
  }
  return true;
}
