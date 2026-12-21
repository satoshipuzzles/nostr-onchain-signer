/**
 * Watching a feed for notes newer than what is on screen, without touching the screen.
 *
 * Every so often (and when the tab comes back into view) the watcher asks the feed's relays
 * for anything newer than `since`. What it finds is only counted and kept: the page shows a
 * pill ("12 new notes") and the reader decides when they come in. Nothing is asked while the
 * tab is in the background.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Filter } from 'nostr-tools/filter';
import { streamQuery, type NEvent } from '@/lib/nostr/query';

export interface NewNotesPlan {
  relays: string[];
  /** the feed's filters, limited to events after `since` */
  filters: (since: number) => Filter[];
}

export interface NewNotes {
  count: number;
  /** who posted them, newest first */
  pubkeys: string[];
  events: NEvent[];
  /** forget what was found and start counting from now (or from `since`) */
  clear: (since?: number) => void;
}

const EMPTY: NEvent[] = [];

export function useNewNotes(opts: {
  /** a new key restarts the watch (another feed, a refresh) */
  key: string;
  /** off while the feed is still loading, or for feeds that cannot be watched */
  enabled: boolean;
  /** created_at of the newest note on screen; 0 = from when the watch starts */
  since: number;
  plan: () => Promise<NewNotesPlan | null> | NewNotesPlan | null;
  accept?: (e: NEvent) => boolean;
  intervalMs?: number;
}): NewNotes {
  const { key, enabled, intervalMs = 40_000 } = opts;
  const [events, setEvents] = useState<NEvent[]>(EMPTY);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const cursorRef = useRef(0);
  const foundRef = useRef(new Map<string, NEvent>());

  const clear = useCallback((since?: number) => {
    foundRef.current = new Map();
    cursorRef.current = since ?? Math.floor(Date.now() / 1000);
    setEvents(EMPTY);
  }, []);

  useEffect(() => {
    foundRef.current = new Map();
    cursorRef.current = 0;
    setEvents(EMPTY);
    if (!enabled) return;
    let live = true;
    let busy = false;
    let cancel: (() => void) | null = null;
    const started = Math.floor(Date.now() / 1000);

    const check = async () => {
      if (!live || busy || document.hidden) return;
      busy = true;
      try {
        const o = optsRef.current;
        const plan = await o.plan();
        if (!live || !plan || !plan.relays.length) return;
        const since = Math.max(cursorRef.current, o.since || started) + 1;
        const filters = plan.filters(since);
        if (!filters.length) return;
        const got = await new Promise<NEvent[]>((resolve) => { cancel = streamQuery({ relays: plan.relays, filters, timeoutMs: 7000, onDone: resolve }); });
        cancel = null;
        if (!live) return;
        const nowS = Math.floor(Date.now() / 1000);
        let changed = false;
        for (const e of got) {
          // a note dated in the future would sit on top forever; ignore anything more than a few minutes ahead
          if (e.created_at < since || e.created_at > nowS + 300 || foundRef.current.has(e.id)) continue;
          if (optsRef.current.accept && !optsRef.current.accept(e)) continue;
          foundRef.current.set(e.id, e);
          changed = true;
        }
        if (changed) setEvents([...foundRef.current.values()].sort((a, b) => b.created_at - a.created_at));
      } catch { /* next round */ } finally { busy = false; }
    };

    const first = setTimeout(check, 15_000);
    const timer = setInterval(check, intervalMs);
    const onVisible = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; clearTimeout(first); clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); cancel?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, intervalMs]);

  return { count: events.length, pubkeys: events.map((e) => e.pubkey), events, clear };
}
