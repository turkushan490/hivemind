import { expect, it } from 'vitest';
import { readOnlyCommand } from '../src/services/vaultSsh.js';

// A command that can change something never runs without the owner's yes.
it('commands that change something are not "only reading"', () => {
  for (const c of [
    'ip link set eth0 down', 'ip addr add 10.0.0.1/8 dev eth0', 'ip route del default', 'ip -s link set eth0 down', 'ip r flush table main',
    'sort -o /etc/passwd x', 'sort -uo x x', 'sort --output=x x', 'ls | sort -"o" x', 'sort -\\o x', 'sort --compress-program=reboot x', 'sort $X',
    'uniq a /etc/hosts', 'git branch -D main', 'git branch new', 'git remote add x y', 'git log --output=/etc/x', 'git diff --ext-diff',
    'date -s 2020-01-01', 'date 010100002020', 'hostname evil', 'dmesg -C', 'journalctl --vacuum-size=1M', 'journalctl --rotate', 'ss -K dst 1.2.3.4', 'tree -o x',
    'find / -delete', 'find . -fprint0 x', 'find . -execdir rm {} ;', 'file -C -m x', 'zpool iostat -c x', 'rm x', 'ls > x', 'ls; reboot', 'echo $(reboot)', 'sudo ls',
  ]) expect(readOnlyCommand(c), c).toBe(false);
});
it('everyday looking still runs without a question', () => {
  for (const c of [
    'uptime', 'df -h', 'free -m && uptime', 'ls -la /mnt', 'cat /etc/hosts | grep local', 'ps aux | sort -rk 3 | head -5', 'sort x | uniq -c', 'docker ps -a', 'docker logs --tail 50 app', 'ip a', 'ip -s link', 'ip route',
    'git status', 'git branch -a', 'git log -5', 'date', 'date +%H:%M', 'hostname', 'hostname -I', 'journalctl -u ssh -n 50', 'dmesg | tail', 'find /mnt -name "*.txt"', 'zpool status', 'systemctl status ssh', 'ls 2>/dev/null',
  ]) expect(readOnlyCommand(c), c).toBe(true);
});
