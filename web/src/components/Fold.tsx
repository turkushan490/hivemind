import type { ReactNode } from 'react';
import { useStored } from '../stored';

/** A card that folds up to one line; this browser remembers how it was left. */
export function Fold({ id, title, closed, children }: { id: string; title: string; closed?: boolean; children: ReactNode }) {
  const [open, setOpen] = useStored<boolean>(`fold.${id}`, !closed);
  return (
    <details className="rounded-md border border-[#30363d]" open={open}>
      <summary
        className="cursor-pointer px-4 py-3 font-semibold"
        onClick={(e) => {
          e.preventDefault();
          setOpen(!open);
        }}
      >
        {title}
      </summary>
      {children}
    </details>
  );
}
