// R175: Settings → Web search and browser → Web browser: the browser the chat agent uses by itself (open_pages,
// use_page, page_screenshot). On/off, the engine, the versions, and "Try it" with one address.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

type Engine = 'auto' | 'obscura' | 'chromium';
interface Status {
  enabled: boolean;
  engine: Engine;
  obscura: { installed: boolean; running: boolean; version?: string };
  chromium: { running: boolean; version?: string; playwright?: string };
}
interface Tried {
  ok: boolean;
  url: string;
  title: string;
  engine: 'obscura' | 'chromium' | null;
  notes: string[];
  error: string | null;
  botWall: boolean;
  text: string;
  things: number;
  ms: number;
}

const ENGINES: { id: Engine; name: string; about: string }[] = [
  { id: 'auto', name: 'Automatic', about: 'Chromium; Obscura takes over if it can’t start or crashes' },
  { id: 'obscura', name: 'Obscura', about: 'Uses less memory, reads well; a page it can’t do goes to Chromium' },
  { id: 'chromium', name: 'Chromium', about: 'Always a real browser, the most reliable' },
];
const NAME = { obscura: 'Obscura', chromium: 'Chromium' } as const;

export function WebBrowserPanel({ isAdmin }: { isAdmin: boolean }) {
  const [s, setS] = useState<Status | null>(null);
  const [url, setUrl] = useState('');
  const [trying, setTrying] = useState(false);
  const [tried, setTried] = useState<Tried | null>(null);

  useEffect(() => {
    api<Status>('/api/settings/web-browser', { quiet: true }).then(setS).catch(() => {});
  }, []);
  if (!s) return null;

  const save = async (patch: Partial<Pick<Status, 'enabled' | 'engine'>>) => {
    setS(await api<Status>('/api/settings/web-browser', { method: 'PUT', body: patch }));
    toast('Web browser settings saved', 'ok');
  };
  const tryIt = async () => {
    setTrying(true);
    setTried(null);
    try {
      setTried(await api<Tried>('/api/settings/web-browser/try', { body: { url } }));
    } catch {
      /* the error shows as a toast */
    } finally {
      setTrying(false);
    }
  };

  return (
    <div className="card max-w-2xl space-y-3" data-testid="web-browser-settings">
      <h2 className="font-semibold">Web browser</h2>
      <p className="text-sm text-slate-400">
        The chat can open web pages by itself, read them side by side, click and type — e.g. “open my five biggest competitors and compare their prices with mine”. It can log in for you: the AI model never fills in or sees a password on a page, HiveMind does that. It never types card numbers, asks you before pressing anything
        that pays, orders, sends, posts, deletes or accepts terms, and opens a page on your own network only when you typed its address yourself. Sites that keep bots out (a CAPTCHA) are not bypassed.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" disabled={!isAdmin} checked={s.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
        The chat may use the web browser (with the web search tools)
      </label>
      <div className="grid gap-2 sm:grid-cols-3">
        {ENGINES.map((e) => (
          <button
            key={e.id}
            disabled={!isAdmin || !s.enabled}
            className={`rounded-lg border px-3 py-2 text-left disabled:opacity-60 ${s.engine === e.id ? 'border-blue-500 bg-blue-500/10' : 'border-[#30363d] bg-[#0d1117] hover:border-slate-500'}`}
            onClick={() => save({ engine: e.id })}
          >
            <div className="text-sm font-medium">{e.name}</div>
            <div className="text-xs text-slate-400">{e.about}</div>
          </button>
        ))}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-slate-400">Obscura</dt>
        <dd className="min-w-0 break-words text-slate-300">
          {s.obscura.installed ? `${s.obscura.version ?? 'installed'}${s.obscura.running ? ' · running' : ' · starts when needed'}` : 'not installed in this image (Chromium is used)'}
        </dd>
        <dt className="text-slate-400">Chromium</dt>
        <dd className="min-w-0 break-words text-slate-300">
          {s.chromium.version ?? 'headless Chromium'}
          {s.chromium.playwright ? ` · Playwright ${s.chromium.playwright}` : ''}
          {s.chromium.running ? ' · running' : ''}
        </dd>
      </dl>
      {isAdmin && (
        <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            <input className="input min-w-0 flex-1 py-1" placeholder="https://example.com" value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && url.trim() && !trying && void tryIt()} />
            <button className="btn-ghost" disabled={!url.trim() || trying || !s.enabled} onClick={() => void tryIt()}>
              {trying ? 'Opening…' : 'Try it'}
            </button>
          </div>
          {tried && (
            <div className="space-y-1 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-xs" data-testid="web-browser-tried">
              <div className={tried.ok ? 'text-emerald-300' : 'text-amber-300'}>
                {tried.ok ? '✓ ' : '✕ '}
                {tried.title || tried.url} {tried.engine && <span className="text-slate-400">· {NAME[tried.engine]}</span>} <span className="text-slate-500">· {(tried.ms / 1000).toFixed(1)} s</span>
              </div>
              {tried.error && <div className="text-amber-300">{tried.error}</div>}
              {tried.botWall && <div className="text-amber-300">This site keeps automated browsers out: it is not bypassed.</div>}
              {tried.notes.map((n) => (
                <div key={n} className="text-slate-400">
                  {n}
                </div>
              ))}
              {tried.ok && (
                <>
                  <div className="text-slate-400">{tried.things} things to click or fill in. The first words it read:</div>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-slate-300">{tried.text || '(no text)'}</pre>
                </>
              )}
            </div>
          )}
        </div>
      )}
      <p className="text-xs text-slate-500">
        Obscura by h4ckf0r0day (Apache-2.0, github.com/h4ckf0r0day/obscura) — the unchanged release binary, run as a separate program. Chromium via Playwright.
      </p>
    </div>
  );
}
