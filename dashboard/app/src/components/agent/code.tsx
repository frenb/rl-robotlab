import { Check, Copy } from 'lucide-react';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { cn } from '../../lib/utils';

/**
 * Copy through a hidden textarea first: it must run synchronously inside the click,
 * and it works where the async clipboard API is refused (plain-http hosts other than
 * localhost, unfocused or embedded pages).
 */
async function copyText(text: string) {
  const area = Object.assign(document.createElement('textarea'), { value: text });
  area.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    area.remove();
  }
  if (!ok) await navigator.clipboard.writeText(text);
}

export function CopyButton({ text, className, title = 'Copy' }: { text: string; className?: string; title?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      title={done ? 'Copied' : title}
      onClick={() => copyText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }, () => {})}
      className={cn('cursor-pointer rounded p-1 text-muted-foreground hover:bg-background/60 hover:text-foreground', className)}
    >
      {done ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

/** A block of text to paste somewhere else, with its copy button in the corner. */
export function CopyBlock({ text }: { text: string }) {
  return (
    <div className="group relative">
      <pre className="whitespace-pre-wrap break-words rounded-md bg-muted py-2 pl-3 pr-9 font-mono text-xs leading-relaxed">{text}</pre>
      <CopyButton text={text} className="absolute right-1 top-1 opacity-60 group-hover:opacity-100" />
    </div>
  );
}

export interface FileTarget {
  path: string;
  line?: number;
  end?: number;
}

/** Opens a repo file in the panel's code viewer; null outside the panel. */
export const OpenFileContext = createContext<((target: FileTarget) => void) | null>(null);
export const useOpenFile = () => useContext(OpenFileContext);

/** `repo:path#L12` or `repo:path#L12-L20` (the links the assistant writes). */
export function parseRepoHref(href: string): FileTarget | null {
  const m = /^repo:([^#]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(href);
  return m ? { path: m[1], line: m[2] ? Number(m[2]) : undefined, end: m[3] ? Number(m[3]) : undefined } : null;
}

/** A repo path as written in prose: `dir/file.ext`, optionally `:12` or `:12-20`. Needs a folder and an extension. */
export function parseRepoPath(text: string): FileTarget | null {
  const m = /^((?:[\w.-]+\/)+[\w.-]*\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?$/.exec(text.trim());
  return m ? { path: m[1], line: m[2] ? Number(m[2]) : undefined, end: m[3] ? Number(m[3]) : undefined } : null;
}

export function FileLink({ target, children, className }: { target: FileTarget; children: ReactNode; className?: string }) {
  const open = useOpenFile();
  if (!open) return <>{children}</>;
  return (
    <button
      type="button"
      onClick={() => open(target)}
      title={`Open ${target.path}${target.line ? `:${target.line}` : ''}`}
      className={cn('cursor-pointer text-left text-primary underline-offset-2 hover:underline', className)}
    >
      {children}
    </button>
  );
}

const DIFF_TONE: [RegExp, string][] = [
  [/^(diff --git|index |\+\+\+ |--- )/, 'text-muted-foreground font-semibold'],
  [/^@@/, 'text-sky-600 dark:text-sky-400'],
  [/^\+/, 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'],
  [/^-/, 'bg-rose-500/10 text-rose-700 dark:text-rose-300'],
  [/^commit [0-9a-f]{7,}/, 'text-amber-600 dark:text-amber-400 font-semibold'],
];

export const looksLikeDiff = (text: string) => /^(diff --git |@@ |--- a\/)/m.test(text) && /^[+-]/m.test(text);

/** Unified diff (or git show/log -p output) with added, removed and hunk lines coloured. */
export function DiffLines({ text, className }: { text: string; className?: string }) {
  return (
    <pre className={cn('overflow-x-auto font-mono text-[11px] leading-relaxed', className)}>
      {text.split('\n').map((l, i) => (
        <div key={i} className={cn('px-1', DIFF_TONE.find(([re]) => re.test(l))?.[1])}>{l || ' '}</div>
      ))}
    </pre>
  );
}

/** grep output (`path:line:text`, `path-line-text` for context) with each location opening the viewer. */
export function GrepLines({ text }: { text: string }) {
  return (
    <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed">
      {text.split('\n').map((l, i) => {
        const m = /^(.+?)([:-])(\d+)\2(.*)$/.exec(l);
        if (!m || !parseRepoPath(m[1])) return <div key={i}>{l || ' '}</div>;
        return (
          <div key={i} className={m[2] === '-' ? 'text-muted-foreground' : undefined}>
            <FileLink target={{ path: m[1], line: Number(m[3]) }}>{`${m[1]}:${m[3]}`}</FileLink>
            {`${m[2]}${m[4]}`}
          </div>
        );
      })}
    </pre>
  );
}
