// R184: 🔊 Read aloud on a chat answer (next to Copy): the shared SpeakButton with the chat's chosen voice.
import { SpeakButton, useChatVoice } from '../../voice';

export function ReadAloud({ text, voiceId }: { text: string; /** A fixed voice (a HiveBot character); undefined = the chat's choice. */ voiceId?: string }) {
  const [chosen] = useChatVoice();
  return <SpeakButton text={text} voiceId={voiceId ?? chosen} className="border-0 text-slate-500 hover:text-slate-200" />;
}
