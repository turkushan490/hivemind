// "Best for": the winner per task, only from results that can be trusted (new test, not unsure).
import type { Best } from './calc';

export function BestFor({ best, onOpen }: { best: Best[]; onOpen: (model: string) => void }) {
  return (
    <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      {best.map((b) => (
        <button
          key={b.key}
          disabled={!b.row}
          onClick={() => b.row && onOpen(b.row.model)}
          className="min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-left enabled:hover:border-indigo-500 disabled:cursor-default"
          title={b.row ? `${b.row.model} — open for everything about it` : 'No result of the new test that is sure enough yet'}
        >
          <div className="text-[11px] uppercase tracking-wide text-slate-400">Best for {b.label.toLowerCase()}</div>
          {b.row ? (
            <>
              <div className="truncate text-sm font-medium text-slate-100">{b.row.name}</div>
              <div className="text-xs text-emerald-300">{b.value}</div>
            </>
          ) : (
            <div className="text-sm italic text-slate-500">not tested properly yet</div>
          )}
        </button>
      ))}
    </div>
  );
}
