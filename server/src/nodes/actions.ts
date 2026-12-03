import { checkUrl, hostOf, readCapped } from '../services/net.js';
import type { NodeContext, NodeDefinition, NodeInput } from './index.js';

/**
 * Action blocks: they do something outside HiveMind (Home Assistant, any HTTP endpoint, Discord)
 * and pass a readable result on. Every failure throws with a clear message, which the engine
 * shows on the block and stores in the Problems log.
 */

const TIMEOUT_MS = 30_000;
const MAX_TEXT = 100_000;
/** A webhook answer bigger than this is refused instead of read into memory. */
const MAX_BYTES = 5 * 1024 * 1024;

/** What flows into the block: the last answer wired in, else the question. */
const inputText = (ctx: NodeContext) => {
  const prev = ctx.inputs.filter((i) => i.type !== 'input');
  return prev.length ? prev[prev.length - 1].text : ctx.question;
};

const labelled = (inputs: NodeInput[]) =>
  inputs
    .filter((i) => i.type !== 'input')
    .map((i) => `### ${i.label}\n${i.text}`)
    .join('\n\n');

/** A template that is JSON (starts with "[" or "{", but not "{{"). */
const isJson = (tpl: string) => /^\s*(\[|\{(?!\{))/.test(tpl);

type Escape = 'json' | 'url' | 'none';

/**
 * Fills {{input}}, {{question}}, {{inputs}} and {{vars.name}}. A JSON template gets the values JSON-escaped,
 * so `{"message": "{{input}}"}` stays valid whatever the text contains; a URL gets them URL-encoded.
 */
export function fillTemplate(tpl: string, ctx: Pick<NodeContext, 'question' | 'inputs'> & Partial<Pick<NodeContext, 'vars'>>, escape: Escape = isJson(tpl) ? 'json' : 'none'): string {
  const values: Record<string, string> = {
    input: inputText(ctx as NodeContext),
    question: ctx.question,
    inputs: labelled(ctx.inputs),
  };
  return tpl.replace(/\{\{\s*(input|question|inputs|vars\.([a-zA-Z0-9_]{1,40}))\s*\}\}/g, (_, k: string, name?: string) => {
    // {{vars.name}}: a value sent with the run; unknown ones are empty.
    const v = name !== undefined ? (ctx.vars?.[name] ?? '') : values[k];
    return escape === 'json' ? JSON.stringify(v).slice(1, -1) : escape === 'url' ? encodeURIComponent(v.trim()) : v;
  });
}

/** fetch with a timeout that also stops when the run is cancelled. */
async function send(url: string, init: RequestInit, signal: AbortSignal | undefined, what: string): Promise<Response> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if (signal?.aborted) throw new Error('Cancelled');
    // Only the host goes into messages: the path or query can hold a token (Discord webhooks, ?key=…), and messages are stored.
    if (timeout.aborted) throw new Error(`${what} did not answer within ${TIMEOUT_MS / 1000} s (${hostOf(url)})`);
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`Can't reach ${what} at ${hostOf(url)}: ${cause?.code ?? cause?.message ?? (err as Error).message}`);
  }
}

/** Throws with the status and the start of the body when the answer is not 2xx. */
async function ensureOk(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
  const hint = res.status === 401 || res.status === 403 ? ' — check the token' : res.status === 404 ? ' — check the address / name' : '';
  throw new Error(`${what} answered HTTP ${res.status}${hint}${body ? `: ${body}` : ''}`);
}

const parseJson = (text: string, what: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${what} is not valid JSON after filling in the template: ${(err as Error).message}`);
  }
};

/** {"service": "light.turn_on", "data": {...}} from an AI answer (``` fences allowed), or undefined. */
export function serviceFromInput(text: string): { service: string; data: unknown } | undefined {
  const body = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/)?.[1] ?? text;
  try {
    const v = JSON.parse(body.trim()) as { service?: unknown; data?: unknown };
    if (typeof v?.service !== 'string') return undefined;
    return { service: v.service.trim(), data: v.data && typeof v.data === 'object' ? v.data : {} };
  } catch {
    return undefined;
  }
}

export interface HaState {
  entity_id: string;
  state: string;
  attributes?: Record<string, unknown>;
}

/** "light.kitchen (Kitchen): on — brightness 200, color_mode brightness" */
function describeState(s: HaState): string {
  const { friendly_name, ...attrs } = s.attributes ?? {};
  const extra = Object.entries(attrs)
    .filter(([, v]) => v !== null && (typeof v !== 'object' || Array.isArray(v)))
    .slice(0, 12)
    .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(',') : v}`)
    .join(', ');
  return `${s.entity_id}${friendly_name ? ` (${friendly_name})` : ''}: ${s.state}${extra ? ` — ${extra}` : ''}`;
}

/** Kinds of entities a voice command can switch, open, lock or set (sensors are read, not commanded). */
export const HA_DEVICE_DOMAINS = ['light', 'switch', 'lock', 'cover', 'climate', 'fan', 'media_player', 'scene', 'script', 'vacuum', 'button', 'input_boolean', 'valve', 'humidifier', 'water_heater', 'siren', 'alarm_control_panel'];

/** "lock.front_door (Front door): locked" per device of these domains, at most 400, sorted by kind then name. */
export function haDeviceLines(states: HaState[], domains: string[]): string[] {
  return states
    // Not HiveMind's own "run this workflow" buttons (the HiveMind integration in Home Assistant makes one per workflow).
    .filter((s) => domains.includes(s.entity_id.split('.')[0]) && s.state !== 'unavailable' && !/_hivemind_run_/.test(s.entity_id))
    .sort((a, b) => a.entity_id.localeCompare(b.entity_id))
    .slice(0, 400)
    .map((s) => {
      const name = s.attributes?.friendly_name;
      return `${s.entity_id}${typeof name === 'string' && name ? ` (${name})` : ''}: ${s.state}`;
    });
}

/** What a plain command asks: on / off / open / close (Dutch and English), or undefined. */
export function actionOf(request: string): 'on' | 'off' | 'open' | 'close' | undefined {
  const t = ` ${request.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ')} `;
  if (/ (uit|off|uitzetten|uitdoen|stop) /.test(t)) return 'off';
  if (/ (dicht|close|sluit|sluiten|omlaag|down) /.test(t)) return 'close';
  if (/ (open|openen|omhoog|up) /.test(t)) return 'open';
  if (/ (aan|on|aanzetten|aandoen|start) /.test(t)) return 'on';
  return undefined;
}

/**
 * A command simple enough to do without a model: an on/off/open/close word and one device whose name is clearly the
 * closest (most of its name is in the request, well ahead of the next one). Undefined when unsure: a model decides.
 */
export function directCommand(states: HaState[], request: string): { service: string; data: { entity_id: string } } | undefined {
  // A question about a device ("is the osan lamp on?", "staat de lamp aan?") is never a command: the model answers it
  // and switches nothing. A name in front ("Jev, is the lamp on") doesn't change that.
  const plain = request.trim().toLowerCase().replace(/^[\p{L}\d]+\s*[,:]\s*/u, '');
  if (/^(is|are|was|were|what|which|does|do|did|how|why|when|where|who|whats|what's|staat|staan|is|zijn|wat|welke|hoe|waarom|wanneer|waar|wie)\b/.test(plain)) return undefined;
  const act = actionOf(request);
  if (!act) return undefined;
  // Numbers ("op 21 graden", "50 procent") need a model.
  if (/\d/.test(request)) return undefined;
  const q = grams(request);
  const scored = states
    .map((s) => {
      const name = typeof s.attributes?.friendly_name === 'string' && s.attributes.friendly_name ? s.attributes.friendly_name : s.entity_id.split('.')[1].replace(/_/g, ' ');
      const g = grams(name);
      let hit = 0;
      for (const x of g) if (q.has(x)) hit++;
      return { s, cover: hit / (g.size || 1) };
    })
    .sort((a, b) => b.cover - a.cover);
  const [best, next] = scored;
  if (!best || best.cover < 0.4 || (next && best.cover - next.cover < 0.2)) return undefined;
  const domain = best.s.entity_id.split('.')[0];
  const services: Record<string, Partial<Record<'on' | 'off' | 'open' | 'close', string>>> = {
    light: { on: 'turn_on', off: 'turn_off' },
    switch: { on: 'turn_on', off: 'turn_off' },
    fan: { on: 'turn_on', off: 'turn_off' },
    input_boolean: { on: 'turn_on', off: 'turn_off' },
    media_player: { on: 'turn_on', off: 'turn_off' },
    siren: { on: 'turn_on', off: 'turn_off' },
    cover: { open: 'open_cover', close: 'close_cover', on: 'open_cover', off: 'close_cover' },
    valve: { open: 'open_valve', close: 'close_valve' },
    scene: { on: 'turn_on' },
    script: { on: 'turn_on' },
  };
  // Lights and switches also take "open"/"close" as on/off? No: only what fits the device.
  const svc = services[domain]?.[act];
  return svc ? { service: `${domain}.${svc}`, data: { entity_id: best.s.entity_id } } : undefined;
}

/** A question in Dutch? (a few common words) */
export const looksDutch = (t: string) => /\b(de|het|een|doe|zet|aan|uit|graag|alsjeblieft|verwarming|dicht|maak|mag|kun|wil)\b/i.test(t) && !/\b(the|turn|please|switch|set)\b/i.test(t);

/** "Osan kamer lamp staat nu uit." / "Thermostat is set to 21°." */
export function shortState(s: HaState, dutch: boolean): string {
  const name = (typeof s.attributes?.friendly_name === 'string' && s.attributes.friendly_name) || s.entity_id.split('.')[1].replace(/_/g, ' ');
  const domain = s.entity_id.split('.')[0];
  const temp = s.attributes?.temperature;
  if (domain === 'climate' && typeof temp === 'number') return dutch ? `${name} staat op ${temp}°.` : `${name} is set to ${temp}°.`;
  const nl: Record<string, string> = { on: 'staat nu aan', off: 'staat nu uit', open: 'is open', closed: 'is dicht', opening: 'gaat open', closing: 'gaat dicht', locked: 'zit op slot', unlocked: 'is van het slot', playing: 'speelt', paused: 'is gepauzeerd', idle: 'is klaar', heat: 'verwarmt', cool: 'koelt', cleaning: 'is aan het schoonmaken', docked: 'staat in het station' };
  const en: Record<string, string> = { on: 'is on now', off: 'is off now', open: 'is open', closed: 'is closed', opening: 'is opening', closing: 'is closing', locked: 'is locked', unlocked: 'is unlocked', playing: 'is playing', paused: 'is paused', idle: 'is idle', heat: 'is heating', cool: 'is cooling', cleaning: 'is cleaning', docked: 'is docked' };
  const word = (dutch ? nl : en)[s.state] ?? (dutch ? `staat op ${s.state}` : `is ${s.state}`);
  return `${name} ${word}.`;
}

/** Letter trigrams of a text, for "sounds like" matching ("osan kamer lamp" ~ "ocean camera lamp"). */
const grams = (t: string) => {
  const w = ` ${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const g = new Set<string>();
  for (let i = 0; i < w.length - 2; i++) g.add(w.slice(i, i + 3));
  return g;
};

/** The device lines whose id or name looks most like the request (letter trigrams, so misheard names still match). */
export function closestDevices(lines: string[], request: string, keep: number): string[] {
  const q = grams(request);
  if (!q.size) return lines.slice(0, keep);
  const score = (line: string) => {
    const label = line.replace(/:[^:]*$/, '').replace(/[._]/g, ' ');
    const g = grams(label);
    let hit = 0;
    for (const x of g) if (q.has(x)) hit++;
    return hit / Math.sqrt(g.size || 1);
  };
  return lines
    .map((l, i) => ({ l, i, s: score(l) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, keep)
    .map((x) => x.l);
}

export const ACTION_NODES: Record<'homeassistant' | 'haDirect' | 'webhook' | 'discord', NodeDefinition> = {
  homeassistant: {
    usesModel: false,
    async execute(ctx) {
      const ha = ctx.services.homeAssistant?.();
      if (!ha) throw new Error('Home Assistant is not connected: add its address and a long-lived token in Settings → Home Assistant');
      const headers = { authorization: `Bearer ${ha.token}`, 'content-type': 'application/json' };
      const c = ctx.node.config;

      // Assist: Home Assistant's own conversation agent does what the sentence says and answers in words.
      if (c.haOp === 'assist') {
        // A sentence template (e.g. "{{question}}" behind a Decide block) wins over the text wired in.
        const text = (c.body?.trim() ? fillTemplate(c.body, ctx, 'none') : inputText(ctx) || ctx.question).trim();
        if (!text) throw new Error('Nothing to ask Home Assistant: wire in a sentence like "turn on the kitchen lights"');
        ctx.progress('Asking Home Assistant…');
        const res = await send(
          `${ha.url}/api/conversation/process`,
          { method: 'POST', headers, body: JSON.stringify({ text: text.slice(0, 2000), language: c.haLanguage?.trim() || 'en' }) },
          ctx.signal,
          'Home Assistant',
        );
        if (!res.ok) throw new Error(`Home Assistant Assist answered HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
        const data = (await res.json().catch(() => ({}))) as { response?: { response_type?: string; speech?: { plain?: { speech?: string } } } };
        const speech = data.response?.speech?.plain?.speech?.trim() || '';
        const kind = data.response?.response_type ?? '';
        // "Sorry, I couldn't understand that" is an error, so the run shows what went wrong.
        if (kind === 'error') throw new Error(speech || 'Home Assistant did not understand that');
        ctx.progress(`Home Assistant: ${kind || 'done'}`);
        return speech || 'Done.';
      }

      // Devices: what this house has (lights, switches, locks, covers …), so a model can pick the right entity_id.
      if (c.haOp === 'devices') {
        ctx.progress('Reading your devices from Home Assistant…');
        const res = await send(`${ha.url}/api/states`, { headers }, ctx.signal, 'Home Assistant');
        await ensureOk(res, 'Home Assistant');
        const only = (c.entities ?? '').split(/[\s,]+/).map((d) => d.trim().replace(/\.$/, '')).filter(Boolean);
        const states = (await res.json()) as HaState[];
        const all = haDeviceLines(states, only.length ? only : HA_DEVICE_DOMAINS);
        // Direct: a plain "<device> on/off/open/close" needs no model — straight to the Home Assistant block after this one.
        if (c.haDirect) {
          const d = directCommand(states.filter((s) => (only.length ? only : HA_DEVICE_DOMAINS).includes(s.entity_id.split('.')[0]) && s.state !== 'unavailable'), ctx.question);
          const toHa = ctx.outgoing.filter((o) => o.type === 'homeassistant').map((o) => o.id);
          const toModel = ctx.outgoing.filter((o) => o.type !== 'homeassistant').map((o) => o.id);
          if (d && toHa.length) {
            ctx.choose(toHa);
            ctx.progress(`Direct: ${d.service} ${d.data.entity_id} (no model needed)`);
            return JSON.stringify({ service: d.service, data: d.data });
          }
          if (toModel.length) ctx.choose(toModel);
        }
        // A long list makes the model slow to read it: only the devices whose names sound most like the request.
        const keep = c.limit && c.limit > 0 ? c.limit : 25;
        const lines = all.length > keep ? closestDevices(all, ctx.question, keep) : all;
        ctx.progress(lines.length < all.length ? `${lines.length} of ${all.length} devices (closest to the request)` : `${lines.length} devices`);
        return lines.length ? lines.join('\n') : 'Home Assistant has no devices of these kinds.';
      }

      if ((c.haOp ?? 'state') === 'state') {
        const ids = fillTemplate(c.entities ?? '', ctx, 'none')
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (ids.length === 0) throw new Error('Name one or more entities to read, e.g. sensor.living_room_temperature');
        ctx.progress(`Reading ${ids.length === 1 ? ids[0] : `${ids.length} entities`}…`);
        const lines: string[] = [];
        for (const id of ids) {
          if (!/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(id)) throw new Error(`"${id}" is not an entity id (like light.kitchen)`);
          const res = await send(`${ha.url}/api/states/${id}`, { headers }, ctx.signal, 'Home Assistant');
          if (res.status === 404) throw new Error(`Home Assistant has no entity "${id}"`);
          await ensureOk(res, 'Home Assistant');
          lines.push(describeState((await res.json()) as HaState));
        }
        ctx.progress(ids.length === 1 ? lines[0].split(': ').slice(1).join(': ').slice(0, 60) : `Read ${ids.length} entities`);
        return lines.join('\n');
      }

      // No service set: an AI block before this one names it, as JSON {"service": "light.turn_on", "data": {...}}.
      const fromInput = c.service?.trim() ? undefined : serviceFromInput(inputText(ctx));
      const service = fromInput?.service ?? fillTemplate(c.service ?? '', ctx, 'none').trim();
      const m = service.match(/^([a-z0-9_]+)\.([a-z0-9_]+)$/i);
      if (!m) throw new Error(`Name the service as domain.service, e.g. light.turn_on${service ? ` (got "${service}")` : ' — or let the block before send {"service": "light.turn_on", "data": {…}}'}`);
      const data = fromInput ? fromInput.data : c.body?.trim() ? parseJson(fillTemplate(c.body, ctx, 'json'), 'The service data') : {};
      ctx.progress(`Calling ${service}…`);
      const res = await send(`${ha.url}/api/services/${m[1]}/${m[2]}`, { method: 'POST', headers, body: JSON.stringify(data) }, ctx.signal, 'Home Assistant');
      if (res.status === 400) {
        const body = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Home Assistant refused ${service}: ${body || 'bad service data'}`);
      }
      await ensureOk(res, 'Home Assistant');
      const changed = ((await res.json().catch(() => [])) as HaState[]) ?? [];
      ctx.progress(`Called ${service}${changed.length ? ` · ${changed.length} changed` : ''}`);
      // Short spoken feedback (voice): one sentence with the device's new state, no model needed.
      if (c.haShort) {
        const ids = ([] as unknown[]).concat((data as { entity_id?: unknown }).entity_id ?? []).filter((x): x is string => typeof x === 'string');
        let states = changed.filter((s) => !ids.length || ids.includes(s.entity_id));
        if (!states.length && ids.length) {
          await new Promise((r) => setTimeout(r, 700));
          states = [];
          for (const id of ids.slice(0, 5)) {
            const r = await send(`${ha.url}/api/states/${id}`, { headers }, ctx.signal, 'Home Assistant').catch(() => undefined);
            if (r?.ok) states.push((await r.json()) as HaState);
          }
        }
        const dutch = /^nl/i.test(c.haLanguage ?? '') || (!c.haLanguage && looksDutch(ctx.question));
        return states.length ? states.map((s) => shortState(s, dutch)).join(' ') : dutch ? 'Oké, gedaan.' : 'Okay, done.';
      }
      return changed.length ? `Called ${service}. Changed:\n${changed.map(describeState).join('\n')}` : `Called ${service}.`;
    },
  },

  // H7: a DIRECT Home Assistant block — read entity states, or call a service, straight from the block's own config.
  // No model and no "service from the block before" guessing: what the block is set to is exactly what it does.
  haDirect: {
    usesModel: false,
    async execute(ctx) {
      const ha = ctx.services.homeAssistant?.();
      if (!ha) throw new Error('Home Assistant is not connected: add its address and a long-lived token in Settings → Home Assistant');
      const headers = { authorization: `Bearer ${ha.token}`, 'content-type': 'application/json' };
      const c = ctx.node.config;
      const ids = fillTemplate(c.entities ?? '', ctx, 'none')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      // Read: the state of the named entities, as readable text.
      if ((c.haOp ?? 'state') === 'state') {
        if (ids.length === 0) throw new Error('Name one or more entities to read, e.g. sensor.living_room_temperature');
        ctx.progress(`Reading ${ids.length === 1 ? ids[0] : `${ids.length} entities`}…`);
        const lines: string[] = [];
        for (const id of ids) {
          if (!/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(id)) throw new Error(`"${id}" is not an entity id (like light.kitchen)`);
          const res = await send(`${ha.url}/api/states/${id}`, { headers }, ctx.signal, 'Home Assistant');
          if (res.status === 404) throw new Error(`Home Assistant has no entity "${id}"`);
          await ensureOk(res, 'Home Assistant');
          lines.push(describeState((await res.json()) as HaState));
        }
        ctx.progress(ids.length === 1 ? lines[0].split(': ').slice(1).join(': ').slice(0, 60) : `Read ${ids.length} entities`);
        return lines.join('\n');
      }

      // Call: the service named on the block, with the entity ids and any extra JSON data.
      const service = fillTemplate(c.service ?? '', ctx, 'none').trim();
      const m = service.match(/^([a-z0-9_]+)\.([a-z0-9_]+)$/i);
      if (!m) throw new Error(`Name the service as domain.service, e.g. light.turn_on${service ? ` (got "${service}")` : ''}`);
      const extra = c.body?.trim() ? parseJson(fillTemplate(c.body, ctx, 'json'), 'The service data') : {};
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('The service data must be a JSON object like {"brightness_pct": 60}');
      const data: Record<string, unknown> = { ...(extra as Record<string, unknown>) };
      // The entities field fills in entity_id when the data doesn't already set it.
      if (ids.length && data.entity_id === undefined) data.entity_id = ids.length === 1 ? ids[0] : ids;
      ctx.progress(`Calling ${service}…`);
      const res = await send(`${ha.url}/api/services/${m[1]}/${m[2]}`, { method: 'POST', headers, body: JSON.stringify(data) }, ctx.signal, 'Home Assistant');
      if (res.status === 400) {
        const body = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Home Assistant refused ${service}: ${body || 'bad service data'}`);
      }
      await ensureOk(res, 'Home Assistant');
      const changed = ((await res.json().catch(() => [])) as HaState[]) ?? [];
      ctx.progress(`Called ${service}${changed.length ? ` · ${changed.length} changed` : ''}`);
      // Short spoken feedback (voice): one sentence with the device's new state, no model needed.
      if (c.haShort) {
        const idList = ([] as unknown[]).concat((data.entity_id as unknown) ?? []).filter((x): x is string => typeof x === 'string');
        let states = changed.filter((s) => !idList.length || idList.includes(s.entity_id));
        if (!states.length && idList.length) {
          await new Promise((r) => setTimeout(r, 700));
          states = [];
          for (const id of idList.slice(0, 5)) {
            const r = await send(`${ha.url}/api/states/${id}`, { headers }, ctx.signal, 'Home Assistant').catch(() => undefined);
            if (r?.ok) states.push((await r.json()) as HaState);
          }
        }
        const dutch = /^nl/i.test(c.haLanguage ?? '') || (!c.haLanguage && looksDutch(ctx.question));
        return states.length ? states.map((s) => shortState(s, dutch)).join(' ') : dutch ? 'Oké, gedaan.' : 'Okay, done.';
      }
      return changed.length ? `Called ${service}. Changed:\n${changed.map(describeState).join('\n')}` : `Called ${service}.`;
    },
  },

  webhook: {
    usesModel: false,
    async execute(ctx) {
      const c = ctx.node.config;
      const url = fillTemplate(c.url ?? '', ctx, 'url').trim();
      if (!/^https?:\/\/\S+$/i.test(url)) throw new Error(url ? `"${url}" is not an http(s) address` : 'Fill in the URL to call');
      const method = c.method ?? 'POST';
      const headers: Record<string, string> = {};
      for (const line of (c.headers ?? '').split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = fillTemplate(line.slice(i + 1), ctx, 'none').replace(/[\r\n]+/g, ' ').trim();
        else if (line.trim()) throw new Error(`Header line "${line.trim()}" needs the form Name: value`);
      }
      let body: string | undefined;
      if (method !== 'GET') {
        // No template: send what flows in, as JSON.
        const tpl = c.body ?? '{"text": "{{input}}", "question": "{{question}}"}';
        body = fillTemplate(tpl, ctx);
        if (isJson(tpl)) {
          parseJson(body, 'The body');
          headers['content-type'] ??= 'application/json';
        } else headers['content-type'] ??= 'text/plain; charset=utf-8';
      }
      // No calls into loopback / cloud metadata, and none into the LAN when BLOCK_PRIVATE_ADDRESSES is on or a
      // non-admin runs it (ComfyUI's /history and /view would hand out every picture).
      await checkUrl(url, 'The webhook URL', { noPrivate: !ctx.services.lanAllowed });
      ctx.progress(`${method} ${new URL(url).host}…`);
      const res = await send(url, { method, headers, body, redirect: 'manual' }, ctx.signal, new URL(url).host);
      if (res.status >= 300 && res.status < 400) throw new Error(`${new URL(url).host} answered with a redirect (HTTP ${res.status}); use the final address`);
      await ensureOk(res, new URL(url).host);
      let text = (await readCapped(res, MAX_BYTES, `The answer of ${new URL(url).host}`)).toString('utf8');
      // Pretty JSON reads better for the next model.
      if ((res.headers.get('content-type') ?? '').includes('json')) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {}
      }
      ctx.progress(`HTTP ${res.status}${text ? ` · ${text.length.toLocaleString('en')} chars` : ''}`);
      return text.slice(0, MAX_TEXT) || `HTTP ${res.status} (empty answer)`;
    },
  },

  discord: {
    usesModel: false,
    async execute(ctx) {
      const c = ctx.node.config;
      const url = (c.url ?? '').trim();
      if (!/^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+$/i.test(url))
        throw new Error(url ? 'That is not a Discord webhook URL (https://discord.com/api/webhooks/…)' : 'Paste the Discord webhook URL (channel settings → Integrations → Webhooks)');
      const message = fillTemplate(c.body ?? '{{input}}', ctx, 'none').trim();
      if (!message) throw new Error('The message is empty');
      // Discord takes 2000 characters per message: longer answers go as several.
      const parts = message.match(/[\s\S]{1,1990}(?=\s|$)|[\s\S]{1,1990}/g) ?? [message];
      for (let i = 0; i < parts.length; i++) {
        ctx.progress(parts.length > 1 ? `Sending ${i + 1} of ${parts.length}…` : 'Sending to Discord…');
        const res = await send(
          `${url}${url.includes('?') ? '&' : '?'}wait=true`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: parts[i].trim(), allowed_mentions: { parse: [] } }) },
          ctx.signal,
          'Discord',
        );
        await ensureOk(res, 'Discord');
      }
      ctx.progress(`Sent to Discord${parts.length > 1 ? ` (${parts.length} messages)` : ''}`);
      return message;
    },
  },
};
