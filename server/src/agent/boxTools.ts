// R293: the tools in the tool box (toolBox.ts): facts from public services without a key, and work on the files of this
// chat (sound, video, pictures, charts, zip). Only fixed public addresses, only files of this chat, everything with a limit.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chat } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { findChatFile, saveInChatFolder } from '../services/chatFolder.js';
import { readOwnFile, safePath } from '../services/files.js';
import { isOutside, isTextPath, projectTree, readProjectText } from '../services/projects.js';
import { createZip, readZip } from '../services/zip.js';
import type { AgentTool, ChatPicture } from './chatAgent.js';

type Json = Record<string, any>;
export interface BoxOpts {
  user: User;
  chat: Pick<Chat, 'id' | 'lock'>;
  chatPictures: ChatPicture[];
  project: (v: unknown) => { id: string; name: string };
  lookAt?: (images: Buffer[], question: string, signal: AbortSignal) => Promise<string>;
  /** Speech to text of a recording. */
  hear?: (audio: Buffer, language?: string) => Promise<string>;
  /** Tests pass a stand-in. */
  get?: (url: string, signal: AbortSignal) => Promise<{ status: number; body: string }>;
  now?: () => Date;
}

const S = { type: 'string' } as const;
const N = { type: 'number' } as const;
const str = (v: unknown, what: string): string => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  if (!s) throw new Error(`Give ${what}`);
  return s;
};
const num = (v: unknown, what: string): number => {
  const s = String(v ?? '').trim();
  const n = s ? Number(/^-?\d+,\d{1,2}$/.test(s) ? s.replace(',', '.') : s) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number`);
  return n;
};
const round = (n: number, d = 4) => String(Number(n.toPrecision(Math.max(d, 1 + Math.floor(Math.log10(Math.abs(n) || 1)) + 3))));

// ---- Units -----------------------------------------------------------------------------------------------------------
const UNITS: Record<string, Record<string, number>> = {
  length: { mm: 0.001, cm: 0.01, dm: 0.1, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, nmi: 1852 },
  weight: { mg: 1e-6, g: 0.001, kg: 1, t: 1000, oz: 0.028349523125, lb: 0.45359237, st: 6.35029318 },
  volume: { ml: 0.001, cl: 0.01, dl: 0.1, l: 1, m3: 1000, cm3: 0.001, tsp: 0.00492892159375, tbsp: 0.01478676478125, cup: 0.2365882365, floz: 0.0295735295625, pt: 0.473176473, qt: 0.946352946, gal: 3.785411784, galuk: 4.54609 },
  area: { mm2: 1e-6, cm2: 1e-4, m2: 1, ha: 1e4, km2: 1e6, ft2: 0.09290304, acre: 4046.8564224, mi2: 2589988.110336 },
  speed: { 'm/s': 1, 'km/h': 1 / 3.6, mph: 0.44704, kn: 1852 / 3600 },
  time: { ms: 0.001, s: 1, min: 60, h: 3600, day: 86400, week: 604800 },
  data: { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 },
  energy: { j: 1, kj: 1e3, cal: 4.184, kcal: 4184, wh: 3600, kwh: 3.6e6 },
  power: { w: 1, kw: 1e3, hp: 745.6998715822702, pk: 735.49875 },
  pressure: { pa: 1, kpa: 1e3, bar: 1e5, psi: 6894.757293168, atm: 101325 },
};
const ALIAS: Record<string, string> = {
  inch: 'in', inches: 'in', '"': 'in', foot: 'ft', feet: 'ft', yard: 'yd', yards: 'yd', mile: 'mi', miles: 'mi', mijl: 'mi', meter: 'm', meters: 'm', metre: 'm', metres: 'm', centimeter: 'cm', centimeters: 'cm', millimeter: 'mm', millimeters: 'mm', kilometer: 'km', kilometers: 'km',
  gram: 'g', grams: 'g', kilo: 'kg', kilogram: 'kg', kilograms: 'kg', ton: 't', tonne: 't', ounce: 'oz', ounces: 'oz', pound: 'lb', pounds: 'lb', lbs: 'lb', stone: 'st',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l', cups: 'cup', teaspoon: 'tsp', tablespoon: 'tbsp', gallon: 'gal', gallons: 'gal', 'fl oz': 'floz', pint: 'pt', quart: 'qt', 'm³': 'm3', 'cm³': 'cm3', 'm²': 'm2', 'cm²': 'cm2', 'km²': 'km2', hectare: 'ha', acres: 'acre',
  kmh: 'km/h', kph: 'km/h', 'km/u': 'km/h', knots: 'kn', knot: 'kn', hour: 'h', hours: 'h', uur: 'h', minute: 'min', minutes: 'min', second: 's', seconds: 's', days: 'day', dag: 'day', dagen: 'day', weeks: 'week', byte: 'b', bytes: 'b',
  celsius: 'c', '°c': 'c', fahrenheit: 'f', '°f': 'f', kelvin: 'k',
};
const unit = (v: unknown) => {
  const u = str(v, 'the unit').toLowerCase();
  return ALIAS[u] ?? u;
};
export function convertUnits(value: number, from: string, to: string): number {
  const [a, b] = [unit(from), unit(to)];
  const temp = ['c', 'f', 'k'];
  if (temp.includes(a) && temp.includes(b)) {
    const c = a === 'c' ? value : a === 'f' ? ((value - 32) * 5) / 9 : value - 273.15;
    return b === 'c' ? c : b === 'f' ? (c * 9) / 5 + 32 : c + 273.15;
  }
  for (const list of Object.values(UNITS)) if (a in list && b in list) return (value * list[a]) / list[b];
  const kind = (u: string) => Object.keys(UNITS).find((k) => u in UNITS[k]);
  throw new Error(kind(a) && kind(b) ? `${from} is a ${kind(a)} and ${to} a ${kind(b)}: they cannot be converted` : `Unknown unit "${kind(a) || temp.includes(a) ? to : from}". Known: ${Object.values(UNITS).flatMap((l) => Object.keys(l)).join(', ')}, c, f, k`);
}

// ---- Dates -----------------------------------------------------------------------------------------------------------
const day = (v: unknown, now: Date): Date => {
  const s = str(v, 'a date (YYYY-MM-DD)').toLowerCase();
  const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  if (/^(today|now|vandaag)$/.test(s)) return today;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  const eu = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]].map(Number) : eu ? [eu[3], eu[2], eu[1]].map(Number) : [];
  const out = new Date(Date.UTC(y ?? NaN, (m ?? 0) - 1, d));
  if (y === undefined || out.getUTCMonth() !== m! - 1 || out.getUTCDate() !== d) throw new Error(`"${s}" is no real date: write YYYY-MM-DD`);
  return out;
};
const iso = (d: Date) => d.toISOString().slice(0, 10);
const weekday = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
const weekNo = (d: Date) => {
  const t = new Date(d);
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
};

// ---- Lines that differ -----------------------------------------------------------------------------------------------
export function lineDiff(a: string, b: string): string[] {
  const [x, y] = [a.split(/\r?\n/), b.split(/\r?\n/)];
  if (x.length * y.length > 9_000_000) throw new Error('Too long to compare: at most about 3,000 lines each');
  const L = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: string[] = [];
  let [i, j] = [0, 0];
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) (i++, j++);
    else if (j >= y.length || (i < x.length && L[i + 1][j] >= L[i][j + 1])) out.push(`- ${i + 1}: ${x[i++]}`);
    else out.push(`+ ${j + 1}: ${y[j++]}`);
  }
  return out;
}

// ---- Programs --------------------------------------------------------------------------------------------------------
/** Runs a program without a shell. Its error text comes back in plain words. */
function run(bin: string, args: string[], signal: AbortSignal, o: { input?: string; ms?: number } = {}): Promise<string> {
  return new Promise((res, rej) => {
    const c = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(o.ms ?? 180_000)]) });
    let [out, err] = ['', ''];
    c.stdout.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-400_000)));
    c.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    c.stdin.on('error', () => {});
    c.stdin.end(o.input ?? '');
    c.on('error', (e) => rej(new Error(signal.aborted ? 'Stopped' : (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin} is not in this build` : e.name === 'AbortError' || e.name === 'TimeoutError' ? 'It took too long and was stopped: take a shorter piece' : e.message)));
    c.on('close', (code) => (code === 0 ? res(out) : rej(new Error(err.trim().split('\n').slice(-3).join(' ').slice(0, 400) || `${bin} stopped with code ${code}`))));
  });
}
const FFMPEG = () => process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE = () => process.env.FFPROBE_BIN || 'ffprobe';
const MEDIA = /\.(mp4|m4v|mov|mkv|webm|avi|mp3|wav|flac|ogg|opus|m4a|aac|gif|png|jpe?g|webp)$/i;
/** Never a playlist or a list of files: those could name other files on the disk. */
const SAFE_IN = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,flac,ogg,aac,gif,png_pipe,jpeg_pipe,webp_pipe,image2'];
/** "1:23.5" or 83.5 → seconds. */
export const seconds = (v: unknown, what: string): number => {
  const p = String(v ?? '').trim().split(':').map(Number);
  if (!p.length || p.length > 3 || p.some((x) => !Number.isFinite(x) || x < 0) || String(v ?? '').trim() === '') throw new Error(`${what}: write seconds or m:ss`);
  return p.reduce((n, x) => n * 60 + x, 0);
};

const CHART = `
import json,sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
j=json.load(sys.stdin)
C=["#2f81f7","#e3892b","#3fb950","#db61a2","#a371f7","#d29922","#39c5cf","#f85149"]
plt.rcParams.update({"font.size":12,"axes.edgecolor":"#8b949e","axes.spines.top":False,"axes.spines.right":False})
f,a=plt.subplots(figsize=(10,5.6),dpi=130)
L=j["labels"];S=j["series"];k=j["kind"]
if k=="pie":
    a.pie(S[0]["values"],labels=L,colors=C*9,autopct="%1.0f%%",startangle=90,counterclock=False,wedgeprops={"linewidth":1.5,"edgecolor":"white"})
elif k=="line":
    for i,s in enumerate(S): a.plot(range(len(L)),s["values"],marker="o" if len(L)<=30 else None,lw=2.4,color=C[i%8],label=s["name"])
else:
    n=len(S);w=.8/n
    for i,s in enumerate(S):
        p=[x+(i-(n-1)/2)*w for x in range(len(L))]
        b=a.bar(p,s["values"],w*.94,color=C[i%8],label=s["name"])
        if n*len(L)<=24: a.bar_label(b,fmt=lambda v:f"{v:g}",padding=2,fontsize=10)
if k!="pie":
    st=max(1,len(L)//24);t=list(range(0,len(L),st))
    long=max(len(str(x)) for x in L)*len(t)>90
    a.set_xticks(t,[L[i] for i in t],rotation=35 if long else 0,ha="right" if long else "center")
    a.grid(axis="y",color="#d0d7de",lw=.7);a.set_axisbelow(True)
    if j.get("unit"): a.set_ylabel(j["unit"])
    if len(S)>1: a.legend(frameon=False)
if j.get("title"): a.set_title(j["title"],fontsize=15,pad=14)
f.tight_layout();f.savefig(j["out"])
`;

const WMO: Record<number, string> = { 0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers', 82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail' };

async function plainGet(url: string, signal: AbortSignal) {
  const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), headers: { 'user-agent': 'HiveMind', accept: 'application/json, application/xml, text/*' } });
  return { status: r.status, body: (await r.text()).slice(0, 3_000_000) };
}

export function boxTools(o: BoxOpts): AgentTool[] {
  const now = o.now ?? (() => new Date());
  const q = encodeURIComponent;
  const text = async (url: string, signal: AbortSignal, none: string): Promise<string> => {
    const host = new URL(url).host;
    const r = await (o.get ?? plainGet)(url, signal).catch((e: Error) => {
      throw new Error(signal.aborted ? 'Stopped' : `${host} does not answer (${e.message}). Use search_web instead`);
    });
    if (r.status === 404 || r.status === 422) throw new Error(none);
    if (r.status === 403 || r.status === 429) throw new Error(`${host} lets nobody in for now (too many questions). Use search_web instead, do not try again`);
    if (r.status >= 400) throw new Error(`${host} answered HTTP ${r.status}. Use search_web instead`);
    return r.body;
  };
  const json = async (url: string, signal: AbortSignal, none: string): Promise<Json> => JSON.parse(await text(url, signal, none)) as Json;
  const place = async (v: unknown, signal: AbortSignal): Promise<Json> => {
    const name = str(v, 'the place');
    const [city, land] = name.split(',').map((x) => x.trim());
    const got = ((await json(`https://geocoding-api.open-meteo.com/v1/search?name=${q(city)}&count=10&language=en`, signal, `No place "${name}"`)).results ?? []) as Json[];
    const hit = (land && got.find((g) => [g.country, g.country_code, g.admin1].some((x) => String(x ?? '').toLowerCase() === land.toLowerCase()))) || got[0];
    if (!hit) throw new Error(`No place called "${name}": give the city, or "city, country"`);
    return hit;
  };
  const where = (p: Json) => [p.name, p.admin1, p.country].filter(Boolean).join(', ');
  const file = (v: unknown, kinds = MEDIA) => {
    const f = findChatFile(o.chat.id, str(v, 'the file of this chat'));
    if (!kinds.test(f.name)) throw new Error(`${f.name} is not the right kind of file for this`);
    return { ...f, full: safePath(f.path) };
  };
  const link = (rel: string) => `/api/files/raw?path=${q(rel).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
  const save = (name: string, data: Buffer) => {
    const rel = saveInChatFolder(o.user.id, o.chat, name, data, { sub: 'made' });
    const file = rel.split('/').pop()!;
    return { rel, said: `Made ${file} (${Math.max(1, Math.round(data.length / 1024))} KB) in Chat files: [${file}](${link(rel)})`, link: link(rel) };
  };
  const inTmp = async <T>(work: (dir: string) => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(tmpdir(), 'hm-box-'));
    try {
      return await work(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const probe = async (path: string, signal: AbortSignal) => JSON.parse(await run(FFPROBE(), ['-v', 'error', ...SAFE_IN, '-show_format', '-show_streams', '-of', 'json', path], signal, { ms: 20_000 }).catch((e: Error) => {
      throw /not in this build|Stopped|too long/.test(e.message) ? e : new Error('This is no video, sound or picture file that can be read (damaged, or something else under that name)');
    })) as { format: Json; streams: Json[] };
  const picture = (v: unknown): Buffer => {
    const n = Number(v);
    const p = Number.isInteger(n) ? o.chatPictures.find((x) => x.n === n) : undefined;
    return readOwnFile(o.user, p ? p.path : file(v, /\.(png|jpe?g|webp|gif)$/i).path, { run: true });
  };
  const t = (name: string, brief: string, description: string, properties: Json, required: string[], label: (a: Json) => string, go: AgentTool['run']): AgentTool => ({ later: true, brief, def: { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } }, label, run: go });

  const tools: AgentTool[] = [
    t('weather', 'weather now and the coming days', 'The weather in a place, now and per day (up to 14 days ahead).', { place: { type: 'string', description: 'City, or "city, country"' }, days: N }, ['place'], (a) => `Weather in ${a.place ?? ''}`, async (a, signal) => {
      const p = await place(a.place, signal);
      const days = Math.max(1, Math.min(14, Math.round(Number(a.days) || 3)));
      const w = await json(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&timezone=auto&forecast_days=${days}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max`, signal, 'No weather for this place');
      const [c, d] = [w.current, w.daily];
      return { text: [`${where(p)}, now (${c.time} local time): ${c.temperature_2m} °C, feels like ${c.apparent_temperature} °C, ${WMO[c.weather_code] ?? 'unknown'}, wind ${c.wind_speed_10m} km/h.`, ...d.time.map((x: string, i: number) => `${weekday(new Date(x))} ${x}: ${d.temperature_2m_min[i]} to ${d.temperature_2m_max[i]} °C, ${WMO[d.weather_code[i]] ?? 'unknown'}, rain ${d.precipitation_sum[i]} mm (chance ${d.precipitation_probability_max[i] ?? '?'} %), wind up to ${d.wind_speed_10m_max[i]} km/h`), 'Source: open-meteo.com'].join('\n') };
    }),
    t('convert_currency', 'money at the exchange rate of today or a date', 'Converts money with the daily rate of the European Central Bank. date (YYYY-MM-DD) for an older rate.', { amount: N, from: { type: 'string', description: 'Three letters, e.g. USD' }, to: S, date: S }, ['amount', 'from', 'to'], (a) => `${a.amount ?? ''} ${a.from ?? ''} in ${a.to ?? ''}`, async (a, signal) => {
      const [amount, from, to] = [num(a.amount, 'amount'), str(a.from, 'the currency').toUpperCase(), str(a.to, 'the other currency').toUpperCase()];
      if (![from, to].every((x) => /^[A-Z]{3}$/.test(x))) throw new Error('A currency has three letters: EUR, USD, GBP, JPY');
      if (from === to) return { text: `${amount} ${from} is ${amount} ${to}.` };
      const r = await json(`https://api.frankfurter.dev/v1/${a.date ? iso(day(a.date, now())) : 'latest'}?base=${from}&symbols=${to}`, signal, `No rate for ${from} to ${to}. The bank only has the large currencies`);
      const rate = r.rates?.[to];
      if (!rate) throw new Error(`No rate for ${from} to ${to}`);
      return { text: `${amount} ${from} = ${(amount * rate).toFixed(2)} ${to} (rate ${rate}, ${r.date}, European Central Bank).` };
    }),
    t('convert_units', 'cm to inch, kg to pounds, °C to °F, GB…', 'Converts between units of length, weight, volume, area, speed, time, data, energy, power, pressure and temperature.', { value: N, from: S, to: S }, ['value', 'from', 'to'], (a) => `${a.value ?? ''} ${a.from ?? ''} in ${a.to ?? ''}`, async (a) => {
      const v = num(a.value, 'value');
      return { text: `${v} ${a.from} = ${round(convertUnits(v, str(a.from, 'from'), str(a.to, 'to')), 6)} ${a.to}` };
    }),
    t('date_math', 'days between dates, a date plus days, weekday, week number', 'Counts with dates: give from and to for the time between them, or from and add (plus unit) for a new date; only from: its weekday and week number. Dates as YYYY-MM-DD or "today".', { from: S, to: S, add: { type: 'number', description: 'How many to add (negative: before)' }, unit: { type: 'string', enum: ['days', 'weeks', 'months', 'years', 'workdays'] } }, ['from'], () => 'Counting dates', async (a) => {
      const from = day(a.from, now());
      const about = (d: Date) => `${weekday(d)} ${iso(d)} (week ${weekNo(d)})`;
      if (a.add !== undefined && a.add !== null && a.add !== '') {
        const n = Math.round(num(a.add, 'add'));
        if (Math.abs(n) > 100_000) throw new Error('That is too far away');
        const to = new Date(from);
        if (a.unit === 'months' || a.unit === 'years') {
          const d = to.getUTCDate();
          to.setUTCDate(1);
          to.setUTCMonth(to.getUTCMonth() + n * (a.unit === 'years' ? 12 : 1));
          to.setUTCDate(Math.min(d, new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 0)).getUTCDate()));
        } else if (a.unit === 'workdays') for (let left = Math.abs(n); left; ) (to.setUTCDate(to.getUTCDate() + Math.sign(n)), to.getUTCDay() % 6 && left--);
        else to.setUTCDate(to.getUTCDate() + n * (a.unit === 'weeks' ? 7 : 1));
        return { text: `${about(from)} ${n < 0 ? 'minus' : 'plus'} ${Math.abs(n)} ${a.unit ?? 'days'} = ${about(to)}` };
      }
      if (!a.to) return { text: about(from) };
      const to = day(a.to, now());
      const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
      let work = 0;
      if (Math.abs(days) < 40_000) for (const d = new Date(Math.min(+from, +to)); +d < Math.max(+from, +to); d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() % 6) work++;
      return { text: `From ${about(from)} to ${about(to)}: ${days} days (${Math.floor(Math.abs(days) / 7)} weeks and ${Math.abs(days) % 7} days; ${work} days from Monday to Friday, public holidays not taken off).` };
    }),
    t('world_time', 'what time it is somewhere, and the difference', 'The time now in one or more places, and a given time of the first place in the others.', { places: { type: 'array', items: S }, time: { type: 'string', description: 'Optional: HH:MM in the first place, today' } }, ['places'], (a) => `Time in ${[a.places].flat().join(', ')}`, async (a, signal) => {
      const list = [a.places].flat().filter(Boolean).slice(0, 6);
      if (!list.length) throw new Error('Give one or more places');
      const spots = await Promise.all(list.map((p) => place(p, signal)));
      const show = (d: Date, zone: string) => d.toLocaleString('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset' });
      let at = now();
      const m = /^(\d{1,2})[:.](\d{2})$/.exec(String(a.time ?? '').trim());
      if (m) {
        const [h, min] = new Intl.DateTimeFormat('en-GB', { timeZone: spots[0].timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).split(':').map(Number);
        at = new Date(at.getTime() + ((Number(m[1]) - h) * 60 + Number(m[2]) - min) * 60_000);
      }
      return { text: spots.map((p) => `${where(p)}: ${show(at, p.timezone)}`).join('\n') };
    }),
    t('distance', 'distance between two places as the crow flies', 'The straight-line distance between two places (not the road).', { from: S, to: S }, ['from', 'to'], (a) => `Distance ${a.from ?? ''} to ${a.to ?? ''}`, async (a, signal) => {
      const [x, y] = await Promise.all([place(a.from, signal), place(a.to, signal)]);
      const r = (d: number) => (d * Math.PI) / 180;
      const h = Math.sin(r(y.latitude - x.latitude) / 2) ** 2 + Math.cos(r(x.latitude)) * Math.cos(r(y.latitude)) * Math.sin(r(y.longitude - x.longitude) / 2) ** 2;
      return { text: `${where(x)} to ${where(y)}: ${Math.round(12_742 * Math.asin(Math.sqrt(h)))} km in a straight line. By road it is longer: say that this is not the driving distance.` };
    }),
    t('public_holidays', 'the public holidays of a country', 'The public holidays of a country in a year.', { country: { type: 'string', description: 'Two letters: NL, BE, US' }, year: N }, ['country'], (a) => `Holidays in ${a.country ?? ''}`, async (a, signal) => {
      const c = str(a.country, 'the country').toUpperCase();
      if (!/^[A-Z]{2}$/.test(c)) throw new Error('Give the country as two letters: NL, BE, DE, US');
      const y = Math.round(Number(a.year) || now().getFullYear());
      const r = (await json(`https://date.nager.at/api/v3/PublicHolidays/${y}/${c}`, signal, `No list for ${c}`)) as unknown as Json[];
      return { text: `Public holidays in ${c}, ${y}:\n${r.map((h) => `${h.date} (${weekday(new Date(h.date))}): ${h.localName}${h.name !== h.localName ? ` / ${h.name}` : ''}${h.global === false ? ' (not everywhere)' : ''}`).join('\n')}` };
    }),
    t('wikipedia', 'read an encyclopedia article', 'Finds and reads a Wikipedia article. lang: en (default), nl, de… find: only the parts about these words.', { topic: S, lang: S, find: S }, ['topic'], (a) => `Wikipedia: ${a.topic ?? ''}`, async (a, signal) => {
      const topic = str(a.topic, 'the topic');
      const lang = /^[a-z]{2,3}$/.test(String(a.lang ?? '')) ? String(a.lang) : 'en';
      const hits = ((await json(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${q(topic)}`, signal, 'Nothing found')).query?.search ?? []) as Json[];
      if (!hits.length) throw new Error(`Wikipedia (${lang}) has nothing about "${topic}"`);
      const r = await json(`https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&format=json&titles=${q(hits[0].title)}`, signal, 'Nothing found');
      const page = Object.values(r.query?.pages ?? {})[0] as Json;
      const all = String(page?.extract ?? '');
      const url = `https://${lang}.wikipedia.org/wiki/${q(String(page?.title ?? hits[0].title).replace(/ /g, '_'))}`;
      const find = String(a.find ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const parts = find.length ? all.split(/\n+/).filter((p) => find.some((w) => p.toLowerCase().includes(w))) : [];
      const body = parts.length ? `${all.slice(0, 700)}\n…\n${parts.join('\n').slice(0, 7000)}` : all.slice(0, 8000);
      return { text: `# ${page.title}\n${url}\n\n${body}\n\nOther articles: ${hits.slice(1).map((h) => h.title).join(', ') || 'none'}`, link: url, pages: [{ url, title: String(page.title), text: all }] };
    }),
    t('github_read', 'a public GitHub repository: files, issues, releases, pull requests', 'Reads a public GitHub repository. what: about, files (path = folder), file (path), issues, issue (number), pulls, releases, commits.', { repo: { type: 'string', description: 'owner/name' }, what: { type: 'string', enum: ['about', 'files', 'file', 'issues', 'issue', 'pulls', 'releases', 'commits'] }, path: S, number: N }, ['repo'], (a) => `GitHub: ${a.repo ?? ''} ${a.what ?? ''}`, async (a, signal) => {
      const m = /(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(str(a.repo, 'the repository (owner/name)').replace(/^https?:\/\//, ''));
      if (!m) throw new Error('Give the repository as owner/name');
      const base = `https://api.github.com/repos/${m[1]}/${m[2]}`;
      const none = `There is no public repository ${m[1]}/${m[2]}, or not that part of it`;
      const path = String(a.path ?? '').replace(/^\/+|\/+$/g, '').split('/').filter((x) => x && x !== '.' && x !== '..').map(q).join('/');
      const get = (p: string) => json(`${base}${p}`, signal, none);
      const link = `https://github.com/${m[1]}/${m[2]}`;
      const row = (i: Json) => `#${i.number} ${i.title} (${i.state}, ${String(i.created_at).slice(0, 10)}, ${i.comments ?? 0} comments)`;
      switch (a.what ?? (a.path ? 'file' : 'about')) {
        case 'files':
          return { text: (((await get(`/contents/${path}`)) as unknown as Json[]) ?? []).map((f) => `${f.type === 'dir' ? '📁' : '-'} ${f.path}${f.size ? ` (${f.size} bytes)` : ''}`).join('\n'), link };
        case 'file': {
          const f = await get(`/contents/${path}`);
          if (Array.isArray(f)) return { text: `That is a folder:\n${f.map((x) => x.path).join('\n')}`, link };
          if (f.encoding !== 'base64') throw new Error('This file is too large to read here');
          const s = Buffer.from(String(f.content), 'base64').toString('utf8');
          return { text: `${f.path}\n\n${s.slice(0, 14_000)}${s.length > 14_000 ? `\n… ${s.length - 14_000} more characters` : ''}`, link: String(f.html_url ?? link) };
        }
        case 'issues':
        case 'pulls':
          return { text: ((await get(`/${a.what}?per_page=20&state=all`)) as unknown as Json[]).filter((i) => a.what === 'pulls' || !i.pull_request).map(row).join('\n') || 'None', link };
        case 'issue': {
          const n = Math.round(num(a.number, 'number'));
          const [i, c] = await Promise.all([get(`/issues/${n}`), get(`/issues/${n}/comments?per_page=20`)]);
          return { text: `${row(i)}\n${String(i.body ?? '').slice(0, 5000)}\n\n${(c as unknown as Json[]).map((x) => `${x.user?.login}: ${String(x.body).slice(0, 1200)}`).join('\n\n')}`, link: String(i.html_url) };
        }
        case 'releases':
          return { text: ((await get('/releases?per_page=5')) as unknown as Json[]).map((r) => `${r.tag_name} (${String(r.published_at).slice(0, 10)}${r.prerelease ? ', test version' : ''}): ${String(r.body ?? '').slice(0, 900)}`).join('\n\n') || 'No releases', link };
        case 'commits':
          return { text: ((await get('/commits?per_page=20')) as unknown as Json[]).map((c) => `${String(c.sha).slice(0, 7)} ${String(c.commit.author.date).slice(0, 10)} ${String(c.commit.message).split('\n')[0]}`).join('\n'), link };
        default: {
          const r = await get('');
          const read = await get('/readme').catch(() => undefined);
          return { text: `${r.full_name}: ${r.description ?? ''}\n${r.stargazers_count} stars, ${r.open_issues_count} open issues and pull requests, language ${r.language ?? '?'}, licence ${r.license?.spdx_id ?? 'none'}, last change ${String(r.pushed_at).slice(0, 10)}\n\n${read ? Buffer.from(String(read.content), 'base64').toString('utf8').slice(0, 6000) : ''}`, link };
        }
      }
    }),
    t('library_docs', 'newest version and manual of an npm or Python package', 'The newest version, description and README of a programming package, so the code you write fits the version of now.', { name: S, from: { type: 'string', enum: ['npm', 'pypi'] }, find: { type: 'string', description: 'Only the parts about these words' } }, ['name'], (a) => `Manual of ${a.name ?? ''}`, async (a, signal) => {
      const name = str(a.name, 'the package');
      if (!/^@?[\w.-]+(?:\/[\w.-]+)?$/.test(name)) throw new Error('That is no package name');
      const py = a.from === 'pypi';
      const none = `${py ? 'PyPI' : 'npm'} has no package "${name}"${py ? '' : ' (a Python package? from: "pypi")'}`;
      const r = await json(py ? `https://pypi.org/pypi/${q(name)}/json` : `https://registry.npmjs.org/${name.replace('/', '%2f')}`, signal, none);
      const [version, about, long] = py ? [r.info.version, r.info.summary, r.info.description] : [r['dist-tags']?.latest, r.description, r.readme];
      const parts = String(long ?? '').split(/\n(?=#)/);
      const find = String(a.find ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hit = find.length ? parts.filter((p) => find.some((w) => p.toLowerCase().includes(w))) : [];
      return { text: `${name} ${version}: ${about ?? ''}\n\n${(hit.length ? hit : parts).join('\n').slice(0, 9000)}`, link: py ? `https://pypi.org/project/${name}/` : `https://www.npmjs.com/package/${name}` };
    }),
    t('read_feed', 'the newest items of a news or blog feed (RSS)', 'Reads an RSS or Atom feed: the newest titles, dates and links.', { url: S }, ['url'], (a) => `Reading the feed ${String(a.url ?? '').slice(0, 50)}`, async (a, signal) => {
      const { publicUrl } = await import('./moreTools.js');
      const u = await publicUrl(str(a.url, 'the address of the feed'));
      const r = o.get ? await o.get(u.toString(), signal) : await fetch(u, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), redirect: 'error', headers: { 'user-agent': 'HiveMind' } }).then(async (x) => ({ status: x.status, body: (await x.text()).slice(0, 2_000_000) }));
      if (r.status >= 400) throw new Error(`The feed answered HTTP ${r.status}`);
      const clean = (s: string | undefined) => (s ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<[^>]+>/g, ' ').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
      const items = (r.body.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? []).slice(0, 20);
      if (!items.length) throw new Error('This is no RSS or Atom feed. Use fetch_page for a normal page');
      const tag = (x: string, n: string) => clean(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`).exec(x)?.[1]);
      return { text: items.map((x) => `- ${tag(x, 'title')} (${tag(x, 'pubDate') || tag(x, 'updated') || tag(x, 'published') || 'no date'}) ${tag(x, 'link') || /<link[^>]*href="([^"]+)"/.exec(x)?.[1] || ''}\n  ${(tag(x, 'description') || tag(x, 'summary')).slice(0, 240)}`).join('\n'), link: u.toString() };
    }),
    t('compare_texts', 'what is different between two texts or files', 'Shows the lines that differ between two texts, or two text files of this chat (a and b: the text itself or a file name).', { a: S, b: S }, ['a', 'b'], () => 'Comparing two texts', async (a) => {
      const get = (v: unknown) => {
        const s = String(v ?? '');
        if (s.length < 200 && !s.includes('\n') && /\.\w{1,5}$/.test(s.trim())) {
          const f = findChatFile(o.chat.id, s);
          if (!isTextPath(f.name)) throw new Error(`${f.name} is no text file: read it with read_chat_file and give the texts`);
          return readOwnFile(o.user, f.path, { run: true }).toString('utf8');
        }
        return s;
      };
      const d = lineDiff(get(a.a), get(a.b));
      return { text: d.length ? `${d.length} lines differ (- only in a, + only in b, with the line number):\n${d.slice(0, 300).join('\n')}${d.length > 300 ? `\n… ${d.length - 300} more` : ''}` : 'They are exactly the same.' };
    }),
    t('code_outline', 'functions and classes in a project, and where they are used', 'The functions, classes and constants of a project with file and line. symbol: only that name, with every place it is used.', { project: S, symbol: S, path: { type: 'string', description: 'Only files whose path has this in it' } }, ['project'], (a) => `Looking through the code of ${a.project ?? ''}`, async (a) => {
      const p = o.project(a.project);
      if (isOutside(p as never)) throw new Error('This tool only works in HiveMind projects, not in a linked outside folder');
      const DEF = /^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:lic)?\s+|private\s+|static\s+|async\s+)*(?:function\*?|class|interface|type|enum|def|fn|func|struct|const|let|var)\s+([A-Za-z_$][\w$]*)/;
      const sym = String(a.symbol ?? '').trim();
      const use = sym && new RegExp(`(?<![\\w$])${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`);
      const out: string[] = [];
      for (const f of projectTree(p as never)) {
        if ((f as { dir?: boolean }).dir || !/\.(?:[mc]?[jt]sx?|py|go|rs|java|cs|cpp|c|h|php|rb|gd|kt|swift)$/i.test(f.path) || f.size > 1_000_000 || (a.path && !f.path.includes(String(a.path)))) continue;
        (readProjectText(p as never, f.path) ?? '').split('\n').forEach((l, i) => {
          if (out.length >= 250) return;
          const d = DEF.exec(l);
          // Without a name only what stands at the start of a line or in a class: no loose variables inside functions.
          if (use ? use.test(l) : d && !/^\s{2,}(?:const|let|var)\b/.test(l)) out.push(`${f.path}:${i + 1}: ${use && d?.[1] === sym ? '(made here) ' : ''}${l.trim().slice(0, 160)}`);
        });
      }
      return { text: out.length ? `${out.join('\n')}${out.length >= 250 ? '\n… more: give path or symbol' : ''}` : sym ? `"${sym}" is nowhere in the code` : 'No code in this project' };
    }),
    t('draw_chart', 'a bar, line or pie chart from numbers', 'Draws a chart of numbers you already have, as a picture in the chat. Never make up numbers.', { kind: { type: 'string', enum: ['bar', 'line', 'pie'] }, title: S, labels: { type: 'array', items: S }, series: { type: 'array', items: { type: 'object', properties: { name: S, values: { type: 'array', items: N } } } }, unit: { type: 'string', description: 'What the numbers are, e.g. "€ per month"' } }, ['kind', 'labels', 'series'], (a) => `Drawing the chart ${a.title ?? ''}`, async (a, signal) => {
      const kind = ['bar', 'line', 'pie'].includes(String(a.kind)) ? String(a.kind) : 'bar';
      const labels = Array.isArray(a.labels) ? a.labels.map((x) => String(x).slice(0, 60)) : [];
      const raw = Array.isArray(a.series) ? a.series : [];
      const series = (raw.length && raw.every((x) => typeof x === 'number' || typeof x === 'string') ? [{ name: '', values: raw }] : raw).map((s: Json) => ({ name: String(s?.name ?? '').slice(0, 60), values: Array.isArray(s?.values) ? s.values.map((v: unknown) => num(v, 'every value')) : [] }));
      if (!labels.length || labels.length > 400 || !series.length || series.length > 8) throw new Error('Give 1 to 400 labels and 1 to 8 series');
      const bad = series.find((s) => s.values.length !== labels.length);
      if (bad) throw new Error(`Series "${bad.name}" has ${bad.values.length} values for ${labels.length} labels: one value per label`);
      if (kind === 'pie' && (series.length > 1 || series[0].values.some((v: number) => v < 0))) throw new Error('A pie has one series without negative numbers: use "bar"');
      return inTmp(async (dir) => {
        const out = join(dir, 'c.png');
        await run(process.env.PYTHON_BIN || 'python3', ['-c', CHART], signal, { ms: 60_000, input: JSON.stringify({ kind, title: String(a.title ?? '').slice(0, 120), unit: String(a.unit ?? '').slice(0, 40), labels, series, out }) });
        const s = save(`${String(a.title || 'chart').replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 50)}.png`, readFileSync(out));
        return { text: `${s.said}. The user sees the chart in the chat.`, link: s.link, shots: [s.rel] };
      });
    }),
    t('media_info', 'length, size and kind of a video or sound file', 'What a video, sound or picture file of this chat is: length, size, frame rate, codecs.', { file: S }, ['file'], (a) => `Looking at ${a.file ?? ''}`, async (a, signal) => {
      const f = file(a.file);
      const p = await probe(f.full, signal);
      return { text: `${f.name}: ${(f.size / 1_048_576).toFixed(2)} MB${p.format.duration ? `, ${Number(p.format.duration).toFixed(1)} seconds` : ''}\n${p.streams.map((s) => (s.codec_type === 'video' ? `picture: ${s.codec_name}, ${s.width} x ${s.height}${s.avg_frame_rate && !/^0/.test(s.avg_frame_rate) ? `, ${s.avg_frame_rate.split('/').map(Number).reduce((x: number, y: number) => Math.round((x / y) * 100) / 100)} pictures per second` : ''}` : `${s.codec_type}: ${s.codec_name}${s.sample_rate ? `, ${s.sample_rate} Hz, ${s.channels} channels` : ''}`)).join('\n')}` };
    }),
    t('change_media', 'cut, resize, turn, convert a video, sound or picture; take the sound out; make a gif', 'Changes a video, sound or picture file of this chat and saves a NEW file. Several changes in one call: start/end (seconds or m:ss), width (pixels), turn (90, 180, 270), speed (0.5 to 4), mute, to (mp4, webm, mp3, wav, gif, png, jpg, webp; mp3 from a video = its sound only).', { file: S, start: S, end: S, width: N, turn: N, speed: N, mute: { type: 'boolean' }, to: S }, ['file'], (a) => `Changing ${a.file ?? ''}`, async (a, signal) => {
      const f = file(a.file);
      const to = (String(a.to ?? '').toLowerCase().replace(/^\./, '') || f.name.split('.').pop()!.toLowerCase()).replace('jpeg', 'jpg');
      if (!['mp4', 'webm', 'mp3', 'wav', 'gif', 'png', 'jpg', 'webp'].includes(to)) throw new Error(`Cannot make .${to}: use to = mp4, webm, mp3, wav, gif, png, jpg or webp`);
      const p = await probe(f.full, signal);
      const long = Number(p.format.duration) || 0;
      const [pic, snd] = [p.streams.some((s) => s.codec_type === 'video'), p.streams.some((s) => s.codec_type === 'audio')];
      const [sound, still] = [to === 'mp3' || to === 'wav', ['png', 'jpg', 'webp'].includes(to)];
      if (sound && !snd) throw new Error(`${f.name} has no sound`);
      if (!sound && !pic) throw new Error(`${f.name} has no picture: use to = mp3 or wav`);
      const from = a.start === undefined || a.start === '' ? 0 : seconds(a.start, 'start');
      const end = a.end === undefined || a.end === '' ? undefined : seconds(a.end, 'end');
      if (long && from >= long) throw new Error(`start is after the end: the file is ${long.toFixed(1)} seconds long`);
      if (end !== undefined && end <= from) throw new Error('end must be after start');
      const speed = a.speed === undefined ? 1 : num(a.speed, 'speed');
      if (speed < 0.5 || speed > 4) throw new Error('speed goes from 0.5 to 4');
      const turn = a.turn === undefined ? 0 : ((Math.round(num(a.turn, 'turn')) % 360) + 360) % 360;
      if (turn % 90) throw new Error('turn is 90, 180 or 270');
      const width = a.width === undefined ? 0 : Math.max(16, Math.min(3840, Math.round(num(a.width, 'width') / 2) * 2));
      const vf = [turn === 90 ? 'transpose=1' : turn === 180 ? 'hflip,vflip' : turn === 270 ? 'transpose=2' : '', width ? `scale=${width}:-2` : to === 'mp4' ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2' : '', speed !== 1 && !still ? `setpts=PTS/${speed}` : '', to === 'gif' ? 'fps=12,split[x][y];[x]palettegen[p];[y][p]paletteuse' : ''].filter(Boolean).join(',');
      const af = speed === 1 ? '' : speed > 2 ? `atempo=2,atempo=${speed / 2}` : `atempo=${speed}`;
      return inTmp(async (dir) => {
        const out = join(dir, `x.${to}`);
        await run(FFMPEG(), ['-v', 'error', '-nostdin', '-y', ...(from ? ['-ss', String(from)] : []), ...(end !== undefined && !still ? ['-t', String(end - from)] : []), ...SAFE_IN, '-i', f.full, ...(sound ? ['-vn'] : [...(vf ? ['-vf', vf] : []), ...(still ? ['-frames:v', '1'] : [])]), ...(still || to === 'gif' || a.mute === true ? ['-an'] : af ? ['-af', af] : []), ...(to === 'mp4' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'] : []), '-threads', '4', '-fs', '500M', out], signal, { ms: 600_000 });
        const s = save(`${f.name.replace(/\.\w+$/, '')}-changed.${to}`, readFileSync(out));
        return { text: `${s.said}. The old file is still there.`, link: s.link, ...((still || to === 'gif') && { shots: [s.rel] }) };
      });
    }),
    t('zip_files', 'pack files of this chat into one zip', 'Packs files of this chat into one .zip to download.', { files: { type: 'array', items: S }, name: S }, ['files'], () => 'Packing a zip', async (a) => {
      const list = [a.files].flat().filter(Boolean).slice(0, 200).map((x) => file(x, /./));
      if (!list.length) throw new Error('Give the names of the files');
      if (list.reduce((n, f) => n + f.size, 0) > 300_000_000) throw new Error('Together they are over 300 MB: take fewer files');
      const seen = new Map<string, number>();
      const s = save(`${String(a.name || 'files').replace(/\.zip$/i, '')}.zip`, createZip(list.map((f) => {
        const n = (seen.get(f.name) ?? 0) + 1;
        seen.set(f.name, n);
        return { name: n > 1 ? f.name.replace(/(\.\w+)?$/, `-${n}$1`) : f.name, data: readFileSync(f.full) };
      })));
      return { text: `${s.said}, with ${list.length} files.`, link: s.link };
    }),
    t('unzip_file', 'look in a zip and take files out', 'Shows what is in a .zip of this chat; take: the names to put in Chat files (or ["all"]).', { file: S, take: { type: 'array', items: S } }, ['file'], (a) => `Opening ${a.file ?? ''}`, async (a) => {
      const f = file(a.file, /\.zip$/i);
      if (f.size > 100_000_000) throw new Error('This zip is over 100 MB');
      const all = readZip(readFileSync(f.full)).filter((e) => !e.name.endsWith('/'));
      const want = [a.take].flat().filter(Boolean).map(String);
      if (!want.length) return { text: `${f.name} has ${all.length} files:\n${all.slice(0, 200).map((e) => `- ${e.name} (${e.data.length} bytes)`).join('\n')}` };
      const got = all.filter((e) => want.includes('all') || want.includes(e.name) || want.includes(e.name.split('/').pop()!)).slice(0, 50);
      if (!got.length) throw new Error(`None of those are in it. It has: ${all.slice(0, 40).map((e) => e.name).join(', ')}`);
      return { text: got.map((e) => save(e.name.split('/').pop()!, Buffer.from(e.data)).said).join('\n') };
    }),
  ];
  if (o.hear) {
    const hear = o.hear;
    tools.push(t('transcribe', 'write out what is said in a sound or video file', 'Writes out the speech of a sound or video file of this chat. start/end for a part of it (at most 30 minutes at once).', { file: S, language: { type: 'string', description: 'Two letters, e.g. nl (empty: found by itself)' }, start: S, end: S }, ['file'], (a) => `Listening to ${a.file ?? ''}`, async (a, signal) => {
      const f = file(a.file);
      const p = await probe(f.full, signal);
      if (!p.streams.some((s) => s.codec_type === 'audio')) throw new Error(`${f.name} has no sound`);
      const from = a.start ? seconds(a.start, 'start') : 0;
      const end = Math.min(a.end ? seconds(a.end, 'end') : Infinity, from + 1800, Number(p.format.duration) || Infinity);
      if (end <= from) throw new Error('That part is not in the file');
      return inTmp(async (dir) => {
        const lines: string[] = [];
        // Pieces of 2 minutes: the speech engine has its own time limit per recording.
        for (let at = from, i = 0; at < end && !signal.aborted && i < 15; at += 120, i++) {
          const wav = join(dir, `${i}.wav`);
          await run(FFMPEG(), ['-v', 'error', '-nostdin', '-y', '-ss', String(at), '-t', String(Number.isFinite(end) ? Math.min(120, end - at) : 120), ...SAFE_IN, '-i', f.full, '-vn', '-ac', '1', '-ar', '16000', wav], signal);
          const b = readFileSync(wav);
          if (b.length < 8000) break;
          const said = (await hear(b, /^[a-z]{2}$/.test(String(a.language ?? '')) ? String(a.language) : undefined)).trim();
          if (said) lines.push(`[${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, '0')}] ${said}`);
        }
        return { text: lines.length ? `${lines.join('\n')}${Number(p.format.duration) > end + 1 ? `\n… the file goes on after ${Math.round(end)} seconds: call again with start ${Math.round(end)}` : ''}` : 'No speech was heard in it.' };
      });
    }));
  }
  if (o.lookAt) {
    const look = o.lookAt;
    tools.push(
      t('watch_video', 'look at what happens in a video', 'Looks at a video of this chat: takes pictures spread over it and answers your question about them. No sound (use transcribe for that).', { file: S, question: S, start: S, end: S }, ['file', 'question'], (a) => `Watching ${a.file ?? ''}`, async (a, signal) => {
        const f = file(a.file, /\.(mp4|m4v|mov|mkv|webm|avi|gif)$/i);
        const long = Number((await probe(f.full, signal)).format.duration) || 1;
        const from = a.start ? seconds(a.start, 'start') : 0;
        const end = Math.min(a.end ? seconds(a.end, 'end') : long, long);
        if (end <= from) throw new Error(`That part is not in the video of ${long.toFixed(1)} seconds`);
        return inTmp(async (dir) => {
          const n = Math.max(2, Math.min(8, Math.ceil((end - from) / 2)));
          const at = Array.from({ length: n }, (_, i) => from + ((i + 0.5) * (end - from)) / n);
          for (let i = 0; i < n; i++) await run(FFMPEG(), ['-v', 'error', '-nostdin', '-y', '-ss', at[i].toFixed(2), ...SAFE_IN, '-i', f.full, '-frames:v', '1', '-vf', 'scale=640:-2', join(dir, `${i}.jpg`)], signal, { ms: 60_000 });
          const pics = readdirSync(dir).sort().map((x) => readFileSync(join(dir, x)));
          return { text: `${pics.length} pictures were looked at, at ${at.map((x) => `${x.toFixed(1)} s`).join(', ')}; what happened between them was not seen.\n${await look(pics, `These are ${pics.length} moments of one video, in order (${at.map((x) => `${x.toFixed(1)} s`).join(', ')}). ${str(a.question, 'a question')}`, signal)}` };
        });
      }),
      t('compare_pictures', 'the differences between two pictures', 'Looks at two pictures next to each other (picture numbers of this chat or file names) and says what is different, or answers your question about both.', { a: S, b: S, question: S }, ['a', 'b'], () => 'Comparing two pictures', async (a, signal) => ({ text: await look([picture(a.a), picture(a.b)], `The first picture is A, the second is B. ${String(a.question ?? '').trim() || 'Name every difference you really see, one per line. Say so when they look the same.'}`, signal) })),
      t('read_picture_text', 'copy the text out of a photo or screenshot', 'Copies the text that stands in a picture (a photo of a letter, a receipt, a screenshot) exactly.', { picture: { type: 'string', description: 'Its number in this chat, or the file name' } }, ['picture'], () => 'Reading the text in a picture', async (a, signal) => ({ text: await look([picture(a.picture)], 'Copy ALL text in this picture exactly as it stands there, line by line, in its own language. Tables as lines with | between the columns. Write [unreadable] where you cannot read it; never guess. Only the text, nothing else.', signal) })),
    );
  }
  return tools;
}
