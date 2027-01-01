import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { api } from './api';
import { MemoryButton } from './components/MemoryButton';
import { NightButton } from './components/NightButton';
import { ChatNotices } from './components/ChatNotices';
import { Toasts } from './components/Toasts';
import { CanvasPage, type FollowRequest } from './canvas/CanvasPage';
import { ActivityPage } from './pages/ActivityPage';
import { HiveBotPage } from './pages/HiveBotPage';
import { FilesPage } from './pages/FilesPage';
import { SkillsPanel } from './pages/GithubSkills';
import { Login } from './pages/Login';
import { Problems } from './pages/Problems';
import { loadUnlock, setUnlock, startUnlockSync, useUnlock } from './unlock';
import { PinDialog } from './components/PinDialog';
import { ProjectsPage } from './pages/ProjectsPage';
import { MachinesPage } from './pages/MachinesPage';
import { MemoryPage } from './pages/MemoryPage';
import { RunPage } from './pages/Run';
import { Settings } from './pages/Settings';
import { SharedLinks } from './pages/SharedLinks';
import { ToolsPage } from './pages/ToolsPage';
import { VaultPage } from './pages/VaultPage';
import { Stats } from './pages/Stats';
import { SetupWizard } from './pages/SetupWizard';
import { UsePage } from './pages/UsePage';
import { ChatPage } from './pages/ChatPage';
import { ModelBenchPage } from './pages/ModelBenchPage';
import { useStored } from './stored';
import { useIsPhone } from './phone';
import { LabPage } from './lab/LabPage';
import { fitTabs } from './navFit';
import { MapView } from './map/Map3D';

interface Me {
  id: string;
  username: string;
  role: 'admin' | 'user' | 'viewer';
}

const TABS = { use: 'Use', chat: 'Chat', canvas: 'Workflow', map: 'Map', activity: 'Activity', hivebot: 'HiveBot', skills: 'Skills', tools: 'Tools', projects: 'Projects', files: 'Files', memory: 'Memory', machines: 'Machines', run: 'Quick council', stats: 'Stats', lab: 'Lab', modelbench: 'Model test', settings: 'Settings', shares: 'Shared links', vault: 'Vault', problems: 'Problems' } as const;
type Tab = keyof typeof TABS;
/** Viewers only use canvases and the typed chat. */
const VIEWER_TABS: Tab[] = ['use', 'chat', 'map', 'activity', 'settings', 'problems'];
/** Phone: these five sit in the bottom bar; everything else is under "More ▾" (R63). */
const PHONE_TABS: Tab[] = ['chat', 'hivebot', 'projects', 'canvas', 'settings'];
/** Phone bottom bar labels that differ from the top bar. */
const PHONE_LABEL: Partial<Record<Tab, string>> = { canvas: 'Workflows' };

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [rawTab, setStoredTab] = useStored<Tab>('tab', 'canvas');
  // R189: "Active workflows" is part of Activity now (old links and a stored tab go there).
  const storedTab: Tab = (rawTab as string) === 'active' ? 'activity' : rawTab;
  // ?tab=… in the address wins (a tab opened with the middle mouse button), and switching keeps the address current.
  const [urlTab] = useState(() => {
    const t = new URLSearchParams(location.search).get('tab');
    return (t === 'active' ? 'activity' : t) as Tab | null;
  });
  // R189: Activity → a HiveBot chat: the HiveBot page opens it (also when it mounts later).
  // R302: a link to an older talk (?tab=hivebot&hivebot=…) opens it too.
  const [hivebotOpen, setHivebotOpen] = useState<{ id: string; n: number } | undefined>(() => {
    const id = new URLSearchParams(location.search).get('hivebot');
    return id ? { id, n: 1 } : undefined;
  });
  const setTab = (t: Tab) => {
    setStoredTab(t);
    try {
      const u = new URL(location.href);
      u.searchParams.set('tab', t);
      history.replaceState(null, '', u);
    } catch {}
  };
  useEffect(() => {
    if (urlTab && urlTab in TABS) setStoredTab(urlTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const unlock = useUnlock();
  // Load once, then keep the lock state fresh (focus / tab-visible / every minute) so the browser and phone never show a stale lock.
  // R225: again after every login: asked before it, the answer was "no", and the button stayed away for up to a minute.
  useEffect(() => {
    if (!me) return;
    void loadUnlock();
    return startUnlockSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.username]);
  const [pinAsk, setPinAsk] = useState(false);
  const allowed = (t: Tab) => t in TABS && (me?.role !== 'viewer' || VIEWER_TABS.includes(t));
  const tab: Tab = allowed(storedTab) ? storedTab : me?.role === 'admin' ? 'canvas' : 'use';
  // Tabs stay mounted once opened, so switching never loses what you picked or a running council.
  const [opened, setOpened] = useState<Set<Tab>>(() => new Set([tab]));
  useEffect(() => setOpened((o) => (o.has(tab) ? o : new Set(o).add(tab))), [tab]);
  // "Use in chat" (Models → Uncensoring models): the Chat page opens the new chat itself.
  // R103: Settings → Timers jumps to a tab (a workflow's schedule, keep-loaded blocks).
  useEffect(() => {
    const go = (e: Event) => {
      const t = (e as CustomEvent<string>).detail as Tab;
      if (allowed(t)) setTab(t);
    };
    window.addEventListener('hm:open-tab', go);
    return () => window.removeEventListener('hm:open-tab', go);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.role]);
  useEffect(() => {
    const open = () => setTab('chat');
    window.addEventListener('hm:open-chat', open);
    return () => window.removeEventListener('hm:open-chat', open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [unseen, setUnseen] = useState(0);
  const [waiting, setWaiting] = useState(0);
  // Activity → Follow on canvas: the Workflow tab shows that run live.
  const [followRequest, setFollowRequest] = useState<FollowRequest>();
  const [serverDown, setServerDown] = useState(false);
  const [wizard, setWizard] = useState(false);
  const [build, setBuild] = useState<{ version: string; release: string }>();
  const phone = useIsPhone();
  const [more, setMore] = useState(false);

  // Desktop top bar: the tabs that don't fit go under "More ▾" (measured, so nothing is ever cut off).
  const navTabs = (Object.keys(TABS) as Tab[]).filter(allowed);
  const navRef = useRef<HTMLElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [shownTabs, setShownTabs] = useState<Tab[] | null>(null);
  const [navMore, setNavMore] = useState(false);
  const navKey = navTabs.join();
  useLayoutEffect(() => {
    const nav = navRef.current;
    const box = measureRef.current;
    if (phone || !nav || !box) return;
    const measure = () => {
      const kids = [...box.children] as HTMLElement[];
      if (kids.length !== navTabs.length + 1) return;
      const widths = kids.slice(0, -1).map((k) => k.getBoundingClientRect().width);
      const moreWidth = kids[kids.length - 1].getBoundingClientRect().width;
      const gap = parseFloat(getComputedStyle(nav).columnGap) || 0;
      const next = fitTabs(widths, nav.clientWidth, moreWidth, gap, navTabs.indexOf(tab)).map((i) => navTabs[i]);
      setShownTabs((prev) => (prev && prev.join() === next.join() ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    ro.observe(box);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, tab, navKey, unseen, waiting, !!me]);
  useEffect(() => {
    if (!navMore) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !moreRef.current?.contains(e.target as Node)) setNavMore(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [navMore]);

  useEffect(() => {
    api<{ version: string; release: string }>('/api/health', { quiet: true }).then(setBuild).catch(() => {});
  }, []);

  const load = async () => {
    try {
      const setup = await api<{ needsSetup: boolean }>('/api/setup', { quiet: true });
      setNeedsSetup(setup.needsSetup);
      setServerDown(false);
    } catch {
      setServerDown(true);
    }
    setMe(await api<Me>('/api/auth/me', { quiet: true }).catch(() => null));
  };
  useEffect(() => {
    load();
  }, []);

  // First login: the setup wizard (once per user; Settings → Builder AI shows it again).
  useEffect(() => {
    if (!me || me.role === 'viewer') return;
    api<{ setupDone?: boolean }>('/api/me/prefs', { quiet: true })
      .then((p) => !p.setupDone && setWizard(true))
      .catch(() => {});
  }, [me?.id]);

  // Heartbeat: a dead server or new problems show up without a reload.
  useEffect(() => {
    if (!me) return;
    const beat = async () => {
      try {
        const { unseen } = await api<{ unseen: number }>('/api/problems/unseen', { quiet: true });
        setUnseen(unseen);
        // Runs waiting at a Pause block (yours; an admin's: everyone's).
        const act = await api<{ runs: { paused?: unknown[] }[] }>('/api/activity/running', { quiet: true }).catch(() => undefined);
        if (act) setWaiting(act.runs.reduce((n, r) => n + (r.paused?.length ?? 0), 0));
        setServerDown(false);
      } catch (err) {
        if ((err as { status?: number }).status === 0) setServerDown(true);
        if ((err as { status?: number }).status === 401) setMe(null);
      }
    };
    beat();
    const t = setInterval(beat, 10_000);
    return () => clearInterval(t);
  }, [me]);

  const banner = serverDown && (
    <div role="alert" className="sticky top-0 z-30 bg-red-700 px-4 py-2 text-center text-sm font-medium text-white">
      Lost connection to the HiveMind server. Retrying every 10 seconds… (is the container running?)
    </div>
  );

  // A plain click switches here; the middle button or Ctrl/Cmd+click opens a new browser tab.
  const switchTo = (e: MouseEvent, t: Tab) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    setTab(t);
  };

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    setMe(null);
  };

  if (me === undefined) return banner || null;
  if (!me)
    return (
      <>
        {banner}
        <Login setup={needsSetup} onDone={load} />
        <Toasts />
      </>
    );

  return (
    <>
      {banner}
      {/* Every tab has the same full-width frame, so nothing jumps when you switch. */}
      {/* Phone: room for the bottom bar (its height + the safe area) under every page, so nothing sits under it. */}
      <div className={`hm-frame mx-auto max-w-none p-2 sm:p-4 ${phone ? 'hm-phone-page' : ''}`}>
        {/* R228: above the lists of a phone (z-40), so the lock stays on screen; windows (z-50) go over it. */}
        <header className="hm-header sticky top-0 z-[45] mb-3 bg-[#0d1117] py-1 flex flex-nowrap items-center gap-2 sm:mb-4 sm:gap-3">
          <img src="/icon.svg" className="hm-logo h-7 w-7 shrink-0 sm:h-8 sm:w-8" alt="" />
          <h1 className="hm-brand shrink-0 text-lg font-semibold sm:text-xl">HiveMind</h1>
          {build &&
            // A clean release (e.g. 1.0.0) shows just its version; a rolling build (1.0.0-dev.N) is marked "Beta".
            (build.release.includes('-') || build.release === 'dev' ? (
              <span className={`${phone ? 'min-w-0 truncate' : 'shrink-0'} rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-300`} title={`Commit ${build.version.slice(0, 7)}`}>
                Beta · v{build.release}
              </span>
            ) : (
              <span className={`${phone ? 'min-w-0 truncate' : 'shrink-0'} rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs font-medium text-emerald-300`} title={`Commit ${build.version.slice(0, 7)}`}>
                v{build.release}
              </span>
            ))}
          {!phone && (
            <nav ref={navRef} className="relative ml-2 flex min-w-0 flex-1 items-center gap-0.5 2xl:ml-4 2xl:gap-1">
              {/* Every tab measured off-screen at its real width; the visible row shows only what fits. */}
              <div aria-hidden className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden">
                <div ref={measureRef} className="flex w-max">
                  {navTabs.map((t) => (
                    <span key={t} className={TAB_CLASS}>
                      {TABS[t]}
                      <Badge t={t} unseen={unseen} waiting={waiting} />
                    </span>
                  ))}
                  <span className={TAB_CLASS}>
                    More ▾<MoreBadges unseen={unseen} waiting={waiting} />
                  </span>
                </div>
              </div>
              {(shownTabs ?? navTabs).filter(allowed).map((t) => (
                <a
                  key={t}
                  href={`?tab=${t}`}
                  onClick={(e) => switchTo(e, t)}
                  aria-current={tab === t ? 'page' : undefined}
                  data-tab={t}
                  className={`hm-tab ${TAB_CLASS} ${tab === t ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`}
                >
                  {TABS[t]}
                  <Badge t={t} unseen={unseen} waiting={waiting} />
                </a>
              ))}
              {/* R198: the marker under the active tab (New look); it slides when the tab changes. */}
              <TabMarker nav={navRef} tab={tab} deps={`${(shownTabs ?? navTabs).join()}|${unseen}|${waiting}`} />
              {shownTabs && shownTabs.length < navTabs.length && (
                <div ref={moreRef} className="relative shrink-0">
                  <button
                    type="button"
                    className={`hm-tab ${TAB_CLASS} ${navMore ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`}
                    aria-haspopup="menu"
                    aria-expanded={navMore}
                    onClick={() => setNavMore((o) => !o)}
                  >
                    More ▾
                    <MoreBadges unseen={shownTabs.includes('problems') ? 0 : unseen} waiting={shownTabs.includes('activity') ? 0 : waiting} />
                  </button>
                  {navMore && (
                    <div role="menu" className="absolute top-full right-0 z-50 mt-1 flex min-w-48 flex-col gap-0.5 rounded-lg border border-[#30363d] bg-[#161b22] p-1 shadow-2xl">
                      {navTabs
                        .filter((t) => !shownTabs.includes(t))
                        .map((t) => (
                          <a
                            key={t}
                            role="menuitem"
                            href={`?tab=${t}`}
                            onClick={(e) => {
                              switchTo(e, t);
                              setNavMore(false);
                            }}
                            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm whitespace-nowrap ${tab === t ? 'bg-[#21262d] text-white' : 'text-slate-300 hover:bg-[#21262d] hover:text-white'}`}
                          >
                            {TABS[t]}
                            <Badge t={t} unseen={unseen} waiting={waiting} />
                          </a>
                        ))}
                    </div>
                  )}
                </div>
              )}
            </nav>
          )}
          {(unlock.allowed || me.role !== 'viewer') && (
            // R225: always there and clearly visible, also while the state is still loading.
            // A small lock: one fixed width, so the menu never moves when it unlocks. On a phone too, large enough for a thumb.
            <button
              className={`shrink-0 rounded-md text-center ${phone ? 'order-1 h-11 w-11 border border-[#30363d] text-lg' : 'h-9 w-9 border text-base'} ${unlock.unlocked ? 'border-rose-500/50 bg-rose-500/20' : 'border-[#484f58] bg-[#21262d] hover:border-slate-400'}`}
              title={unlock.unlocked ? 'Unlocked: hidden memory (Memory → Hidden) and hidden workflows show. Click to lock.' : 'Unlock (PIN): show hidden memory and hidden workflows'}
              aria-label={unlock.unlocked ? 'Lock' : 'Unlock'}
              onClick={() => (unlock.unlocked ? void setUnlock(false).catch(() => {}) : setPinAsk(true))}
            >
              {unlock.unlocked ? '🔓' : '🔒'}
            </button>
          )}
          {pinAsk && <PinDialog hasPin={!!unlock.hasPin} onClose={() => setPinAsk(false)} />}
          {me.role === 'admin' && <NightButton phone={phone} />}
          <span className="ml-auto" />
          {me.role !== 'viewer' && (
            <div className={`shrink-0 ${phone ? 'order-2' : ''}`}>
              <MemoryButton />
            </div>
          )}
          {!phone && (
            <span className="hidden shrink-0 text-sm whitespace-nowrap text-slate-400 2xl:inline" title={`Role: ${me.role}`}>
              {me.username}
              {me.role !== 'user' && <span className="ml-1.5 rounded bg-[#21262d] px-1.5 py-0.5 text-xs text-slate-400">{me.role}</span>}
            </span>
          )}
          {!phone && (
            <button className="btn-ghost shrink-0 whitespace-nowrap" onClick={logout}>
              Log out
            </button>
          )}
        </header>
        {tab === 'map' && (
          // R63: on a phone the map ends above the bottom bar (its controls were half under it).
          <div className={`hm-pane ${phone ? 'h-[calc(100dvh-3.5rem-var(--hm-bar))]' : 'h-[calc(100vh-3.5rem)]'}`}>
            <MapView />
          </div>
        )}
        {opened.has('use') && (
          <div className="hm-pane" hidden={tab !== 'use'}>
            <UsePage active={tab === 'use'} viewer={me.role === 'viewer'} onProblem={() => setUnseen((n) => n + 1)} onBuild={() => setTab('canvas')} />
          </div>
        )}
        {opened.has('chat') && (
          <div className="hm-pane" hidden={tab !== 'chat'}>
            <ChatPage active={tab === 'chat'} />
          </div>
        )}
        {opened.has('canvas') && (
          <div className="hm-pane" hidden={tab !== 'canvas'}>
            <CanvasPage active={tab === 'canvas'} onProblem={() => setUnseen((n) => n + 1)} followRequest={followRequest} />
          </div>
        )}
        {opened.has('projects') && (
          <div className="hm-pane" hidden={tab !== 'projects'}>
            <ProjectsPage active={tab === 'projects'} />
          </div>
        )}
        {opened.has('skills') && (
          <div className="hm-pane" hidden={tab !== 'skills'}>
            <SkillsPanel isAdmin={me.role === 'admin'} active={tab === 'skills'} />
          </div>
        )}
        {opened.has('tools') && (
          <div className="hm-pane" hidden={tab !== 'tools'}>
            <ToolsPage active={tab === 'tools'} />
          </div>
        )}
        {opened.has('files') && (
          <div className="hm-pane" hidden={tab !== 'files'}>
            <FilesPage isAdmin={me.role === 'admin'} active={tab === 'files'} />
          </div>
        )}
        {opened.has('memory') && (
          <div className="hm-pane" hidden={tab !== 'memory'}>
            <MemoryPage active={tab === 'memory'} />
          </div>
        )}
        {opened.has('machines') && (
          <div className="hm-pane" hidden={tab !== 'machines'}>
            <MachinesPage active={tab === 'machines'} />
          </div>
        )}
        {opened.has('run') && (
          <div className="hm-pane" hidden={tab !== 'run'}>
            <RunPage active={tab === 'run'} onProblem={() => setUnseen((n) => n + 1)} />
          </div>
        )}
        {opened.has('stats') && (
          <div className="hm-pane" hidden={tab !== 'stats'}>
            <Stats active={tab === 'stats'} isAdmin={me.role === 'admin'} />
          </div>
        )}
        {opened.has('lab') && (
          <div className="hm-pane" hidden={tab !== 'lab'}>
            <LabPage active={tab === 'lab'} />
          </div>
        )}
        {opened.has('hivebot') && (
          <div className="hm-pane" hidden={tab !== 'hivebot'}>
            <HiveBotPage active={tab === 'hivebot'} openRequest={hivebotOpen} />
          </div>
        )}
        {opened.has('modelbench') && (
          <div className="hm-pane" hidden={tab !== 'modelbench'}>
            <ModelBenchPage active={tab === 'modelbench'} isAdmin={me.role === 'admin'} />
          </div>
        )}
        {opened.has('activity') && (
          <div className="hm-pane" hidden={tab !== 'activity'}>
            <ActivityPage
              active={tab === 'activity'}
              isAdmin={me.role === 'admin'}
              onOpenLab={() => setTab('lab')}
              onOpenUncensor={() => {
                // Settings may not be open yet: it reads these when it mounts; open ones hear the event.
                try {
                  localStorage.setItem('hm.settings.section', JSON.stringify('models'));
                  localStorage.setItem('hm.models.tab', JSON.stringify('uncensor'));
                } catch {}
                setTab('settings');
                setTimeout(() => window.dispatchEvent(new Event('hm:open-uncensor')), 0);
              }}
              onFollow={(runId, title) => {
                setFollowRequest((f) => ({ runId, title, n: (f?.n ?? 0) + 1 }));
                setTab('canvas');
              }}
              onOpenChat={(kind, id) => {
                if (kind === 'hivebot') {
                  setHivebotOpen((o) => ({ id, n: (o?.n ?? 0) + 1 }));
                  if (allowed('hivebot')) setTab('hivebot');
                  return;
                }
                // The Chat page reads this when it mounts; an open one hears the event.
                try {
                  localStorage.setItem('hm.chatv2.current', JSON.stringify(id));
                } catch {}
                window.dispatchEvent(new CustomEvent('hm:open-chat', { detail: { id } }));
              }}
            />
          </div>
        )}
        {opened.has('settings') && (
          <div className="hm-pane" hidden={tab !== 'settings'}>
            <Settings role={me.role} meId={me.id} active={tab === 'settings'} onWizard={() => setWizard(true)} />
          </div>
        )}
        {opened.has('shares') && (
          <div className="hm-pane" hidden={tab !== 'shares'}>
            <SharedLinks active={tab === 'shares'} />
          </div>
        )}
        {opened.has('vault') && (
          <div className="hm-pane" hidden={tab !== 'vault'}>
            <VaultPage active={tab === 'vault'} />
          </div>
        )}
        {opened.has('problems') && (
          <div className="hm-pane" hidden={tab !== 'problems'}>
            <Problems isAdmin={me.role === 'admin'} active={tab === 'problems'} onSeen={() => setUnseen(0)} />
          </div>
        )}
      </div>
      {phone && (
        <>
          {more && <div className="fixed inset-0 z-40 bg-black/50" onClick={() => setMore(false)} />}
          {more && (
            <div className="hm-sheet fixed inset-x-0 bottom-[calc(3.75rem+env(safe-area-inset-bottom))] z-50 mx-2 grid max-h-[75vh] grid-cols-2 gap-2 overflow-y-auto rounded-xl border border-[#30363d] bg-[#161b22] p-3 shadow-2xl">
              {(Object.keys(TABS) as Tab[])
                .filter((t) => allowed(t) && !PHONE_TABS.includes(t))
                .map((t) => (
                  <button
                    key={t}
                    className={`flex min-h-11 items-center gap-2 rounded-lg px-3 text-left text-sm ${tab === t ? 'bg-[#21262d] text-white' : 'text-slate-300'}`}
                    onClick={() => {
                      setTab(t);
                      setMore(false);
                    }}
                  >
                    <span className="w-5 text-center text-base leading-none" aria-hidden>
                      {PHONE_ICONS[t]}
                    </span>
                    {TABS[t]}
                    <Badge t={t} unseen={unseen} waiting={waiting} />
                  </button>
                ))}
              {/* R213: on a phone the log was the last of 25 lines in Settings. */}
              {me.role !== 'viewer' && (
                <button
                  className="flex min-h-11 items-center gap-2 rounded-lg px-3 text-left text-sm text-slate-300"
                  onClick={() => {
                    // Settings may not be there yet (it opens on its first visit): it reads this when it starts.
                    sessionStorage.setItem('hm.settings.open', 'logs');
                    setTab('settings');
                    setMore(false);
                    window.dispatchEvent(new Event('hm:open-settings'));
                  }}
                >
                  <span className="w-5 text-center text-base leading-none" aria-hidden>
                    📜
                  </span>
                  Logs
                </button>
              )}
              <div className="col-span-2 flex items-center pt-1 text-xs text-slate-500">
                Signed in as {me.username}
                <button className="btn-ghost ml-auto min-h-11 text-sm" onClick={logout}>
                  Log out
                </button>
              </div>
            </div>
          )}
          <nav className="hm-phonebar fixed inset-x-0 bottom-0 z-50 flex border-t border-[#30363d] bg-[#0d1117]/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
            {PHONE_TABS.filter(allowed).map((t) => (
              <button
                key={t}
                aria-current={tab === t ? 'page' : undefined}
                onClick={() => {
                  setTab(t);
                  setMore(false);
                }}
                className={`flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-xs ${tab === t ? 'text-white' : 'text-slate-400'}`}
              >
                <span className="text-lg leading-none" aria-hidden>
                  {PHONE_ICONS[t]}
                </span>
                <span className="flex items-center gap-1">
                  {PHONE_LABEL[t] ?? TABS[t]}
                  <Badge t={t} unseen={unseen} waiting={waiting} />
                </span>
              </button>
            ))}
            <button
              onClick={() => setMore((m) => !m)}
              className={`flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-xs ${more || !PHONE_TABS.includes(tab) ? 'text-white' : 'text-slate-400'}`}
            >
              <span className="text-lg leading-none" aria-hidden>
                ☰
              </span>
              <span className="flex items-center gap-1">
                More ▾
                {(unseen > 0 || waiting > 0) && <span className="h-2 w-2 rounded-full bg-red-600" />}
              </span>
            </button>
          </nav>
        </>
      )}
      {wizard && <SetupWizard onDone={() => setWizard(false)} onOpen={(t) => setTab(t)} />}
      <ChatNotices />
      <Toasts />
    </>
  );
}

/**
 * R198: the lit bar under the active top tab (shown in the New look only). A 1 px wide bar, moved and stretched with
 * transform, so changing tabs slides it without any layout work. Re-measured when the row changes size.
 */
function TabMarker({ nav, tab, deps }: { nav: RefObject<HTMLElement | null>; tab: string; deps: string }) {
  const bar = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const row = nav.current;
    const el = bar.current;
    if (!row || !el) return;
    const place = () => {
      const a = row.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
      if (!a) {
        el.removeAttribute('data-ready');
        return;
      }
      const inset = 8;
      const w = Math.max(4, a.offsetWidth - inset * 2);
      el.style.transform = `translateX(${a.offsetLeft + inset}px) scaleX(${w})`;
      // The first placement jumps; later ones slide (the CSS transition is only on with data-ready).
      if (!el.hasAttribute('data-ready')) requestAnimationFrame(() => el.setAttribute('data-ready', ''));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(row);
    return () => ro.disconnect();
  }, [nav, tab, deps]);
  return <span ref={bar} className="hm-tabmark" aria-hidden />;
}

const TAB_CLASS = 'flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm whitespace-nowrap 2xl:px-3';

/** On "More ▾": the badges of the tabs inside it. */
function MoreBadges({ unseen, waiting }: { unseen: number; waiting: number }) {
  return (
    <>
      {unseen > 0 && <span className="rounded-full bg-red-600 px-1.5 text-xs font-semibold text-white">{unseen}</span>}
      {waiting > 0 && (
        <span className="rounded-full bg-orange-500 px-1.5 text-xs font-semibold text-white" title="Runs waiting for you at a Pause block">
          {waiting}
        </span>
      )}
    </>
  );
}

/** Every tab has an icon (phone bottom bar and More menu). */
const PHONE_ICONS: Record<Tab, string> = {
  use: '✨',
  chat: '💬',
  canvas: '🕸',
  map: '🗺',
  hivebot: '🤖',
  skills: '🧩',
  tools: '🧰',
  projects: '📁',
  files: '📄',
  memory: '🧠',
  machines: '🖥',
  run: '👥',
  stats: '📊',
  lab: '🧪',
  modelbench: '⚖',
  activity: '⏱',
  settings: '⚙',
  shares: '🔗',
  vault: '🔐',
  problems: '⚠',
};

/** Problems not seen yet; runs waiting at a Pause block. */
function Badge({ t, unseen, waiting }: { t: Tab; unseen: number; waiting: number }) {
  if (t === 'problems' && unseen > 0) return <span className="rounded-full bg-red-600 px-1.5 text-xs font-semibold text-white">{unseen}</span>;
  if (t === 'activity' && waiting > 0)
    return (
      <span className="rounded-full bg-orange-500 px-1.5 text-xs font-semibold text-white" title="Runs waiting for you at a Pause block">
        {waiting}
      </span>
    );
  return null;
}
