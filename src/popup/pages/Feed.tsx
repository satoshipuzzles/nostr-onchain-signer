import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSteadyList, NewNotesPill } from '@/popup/hooks/useSteadyList';
import { useSearchParams, Link } from 'react-router-dom';
import {
  subscribeFeed, subscribeEvents, mergeNotes, parseRepost, longFormMeta, isLongForm,
  tallyEngagement, loadFeedTab, saveFeedTab, loadFeedHashtag, saveFeedHashtag, loadCustomTab, saveCustomTab,
  FEED_MAX_NOTES, FEED_PAGE_SIZE, KIND_REPOST, EMPTY_ENGAGEMENT,
  type FeedNote, type FeedMode, type FeedFilter, type Engagement,
} from '@/lib/nostr/feed';
import { DEFAULT_READ_RELAYS, relayConnectionStatus } from '@/lib/nostr/relay-subscribe';
import { outboxRelaysFor } from '@/lib/nostr/query';
import { loadRelayList, getReadRelays } from '@/lib/nostr/relays';
import { loadCache, cacheProfiles, sanitizeProfile } from '@/lib/nostr/cache';
import { loadMutedPubkeys, syncMuteList, onMutesChanged } from '@/lib/nostr/mute';
import { type ProfileMetadata } from '@/lib/nostr/social';
import { NoteCard } from '@/popup/components/NoteCard';
import { NoteThread } from '@/popup/components/NoteThread';
import { ComposeNote } from '@/popup/components/ComposeNote';
import { ClickableAvatar } from '@/popup/components/ClickableAvatar';
import { SkeletonFeed } from '@/popup/components/Skeleton';
import { Globe, Users, Bitcoin, Hash, Loader2, Inbox, Repeat2, ArrowUp, RefreshCw, PenLine, BookOpen, Radio, Plus, X, Server, Sparkles, Store, ListFilter, Bot } from 'lucide-react';
import { useEmbedPlayer } from '@/popup/context/EmbedPlayerContext';
import { RelayExplorer } from '@/popup/components/RelayExplorer';
import { ForYouFeed } from '@/popup/components/ForYouFeed';
import { SavedChips } from '@/popup/components/SavedChips';
import { FeedFilterPanel } from '@/popup/components/FeedFilterPanel';
import { useFeedFilters, passesFilters, activeFilterCount, useReplyMode } from '@/lib/nostr/feed-filters';
import { RepliesSwitch } from '@/popup/components/RepliesSwitch';
import { CustomFeedView } from '@/popup/components/CustomFeedView';
import { useAddedFeeds, pullAddedFeeds } from '@/lib/nostr/feed-store';

const pulledFeeds = new Set<string>();

interface Props {
  publicKey: string;
  followingPubkeys: Set<string>;
  onBack?: () => void;
  onViewProfile?: (pubkey: string) => void;
  /** Bump to re-fetch the feed without remounting the component */
  refreshToken?: number;
}

const TABS: { mode: FeedMode; label: string; icon: typeof Globe }[] = [
  { mode: 'following', label: 'Following', icon: Users },
  { mode: 'foryou', label: 'For you', icon: Sparkles },
  { mode: 'global', label: 'Global', icon: Globe },
  { mode: 'onchain', label: 'On-chain', icon: Bitcoin },
  { mode: 'hashtag', label: '#Tags', icon: Hash },
  { mode: 'relay', label: 'Relays', icon: Server },
];

/** How often the page quietly asks the relays for anything newer. */
const LIVE_POLL_MS = 30_000;
const noteId = (n: FeedNote) => n.id;

/** Engagement is fetched for notes as they scroll into view, in batches. */
const ENGAGEMENT_BATCH = 40;

export type { Engagement };

// Relays that aggregate kind-0 profiles for everyone, so names resolve even
// when the author's own relays are not in the read list.
const PROFILE_RELAYS = ['wss://purplepag.es', 'wss://relay.nostr.band'];

// Kind-0 lookup over the shared read pool: one subscription across relays,
// newest profile per pubkey wins, settles at EOSE or after 6 seconds.
function fetchProfilesViaPool(
  pubkeys: string[],
  relays: string[],
  onProfile?: (pubkey: string, profile: ProfileMetadata) => void,
): Promise<Map<string, ProfileMetadata>> {
  return new Promise((resolve) => {
    const newest = new Map<string, { created_at: number; profile: ProfileMetadata }>();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { close(); } catch { /* already closed */ }
      const out = new Map<string, ProfileMetadata>();
      for (const [pk, v] of newest) out.set(pk, v.profile);
      resolve(out);
    };
    const timer = setTimeout(finish, 6000);
    const close = subscribeEvents(
      relays,
      { kinds: [0], authors: pubkeys },
      (ev) => {
        if (ev.kind !== 0) return;
        const prev = newest.get(ev.pubkey);
        if (prev && prev.created_at >= ev.created_at) return;
        try {
          const profile = sanitizeProfile(JSON.parse(ev.content), ev.pubkey);
          newest.set(ev.pubkey, { created_at: ev.created_at, profile });
          onProfile?.(ev.pubkey, profile);
        } catch { /* unparsable profile */ }
      },
      finish,
    );
  });
}

function displayNameOf(profile: ProfileMetadata | undefined, pubkey: string): string {
  return profile?.displayName || profile?.name || `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`;
}

function timeAgo(ts: number): string {
  const diff = Math.floor(Date.now() / 1000) - ts;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function Feed({ publicKey, followingPubkeys, onViewProfile, refreshToken }: Props) {
  // /feed?tag=bitcoin opens that hashtag (from Search)
  const [urlParams] = useSearchParams();
  const urlTag = (urlParams.get('tag') || '').replace(/^#/, '').toLowerCase();
  // no account (the public /explore page): For you from a Bitcoin starter graph, no Following tab
  const guest = !publicKey;
  const [activeMode, setActiveMode] = useState<FeedMode>(() => (urlTag ? 'hashtag' : loadFeedTab(guest)));
  // feeds added from the feed store show as tabs after the built-in ones
  const added = useAddedFeeds(publicKey);
  const [customAddr, setCustomAddr] = useState(() => loadCustomTab());
  const customDef = activeMode === 'custom' ? added.items.find((x) => x.addr === customAddr) ?? null : null;
  useEffect(() => {
    if (!publicKey || pulledFeeds.has(publicKey)) return;
    pulledFeeds.add(publicKey);
    pullAddedFeeds(publicKey).catch(() => {});
  }, [publicKey]);
  // a removed feed's tab falls back to For you
  useEffect(() => {
    if (activeMode === 'custom' && !customDef) setActiveMode('foryou');
  }, [activeMode, customDef]);
  const tabs = guest ? TABS.filter((t) => t.mode !== 'following') : TABS;
  const [notes, setNotes] = useState<FeedNote[]>([]);
  const [pendingNew, setPendingNew] = useState<FeedNote[]>([]);
  const [profiles, setProfiles] = useState<Map<string, ProfileMetadata>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [hashtag, setHashtag] = useState(() => urlTag || loadFeedHashtag());
  const [hashtagSubmitted, setHashtagSubmitted] = useState(() => urlTag || loadFeedHashtag());
  const [selectedNote, setSelectedNote] = useState<FeedNote | null>(null);
  const [engagement, setEngagement] = useState<Map<string, Engagement>>(new Map());
  const [showComposer, setShowComposer] = useState(false);
  // the floating + : shown once the inline composer has scrolled out of view
  const [sheetOpen, setSheetOpen] = useState(false);
  const [composerVisible, setComposerVisible] = useState(true);
  const composerRef = useRef<HTMLDivElement>(null);
  const { embeds } = useEmbedPlayer();
  const [relayStatus, setRelayStatus] = useState<{ up: number; total: number; down: string[] }>({ up: 0, total: 0, down: [] });
  const [loadError, setLoadError] = useState('');
  // reader's filters (Filters panel); with any on, more notes are kept so enough pass
  const { prefs: filterPrefs } = useFeedFilters();
  // Notes / Notes & replies, remembered per feed tab and shown at the top of it
  const [replyMode] = useReplyMode(activeMode);
  const effectivePrefs = useMemo(() => (replyMode === 'notes' ? { ...filterPrefs, hideReplies: true } : filterPrefs), [filterPrefs, replyMode]);
  const filtering = activeFilterCount(filterPrefs) > 0 || replyMode === 'notes';
  const maxNotes = filtering ? FEED_MAX_NOTES * 3 : FEED_MAX_NOTES;
  const [endEl, setEndEl] = useState<HTMLDivElement | null>(null);

  const cleanupRef = useRef<(() => void) | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const listTopRef = useRef<HTMLDivElement>(null);
  const mutedRef = useRef<Set<string>>(new Set());
  const notesRef = useRef<FeedNote[]>([]);
  notesRef.current = notes;
  const pendingRef = useRef<FeedNote[]>([]);
  pendingRef.current = pendingNew;
  const steadyOpenRef = useRef<() => void>(() => {});
  const relayUrlsRef = useRef<string[]>([]);
  const loadGenRef = useRef(0);

  // ─── Mute list ────────────────────────────────────────────────
  useEffect(() => {
    const apply = (m: Set<string>) => {
      mutedRef.current = m;
      // anything already on screen from someone just blocked (or reposts of them) goes now
      const hide = (n: FeedNote) => m.has(n.pubkey) || ((n.kind === 6 || n.kind === 16) && n.tags.some((t) => t[0] === 'p' && m.has(t[1])));
      setNotes((prev) => prev.filter((n) => !hide(n)));
      setPendingNew((prev) => prev.filter((n) => !hide(n)));
    };
    loadMutedPubkeys().then(apply).catch(() => {});
    if (publicKey) syncMuteList(publicKey).catch(() => {});
    return onMutesChanged(apply);
  }, [publicKey]);

  // ─── Relays ───────────────────────────────────────────────────
  const followsKey = Array.from(followingPubkeys).sort().join(',');
  useEffect(() => { relayUrlsRef.current = []; }, [followsKey]); // new follows, new outbox relays
  const getRelayUrls = useCallback(async () => {
    if (relayUrlsRef.current.length > 0) return relayUrlsRef.current;
    const relayList = await loadRelayList();
    const relays = getReadRelays(relayList);
    // plus where the people you follow post (outbox), so their notes on other relays show too
    const outbox = followingPubkeys.size ? await outboxRelaysFor([...followingPubkeys], 5).catch(() => []) : [];
    relayUrlsRef.current = [...new Set([...relays.slice(0, 6), ...DEFAULT_READ_RELAYS, ...outbox])].slice(0, 14);
    return relayUrlsRef.current;
  }, [followsKey]);

  useEffect(() => {
    const tick = () => {
      const status = relayConnectionStatus();
      const wanted = relayUrlsRef.current;
      if (wanted.length === 0) return;
      let up = 0;
      const down: string[] = [];
      for (const url of wanted) {
        const key = url.replace(/\/+$/, '');
        let on = false;
        for (const [u, ok] of status) {
          if (ok && u.replace(/\/+$/, '') === key) { on = true; break; }
        }
        if (on) up += 1; else down.push(key.replace(/^wss:\/\//, ''));
      }
      setRelayStatus((prev) => (prev.up === up && prev.total === wanted.length && prev.down.join() === down.join() ? prev : { up, total: wanted.length, down }));
    };
    const t = setInterval(tick, 3000);
    tick();
    return () => clearInterval(t);
  }, []);

  // ─── Profiles (batched, cached) ───────────────────────────────
  const profilesRef = useRef<Map<string, ProfileMetadata>>(new Map());
  profilesRef.current = profiles;
  const profileFetchingRef = useRef<Set<string>>(new Set());
  const pendingProfileRef = useRef<Set<string>>(new Set());
  const profileFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resolveProfile = useCallback((pubkey: string) => {
    if (profilesRef.current.has(pubkey) || profileFetchingRef.current.has(pubkey)) return;
    profileFetchingRef.current.add(pubkey);
    pendingProfileRef.current.add(pubkey);
    if (profileFlushTimerRef.current) return;
    profileFlushTimerRef.current = setTimeout(async () => {
      profileFlushTimerRef.current = null;
      const batch = Array.from(pendingProfileRef.current);
      pendingProfileRef.current.clear();
      if (batch.length === 0) return;
      try {
        const uncached: string[] = [];
        const found = new Map<string, ProfileMetadata>();
        // One cache read for the whole batch. The discovery cache holds
        // placeholder entries with no name for pubkeys it has merely seen;
        // those must still be fetched.
        const cache = await loadCache();
        for (const pk of batch) {
          const cached = cache.profiles[pk]?.profile;
          if (cached && (cached.name || cached.displayName || cached.picture)) found.set(pk, cached);
          else uncached.push(pk);
        }
        const paint = (entries: Map<string, ProfileMetadata>) => {
          if (entries.size === 0) return;
          setProfiles((prev) => {
            const next = new Map(prev);
            for (const [pk, profile] of entries) next.set(pk, profile);
            return next;
          });
        };
        paint(found);
        if (uncached.length > 0) {
          const relays = [...new Set([...(await getRelayUrls()).slice(0, 4), ...PROFILE_RELAYS])];
          // Paint names as they arrive rather than when the whole batch settles.
          let pending = new Map<string, ProfileMetadata>();
          let paintTimer: ReturnType<typeof setTimeout> | null = null;
          const resolved = await fetchProfilesViaPool(uncached, relays, (pk, profile) => {
            pending.set(pk, profile);
            if (!paintTimer) paintTimer = setTimeout(() => { paintTimer = null; const p = pending; pending = new Map(); paint(p); }, 200);
          });
          if (paintTimer) { clearTimeout(paintTimer); paintTimer = null; }
          paint(pending);
          for (const [pk, profile] of resolved) found.set(pk, profile);
          if (resolved.size > 0) cacheProfiles(resolved).catch(() => {});
        }
        for (const pk of batch) if (!found.has(pk)) profileFetchingRef.current.delete(pk);
      } catch {
        for (const pk of batch) profileFetchingRef.current.delete(pk);
      }
    }, 250);
  }, [getRelayUrls]);

  useEffect(() => () => {
    if (profileFlushTimerRef.current) clearTimeout(profileFlushTimerRef.current);
  }, []);

  // ─── Filter for the current tab ───────────────────────────────
  const followingKey = Array.from(followingPubkeys).sort().join(',');

  const buildFilter = useCallback((mode: FeedMode): FeedFilter | null => {
    if (mode === 'relay' || mode === 'foryou' || mode === 'custom') return null;  // the relay explorer, the algorithm and store feeds run their own queries
    const filter: FeedFilter = { mode, limit: FEED_PAGE_SIZE };
    if (mode === 'following') {
      if (followingPubkeys.size === 0) return null;
      filter.pubkeys = [...new Set([publicKey, ...Array.from(followingPubkeys)])];
    }
    if (mode === 'hashtag') {
      if (!hashtagSubmitted.trim()) return null;
      filter.hashtag = hashtagSubmitted.trim();
    }
    return filter;
  }, [followingKey, hashtagSubmitted, publicKey]);

  const hydrate = useCallback((list: FeedNote[]) => {
    for (const n of list) {
      resolveProfile(n.pubkey);
      const rp = parseRepost(n);
      if (rp?.inner) resolveProfile(rp.inner.pubkey);
    }
  }, [resolveProfile]);

  // ─── Initial load / tab change ────────────────────────────────
  const loadFeed = useCallback(async (mode: FeedMode) => {
    const gen = ++loadGenRef.current;
    if (cleanupRef.current) { cleanupRef.current(); cleanupRef.current = null; }
    setNotes([]);
    setPendingNew([]);
    setEngagement(new Map());
    setExhausted(false);
    setLoadError('');
    setLoading(true);

    const filter = buildFilter(mode);
    if (!filter) { setLoading(false); return; }

    const relayUrls = await getRelayUrls();
    if (gen !== loadGenRef.current) return;

    const collected: FeedNote[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      if (gen !== loadGenRef.current) return;
      const merged = mergeNotes([], collected, mutedRef.current);
      setNotes(merged);
      hydrate(merged);
    };

    cleanupRef.current = subscribeFeed(
      relayUrls,
      filter,
      (note) => {
        if (mutedRef.current.has(note.pubkey)) return;
        collected.push(note);
        if (!flushTimer) flushTimer = setTimeout(flush, 120);
      },
      () => {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (gen !== loadGenRef.current) return;
        const merged = mergeNotes([], collected, mutedRef.current);
        setNotes(merged);
        hydrate(merged);
        setLoading(false);
        if (merged.length === 0) {
          const status = relayConnectionStatus();
          const anyUp = relayUrls.some((u) => [...status].some(([k, ok]) => ok && k.replace(/\/+$/, '') === u.replace(/\/+$/, '')));
          if (!anyUp) setLoadError('None of your relays answered.');
        }
      },
    );
  }, [buildFilter, getRelayUrls, hydrate]);

  useEffect(() => {
    loadFeed(activeMode);
    return () => { if (cleanupRef.current) cleanupRef.current(); };
  }, [activeMode, loadFeed, refreshToken]);

  // ─── Quiet polling for new notes (buffered, never jumps the list) ──
  useEffect(() => {
    if (pollTimerRef.current) { clearInterval(pollTimerRef.current); pollTimerRef.current = null; }
    const filter = buildFilter(activeMode);
    if (!filter) return;

    let polling = false;
    const poll = async () => {
      if (document.hidden || polling) return;
      polling = true;
      setTimeout(() => { polling = false; }, 12_000);
      const current = notesRef.current;
      const nowS = Math.floor(Date.now() / 1000);
      // a note dated in the future must not push the cursor past real time
      const newest = current.length > 0 ? Math.min(nowS, Math.max(...current.map((n) => n.created_at), ...pendingRef.current.map((n) => n.created_at))) : nowS - 300;
      const relayUrls = await getRelayUrls();
      const found: FeedNote[] = [];
      const close = subscribeFeed(
        relayUrls,
        { ...filter, since: newest + 1, limit: 60 },
        (note) => { if (!mutedRef.current.has(note.pubkey)) found.push(note); },
        () => {
          close();
          polling = false;
          if (found.length === 0) return;
          const known = new Set(notesRef.current.map((n) => n.id));
          const ok = (n: FeedNote) => !known.has(n.id) && n.created_at <= Math.floor(Date.now() / 1000) + 300;
          const fresh = found.filter((n) => ok(n) && n.pubkey !== publicKey);
          const mine = found.filter((n) => ok(n) && n.pubkey === publicKey);
          // Your own posts go straight in; other people's wait behind the pill.
          if (mine.length > 0) { steadyOpenRef.current(); setNotes((prev) => mergeNotes(prev, mine, mutedRef.current)); }
          if (fresh.length > 0) {
            setPendingNew((prev) => mergeNotes(prev, fresh, mutedRef.current));
            hydrate(fresh);
          }
        },
      );
    };
    pollTimerRef.current = setInterval(poll, LIVE_POLL_MS);
    // back on the tab after a while away: look straight away rather than at the next tick
    const onVisible = () => { if (!document.hidden && notesRef.current.length) void poll(); };
    document.addEventListener('visibilitychange', onVisible);

    return () => { if (pollTimerRef.current) clearInterval(pollTimerRef.current); document.removeEventListener('visibilitychange', onVisible); };
  }, [activeMode, buildFilter, getRelayUrls, hydrate, publicKey]);

  function showPending() {
    setNotes((prev) => mergeNotes(prev, pendingNew, mutedRef.current));
    setPendingNew([]);
    steady.release();
  }

  // ─── Load older ───────────────────────────────────────────────
  async function handleLoadMore() {
    if (loadingMore || exhausted) return;
    const filter = buildFilter(activeMode);
    const current = notesRef.current;
    if (!filter || current.length === 0) return;
    if (current.length >= maxNotes) { setExhausted(true); return; }
    setLoadingMore(true);
    const oldest = Math.min(...current.map((n) => n.created_at));
    const relayUrls = await getRelayUrls();
    const found: FeedNote[] = [];
    const close = subscribeFeed(
      relayUrls,
      { ...filter, until: oldest - 1 },
      (note) => { if (!mutedRef.current.has(note.pubkey)) found.push(note); },
      () => {
        close();
        const known = new Set(notesRef.current.map((n) => n.id));
        const older = found.filter((n) => !known.has(n.id));
        if (older.length === 0) setExhausted(true);
        else {
          setNotes((prev) => mergeNotes(prev, older, mutedRef.current).slice(0, maxNotes));
          hydrate(older);
        }
        setLoadingMore(false);
      },
    );
  }

  // ─── Engagement for visible notes only ────────────────────────
  const engagementFetchedRef = useRef<Set<string>>(new Set());
  const visibleRef = useRef<Set<string>>(new Set());
  const engagementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const engagementClosersRef = useRef<(() => void)[]>([]);
  const engagementMapRef = useRef<Map<string, Engagement>>(new Map());

  useEffect(() => {
    engagementFetchedRef.current = new Set();
    engagementMapRef.current = new Map();
    for (const close of engagementClosersRef.current) close();
    engagementClosersRef.current = [];
  }, [activeMode, refreshToken]);

  const scheduleEngagement = useCallback(() => {
    if (engagementTimerRef.current) return;
    engagementTimerRef.current = setTimeout(async () => {
      engagementTimerRef.current = null;
      const ids: string[] = [];
      for (const id of visibleRef.current) {
        if (!engagementFetchedRef.current.has(id)) ids.push(id);
        if (ids.length >= ENGAGEMENT_BATCH) break;
      }
      if (ids.length === 0) return;
      for (const id of ids) {
        engagementFetchedRef.current.add(id);
        if (!engagementMapRef.current.has(id)) engagementMapRef.current.set(id, { ...EMPTY_ENGAGEMENT });
      }
      const relayUrls = (await getRelayUrls()).slice(0, 4);
      let flush: ReturnType<typeof setTimeout> | null = null;
      const close = subscribeEvents(
        relayUrls,
        { kinds: [1, KIND_REPOST, 7, 9735], '#e': ids, limit: 400 },
        (event) => {
          if (tallyEngagement(event, engagementMapRef.current) && !flush) {
            flush = setTimeout(() => {
              flush = null;
              setEngagement(new Map(engagementMapRef.current));
            }, 300);
          }
        },
        () => setEngagement(new Map(engagementMapRef.current)),
      );
      engagementClosersRef.current.push(close);
      // More may have scrolled into view meanwhile
      if ([...visibleRef.current].some((id) => !engagementFetchedRef.current.has(id))) scheduleEngagement();
    }, 400);
  }, [getRelayUrls]);

  const observerRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    observerRef.current = new IntersectionObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.noteId;
        if (!id) continue;
        if (entry.isIntersecting) { visibleRef.current.add(id); changed = true; }
        else visibleRef.current.delete(id);
      }
      if (changed) scheduleEngagement();
    }, { rootMargin: '300px 0px' });
    return () => {
      observerRef.current?.disconnect();
      if (engagementTimerRef.current) clearTimeout(engagementTimerRef.current);
      for (const close of engagementClosersRef.current) close();
    };
  }, [scheduleEngagement]);

  const observe = useCallback((el: HTMLDivElement | null) => {
    if (el && observerRef.current) observerRef.current.observe(el);
  }, []);

  // ─── Tab handling ─────────────────────────────────────────────
  function handleTabChange(mode: FeedMode, addr?: string) {
    if (mode === activeMode && (mode !== 'custom' || addr === customAddr)) return;
    if (mode === 'custom' && addr) { setCustomAddr(addr); saveCustomTab(addr); }
    setActiveMode(mode);
    saveFeedTab(mode, guest);
    setShowComposer(false);
    listTopRef.current?.scrollIntoView({ block: 'start' });
  }

  function submitHashtag(tag: string) {
    const clean = tag.trim().replace(/^#/, '').toLowerCase();
    setHashtag(clean);
    setHashtagSubmitted(clean);
    saveFeedHashtag(clean);
  }

  function handleHashtagSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (hashtag.trim()) submitHashtag(hashtag);
  }

  // ─── Derived view state ───────────────────────────────────────
  const needsHashtag = activeMode === 'hashtag' && !hashtagSubmitted;
  const noFollows = activeMode === 'following' && followingPubkeys.size === 0;
  // the relay explorer and the For you algorithm render their own lists
  const exploring = activeMode === 'relay' || activeMode === 'foryou' || activeMode === 'custom';
  const showEmptyState = !exploring && !loading && notes.length === 0 && !needsHashtag && !noFollows;
  const canCompose = !guest && (activeMode === 'following' || activeMode === 'global');

  const visibleNotes = useMemo(() => (filtering
    ? notes.filter((n) => passesFilters(n, effectivePrefs, { inner: parseRepost(n)?.inner, profile: profiles.get(n.pubkey) }))
    : notes), [notes, filtering, effectivePrefs, profiles]);

  // What is rendered: while you read further down, late arrivals that belong above you wait
  // behind the pill instead of pushing the note you are on (see useSteadyList)
  const steady = useSteadyList(visibleNotes, noteId, {
    // a change of filters is the reader's own doing: show it at once, not behind the pill
    resetKey: `${activeMode}|${hashtagSubmitted}|${refreshToken ?? 0}|${filtering ? JSON.stringify(effectivePrefs) : ''}`,
    mode: 'newest',
    settleMs: 4000,
  });
  steadyOpenRef.current = steady.open;
  // the pill counts what would actually show: polled notes that pass the reader's filters, plus late arrivals held back
  const pendingVisible = useMemo(() => (filtering
    ? pendingNew.filter((n) => passesFilters(n, effectivePrefs, { inner: parseRepost(n)?.inner, profile: profiles.get(n.pubkey) }))
    : pendingNew), [pendingNew, filtering, effectivePrefs, profiles]);
  const waiting = pendingVisible.length + steady.held;
  // whose notes are waiting: the polled ones, then the late arrivals held back
  const waitingPubkeys = useMemo(() => {
    const out = pendingVisible.map((n) => n.pubkey);
    if (steady.held > 0) {
      const on = new Set(steady.list.map(noteId));
      for (const n of visibleNotes) if (!on.has(n.id)) out.push(n.pubkey);
    }
    return out;
  }, [pendingVisible, steady.held, steady.list, visibleNotes]);

  // keep loading older notes while the end of the list is in view, or while too few pass the filters
  useEffect(() => {
    if (!endEl || exploring) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) handleLoadMore(); }, { rootMargin: '800px 0px' });
    io.observe(endEl);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endEl, exploring, notes.length, exhausted, loadingMore]);
  useEffect(() => {
    if (!filtering || exploring || loading || loadingMore || exhausted || notes.length === 0) return;
    if (visibleNotes.length < 10) handleLoadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtering, exploring, loading, loadingMore, exhausted, notes.length, visibleNotes.length]);

  const emptyMessage = useMemo(() => {
    if (loadError) return loadError + ' Check Settings → Relays, or try again.';
    switch (activeMode) {
      case 'following': return 'Nobody you follow has posted in a while.';
      case 'onchain': return 'No on-chain notes found yet — notes tagged #xbt, #onchain or #bip110 and payment invoices show up here.';
      case 'hashtag': return `Nothing tagged #${hashtagSubmitted} on your relays.`;
      default: return 'No notes came back from your relays.';
    }
  }, [activeMode, hashtagSubmitted, loadError]);

  const afterPublish = () => {
    setShowComposer(false);
    setSheetOpen(false);
    // Fetch our own fresh note straight away rather than waiting for the poll
    setTimeout(async () => {
      const filter = buildFilter(activeMode);
      if (!filter) return;
      const relayUrls = await getRelayUrls();
      const found: FeedNote[] = [];
      const close = subscribeFeed(
        relayUrls,
        { mode: 'following', pubkeys: [publicKey], limit: 5 },
        (n) => found.push(n),
        () => { close(); if (found.length) { steady.open(); setNotes((prev) => mergeNotes(prev, found, mutedRef.current)); } },
      );
    }, 1500);
  };

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setComposerVisible(e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, [canCompose]);

  return (
    <div className="flex flex-col min-h-full">
      {/* Sticky tab bar */}
      <div className="sticky top-0 z-20 bg-black/90 backdrop-blur-md border-b border-white/5">
        <div className="flex items-center gap-1 px-3 py-2">
          <div className="flex gap-1 overflow-x-auto scrollbar-none flex-1">
            {tabs.map(({ mode, label, icon: Icon }) => (
              <button
                key={mode}
                data-mode={mode}
                onClick={() => handleTabChange(mode)}
                aria-label={label}
                title={label}
                className={`flex items-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-full text-[13px] font-medium whitespace-nowrap transition-all ${
                  activeMode === mode
                    ? 'bg-purple-600/20 text-purple-300 border border-purple-500/30'
                    : 'text-gray-400 hover:text-white hover:bg-white/5 border border-transparent'
                }`}
              >
                <Icon className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                {/* phones: only the open tab spells out its name, so all five fit */}
                <span className={activeMode === mode ? '' : 'hidden sm:inline'}>{label}</span>
              </button>
            ))}
            {added.items.map((def) => {
              const on = activeMode === 'custom' && customAddr === def.addr;
              const Icon = def.type === 'dvm' ? Bot : ListFilter;
              return (
                <button
                  key={def.addr}
                  data-mode="custom"
                  data-feed={def.addr}
                  onClick={() => handleTabChange('custom', def.addr)}
                  title={def.title}
                  className={`flex items-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-full text-[13px] font-medium whitespace-nowrap transition-all ${
                    on ? 'bg-purple-600/20 text-purple-300 border border-purple-500/30' : 'text-gray-400 hover:text-white hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {def.image ? <img src={def.image} alt="" className="w-4 h-4 sm:w-3.5 sm:h-3.5 rounded object-cover" /> : <Icon className="w-4 h-4 sm:w-3.5 sm:h-3.5" />}
                  <span className={on ? 'max-w-[9rem] truncate' : 'hidden sm:inline max-w-[9rem] truncate'}>{def.title}</span>
                </button>
              );
            })}
            <Link
              to={guest ? '/explore/feeds' : '/feeds/store'}
              data-testid="feed-store-link"
              title="Feed store: add feeds people made"
              aria-label="Feed store"
              className="flex items-center gap-1.5 px-3 py-2 rounded-full text-[13px] font-medium whitespace-nowrap text-gray-400 hover:text-white hover:bg-white/5 border border-dashed border-white/15"
            >
              <Store className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              <span className="hidden sm:inline">Store</span>
            </Link>
          </div>
          {/* counts the regular feed's sockets; For you and store feeds run their own queries, so it would read 0 there */}
          {activeMode !== 'foryou' && activeMode !== 'custom' && (
            <span
              className={`flex items-center gap-1 text-[11px] whitespace-nowrap pl-2 ${
                relayStatus.total === 0 ? 'text-gray-600' : relayStatus.up === 0 ? 'text-red-400' : 'text-gray-500'
              }`}
              title={relayStatus.down.length ? `Relays connected. Not answering right now: ${relayStatus.down.join(', ')}. The rest carry the feed, and these are retried in the background.` : 'Relays connected'}
              data-testid="relay-badge"
            >
              <Radio className="w-3 h-3" />
              {relayStatus.total > 0 ? <>{relayStatus.up}/{relayStatus.total}<span className="hidden sm:inline"> relays</span></> : '…'}
            </span>
          )}
        </div>

        {activeMode !== 'custom' && (
          <div className="px-3 pb-2 flex justify-center">
            <RepliesSwitch feed={activeMode} />
          </div>
        )}

        {/* Hashtag chips + box */}
        {activeMode === 'hashtag' && (
          <div className="px-3 pb-2.5">
            <div className="mb-2">
              <SavedChips kind="tags" active={hashtagSubmitted} onPick={submitHashtag} />
            </div>
            <form onSubmit={handleHashtagSubmit} className="flex gap-2">
              <input
                type="text"
                value={hashtag}
                onChange={(e) => setHashtag(e.target.value)}
                placeholder="any hashtag, e.g. lightning"
                className="flex-1 bg-white/5 border border-white/10 rounded-full px-4 py-2 text-sm outline-none focus:border-purple-500/50"
              />
              <button type="submit" className="px-4 py-2 bg-purple-600 text-white rounded-full text-[13px] font-medium">
                Show
              </button>
            </form>
          </div>
        )}
      </div>

      <div ref={listTopRef} />

      {activeMode === 'relay' && <RelayExplorer onSelectNote={setSelectedNote} onViewProfile={onViewProfile} />}
      {activeMode === 'foryou' && (
        <>
          <div className="px-4 pt-2"><FeedFilterPanel /></div>
          <ForYouFeed publicKey={publicKey} followingPubkeys={followingPubkeys} onSelectNote={setSelectedNote} onViewProfile={onViewProfile} />
        </>
      )}
      {activeMode === 'custom' && customDef && (
        <>
          <div className="px-4 pt-2"><FeedFilterPanel /></div>
          <CustomFeedView key={customDef.addr} def={customDef} publicKey={publicKey} followingPubkeys={followingPubkeys} onSelectNote={setSelectedNote} onViewProfile={onViewProfile} />
        </>
      )}

      {/* Composer */}
      {canCompose && (
        <div className="px-4 pt-3" ref={composerRef}>
          {showComposer ? (
            <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
              <ComposeNote onPublished={afterPublish} />
              <button onClick={() => setShowComposer(false)} className="mt-2 text-xs text-gray-500 hover:text-gray-300">
                Cancel
              </button>
            </div>
          ) : (
            <button
              onClick={() => setShowComposer(true)}
              className="w-full flex items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.06] px-4 py-3 text-left transition-colors"
            >
              <PenLine className="w-4 h-4 text-purple-300 flex-shrink-0" />
              <span className="text-[15px] text-gray-400">What's on your mind?</span>
            </button>
          )}
        </div>
      )}

      {/* New notes pill */}
      {!exploring && <NewNotesPill count={waiting} pubkeys={waitingPubkeys} onClick={showPending} />}

      {/* Feed content */}
      <div hidden={exploring}>
        {loading && notes.length === 0 && <SkeletonFeed count={7} />}

        {!loading && needsHashtag && (
          <div className="flex flex-col items-center justify-center py-16 px-6">
            <Hash className="w-10 h-10 text-gray-700 mb-3" />
            <p className="text-[15px] text-gray-400 text-center">Pick a tag above, or type one, to see what people are saying.</p>
          </div>
        )}

        {!loading && noFollows && (
          <div className="flex flex-col items-center justify-center py-16 px-6">
            <Users className="w-10 h-10 text-gray-700 mb-3" />
            <p className="text-[15px] text-gray-400 text-center">You don't follow anyone yet — find people in Discover, or read Global meanwhile.</p>
            <button onClick={() => handleTabChange('global')} className="mt-4 px-4 py-2 rounded-full bg-white/5 border border-white/10 text-[13px] text-gray-200 hover:bg-white/10">
              Open Global
            </button>
          </div>
        )}

        {showEmptyState && (
          <div className="flex flex-col items-center justify-center py-16 px-6">
            <Inbox className="w-10 h-10 text-gray-700 mb-3" />
            <p className="text-[15px] text-gray-400 text-center">{emptyMessage}</p>
            <button
              onClick={() => loadFeed(activeMode)}
              className="mt-4 flex items-center gap-2 px-4 py-2 rounded-full bg-white/5 border border-white/10 text-[13px] text-gray-200 hover:bg-white/10"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Try again
            </button>
          </div>
        )}

        {!exploring && <FeedFilterPanel hidden={notes.length - visibleNotes.length} />}
        {!loading && notes.length > 0 && visibleNotes.length === 0 && (
          <p className="px-6 py-8 text-center text-[14px] text-gray-500">None of the {notes.length} loaded notes match your filters{exhausted ? '.' : '. Looking further back…'}</p>
        )}

        <div ref={steady.anchorRef} />
        <div className="divide-y divide-white/5">
          {steady.list.map((note) => {
            const repost = parseRepost(note);
            if (repost) {
              const byName = displayNameOf(profiles.get(repost.by), repost.by);
              return (
                <div key={note.id} className="px-4 py-3" data-note-id={repost.inner?.id ?? note.id} ref={observe}>
                  <button
                    onClick={() => onViewProfile?.(repost.by)}
                    className="flex items-center gap-1.5 text-[12px] text-gray-500 hover:text-gray-300 mb-2 ml-1"
                  >
                    <Repeat2 className="w-3.5 h-3.5 text-green-500/80" />
                    {byName} reposted · {timeAgo(note.created_at)}
                  </button>
                  {repost.inner ? (
                    <NoteCard
                      note={repost.inner}
                      profile={profiles.get(repost.inner.pubkey)}
                      engagement={engagement.get(repost.inner.id)}
                      onSelectNote={setSelectedNote}
                      onViewProfile={onViewProfile}
                    />
                  ) : (
                    <p className="text-[13px] text-gray-500 ml-1">
                      Reposted a note this relay set doesn't have{repost.innerId ? ` (${repost.innerId.slice(0, 12)}…)` : ''}.
                    </p>
                  )}
                </div>
              );
            }

            if (isLongForm(note)) {
              return (
                <div key={note.id} className="px-4 py-3" data-note-id={note.id} ref={observe}>
                  <LongFormCard
                    note={note}
                    profile={profiles.get(note.pubkey)}
                    engagement={engagement.get(note.id)}
                    onViewProfile={onViewProfile}
                  />
                </div>
              );
            }

            return (
              <div key={note.id} className="px-4 py-3" data-note-id={note.id} ref={observe}>
                <NoteCard
                  note={note}
                  profile={profiles.get(note.pubkey)}
                  engagement={engagement.get(note.id)}
                  onSelectNote={setSelectedNote}
                  onViewProfile={onViewProfile}
                />
              </div>
            );
          })}
        </div>

        {/* Load older (also by scrolling to the end) */}
        {!loading && notes.length > 0 && (
          <div className="px-4 py-4" ref={setEndEl}>
            {exhausted ? (
              <p className="text-center text-[13px] text-gray-600 py-2">
                {notes.length >= maxNotes ? `Showing the latest ${maxNotes} notes.` : "That's everything your relays have."}
              </p>
            ) : (
              <button
                onClick={handleLoadMore}
                disabled={loadingMore}
                className="w-full py-3 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-[14px] font-medium text-gray-300 transition-colors flex items-center justify-center gap-2"
              >
                {loadingMore ? (<><Loader2 className="w-4 h-4 animate-spin" /> Loading older notes…</>) : 'Load older'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Thread Modal */}
      {selectedNote && (
        <NoteThread
          note={selectedNote}
          profiles={profiles}
          onClose={() => setSelectedNote(null)}
          onViewProfile={onViewProfile}
        />
      )}

      {/* Floating "new note" button once the composer has scrolled away, above any mini-player */}
      {publicKey && !sheetOpen && !selectedNote && (!canCompose || !composerVisible) && (
        <button
          onClick={() => setSheetOpen(true)}
          aria-label="New note"
          title="New note"
          className="fixed right-4 md:right-6 z-40 w-14 h-14 rounded-full bg-bitcoin text-black shadow-lg shadow-black/60 flex items-center justify-center active:scale-95 transition-transform"
          style={{ bottom: `calc(${embeds.length ? 5 + embeds.length * 3.25 : 5.5}rem + env(safe-area-inset-bottom))` }}
        >
          <Plus className="w-7 h-7" strokeWidth={2.5} />
        </button>
      )}

      {sheetOpen && (
        <div className="fixed inset-0 z-[60] flex items-end md:items-center justify-center bg-black/70 backdrop-blur-sm" onClick={() => setSheetOpen(false)}>
          <div
            className="w-full md:max-w-lg rounded-t-3xl md:rounded-3xl border border-white/10 bg-surface-900 p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-semibold text-white">New note</span>
              <button onClick={() => setSheetOpen(false)} aria-label="Close" className="p-2 -mr-2 text-gray-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <ComposeNote onPublished={afterPublish} />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Long-form (kind 30023) card ────────────────────────────────

function LongFormCard({ note, profile, engagement, onViewProfile }: {
  note: FeedNote;
  profile?: ProfileMetadata;
  engagement?: Engagement;
  onViewProfile?: (pubkey: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const meta = useMemo(() => longFormMeta(note), [note]);
  const name = displayNameOf(profile, note.pubkey);

  return (
    <div className="flex gap-3">
      <div className="flex-shrink-0 pt-0.5">
        <ClickableAvatar pubkey={note.pubkey} picture={profile?.picture} name={name} size="lg" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 mb-1.5 text-[13px]">
          <button onClick={() => onViewProfile?.(note.pubkey)} className="font-semibold text-white truncate">{name}</button>
          {profile?.nip05 && <span className="text-gray-500 truncate hidden sm:inline">{profile.nip05}</span>}
          <span className="text-gray-600">· {timeAgo(meta.publishedAt)}</span>
          <span className="ml-auto flex items-center gap-1 text-[11px] text-purple-300/80"><BookOpen className="w-3 h-3" /> Article</span>
        </div>
        <button onClick={() => setOpen((v) => !v)} className="block w-full text-left rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.05] overflow-hidden transition-colors">
          {meta.image && (
            <img src={meta.image} alt="" className="w-full max-h-48 object-cover" loading="lazy" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
          )}
          <div className="p-3.5">
            <p className="text-[16px] font-semibold text-white leading-snug mb-1">{meta.title}</p>
            <p className="text-[14px] text-gray-400 leading-relaxed whitespace-pre-wrap">
              {open ? note.content : (meta.summary || meta.excerpt)}
            </p>
            <p className="text-[12px] text-purple-300 mt-2">{open ? 'Show less' : 'Read more'}</p>
          </div>
        </button>
        {engagement && (engagement.replies > 0 || engagement.reactions > 0 || engagement.zapSats > 0) && (
          <p className="text-[12px] text-gray-500 mt-2 ml-1">
            {engagement.replies > 0 && `${engagement.replies} replies · `}
            {engagement.reactions > 0 && `${engagement.reactions} reactions · `}
            {engagement.zapSats > 0 && `⚡ ${engagement.zapSats.toLocaleString()} sats`}
          </p>
        )}
      </div>
    </div>
  );
}
