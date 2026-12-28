import type { OutputFile } from '@hivemind/shared';
import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { toast } from '../notify';
import { externalLinks } from './links';
import { highlightPending, renderMarkdown } from './markdown';

let fileRoute: ((path: string, inline: boolean) => string) | undefined;
/** The shared-chat page (no login) opens files through its link instead of /api/files. */
export const setFileRoute = (route: (path: string, inline: boolean) => string) => {
  fileRoute = route;
};
export const fileUrl = (path: string, inline = true) => fileRoute?.(path, inline) ?? `/api/files/raw?${inline ? 'inline=1&' : ''}path=${encodeURIComponent(path)}`;

/** A website in the answer: a ```html block, or the whole answer when it is an HTML document. */
export function findHtml(text?: string): string | undefined {
  if (!text) return;
  const block = text.match(/```html?[^\n]*\n([\s\S]*?)```/i)?.[1];
  if (block) return block.trim();
  if (/^\s*(<!doctype html|<html)/i.test(text)) return text.trim();
}

/** The stored path and name behind an /api/files/raw address; undefined for anything else. */
export function rawFile(href: string | undefined): { path: string; name: string } | undefined {
  const q = /^\/api\/files\/raw\?(.+)$/.exec((href ?? '').replace(/&amp;/g, '&'))?.[1];
  const path = q && new URLSearchParams(q).get('path');
  return path ? { path, name: path.split('/').pop() || path } : undefined;
}

/** R290: a workbook, a PDF or another file, seen at a glance. */
export const fileIcon = (name: string) => (/\.(xlsx|csv)$/i.test(name) ? '📊' : /\.pdf$/i.test(name) ? '📕' : /\.docx$/i.test(name) ? '📝' : '📄');

/**
 * R127: a file address the model typed as code or as bare text becomes a real download link with the file's name. (The
 * small models write `/api/files/raw?path=…` in backticks, which nobody can click.) Not inside links or code blocks.
 */
export function linkFileAddresses(html: string): string {
  const a = (raw: string) => {
    const f = rawFile(raw);
    if (!f) return raw;
    const name = f.name.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `<a href="${fileUrl(f.path, false).replace(/&/g, '&amp;').replace(/"/g, '%22')}">📄 ${name}</a>`;
  };
  return html
    .split(/(<a\b[\s\S]*?<\/a>|<pre\b[\s\S]*?<\/pre>)/i)
    .map((part, i) => (i % 2 ? part : part.replace(/<code>\s*(\/api\/files\/raw\?[^<]+?)\s*<\/code>/g, (_, u: string) => a(u)).replace(/(^|[\s>(])(\/api\/files\/raw\?[^\s<>"]*[^\s<>".,;:!?])/g, (_, pre: string, u: string) => pre + a(u))))
    .join('');
}

/**
 * Markdown → safe HTML (R155: callouts, code blocks with copy and colours, task lists; see markdown.ts); hm-file: links
 * become pictures/downloads from the files folder. `live`: still streaming.
 */
export function render(text: string, live = false): { html: string; pending: { lang: string; code: string }[] } {
  const out = renderMarkdown(text, {
    live,
    before: (html) => linkFileAddresses(html.replace(/(src|href)="hm-file:([^"]+)"/g, (_, attr, p) => `${attr}="${fileUrl(decodeURIComponent(p))}"`)),
  });
  return { ...out, html: externalLinks(out.html) };
}

/** The copy button of a code block (one listener for the whole answer). */
function copyCode(e: { target: EventTarget }) {
  const b = (e.target as Element).closest?.('button.hm-copy');
  if (!b) return;
  const code = b.closest('.hm-code')?.querySelector('code')?.textContent ?? '';
  void navigator.clipboard?.writeText(code.replace(/\n$/, '')).then(
    () => {
      toast('Copied', 'ok');
      b.textContent = 'Copied ✓';
      setTimeout(() => (b.textContent = 'Copy'), 1500);
    },
    () => toast('Could not copy: the browser did not allow it', 'info'),
  );
}

/**
 * Websites from models run in a sandboxed frame with an opaque origin: their scripts work,
 * but they can never reach HiveMind's cookies, pages or API.
 */
export function SitePreview({ html, height = 480 }: { html: string; height?: number }) {
  return <iframe title="Website preview" sandbox="allow-scripts allow-forms allow-modals allow-popups" srcDoc={html} className="w-full rounded-md border border-[#30363d] bg-white" style={{ height }} />;
}

/** Opens the site in a new tab, still inside a sandboxed frame. */
export function openSiteInTab(html: string) {
  const w = window.open('', '_blank');
  if (!w) return toast('Your browser blocked the new tab', 'info');
  w.document.title = 'HiveMind preview';
  const frame = w.document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
  frame.srcdoc = html;
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff';
  w.document.body.style.margin = '0';
  w.document.body.appendChild(frame);
}

export function downloadText(name: string, text: string, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Files a run made: pictures as thumbnails, everything else as download chips; HTML files can be previewed. */
export function FileChips({ files, onPreviewHtml }: { files: OutputFile[]; onPreviewHtml?: (html: string) => void }) {
  if (!files.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {files.map((f) =>
        /\.(wav|mp3|m4a|ogg|flac)$/i.test(f.path) ? (
          <span key={f.path} className="flex items-center gap-2 rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs" title={f.path}>
            🔊 {f.path.split('/').pop()}
            <audio controls preload="none" src={fileUrl(f.path)} className="h-8 max-w-full" />
          </span>
        ) : f.kind === 'image' ? (
          <a key={f.path} href={fileUrl(f.path)} target="_blank" rel="noreferrer" title={f.path}>
            <img src={fileUrl(f.path)} alt="" className="hm-pop h-24 w-24 rounded-md border border-[#30363d] object-cover" />
          </a>
        ) : (
          <span key={f.path} className="flex items-center gap-1 rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs">
            📄 {f.path.split('/').pop()}
            {f.kind === 'html' && onPreviewHtml && (
              <button
                className="ml-1 text-indigo-400 hover:underline"
                onClick={async () => onPreviewHtml(await (await fetch(fileUrl(f.path))).text())}
              >
                preview
              </button>
            )}
            <a className="ml-1 text-indigo-400 hover:underline" href={fileUrl(f.path, false)}>
              download
            </a>
          </span>
        ),
      )}
    </div>
  );
}

/** A final answer: formatted text, a live preview when it made a website, and the files it saved. */
export function AnswerView({ text, files = [], compact, live }: { text?: string; files?: OutputFile[]; compact?: boolean; live?: boolean }) {
  const inlineHtml = useMemo(() => findHtml(text), [text]);
  const [fileHtml, setFileHtml] = useState<string>();
  const html = fileHtml ?? inlineHtml;
  const [tab, setTab] = useState<'answer' | 'preview' | 'code'>(html ? 'preview' : 'answer');
  useEffect(() => {
    if (html) setTab('preview');
  }, [!!html]);
  // R155: a long streaming answer is rendered when the browser has a moment, not on every word.
  const shown = useDeferredValue(text);
  const [coloured, setColoured] = useState(0);
  const out = useMemo(() => (shown ? render(shown, !!live) : { html: '', pending: [] }), [shown, live, coloured]);
  useEffect(() => {
    if (!out.pending.length) return;
    let gone = false;
    highlightPending(out.pending)
      .then(() => !gone && setColoured((n) => n + 1))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [out]);
  const rendered = out.html;

  return (
    <div className="space-y-2">
      {html && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {(['preview', 'code', 'answer'] as const).map((t) => (
            <button key={t} className={`rounded-md px-2 py-1 ${tab === t ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-[#21262d]'}`} onClick={() => setTab(t)}>
              {t === 'preview' ? '🌐 Preview' : t === 'code' ? 'Code' : 'Answer'}
            </button>
          ))}
          <button className="btn-ghost ml-auto px-2 py-0.5 text-xs" onClick={() => openSiteInTab(html)}>
            Open in new tab
          </button>
          <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => downloadText('site.html', html, 'text/html')}>
            Download .html
          </button>
        </div>
      )}
      {html && tab === 'preview' && <SitePreview html={html} height={compact ? 360 : 520} />}
      {html && tab === 'code' && (
        <div className="relative">
          <button className="btn-ghost absolute top-1 right-1 px-2 py-0.5 text-xs" onClick={() => navigator.clipboard.writeText(html).then(() => toast('Copied', 'ok'))}>
            Copy
          </button>
          <pre className="max-h-[60vh] overflow-auto rounded-md bg-[#0d1117] p-3 text-xs text-slate-300">{html}</pre>
        </div>
      )}
      {(!html || tab === 'answer') && text && <div className={live ? 'hm-md hm-md-live' : 'hm-md'} onClick={copyCode} dangerouslySetInnerHTML={{ __html: rendered }} />}
      <FileChips files={files} onPreviewHtml={(h) => setFileHtml(h)} />
    </div>
  );
}
