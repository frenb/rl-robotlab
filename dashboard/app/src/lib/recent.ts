// Recently opened runs, models and curricula, newest first, kept in localStorage for the
// command palette (components/CommandPalette). Pages record what they show with useRecordRecent.
import { useEffect } from 'react';

export type RecentKind = 'run' | 'model' | 'curriculum' | 'curriculum_run';

export interface RecentItem {
  kind: RecentKind;
  id: string;
  label: string;
  /** Short context shown under the label: robot, type, status. */
  sub?: string;
  at: number;
}

const KEY = 'recentItems';
const MAX = 15;

export function readRecent(): RecentItem[] {
  try {
    const items = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(items) ? items.filter((x) => x && x.kind && x.id && x.label) : [];
  } catch {
    return [];
  }
}

export function recordRecent(item: Omit<RecentItem, 'at'>) {
  try {
    const rest = readRecent().filter((x) => !(x.kind === item.kind && x.id === item.id));
    localStorage.setItem(KEY, JSON.stringify([{ ...item, at: Date.now() }, ...rest].slice(0, MAX)));
  } catch { /* a full or blocked store only loses the history */ }
}

/** Record the object a page shows once it has loaded; pass null while it loads. */
export function useRecordRecent(item: Omit<RecentItem, 'at'> | null) {
  const key = item ? `${item.kind}:${item.id}:${item.label}:${item.sub ?? ''}` : '';
  useEffect(() => {
    if (item) recordRecent(item);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
