import { linkParts } from './links';

/** Plain text with its [text](url) and bare http(s) links clickable (new tab). */
export function LinkText({ text }: { text: string }) {
  return (
    <>
      {linkParts(text).map((p, i) =>
        p.href ? (
          <a key={i} href={p.href} target="_blank" rel="noopener noreferrer" className="break-all text-indigo-300 underline hover:text-indigo-200">
            {p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </>
  );
}
