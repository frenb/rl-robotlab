import { useQuery } from '@tanstack/react-query';
import { ExternalLink, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { fetchRepoFile } from '../../lib/agent';
import { cn } from '../../lib/utils';
import { Button, Spinner } from '../ui';
import type { FileTarget } from './code';

const MAX_LINES = 20_000;

/** A repo file from the agent bridge, numbered, scrolled to and highlighting the target lines. */
export function FileViewer({ target, onClose }: { target: FileTarget; onClose: () => void }) {
  const file = useQuery({ queryKey: ['agent', 'file', target.path], queryFn: () => fetchRepoFile(target.path), retry: false });
  const body = useRef<HTMLDivElement>(null);
  const first = target.line;
  const last = target.end ?? target.line;
  const lines = file.data ? file.data.text.replace(/\r\n/g, '\n').split('\n') : [];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (file.data && first) body.current?.querySelector(`[data-line="${first}"]`)?.scrollIntoView({ block: 'center' });
  }, [file.data, first]);

  const cursorUrl = file.data && `cursor://file/${file.data.abs.replace(/\\/g, '/')}:${first ?? 1}`;
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-label={target.path}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border bg-card shadow-xl"
      >
        <header className="flex items-center gap-3 border-b px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-sm">{target.path}</p>
            <p className="text-[11px] text-muted-foreground">
              {first ? `line${last && last !== first ? `s ${first}-${last}` : ` ${first}`} · ` : ''}
              {file.data ? `${lines.length.toLocaleString()} lines` : ''}
            </p>
          </div>
          {cursorUrl && (
            <a href={cursorUrl} className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
              <ExternalLink className="h-3.5 w-3.5" /> Open in Cursor
            </a>
          )}
          <Button size="icon" variant="ghost" title="Close (Esc)" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </header>
        <div ref={body} className="min-h-0 flex-1 overflow-auto">
          {file.isLoading && <div className="grid h-full place-items-center"><Spinner /></div>}
          {file.error && <p className="p-4 text-sm text-rose-600">{(file.error as Error).message}</p>}
          {file.data && (
            <pre className="py-2 font-mono text-xs leading-5">
              {lines.slice(0, MAX_LINES).map((l, i) => {
                const n = i + 1;
                const hit = first != null && n >= first && n <= (last ?? first);
                return (
                  <div key={n} data-line={n} className={cn('flex', hit && 'bg-amber-500/15')}>
                    <span className="sticky left-0 w-14 shrink-0 select-none bg-card pr-3 text-right text-muted-foreground/70">{n}</span>
                    <span className="whitespace-pre pr-4">{l || ' '}</span>
                  </div>
                );
              })}
              {lines.length > MAX_LINES && <p className="px-4 pt-2 text-muted-foreground">… {lines.length - MAX_LINES} more lines; open it in Cursor.</p>}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
