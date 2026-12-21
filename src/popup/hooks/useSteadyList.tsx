/**
 * A list that holds still while it is being read.
 *
 * Feeds keep changing after they first paint: slow relays answer late, the server-side
 * reader merges in, ranked feeds re-rank when engagement arrives, polls find new notes.
 * Applied straight to the list, each of those shoves the note under the reader's thumb.
 *
 * useSteadyList takes the list a feed wants to show and gives back the list to render:
 *
 *  - at the top of the feed, the two are the same;
 *  - once the reader has scrolled down, what is already rendered keeps its place and
 *    order. Notes that belong further down are added below. Notes that belong above
 *    ("newest" mode) wait, counted in `held`, behind the sticky pill; in "ranked" mode
 *    they join below what was rendered, so nothing is hidden and no pill is needed;
 *  - release() (the pill) or scrolling back up to the top lets the waiting notes in;
 *  - at the top it also holds still once the first notes have been on screen for a moment
 *    (`settleMs`): the reader has started on the first note, so later arrivals wait behind
 *    the pill instead of sliding in above it. open() lets one update through (your own note).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { useProfile } from '@/popup/hooks/useNostr';

/** How far the top of the list must be above the viewport before the reader counts as reading. */
const READING_PX = 160;

export type SteadyMode = 'newest' | 'ranked';

export function steadyMerge<T>(prev: T[], incoming: T[], idOf: (t: T) => string, rendered: number, mode: SteadyMode): { next: T[]; held: number } {
  if (!prev.length) return { next: incoming, held: 0 };
  const index = new Map<string, number>();
  incoming.forEach((x, i) => index.set(idOf(x), i));
  // what is on screen keeps its order (dropping anything the feed no longer has, e.g. a muted author)
  const frozen: T[] = [];
  const frozenIds = new Set<string>();
  for (const x of prev.slice(0, rendered)) {
    const i = index.get(idOf(x));
    if (i === undefined) continue;
    frozen.push(incoming[i]);
    frozenIds.add(idOf(x));
  }
  if (!frozen.length) return { next: incoming, held: 0 };
  const rest = incoming.filter((x) => !frozenIds.has(idOf(x)));
  if (mode === 'ranked') return { next: [...frozen, ...rest], held: 0 };
  const last = index.get(idOf(frozen[frozen.length - 1]))!;
  const below = rest.filter((x) => index.get(idOf(x))! > last);
  return { next: [...frozen, ...below], held: rest.length - below.length };
}

export interface Steady<T> {
  list: T[];
  /** notes waiting above the reader */
  held: number;
  /** show the waiting notes and go to the top */
  release: () => void;
  /** let the next updates straight in for a moment, without scrolling (e.g. the reader's own new note) */
  open: () => void;
  /** put this at the very top of the list */
  anchorRef: React.RefObject<HTMLDivElement>;
}

export function useSteadyList<T>(
  incoming: T[],
  idOf: (t: T) => string,
  opts: { resetKey: string; mode: SteadyMode; rendered?: number; settleMs?: number },
): Steady<T> {
  const { resetKey, mode } = opts;
  const settleMs = opts.settleMs ?? 2500;
  const firstPaintRef = useRef(0); // when this feed first had notes on screen
  const wasReadingRef = useRef(false);
  const rendered = opts.rendered ?? Infinity;
  const anchorRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ list: T[]; held: number }>({ list: incoming, held: 0 });
  const shownRef = useRef<T[]>(incoming);
  const incomingRef = useRef(incoming);
  incomingRef.current = incoming;
  const renderedRef = useRef(rendered);
  renderedRef.current = rendered;
  const keyRef = useRef(resetKey);
  const openUntilRef = useRef(0); // after release(), updates flow freely while the page scrolls up
  const heldRef = useRef(0);

  const reading = useCallback(() => {
    const el = anchorRef.current;
    return !!el && el.getBoundingClientRect().top < -READING_PX;
  }, []);

  const apply = useCallback((list: T[], held: number) => {
    shownRef.current = list;
    heldRef.current = held;
    setState((s) => (s.list === list && s.held === held ? s : { list, held }));
  }, []);

  useEffect(() => {
    const fresh = keyRef.current !== resetKey;
    keyRef.current = resetKey;
    if (fresh || !incoming.length) firstPaintRef.current = 0; // an emptied feed is loading again
    if (!firstPaintRef.current && incoming.length) firstPaintRef.current = Date.now();
    const settled = !!firstPaintRef.current && Date.now() - firstPaintRef.current > settleMs;
    if (fresh || Date.now() < openUntilRef.current || !(reading() || settled)) { apply(incoming, 0); return; }
    const { next, held } = steadyMerge(shownRef.current, incoming, idOf, renderedRef.current, mode);
    apply(next, held);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming, resetKey, mode]);

  // back at the top by hand: let the waiting notes in
  useEffect(() => {
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const r = reading();
        // only on the way back up: a nudge while already at the top must not let them in
        if (heldRef.current && wasReadingRef.current && !r) apply(incomingRef.current, 0);
        wasReadingRef.current = r;
      });
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => { document.removeEventListener('scroll', onScroll, { capture: true }); if (raf) cancelAnimationFrame(raf); };
  }, [apply, reading]);

  const release = useCallback(() => {
    openUntilRef.current = Date.now() + 1500;
    apply(incomingRef.current, 0);
    anchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [apply]);

  const open = useCallback(() => { openUntilRef.current = Date.now() + 1500; }, []);

  // a different feed shows at once; otherwise the render that receives a new list still shows
  // the steady one, and the effect above decides what may change
  const switched = keyRef.current !== resetKey;
  return { list: switched ? incoming : state.list, held: switched ? 0 : state.held, release, open, anchorRef };
}

function Face({ pubkey }: { pubkey: string }) {
  const p = useProfile(pubkey);
  const name = p?.displayName || p?.name || '';
  return p?.picture
    ? <img src={p.picture} alt="" className="w-5 h-5 rounded-full object-cover ring-2 ring-purple-600 bg-purple-900" onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }} />
    : <span className="w-5 h-5 rounded-full ring-2 ring-purple-600 bg-purple-900 text-[10px] font-bold flex items-center justify-center">{(name[0] || '·').toUpperCase()}</span>;
}

/**
 * The sticky "N new notes" pill, with the faces of who posted. Takes no room in the page,
 * so showing it moves nothing; the notes only come in when it is pressed.
 */
export function NewNotesPill({ count, onClick, label, pubkeys }: { count: number; onClick: () => void; label?: string; pubkeys?: string[] }) {
  if (count <= 0) return null;
  const faces = [...new Set(pubkeys ?? [])].slice(0, 3);
  return (
    <div className="sticky top-[60px] z-10 h-0 flex justify-center pointer-events-none" data-testid="new-notes-pill">
      <button
        onClick={onClick}
        className="pointer-events-auto self-start mt-2 flex items-center gap-1.5 px-4 py-2 rounded-full bg-purple-600 text-white text-[13px] font-semibold shadow-lg shadow-purple-500/30 hover:bg-purple-500 transition-colors whitespace-nowrap"
      >
        <ArrowUp className="w-3.5 h-3.5" />
        {faces.length > 0 && <span className="flex -space-x-1.5">{faces.map((pk) => <Face key={pk} pubkey={pk} />)}</span>}
        {label ?? `${count > 99 ? '99+' : count} new ${count === 1 ? 'note' : 'notes'}`}
      </button>
    </div>
  );
}
