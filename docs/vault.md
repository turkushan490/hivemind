# Vault: passwords and SSH keys

The **Vault** tab (🔐) keeps logins, SSH keys and other secrets (API tokens) for you. The chat can then log in on a
site or run a command over SSH **without the AI ever seeing the secret**: the AI only gets names, sites and hosts.

## What you can keep
| Kind | Fields |
|---|---|
| Login | name, sites (`example.com`, `https://example.com:8443`, `*.example.com`), user name, password, optional 2FA secret |
| SSH key | name, hosts, user, port, private key (OpenSSH or PEM, pasted or uploaded, or **generated** as ed25519), optional passphrase. The public key and fingerprint are shown, plus the trusted host key of each host |
| Other secret | name and a value (an API token or anything else) |

The page lists, searches, adds, changes and deletes items (deleting asks first). It shows when each item was last used
and in which chat. **Show** and **Copy** ask for your HiveMind password again; after that they work for 5 minutes in
that login session. Each item also lists what you allowed ("this chat", "always for this site"), and **Take back**
removes it. A trusted host key can be forgotten there too.

## In the chat
- `vault_list`: the AI sees names, sites and hosts, never a secret.
- **Logging in on a site** (the chat's browser, `use_page` login): HiveMind picks the login whose site fits the page's
  real address and fills it in itself. Rules for a fit: the same host or a subdomain of it (`accounts.example.com`
  fits `example.com`; `example.com.evil.org` and `badexample.com` do not), https only (unless you saved the site with
  `http://` yourself), and the same port.
- **First use in a chat** asks: *Use login X for site Y?* with **Once**, **This chat** and **Always for this site**.
- **Missing a secret**: the AI calls `ask_secret` and a card with fields appears. What you type goes to HiveMind only,
  never into the chat or to the AI. For a login, **Use once** keeps it in memory for 15 minutes and uses it once;
  **Save in the vault** keeps it.
- **`ssh_run` {item, command}** runs one command on a host of that key, from the HiveMind container:
  - only the hosts saved with the key;
  - the first connection shows the host key fingerprint to confirm. It is then pinned, and if it ever changes, HiveMind stops;
  - a command that changes or deletes things (or is not clearly read-only) asks first, showing the exact command and
    host. Only clearly reading commands (`ls`, `df`, `docker ps`, `systemctl status`…) run without asking after the yes;
  - the key goes to `ssh` in a private temporary file (0600, removed afterwards, also after a crash). An encrypted
    OpenSSH key goes to a private ssh-agent instead. The key never appears on a command line or in the sandboxed
    shell. `BatchMode`, no agent or port forwarding, a 2 minute limit and 64 KB of output.
- **A private key pasted into a message** (or attached as a file, put in a waiting message, sent through the API, or
  found in an older or edited message) is taken out before it is stored or sent to any model. It goes into the vault,
  and the message shows `[SSH key: name, in the vault]`. A shared link's guest's key is dropped, not kept.
- **A password typed in a normal message** works for that answer. With a cloud model you are told that it went to that
  provider. Afterwards a card offers **Move to the vault**, which also masks the password in the stored chat (text,
  events, summaries) and in the chat memory.
- Values from the vault are replaced by `[secret: name]` in tool output (also base64 and URL-encoded) before the AI,
  the chat or the logs get them.

**Only in your own chats on your own screen** (locked or unlocked). Never for shared links or guests, API tokens (apps,
HiveBot), scheduled runs, background jobs without you, or the nightly agent test.

## What it protects, and what not
Secrets are stored encrypted (AES-256-GCM) with the data folder's `secret.key`. Each secret is bound to its owner and
item, so a row copied to another item or user does not open. **Whoever has the whole data folder has `secret.key`
too, and so the vault.** Keep backups of the data folder as safe as the passwords themselves.

## For later
`services/vault.ts` has a `VaultProvider` interface, so a Bitwarden / Vaultwarden collection can be connected later.
That connection is not built yet.
