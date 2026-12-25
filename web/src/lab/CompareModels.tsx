import { useState } from 'react';
import { api } from '../api';

/**
 * R185: the before/after test of a model made with Build an AI: the original and the new model answer the same three
 * questions (put aside before training when there were enough examples), side by side with the expected answer.
 */

interface Compare {
  base: string;
  trained: string;
  heldOut: boolean;
  rows: { question: string; expected: string; base: string; trained: string }[];
}

export function CompareModels({ jobId }: { jobId: string }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Compare | null>(null);
  const [error, setError] = useState('');
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      setRes(await api<Compare>(`/api/lab/build/compare/${jobId}`, { method: 'POST', quiet: true }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="w-full space-y-2 text-xs">
      <button className="text-left text-indigo-300 hover:text-indigo-200 disabled:opacity-50" disabled={busy} onClick={run}>
        {busy ? 'Asking both models 3 questions… (this can take a few minutes)' : res ? '↻ Ask again' : '⚖ Before / after: ask the original and the new model the same 3 questions'}
      </button>
      {error && <p className="text-amber-300">{error}</p>}
      {res && (
        <div className="space-y-2">
          <p className="text-slate-500">
            {res.heldOut ? 'These 3 questions were kept out of the training, so the new model has never seen them.' : 'There were too few examples to keep questions apart: the new model has seen these 3 in training.'}
          </p>
          {res.rows.map((r, i) => (
            <div key={i} className="space-y-1 rounded bg-[#161b22] p-2">
              <div className="whitespace-pre-wrap break-words text-slate-300">{r.question.slice(-500)}</div>
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="min-w-0">
                  <div className="text-slate-500">Original ({res.base})</div>
                  <div className="whitespace-pre-wrap break-words text-slate-300">{r.base.slice(0, 1200)}</div>
                </div>
                <div className="min-w-0">
                  <div className="text-slate-500">New ({res.trained})</div>
                  <div className="whitespace-pre-wrap break-words text-emerald-200/90">{r.trained.slice(0, 1200)}</div>
                </div>
                <div className="min-w-0">
                  <div className="text-slate-500">Expected (from your data)</div>
                  <div className="whitespace-pre-wrap break-words text-slate-400">{r.expected.slice(0, 1200)}</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
