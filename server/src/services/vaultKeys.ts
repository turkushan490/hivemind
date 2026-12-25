// R179: SSH keys for the vault: read a pasted or uploaded private key (OpenSSH or PEM), check it, give its public key and
// SHA256 fingerprint (the same one `ssh-keygen -lf` shows), make a new ed25519 key, and find private key blocks in text so
// they can be taken out of a chat message before it is stored or sent to a model. Pure JS (node:crypto), no ssh-keygen.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

/** A private key block in text: `-----BEGIN … PRIVATE KEY-----` … `-----END … PRIVATE KEY-----`. */
export const KEY_BLOCK = /-----BEGIN ([A-Z0-9]+(?: [A-Z0-9]+)* )?PRIVATE KEY-----[\s\S]*?-----END \1?PRIVATE KEY-----/g;
/** The start of a block whose end is missing (cut off while pasting): the rest of that block is taken out too. */
const LONE_BEGIN = /-----BEGIN ([A-Z0-9]+(?: [A-Z0-9]+)* )?PRIVATE KEY-----(?:[ \t]*(?:\r?\n|\\r?\\n)[A-Za-z0-9+/=:, \t-]*)*/g;

export const hasKeyBlock = (text: string | null | undefined): boolean => !!text && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);

export interface ParsedKey {
  /** ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256, … */
  type: string;
  /** One line, as in authorized_keys: `<type> <base64> <comment?>`. */
  publicKey: string;
  /** `SHA256:…` of the public key blob. */
  fingerprint: string;
  format: 'openssh' | 'pem';
  /** Needs a passphrase to be used. */
  encrypted: boolean;
  comment?: string;
  bits?: number;
}

export class KeyError extends Error {
  statusCode = 400;
}

// ---- SSH wire format -----------------------------------------------------------------------------------------------
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const sshString = (b: Buffer | string) => {
  const buf = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  return Buffer.concat([u32(buf.length), buf]);
};
const mpint = (raw: Buffer) => {
  let i = 0;
  while (i < raw.length - 1 && raw[i] === 0) i++;
  let b = raw.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return sshString(b);
};

class Reader {
  constructor(
    private b: Buffer,
    private o = 0,
  ) {}
  get left() {
    return this.b.length - this.o;
  }
  u32(): number {
    if (this.left < 4) throw new KeyError('The key is cut off or damaged');
    const n = this.b.readUInt32BE(this.o);
    this.o += 4;
    return n;
  }
  bytes(): Buffer {
    const n = this.u32();
    if (n > this.left) throw new KeyError('The key is cut off or damaged');
    const out = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return out;
  }
  str(): string {
    return this.bytes().toString('utf8');
  }
}

/** `SHA256:` + unpadded base64 of the blob's sha256, like OpenSSH prints it. */
export const blobFingerprint = (blob: Buffer) => `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;

/** The fingerprint of a public key line (`ssh-ed25519 AAAA… comment`, or a known_hosts line with the host first). */
export function publicKeyFingerprint(line: string): string {
  const parts = line.trim().split(/\s+/);
  const i = parts.findIndex((p) => /^(ssh-|ecdsa-|sk-)/.test(p));
  if (i < 0 || !parts[i + 1]) throw new KeyError('That is not an SSH public key');
  const blob = Buffer.from(parts[i + 1], 'base64');
  const type = new Reader(blob).str();
  if (type !== parts[i]) throw new KeyError('That SSH public key is damaged');
  return blobFingerprint(blob);
}

const CURVE: Record<string, string> = { 'P-256': 'nistp256', 'P-384': 'nistp384', 'P-521': 'nistp521' };

/** The public key blob of a node KeyObject (RSA, ed25519 or ECDSA). */
function blobOf(key: KeyObject): { type: string; blob: Buffer; bits?: number } {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  const jwk = pub.export({ format: 'jwk' }) as { kty: string; crv?: string; x?: string; y?: string; n?: string; e?: string };
  const b = (s?: string) => Buffer.from(s ?? '', 'base64url');
  if (pub.asymmetricKeyType === 'ed25519') return { type: 'ssh-ed25519', blob: Buffer.concat([sshString('ssh-ed25519'), sshString(b(jwk.x))]) };
  if (pub.asymmetricKeyType === 'rsa') {
    const n = b(jwk.n);
    return { type: 'ssh-rsa', blob: Buffer.concat([sshString('ssh-rsa'), mpint(b(jwk.e)), mpint(n)]), bits: n.length * 8 };
  }
  if (pub.asymmetricKeyType === 'ec' && jwk.crv && CURVE[jwk.crv]) {
    const curve = CURVE[jwk.crv];
    const type = `ecdsa-sha2-${curve}`;
    return { type, blob: Buffer.concat([sshString(type), sshString(curve), sshString(Buffer.concat([Buffer.from([4]), b(jwk.x), b(jwk.y)]))]) };
  }
  throw new KeyError(`This kind of key (${pub.asymmetricKeyType}) is not supported: use ed25519, RSA or ECDSA`);
}

/** Text between the markers, as bytes (also when the newlines came JSON-escaped as `\n`). */
function pemBody(block: string): { label: string; body: Buffer } {
  const clean = block.replace(/\\r/g, '').replace(/\\n/g, '\n').trim();
  const m = clean.match(/^-----BEGIN ([A-Z0-9 ]+)-----\s*([\s\S]*?)\s*-----END \1-----$/);
  if (!m) throw new KeyError('The key has no matching BEGIN and END lines');
  const b64 = m[2].replace(/^[A-Za-z-]+:.*$/gm, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) throw new KeyError('The key has characters that do not belong in it');
  return { label: m[1], body: Buffer.from(b64, 'base64') };
}

const MAGIC = Buffer.from('openssh-key-v1\0', 'latin1');

/** Reads a private key (OpenSSH or PEM). A passphrase is needed only to check an encrypted PEM key. */
export function parsePrivateKey(text: string, passphrase?: string): ParsedKey {
  const block = normalizeKey(text);
  const { label, body } = pemBody(block);
  if (label === 'OPENSSH PRIVATE KEY') {
    if (!body.subarray(0, MAGIC.length).equals(MAGIC)) throw new KeyError('This OpenSSH key is damaged');
    const r = new Reader(body, MAGIC.length);
    const cipher = r.str();
    r.str(); // kdf name
    r.bytes(); // kdf options
    const n = r.u32();
    if (n !== 1) throw new KeyError('A file with more than one key: paste one key at a time');
    const blob = r.bytes();
    const priv = r.bytes();
    const type = new Reader(blob).str();
    let comment: string | undefined;
    if (cipher === 'none') {
      const p = new Reader(priv);
      if (p.u32() !== p.u32()) throw new KeyError('This OpenSSH key is damaged (its check numbers differ)');
      if (p.str() !== type) throw new KeyError('This OpenSSH key is damaged');
      const fields = type === 'ssh-ed25519' ? 2 : type === 'ssh-rsa' ? 6 : type.startsWith('ecdsa-') ? 3 : -1;
      if (fields < 0) throw new KeyError(`This kind of key (${type}) is not supported: use ed25519, RSA or ECDSA`);
      for (let i = 0; i < fields; i++) p.bytes();
      comment = p.left >= 4 ? p.str() || undefined : undefined;
    }
    let bits: number | undefined;
    if (type === 'ssh-rsa') {
      const q = new Reader(blob);
      q.str();
      q.bytes();
      const nn = q.bytes();
      bits = (nn[0] === 0 ? nn.length - 1 : nn.length) * 8;
    }
    const publicKey = `${type} ${blob.toString('base64')}${comment ? ` ${comment}` : ''}`;
    return { type, publicKey, fingerprint: blobFingerprint(blob), format: 'openssh', encrypted: cipher !== 'none', ...(comment && { comment }), ...(bits && { bits }) };
  }
  if (!/^(RSA |EC |ENCRYPTED )?PRIVATE KEY$/.test(label)) throw new KeyError(`"${label}" is not a private key HiveMind can use`);
  const encrypted = label === 'ENCRYPTED PRIVATE KEY' || /Proc-Type:\s*4,ENCRYPTED/.test(block);
  if (encrypted && !passphrase) throw new KeyError('This key is protected with a passphrase: give the passphrase too');
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: block, format: 'pem', ...(passphrase && { passphrase }) });
  } catch (e) {
    throw new KeyError(encrypted ? 'The passphrase is wrong, or the key is damaged' : `The key could not be read: ${(e as Error).message}`);
  }
  const { type, blob, bits } = blobOf(key);
  return { type, publicKey: `${type} ${blob.toString('base64')}`, fingerprint: blobFingerprint(blob), format: 'pem', encrypted, ...(bits && { bits }) };
}

/** One key block with plain newlines and nothing around it. */
export function normalizeKey(text: string): string {
  const t = text.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\r\n?/g, '\n');
  const m = t.match(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/);
  if (!m) throw new KeyError('No private key found: it starts with -----BEGIN … PRIVATE KEY-----');
  return `${m[0].trim()}\n`;
}

/** OpenSSH's own file format (openssh-key-v1, not encrypted) for an ed25519 key from its 32-byte seed and public key. */
function opensshEd25519(seed: Buffer, pub: Buffer, comment: string): string {
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4);
  let priv = Buffer.concat([check, check, sshString('ssh-ed25519'), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(comment)]);
  const pad: number[] = [];
  for (let i = 1; (priv.length + pad.length) % 8; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);
  const all = Buffer.concat([MAGIC, sshString('none'), sshString('none'), sshString(''), u32(1), sshString(blob), sshString(priv)]);
  const lines = all.toString('base64').match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** A new ed25519 key pair, in OpenSSH format. */
export function generateEd25519(comment = 'hivemind'): { privateKey: string } & ParsedKey {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string };
  const text = opensshEd25519(Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url'), comment.replace(/[^\w.@ -]/g, '').slice(0, 60));
  return { privateKey: text, ...parsePrivateKey(text) };
}

/**
 * The key as a file the `ssh` command reads without a passphrase: OpenSSH keys that are not encrypted and RSA/ECDSA PEM
 * keys as they are; an encrypted PEM key decrypted here (with its passphrase); an ed25519 PEM key in OpenSSH's format.
 * undefined: an encrypted OpenSSH key (only ssh-agent can open it: see vaultSsh.ts).
 */
export function keyForSsh(text: string, passphrase?: string): string | undefined {
  const block = normalizeKey(text);
  const parsed = parsePrivateKey(block, passphrase);
  if (parsed.format === 'openssh') return parsed.encrypted ? undefined : block;
  const key = createPrivateKey({ key: block, format: 'pem', ...(passphrase && { passphrase }) });
  if (key.asymmetricKeyType === 'ed25519') {
    const jwk = key.export({ format: 'jwk' }) as { d: string; x: string };
    return opensshEd25519(Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url'), parsed.comment ?? '');
  }
  return parsed.encrypted ? (key.export({ format: 'pem', type: 'pkcs8' }) as string) : block;
}

/** Every complete private key block in a text, in order. */
export function findKeyBlocks(text: string): string[] {
  return text.match(KEY_BLOCK) ?? [];
}

/**
 * Takes every private key block out of a text: complete blocks become `replace(block)`, a block whose end is missing
 * becomes `[private key removed]`. Returns the new text and the complete blocks.
 */
export function cutKeyBlocks(text: string, replace: (block: string) => string): { text: string; blocks: string[] } {
  if (!hasKeyBlock(text)) return { text, blocks: [] };
  const blocks: string[] = [];
  let out = text.replace(KEY_BLOCK, (b) => {
    blocks.push(b);
    return replace(b);
  });
  if (hasKeyBlock(out)) out = out.replace(LONE_BEGIN, '[private key removed]');
  return { text: out, blocks };
}
