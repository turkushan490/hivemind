import { useEffect, useState } from 'react';
import { fileUrl } from '../components/AnswerView';

/** R316: a page of show_page, working under the answer: a closed frame that cannot reach HiveMind, other pages or the internet. */
export function MadePage({ path }: { path: string }) {
  const [html, setHtml] = useState<string>();
  useEffect(() => {
    let on = true;
    fetch(fileUrl(path), { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => on && setHtml(t), () => on && setHtml(''));
    return () => void (on = false);
  }, [path]);
  if (html === undefined) return <div className="h-[420px] w-full rounded-md border border-[#30363d] bg-[#0d1117]" />;
  if (!html) return <p className="text-sm text-slate-400">This page is not there any more.</p>;
  return <iframe title="Page made in this chat" data-testid="made-page" sandbox="allow-scripts allow-modals" srcDoc={html} className="h-[420px] w-full rounded-md border border-[#30363d] bg-white" />;
}
