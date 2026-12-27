import { useEffect, useState, type ReactNode } from 'react';
import { useIsPhone } from '../phone';
import { PictureReaderPanel } from './PictureReader';
import { useStored } from '../stored';
import { ColibriPanel } from './Colibri';
import { RobotsPanel } from './Robots';
import { Models } from './Models';
import { ChatSettingsPanel } from './ChatSettings';
import { Providers } from './Providers';
import { WebBrowserPanel } from './WebBrowserPanel';
import { BuilderSettings, HomeAssistantPanel, HuggingFacePanel, VoicePanel, MemorySettings, OpenAIApiSettings, SearchSettingsPanel, TrainingPanel, RunLimitsPanel, NightWorkPanel } from './SettingsExtra';
import { Tokens } from './Tokens';
import { UnlockPinPanel } from '../components/PinDialog';
import { T3CodePanel } from './T3Code';
import { Users } from './Users';
import { Access } from './Access';
import { GithubPanel } from './GithubSkills';
import { LogFilePanel } from './LogFile';
import { TimersPanel } from './Timers';
import { LookPanel } from '../components/LookPanel';

type Role = 'admin' | 'user' | 'viewer';

const SECTIONS = {
  providers: 'AI providers',
  models: 'Models',
  chat: 'Chat',
  look: 'Look and motion',
  colibri: 'Colibri',
  robots: 'Robots & installers',
  builder: 'Builder AI',
  search: 'Web search and browser',
  memory: 'Memory',
  voice: 'Voice',
  homeassistant: 'Home Assistant',
  huggingface: 'Hugging Face',
  training: 'Training',
  nightwork: 'Night work',
  timers: '⏰ Timers',
  limits: 'Run limits',
  pictures: 'Pictures',
  github: 'GitHub',
  users: 'Users',
  access: 'Access',
  tokens: 'API tokens',
  api: 'OpenAI API',
  t3: 'T3 Code',
  unlock: 'Unlock PIN',
  logs: 'Log file',
} as const;
type Section = keyof typeof SECTIONS;

/** Viewers only get their API tokens; users everything but Users and Access. */
const shown = (role: Role, s: Section) => (role === 'viewer' ? s === 'tokens' || s === 'api' || s === 'look' : (s !== 'users' && s !== 'access' && s !== 'colibri' && s !== 'robots' && s !== 'nightwork' && s !== 'logs') || role === 'admin');

export function Settings({ role, meId, active, onWizard }: { role: Role; meId: string; active: boolean; onWizard: () => void }) {
  const [stored, setSection] = useStored<Section>('settings.section', 'providers');
  const isAdmin = role === 'admin';
  const [list, setList] = useState(true);
  const section: Section = stored in SECTIONS && shown(role, stored) ? stored : role === 'viewer' ? 'tokens' : 'providers';
  useEffect(() => {
    // On a phone the list closes too, or the section opens unseen behind it.
    const go = (s: Section) => {
      setSection(s);
      setList(false);
    };
    const open = () => go('models');
    const openAt = () => {
      const s = sessionStorage.getItem('hm.settings.open');
      sessionStorage.removeItem('hm.settings.open');
      if (s && s in SECTIONS) go(s as Section);
    };
    openAt();
    window.addEventListener('hm:open-uncensor', open);
    window.addEventListener('hm:open-settings', openAt);
    return () => {
      window.removeEventListener('hm:open-uncensor', open);
      window.removeEventListener('hm:open-settings', openAt);
    };
  }, [setSection]);
  const panel = (s: Section, node: ReactNode) => shown(role, s) && <div hidden={section !== s}>{node}</div>;
  // Phone: the sections as a list; a tap opens one full screen, Back returns to the list.
  const phone = useIsPhone();
  return (
    <div className="flex flex-col gap-4 md:flex-row">
      {phone && !list && (
        <button className="btn-ghost -mb-2 min-h-11 self-start text-sm" onClick={() => setList(true)}>
          ← Settings
        </button>
      )}
      <nav className={`flex shrink-0 gap-1 md:w-48 md:flex-col ${phone ? (list ? 'flex-col' : 'hidden') : 'overflow-x-auto'}`}>
        {(Object.keys(SECTIONS) as Section[])
          .filter((s) => shown(role, s))
          .map((s) => (
            <button
              key={s}
              onClick={() => {
                setSection(s);
                setList(false);
              }}
              aria-current={section === s && !(phone && list) ? 'page' : undefined}
              className={`hm-side-item shrink-0 rounded-md px-3 text-left text-sm ${phone ? 'min-h-11 border border-[#30363d]' : 'py-2'} ${section === s ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`}
            >
              {SECTIONS[s]}
            </button>
          ))}
      </nav>
      <div className={`min-w-0 flex-1 ${phone && list ? 'hidden' : ''}`}>
        {/* All sections stay mounted, so switching never loses a search or a half-typed key. */}
        {panel('providers', <Providers isAdmin={isAdmin} />)}
        {panel('unlock', <UnlockPinPanel />)}
        {panel('models', <Models active={active && section === 'models'} isAdmin={isAdmin} />)}
        {panel('chat', <ChatSettingsPanel active={active && section === 'chat'} />)}
        {panel('look', <LookPanel />)}
        {panel('colibri', <ColibriPanel active={active && section === 'colibri'} />)}
        {panel('robots', <RobotsPanel active={active && section === 'robots'} />)}
        {panel('builder', <BuilderSettings active={active && section === 'builder'} onWizard={onWizard} />)}
        {panel(
          'search',
          <div className="space-y-4">
            <SearchSettingsPanel isAdmin={isAdmin} />
            <WebBrowserPanel isAdmin={isAdmin} />
          </div>,
        )}
        {panel('memory', <MemorySettings active={active && section === 'memory'} />)}
        {panel('voice', <VoicePanel isAdmin={isAdmin} active={active && section === 'voice'} />)}
        {panel('homeassistant', <HomeAssistantPanel isAdmin={isAdmin} active={active && section === 'homeassistant'} />)}
        {panel('huggingface', <HuggingFacePanel isAdmin={isAdmin} active={active && section === 'huggingface'} />)}
        {panel('training', <TrainingPanel isAdmin={isAdmin} active={active && section === 'training'} />)}
        {panel('nightwork', <NightWorkPanel isAdmin={isAdmin} active={active && section === 'nightwork'} />)}
        {panel('timers', <TimersPanel active={active && section === 'timers'} onOpen={(s) => s in SECTIONS && setSection(s as Section)} />)}
        {panel('limits', <RunLimitsPanel isAdmin={isAdmin} active={active && section === 'limits'} />)}
        {panel('pictures', <PictureReaderPanel isAdmin={isAdmin} active={active && section === 'pictures'} />)}
        {panel('github', <GithubPanel active={active && section === 'github'} />)}
        {panel('users', <Users meId={meId} active={active && section === 'users'} />)}
        {panel('access', <Access active={active && section === 'access'} />)}
        {panel('tokens', <Tokens isAdmin={isAdmin} />)}
        {panel('api', <OpenAIApiSettings active={active && section === 'api'} onTokens={() => setSection('tokens')} />)}
        {panel('t3', <T3CodePanel active={active && section === 't3'} />)}
        {panel('logs', <LogFilePanel active={active && section === 'logs'} />)}
      </div>
    </div>
  );
}
