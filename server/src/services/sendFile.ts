// R301: a file that is sent in parts when the browser asks for a part: without it a phone does not play a film at all.
import { createReadStream } from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** The part a Range header asks for; 'bad' = outside the file, undefined = send all of it. */
export function rangeOf(header: string | undefined, size: number): { start: number; end: number } | 'bad' | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return start >= size || start > end ? 'bad' : { start, end };
}

export function sendFile(req: FastifyRequest, reply: FastifyReply, full: string, size: number) {
  reply.header('accept-ranges', 'bytes');
  const r = rangeOf(req.headers.range, size);
  if (r === 'bad') return reply.code(416).header('content-range', `bytes */${size}`).header('content-length', 0).send('');
  if (!r) return reply.header('content-length', size).send(createReadStream(full));
  return reply.code(206).header('content-range', `bytes ${r.start}-${r.end}/${size}`).header('content-length', r.end - r.start + 1).send(createReadStream(full, r));
}
