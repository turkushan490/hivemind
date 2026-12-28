// R179: the chat agent's vault tools. vault_list shows names, sites and hosts (never a secret); ask_secret puts a card
// with fields in the chat when something is missing (what the owner types goes to the server, not to the model);
// ssh_run runs one command on a host of an ssh item. Only in a turn the owner himself started on his screen.
import type { ChatEvent } from '@hivemind/shared';
import { makeCard } from '../services/vaultCards.js';
import { findItem, getItem, grantFor, listItems, markUsed, redactSecrets, revealSecret, vaultTurnOpen, type VaultItem } from '../services/vault.js';
import { SSH_OUTPUT_MAX, readOnlyCommand, runSsh, scanHostKey } from '../services/vaultSsh.js';
import type { AgentTool } from './chatAgent.js';

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const NOT_HERE = 'The vault is not available in this chat (only in a chat the owner runs himself on his screen; never for shared links, API tokens, HiveBot, schedules or background jobs). Tell the user.';
const STOP = 'Stop now: the owner answers in the card, then his next message tells you to go on.';

const line = (i: VaultItem) =>
  `- ${i.name} (${i.kind}${i.kind === 'login' && i.sites.length ? `, sites: ${i.sites.join(', ')}` : ''}${i.kind === 'ssh' ? `, ${i.username ?? '?'}@${i.sites.join(', ') || 'no host yet'}${i.port && i.port !== 22 ? `:${i.port}` : ''}` : ''}${i.username && i.kind === 'login' ? `, user ${i.username}` : ''})`;

/** The ssh calls, swapped for fakes in the tests. */
export interface VaultToolDeps {
  runSsh?: typeof runSsh;
  scanHostKey?: typeof scanHostKey;
}

export function vaultTools(o: { userId: string; chatId: string }, deps: VaultToolDeps = {}): AgentTool[] {
  const open = () => vaultTurnOpen(o.chatId, o.userId);
  const card = (c: Parameters<typeof makeCard>[2], inner?: Parameters<typeof makeCard>[3]): ChatEvent => ({ type: 'vault', card: makeCard(o.userId, o.chatId, c, inner) });
  return [
    {
      def: fn('vault_list', "List the owner's vault: the names of saved logins (with their sites), SSH keys (with user, hosts) and other secrets. Never shows a secret. Use a login's name with use_page login, an SSH key's name with ssh_run.", { kind: { type: 'string', enum: ['login', 'ssh', 'note'] } }, []),
      label: () => 'Looking in the vault',
      run: async (a) => {
        if (!open()) return { text: NOT_HERE, failed: true };
        const kind = typeof a.kind === 'string' ? a.kind : undefined;
        const items = listItems(o.userId).filter((i) => !kind || i.kind === kind);
        return { text: items.length ? `The vault (names only, secrets stay hidden):\n${items.map(line).join('\n')}` : 'The vault is empty. When a login or key is needed, call ask_secret.' };
      },
    },
    {
      def: fn(
        'ask_secret',
        'Ask the owner for a secret that is missing (a login for a site, an SSH key for a host, an API token): a card with fields appears in the chat. What he types goes to HiveMind only, never to you or the chat. Your turn ends after it.',
        {
          kind: { type: 'string', enum: ['login', 'ssh', 'note'] },
          site: { type: 'string', description: 'login: the site (example.com)' },
          host: { type: 'string', description: 'ssh: the host name or IP address' },
          why: { type: 'string', description: 'What you need it for, in one short sentence' },
        },
        ['kind', 'why'],
      ),
      label: () => 'Asking you for a secret',
      run: async (a) => {
        if (!open()) return { text: NOT_HERE, failed: true };
        const kind = a.kind === 'ssh' || a.kind === 'note' ? a.kind : 'login';
        const where = String((kind === 'ssh' ? a.host : a.site) ?? '').trim().slice(0, 200);
        const why = String(a.why ?? '').trim().slice(0, 300);
        const what = kind === 'login' ? `a login${where ? ` for ${where}` : ''}` : kind === 'ssh' ? `an SSH key${where ? ` for ${where}` : ''}` : 'a secret';
        return {
          text: `A card asks the owner for ${what}. ${STOP}`,
          event: card({ kind: 'ask_secret', secretKind: kind, text: `HiveMind needs ${what}.`, ...(why && { why }), ...(kind === 'login' && where && { site: where }), ...(kind === 'ssh' && where && { host: where }) }),
        };
      },
    },
    {
      def: fn(
        'ssh_run',
        "Run ONE shell command on a host over SSH with a key from the owner's vault (vault_list shows them). Only the hosts of that key. Commands that change or delete something are shown to the owner to confirm first. Output is limited; secrets in it are hidden.",
        {
          item: { type: 'string', description: 'The SSH key name from vault_list' },
          command: { type: 'string', description: 'The command, exactly as it should run on the host' },
          host: { type: 'string', description: 'Which of its hosts (only needed when it has several)' },
        },
        ['item', 'command'],
      ),
      label: (a) => `Running on ${String(a.host ?? a.item ?? 'a host').slice(0, 60)} over SSH`,
      run: async (a, signal) => {
        if (!open()) return { text: NOT_HERE, failed: true };
        const command = String(a.command ?? '').trim();
        if (!command) throw new Error('Give the command');
        if (command.length > 4000) throw new Error('The command is too long (at most 4000 characters)');
        const item = findItem(o.userId, String(a.item ?? ''), 'ssh');
        if (!item) {
          const names = listItems(o.userId).filter((i) => i.kind === 'ssh').map((i) => i.name);
          return { text: names.length ? `No SSH key "${String(a.item)}" in the vault. The SSH keys: ${names.join(', ')}.` : 'There is no SSH key in the vault: call ask_secret with kind ssh.', failed: true };
        }
        if (!item.sites.length || !item.username) return { text: `The SSH key "${item.name}" has no host or user yet: ask the owner to add them on the Vault page (Menu → Vault).`, failed: true };
        const wanted = String(a.host ?? '').trim().toLowerCase();
        if (wanted && !item.sites.includes(wanted)) return { text: `"${wanted}" is not a host of "${item.name}" (its hosts: ${item.sites.join(', ')}). ssh_run only goes to the hosts the owner saved with the key.`, failed: true };
        if (!wanted && item.sites.length > 1) return { text: `"${item.name}" has several hosts (${item.sites.join(', ')}): say which one with host.`, failed: true };
        const host = wanted || item.sites[0];
        const port = item.port ?? 22;
        // 1. May this key be used here at all?
        const grant = grantFor(o.userId, item.id, o.chatId, host, false);
        if (!grant) return { text: `The owner is asked whether "${item.name}" may be used for ${host}. ${STOP}`, nothing: true, event: card({ kind: 'consent', secretKind: 'ssh', itemId: item.id, itemName: item.name, host, text: `Use SSH key "${item.name}" for ${item.username}@${host}?` }) };
        // 2. The host key: the first time its fingerprint is confirmed and pinned.
        const pinned = getItem(o.userId, item.id)?.hostKeys?.[host];
        if (!pinned) {
          const seen = await (deps.scanHostKey ?? scanHostKey)(host, port, signal);
          return {
            text: `First connection to ${host}: the owner is asked to confirm its host key fingerprint (${seen.fingerprint}). ${STOP}`,
            nothing: true,
            event: card({ kind: 'host_key', secretKind: 'ssh', itemId: item.id, itemName: item.name, host, fingerprint: seen.fingerprint, text: `First connection to ${host}${port !== 22 ? `:${port}` : ''}. It shows this host key fingerprint. Trust it?` }, { key: seen.key }),
          };
        }
        // 3. Only a clearly reading command runs on the earlier yes; anything else: he confirms this exact command.
        if (!readOnlyCommand(command) && !commandApproved(o.userId, o.chatId, item.id, host, command))
          return { text: `This command changes things or is not clearly read-only: the owner is asked to confirm it. ${STOP}`, nothing: true, event: card({ kind: 'ssh_command', secretKind: 'ssh', itemId: item.id, itemName: item.name, host, command, text: `Run this command on ${item.username}@${host}?` }) };
        if (grant === 'once') grantFor(o.userId, item.id, o.chatId, host, true);
        const s = revealSecret(o.userId, item.id);
        if (!s.privateKey) return { text: `"${item.name}" has no private key.`, failed: true };
        const r = await (deps.runSsh ?? runSsh)({ host, port, user: item.username, privateKey: s.privateKey, ...(s.passphrase && { passphrase: s.passphrase }), hostKey: pinned.key, command, signal });
        markUsed(o.userId, item.id, o.chatId);
        if (r.hostKeyChanged)
          return { text: `STOPPED: the host key of ${host} is not the pinned one (${pinned.fingerprint}). This can mean someone is in between. Tell the owner; he can check the host and forget the old key on the Vault page.`, failed: true };
        const out = redactSecrets(r.stdout, o.userId);
        const err = redactSecrets(r.stderr, o.userId);
        const parts = [
          `${item.username}@${host}$ ${command}`,
          r.timedOut ? 'It took too long and was stopped.' : `Exit code: ${r.code}`,
          out.trim() ? `Output:\n${out}` : 'No output.',
          err.trim() ? `Errors:\n${err.slice(0, 8000)}` : '',
          r.truncated ? `(Output cut off at ${SSH_OUTPUT_MAX / 1024} KB.)` : '',
        ].filter(Boolean);
        return { text: parts.join('\n'), failed: r.timedOut || r.code !== 0 };
      },
    },
  ];
}

// ---- commands the owner confirmed ("Run it"): that exact command, once ---------------------------------------------------
const approvedCommands = new Map<string, number>();
const cmdKey = (userId: string, chatId: string, itemId: string, host: string, command: string) => [userId, chatId, itemId, host, command.trim()].join('\u0000');

export function approveCommand(userId: string, chatId: string, itemId: string, host: string, command: string) {
  approvedCommands.set(cmdKey(userId, chatId, itemId, host, command), Date.now() + 30 * 60_000);
}

/** Was this exact command confirmed? Used up by this call. */
function commandApproved(userId: string, chatId: string, itemId: string, host: string, command: string): boolean {
  const k = cmdKey(userId, chatId, itemId, host, command);
  const until = approvedCommands.get(k);
  approvedCommands.delete(k);
  return !!until && until > Date.now();
}

/**
 * Every tool's result (and error) goes through redactSecrets before the model, the chat events or the logs see it:
 * a vault value a file, a web page or a command printed comes back as `[secret: <name>]`.
 */
export function redactTools(userId: string, tools: AgentTool[]): AgentTool[] {
  return tools.map((t) => ({
    ...t,
    run: async (a, signal) => {
      try {
        const r = await t.run(a, signal);
        // R278: lines of the kept pages go to the model too, when a row of a table is sent back.
        return { ...r, text: redactSecrets(r.text, userId), ...(r.pages && { pages: r.pages.map((p) => ({ ...p, text: redactSecrets(p.text, userId) })) }) };
      } catch (e) {
        if (e instanceof Error) e.message = redactSecrets(e.message, userId);
        throw e;
      }
    },
  }));
}
