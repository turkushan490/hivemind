// R175: the guard every request of the chat's browser goes through (Obscura and Chromium both use it as their proxy).
// It resolves the host ONCE, refuses loopback, link-local, cloud-metadata and private (LAN) addresses, and then connects
// to exactly the address it checked: a redirect, a sub-request (image, script, fetch) and a DNS answer that changes
// between check and connect (DNS rebinding) can't reach the local network. Plain http and https (CONNECT) only.
import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import { blockedReason } from './net.js';

export interface GuardOptions {
  /** DNS (tests pass a fake one). Every address it gives must be allowed. */
  resolve?: (host: string) => Promise<string[]>;
  /** TEST ONLY: lets a fake site on this machine through (loopback is never allowed otherwise). */
  testAllow?: (ip: string, port: number) => boolean;
  /** A page on the owner's own network that he named himself: only this host (these ports) gets through, nothing else. */
  only?: { host: string; ports: number[] };
  /** Most bytes one connection may carry (a huge download can't fill the memory or the disk). */
  maxBytes?: number;
}

export interface Guard {
  /** http://127.0.0.1:<port> — the proxy address for the browsers. */
  url: string;
  port: number;
  /** The hosts it refused lately, newest last (the tools say which ones were blocked). */
  blocked: string[];
  /** How many it refused so far, and what it refused after such a point (still kept: the last 200). */
  mark(): number;
  since(mark: number): string[];
  close(): void;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** Ports a page may use: the web ones and the high ports sites run on (no SMTP, SSH, databases on 1–1023). */
const portOk = (port: number) => port === 80 || port === 443 || (port >= 1024 && port <= 65535);

/** The one address to connect to, or why not. Every address the host resolves to must be public. */
export async function pickAddress(host: string, port: number, o: GuardOptions = {}): Promise<{ ip: string } | { why: string }> {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return { why: 'no host' };
  if (!portOk(port)) return { why: `port ${port} is not a web port` };
  if (o.only && (h !== o.only.host || !o.only.ports.includes(port))) return { why: `a page of ${o.only.host} on your own network may only open itself` };
  const allowedTest = (ip: string) => !!o.testAllow?.(ip, port);
  if (/(^|\.)localhost\.?$/.test(h) && !allowedTest('127.0.0.1')) return { why: `${h} is this machine; to look at your own project's site use test_site with its project name` };
  let ips: string[];
  if (isIP(h)) ips = [h];
  else {
    if (!o.only && (!h.includes('.') || /\.(local|lan|internal|home|localdomain|intranet|corp)\.?$/.test(h))) return { why: `${h} is a local network name` };
    ips = await (o.resolve ?? defaultResolve)(h).catch(() => [] as string[]);
  }
  if (!ips.length) return { why: `can't find ${h}` };
  for (const ip of ips) {
    if (allowedTest(ip)) continue;
    const why = blockedReason(ip, !!o.only, 'the chat browser never opens the local network');
    if (why) return { why: `${h} points to ${why}` };
    // Multicast, broadcast and reserved ranges are not web sites either.
    const v4 = ip.match(/^(?:::ffff:)?(\d+)\.\d+\.\d+\.\d+$/i);
    if (v4 && Number(v4[1]) >= 224) return { why: `${h} points to a reserved address` };
  }
  return { ip: ips[0] };
}

export async function startGuard(o: GuardOptions = {}): Promise<Guard> {
  const blocked: string[] = [];
  let count = 0;
  const maxBytes = o.maxBytes ?? 60_000_000;
  const refuse = (host: string, why: string) => {
    blocked.push(`${host}: ${why}`);
    count++;
    if (blocked.length > 200) blocked.splice(0, blocked.length - 200);
  };
  const capped = (a: Socket, b: Socket) => {
    let n = 0;
    const count = (chunk: Buffer) => {
      n += chunk.length;
      if (n > maxBytes) {
        a.destroy();
        b.destroy();
      }
    };
    a.on('data', count);
    b.on('data', count);
  };

  // Plain http: the browser sends the full URL ("GET http://host/path").
  const onRequest = async (req: IncomingMessage, res: ServerResponse) => {
    let u: URL;
    try {
      u = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('Only proxy requests');
      return;
    }
    if (u.protocol !== 'http:') {
      res.writeHead(400).end('Only http and https');
      return;
    }
    const port = Number(u.port || 80);
    const got = await pickAddress(u.hostname, port, o);
    if ('why' in got) {
      refuse(u.host, got.why);
      res.writeHead(403, { 'content-type': 'text/plain' }).end(`Blocked by HiveMind: ${got.why}`);
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    headers.host = u.host;
    const up = httpRequest({ host: got.ip, port, method: req.method, path: `${u.pathname}${u.search}`, headers, setHost: false, timeout: 30_000 }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      let n = 0;
      r.on('data', (c: Buffer) => {
        n += c.length;
        if (n > maxBytes) r.destroy();
      });
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end('The site did not answer');
      else res.destroy();
    });
    req.on('error', () => up.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  };

  const server = createServer((req, res) => void onRequest(req, res).catch(() => res.destroy()));
  // https (and wss): a tunnel to the checked address.
  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    // From the start: a browser that hangs up during the DNS lookup must not bring HiveMind down.
    client.on('error', () => client.destroy());
    void (async () => {
      const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '');
      if (!m) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const port = Number(m[2]);
      const got = await pickAddress(m[1], port, o);
      if ('why' in got) {
        refuse(`${m[1]}:${port}`, got.why);
        client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by HiveMind: ${got.why}`);
        return;
      }
      const up = connect({ host: got.ip, port, timeout: 30_000 }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.setTimeout(0);
        capped(client, up);
        up.pipe(client);
        client.pipe(up);
      });
      up.on('timeout', () => up.destroy());
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
      if (client.destroyed) up.destroy();
    })().catch(() => client.destroy());
  });
  // ws:// upgrades over plain http are not needed for reading pages: refused.
  server.on('upgrade', (_req, socket: Socket) => {
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.on('clientError', (_e, socket: Socket) => socket.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, port, blocked, mark: () => count, since: (m) => (count > m ? blocked.slice(-(count - m)) : []), close: () => server.close() };
}
