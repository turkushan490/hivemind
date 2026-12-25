// R184: next to the chat's message box: 🗣 opens conversation mode, and the voice menu (read answers aloud while they
// are written, which voice, stop).
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { stopSpeaking, useChatVoice, useSpeechState } from '../../voice';
import { unlockAudio } from '../../voiceCore';

interface VoiceList {
  builtin: { id: string }[];
  cloned: { id: string; name: string }[];
  piper: { id: string; name: string }[];
}

/** The voices to choose from, as {id to send, label}: '' is the default from Settings → Voice. */
export function voiceChoices(v: VoiceList | null): { id: string; label: string }[] {
  const out = [{ id: '', label: 'Default voice (Settings → Voice)' }];
  if (!v) return out;
  // A Piper voice's id is "piper:<name>" already.
  for (const p of v.piper ?? []) out.push({ id: p.id.startsWith('piper:') ? p.id : `piper:${p.id}`, label: `${p.name || p.id.replace(/^piper:/, '')} (made here, fast)` });
  for (const c of v.cloned ?? []) out.push({ id: `clone:${c.name || c.id}`, label: `${c.name || c.id} (cloned)` });
  for (const b of v.builtin ?? []) out.push({ id: b.id, label: b.id });
  return out;
}

export function ChatVoiceControls({ auto, setAuto, onTalk, fixedVoice }: { auto: boolean; setAuto: (on: boolean) => void; onTalk: () => void; /** HiveBot chats: the character's own voice (no picker). */ fixedVoice?: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<VoiceList | null>(null);
  const [voice, setVoice] = useChatVoice();
  const speaking = useSpeechState() === 'speaking';
  useEffect(() => {
    if (!open || list || fixedVoice !== undefined) return;
    void api<VoiceList>('/api/voice/voices', { quiet: true })
      .then(setList)
      .catch(() => setList({ builtin: [], cloned: [], piper: [] }));
  }, [open, list, fixedVoice]);
  const choices = voiceChoices(list);
  if (voice && !choices.some((c) => c.id === voice)) choices.push({ id: voice, label: voice });
  return (
    <>
      <button
        type="button"
        className="btn-ghost h-11 shrink-0 px-3"
        title="Conversation mode: talk, and it answers out loud"
        aria-label="Conversation mode"
        onClick={() => {
          unlockAudio(); // in the tap: a phone may play the answers later
          onTalk();
        }}
      >
        🗣
      </button>
      <div className="relative shrink-0">
        <button
          type="button"
          className={`btn-ghost h-11 px-3 ${auto ? 'text-indigo-300' : ''} ${speaking ? 'border-indigo-500' : ''}`}
          title={speaking ? 'Reading aloud — open to stop' : auto ? 'Answers are read aloud while they are written' : 'Voice: read answers aloud'}
          aria-label="Voice menu"
          onClick={() => setOpen((o) => !o)}
        >
          {speaking ? '🔊' : auto ? '🔉' : '🔈'}
        </button>
        {open && (
          <div className="absolute bottom-12 right-0 z-50 w-64 max-w-[calc(100vw-2rem)] space-y-2 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-xs shadow-xl">
            <label className="flex items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => {
                  unlockAudio();
                  setAuto(e.target.checked);
                  if (!e.target.checked) stopSpeaking();
                }}
              />
              Read answers aloud while they are written
            </label>
            {fixedVoice !== undefined ? (
              <div className="text-slate-400">Voice: {fixedVoice || 'the character’s own voice'}</div>
            ) : (
              <label className="block text-slate-400">
                Voice
                <select className="input mt-1 w-full text-xs" value={voice} onChange={(e) => setVoice(e.target.value)}>
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {speaking && (
              <button type="button" className="btn-ghost w-full py-1" onClick={() => stopSpeaking()}>
                ■ Stop reading
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
