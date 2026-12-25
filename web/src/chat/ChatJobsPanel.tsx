import { useEffect, useState } from 'react';
import { api } from '../api';
import { RunCard } from '../pages/ActiveWorkflows';

/**
 * R181 (C3/C6): the workflow jobs a chat started (run_workflow), with their step, question, result or error — also hours
 * later. Asks again every 5 s while one is still going. Nothing to show: nothing is drawn.
 */
interface JobView {
  jobId: string;
  runId?: string;
  title?: string;
  status: 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
  answer?: unknown;
  error?: string;
  failedLabel?: string;
  progress: { done: number; total: number; now?: string; waiting?: string };
  question?: { text: string };
  files: { name: string; url: string }[];
}

const MARK: Record<JobView['status'], string> = { queued: '⏳', running: '⚙️', paused: '⏸', done: '✓', failed: '✕', cancelled: '■' };

/** The job's workflow on its small live canvas (a finished one replays its end state): open while it runs, one click later. */
function JobCanvas({ job }: { job: JobView }) {
  const going = job.status === 'queued' || job.status === 'running' || job.status === 'paused';
  const [open, setOpen] = useState(going);
  const [at] = useState(() => Date.now());
  if (!job.runId) return null;
  return (
    <>
      <button type="button" className="mt-1 text-[11px] text-indigo-300 hover:underline" onClick={() => setOpen((o) => !o)}>
        {open ? 'Hide the workflow' : 'Show the workflow'}
      </button>
      {open && (
        <div className="mt-1">
          <RunCard compact card={{ runId: job.runId, canvasName: job.title, source: 'chat', owner: '', mine: true, startedAt: at, question: '', ...(!going && { finishedAt: at }) }} />
        </div>
      )}
    </>
  );
}

export function ChatJobsPanel({ kind, chatId }: { kind: 'chat' | 'hivebot'; chatId: string }) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api<{ jobs: JobView[] }>(`/api/chat-jobs/${kind}/${encodeURIComponent(chatId)}`, { quiet: true })
        .then((r) => {
          if (gone) return;
          setJobs(r.jobs);
          if (r.jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'paused')) timer = setTimeout(load, 5000);
        })
        .catch(() => !gone && setJobs([]));
    setJobs([]);
    void load();
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
    };
  }, [kind, chatId]);
  if (!jobs.length) return null;
  return (
    <div className="space-y-1.5" data-testid="chat-jobs">
      {jobs.slice(0, 10).map((j) => (
        <div key={j.jobId} className="rounded-md border border-[#30363d] px-2 py-1.5 text-xs">
          <div className="flex items-center gap-1.5">
            <span aria-label={j.status} title={j.status}>
              {MARK[j.status]}
            </span>
            <span className="min-w-0 flex-1 truncate text-slate-200" title={j.title}>
              {j.title ?? j.jobId}
            </span>
            <span className="shrink-0 text-slate-500">
              {j.progress.done}/{j.progress.total}
            </span>
          </div>
          {j.progress.now && j.status !== 'done' && <div className="truncate text-slate-400">Now: {j.progress.now}</div>}
          {j.progress.waiting && <div className="text-amber-300/90">Waiting for {j.progress.waiting}</div>}
          {j.question && <div className="text-amber-200">Asks: {j.question.text}</div>}
          {j.status === 'failed' && j.error && (
            <div className="break-words text-red-300">
              {j.failedLabel ? `${j.failedLabel}: ` : ''}
              {j.error}
            </div>
          )}
          {j.status === 'done' && j.answer !== undefined && <div className="line-clamp-3 break-words text-slate-400">{String(j.answer).slice(0, 400)}</div>}
          <JobCanvas job={j} />
          {j.files.length > 0 && (
            <div className="mt-0.5 flex flex-wrap gap-1">
              {j.files.slice(0, 6).map((f) => (
                <a key={f.url} href={f.url} target="_blank" rel="noreferrer" className="truncate text-indigo-300 hover:underline">
                  {f.name}
                </a>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
