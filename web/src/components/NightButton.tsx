import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

export interface NightNow {
  show: boolean;
  off?: string;
  job?: string;
  startsAt?: string;
}

/** What the button says; short on a phone. */
export function nightText(n: NightNow, phone: boolean): { label: string; title: string } {
  if (n.off) return { label: phone ? `🌙 Off` : `🌙 No night work until ${n.off}`, title: `Night work is off until ${n.off}. Click to turn it on again.` };
  const what = n.startsAt ? `${n.job} starts at ${n.startsAt}` : `${n.job} is on now`;
  return { label: phone ? '🌙 Stop' : '🌙 No night work today', title: `${what}. Click: no night work until 12:00, so the graphics cards stay free for you.` };
}

/** R333: in the top bar on every page, only while night work is on or starts within two hours. One click, no questions. */
export function NightButton({ phone }: { phone: boolean }) {
  const [n, setN] = useState<NightNow>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const load = () => api<NightNow>('/api/night', { quiet: true }).then(setN).catch(() => {});
    void load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);
  if (!n?.show) return null;
  const { label, title } = nightText(n, phone);
  const click = async () => {
    setBusy(true);
    try {
      const next = await api<NightNow>('/api/night', { method: 'PUT', body: { off: !n.off } });
      setN(next);
      toast(next.off ? `No night work until ${next.off}` : 'Night work is on again', 'ok');
    } catch {
      // The toast says why.
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className={`shrink-0 rounded-md border px-2 text-sm whitespace-nowrap ${phone ? 'order-1 h-11' : 'h-9'} ${n.off ? 'border-[#484f58] bg-[#21262d] text-slate-300' : 'border-amber-500/60 bg-amber-500/15 font-medium text-amber-200 hover:bg-amber-500/25'}`}
      title={title}
      aria-label={title}
      disabled={busy}
      onClick={() => void click()}
    >
      {label}
    </button>
  );
}
