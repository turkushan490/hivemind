// R179 test stand-in for `ssh`: a node script (Windows cannot run a #!/bin/sh file). It reports the key file it was
// given and whether it existed, then acts on the remote command (the last argument):
//   "changed"  → says the host key changed (exit 255)
//   "sleep"    → hangs (the caller's time limit must stop it)
//   "crash"    → exits at once with 1
//   "big"      → prints 200 KB
//   anything else → prints "ran: <command>"
import { existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const identity = opt('IdentityFile');
const known = opt('UserKnownHostsFile');
const cmd = args[args.length - 1];
const host = args[args.indexOf('--') + 1];
process.stdout.write(`identity=${identity} exists=${identity ? existsSync(identity) : false}\n`);
process.stdout.write(`known=${known && existsSync(known) ? readFileSync(known, 'utf8').trim() : ''}\n`);
process.stdout.write(`host=${host} batch=${args.includes('BatchMode=yes')} strict=${args.includes('StrictHostKeyChecking=yes')} fwd=${args.includes('ForwardAgent=no')}\n`);
if (cmd === 'changed') {
  process.stderr.write('@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n');
  process.exit(255);
} else if (cmd === 'sleep') {
  setInterval(() => {}, 1000);
} else if (cmd === 'crash') {
  process.exit(1);
} else if (cmd === 'big') {
  process.stdout.write('x'.repeat(200 * 1024));
} else {
  process.stdout.write(`ran: ${cmd}\n`);
}
