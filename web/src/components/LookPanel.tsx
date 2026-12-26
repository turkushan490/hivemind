import { LOOKS, MOTIONS, prefersLessMotion, setLook, setMotion, useLook, type Look, type Motion } from '../look';

/** R198: Settings → Look and motion. Saved in this browser only; Classic is the look from before. */
export function LookPanel() {
  const { look, motion } = useLook();
  return (
    <div className="card space-y-5">
      <div>
        <h2 className="text-lg font-semibold">Look and motion</h2>
        <p className="text-sm text-slate-400">Saved in this browser only.</p>
      </div>
      <Choice<Look> name="Look" value={look} options={LOOKS} onPick={setLook} />
      <Choice<Motion> name="Motion" value={motion} options={MOTIONS} onPick={setMotion} />
      {prefersLessMotion() && <p className="text-xs text-slate-400">Your system asks for less motion, so Motion starts at Off here.</p>}
    </div>
  );
}

function Choice<T extends string>({ name, value, options, onPick }: { name: string; value: T; options: { id: T; label: string; hint: string }[]; onPick: (v: T) => void }) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-sm font-medium text-slate-200">{name}</legend>
      <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label={name}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            onClick={() => onPick(o.id)}
            className={`hm-lift min-h-11 rounded-lg border px-3 py-2 text-left text-sm ${value === o.id ? 'border-indigo-400 bg-indigo-500/15 text-white' : 'border-[#30363d] text-slate-300 hover:border-slate-500'}`}
          >
            <span className="block font-medium">{o.label}</span>
            <span className="block text-xs text-slate-400">{o.hint}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}
