/* ============================================================================
   AUX RADIO — console state (DOM-free)
   ----------------------------------------------------------------------------
   Every projection or computation the console needs that does not touch the
   DOM lives here: server contract -> view-model shape. This module never
   references `document`, `window` or any DOM type, so Node loads and tests it
   directly (like api.js) despite the console itself having no build step and
   no jsdom dependency. aux-radio.js imports these functions and hands the
   results to its DOM-binding controllers/views; it must not duplicate any of
   this logic inline.

   Two families of projection live here:

     1. Straight server -> view-model mappings (StationSummary[], NowProgramItem,
        JournalPlayItem[], playback position) — no invention, just reshaping.
     2. Derived display attributes (freq, hue, ava, tag) that the console's
        design needs but StationsContracts.cs deliberately does not put on
        the wire. These are computed deterministically from the station name
        via a stable string hash, so a given name always paints the same
        frequency/hue across reloads and across every open tab — never
        randomly, never server-extended.

   dj.handle/dj.vibe are wire-backed since StationSummary grew dj_name/persona: the handle is the
   configured DJ name with the station name as the no-named-DJ fallback (so the panel never shows a
   blank host), and the vibe is the persona prose verbatim, empty when unset. The avatar initials
   derive from whatever the handle resolved to. The DJ-break talk log, by contrast, is live: task 10
   builds it from item_started.script (a browsed station's own live feed) and from a station's
   current item on GET /stations (seeding a break that was already airing before the page loaded) —
   see the "DJ break log" section below for the source-of-truth/dedup design.
   ========================================================================== */

/** Maps an FM frequency onto its 0–100% position along the dial. Shared with the mock-era dial. */
export const Dial = {
  MIN: 87,
  MAX: 109,
  percentOf(freq) {
    return ((parseFloat(freq) - Dial.MIN) / (Dial.MAX - Dial.MIN)) * 100;
  },
};

/** Formats a duration in milliseconds as "M:SS" — never throws or emits "NaN"/"undefined". */
export const Duration = {
  /**
   * `durationMs` is `null` for an unknown duration (the contracts normalize a stored `0` to `null`
   * on the way out — see NowProgramItem/JournalPlayItem doc comments) — render that as "--:--"
   * rather than crash on `Math.floor(null / 1000)`'s NaN.
   */
  format(durationMs) {
    if (durationMs === null || durationMs === undefined || Number.isNaN(durationMs)) {
      return "--:--";
    }
    const total = Math.floor(durationMs / 1000);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  },
};

/* ══════════════════════════════════════════════════════════════════════════
   DERIVED DISPLAY ATTRIBUTES — deterministic from the station name only
   ════════════════════════════════════════════════════════════════════════ */

/**
 * FNV-1a, 32-bit. Not cryptographic — just a cheap, well-distributed, dependency-free string hash
 * that is stable across processes/reloads (unlike Math.random or object identity), which is the one
 * property freq/hue/ava actually need.
 */
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Spreads a station name across the Dial.MIN–Dial.MAX band, formatted like a real FM frequency. */
export function deriveFrequency(name) {
  const frac = (fnv1a(name) % 1000) / 1000;
  return (Dial.MIN + frac * (Dial.MAX - Dial.MIN)).toFixed(1);
}

/**
 * A hue in [0, 360). Salted with a distinct suffix from `deriveFrequency` so the two derived values
 * don't move in lockstep off the same hash.
 */
export function deriveHue(name) {
  return fnv1a(`${name}#hue`) % 360;
}

/**
 * Minimum spacing between two stations on the dial, in MHz. Below this the tick labels and the
 * station-row frequencies visually collide (e.g. "Default" and "Morning Show" hash to 103.1 and
 * 103.5 — 1.8% of the band apart). Shrinks automatically when the dial is crowded enough that the
 * band can't fit every station this far apart.
 */
export const MIN_FREQ_GAP_MHZ = 1.1;

/**
 * `deriveFrequency` for a whole station list, plus a minimum-separation pass: names keep their
 * hash-derived dial order, but any pair closer than `MIN_FREQ_GAP_MHZ` is pushed apart (and the
 * result clamped back into the Dial.MIN–Dial.MAX band). Deterministic from the set of names alone —
 * ties in the derived frequency are broken by name — so every tab/reload of the same station config
 * agrees on where each station sits, exactly like the underlying hash.
 *
 * @param {string[]} names Station names, in any order.
 * @returns {Map<string, string>} name -> frequency formatted like `deriveFrequency` ("103.1").
 */
export function spreadFrequencies(names) {
  const entries = names.map(name => ({ name, freq: parseFloat(deriveFrequency(name)) }));
  entries.sort((a, b) => (a.freq - b.freq) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  // With enough stations the full gap can't fit in the band at all — degrade to an even split
  // rather than shoving everything against Dial.MAX.
  const gap = Math.min(MIN_FREQ_GAP_MHZ, (Dial.MAX - Dial.MIN) / Math.max(entries.length - 1, 1));

  for (let i = 1; i < entries.length; i++) {
    entries[i].freq = Math.max(entries[i].freq, entries[i - 1].freq + gap);
  }
  // The forward pass can push the tail past Dial.MAX; walk back down, clamping. The gap choice
  // above guarantees the chain still fits above Dial.MIN.
  for (let i = entries.length - 1; i >= 0; i--) {
    const ceiling = i === entries.length - 1 ? Dial.MAX : entries[i + 1].freq - gap;
    entries[i].freq = Math.min(entries[i].freq, ceiling);
  }

  return new Map(entries.map(entry => [entry.name, entry.freq.toFixed(1)]));
}

/** Two-letter initials for the DJ avatar bubble — first letters of the first two words, or the first two characters of a one-word name. */
export function deriveInitials(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return "??";
  }
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * The header tag ("· always on" / "· active" / "· scheduled" / "· inactive") — built from the
 * station's real activation state rather than invented flavor text, unlike dj.vibe/the talk log.
 */
export function deriveTag(station) {
  if (station.always_on) {
    return "· always on";
  }
  if (station.activation === null) {
    return "· inactive";
  }
  return station.active ? "· active" : "· scheduled";
}

/* ══════════════════════════════════════════════════════════════════════════
   GET /stations -> station view-models
   ════════════════════════════════════════════════════════════════════════ */

/**
 * One StationSummary -> the view-model shape StationView/TunerDial/TunerKnob consume. `current` and
 * `upNext` are this station's own playhead (every station has one, tuned or not — that's what lets
 * browsing paint a full queue without retuning); `current` is `null`/`upNext` is `[]` when nothing
 * is airing on it yet.
 *
 * `freq` defaults to the station's own hash-derived frequency; `projectStations` overrides it with
 * the collision-free `spreadFrequencies` value, which needs the whole list to compute.
 */
export function projectStation(station, { freq = deriveFrequency(station.name) } = {}) {
  return {
    name: station.name,
    freq,
    hue: deriveHue(station.name),
    tag: deriveTag(station),
    active: station.active,
    tuned: station.tuned,
    alwaysOn: station.always_on,
    dj: {
      handle: station.dj_name || station.name,
      // Both, always: `ava` is what the bubble shows when there is no avatar art, and it is also
      // what it falls back to if the image fails to load, so it can't be derived lazily.
      ava: deriveInitials(station.dj_name || station.name),
      avatarUrl: station.avatar_url || null,
      vibe: station.persona || "",
    },
    current: projectProgramItem(station.current),
    upNext: projectQueue(station.upcoming),
    talk: [], // the default before RadioApp's DJ-break log is reconciled onto it — see reconcileStationDjLogs
  };
}

/** StationsResponse -> station view-models, in server order. An absent/empty response yields `[]` — the caller renders the empty-dial state. */
export function projectStations(stationsResponse) {
  const stations = stationsResponse?.stations ?? [];
  const freqByName = spreadFrequencies(stations.map(station => station.name));
  return stations.map(station => projectStation(station, { freq: freqByName.get(station.name) }));
}

/* ══════════════════════════════════════════════════════════════════════════
   NowProgramItem -> the {kind, t1, t2, dur} shape buildItem() consumes
   ════════════════════════════════════════════════════════════════════════ */

/**
 * NowProgramItem now carries `track_name`/`artist_name` alongside the already-combined display
 * `title` ("Name — Artist", or a break preview) — see ProgramItemProjection.ToNowProgramItem
 * server-side. `t1`/`t2` are built from the two split fields directly, never by parsing `title`: an
 * artist name containing " — " would corrupt a naive client-side split of the combined string. A
 * `tts_break` item has neither field (both null server-side), so `t1` stays `title` (the truncated
 * script preview) and `t2` stays blank for breaks. This single shape feeds both the queue rows and
 * the now-playing panel — the panel additionally needs `scheduledAt`/`durationMs` (raw, alongside the
 * already-formatted `dur`) to derive a live playback position via computePlaybackPosition; the queue
 * rows simply ignore those two fields.
 *
 * `dur` reads a break's length off `clip_duration_ms`, never off `duration_ms`. Those two mean
 * different things for a break: `duration_ms` is the airtime it costs the program, which is very
 * nearly none — the clip sounds over the music rather than in place of it — while `clip_duration_ms`
 * is how long the DJ is actually audible. A break with no clip yet (or one whose audio never gave up
 * a length) shows "--:--", which is honestly "not known" rather than the plan slot's fiction.
 * `durationMs` still rides along raw and unchanged: the now-playing panel derives its playback
 * position from the plan, and the plan is what the device is really doing.
 *
 * Two more fields ride along for the DJ log, which is the only consumer of either:
 *   - `script` — a break's *untruncated* text. `t1` stays the 80-char preview because that is what
 *     a queue/history row has room for; the DJ log renders prose and wants the whole thing.
 *   - `id` — the `program_items.id`, the same value an `item_started` event carries as
 *     `program_item_id`. It is what lets the log recognise a break it already logged live when it
 *     later reads the same break back off a history surface. `null` when absent, so a payload from
 *     a server that predates the field degrades to timestamp matching instead of throwing.
 *
 * `trackId` rides along raw (`null` for a break, and for any track whose id the server never
 * captured) so the now-playing panel can decide whether `/art/{trackId}` is even worth asking for —
 * it is never rendered as text. `albumName` follows `t2`'s own convention (blank rather than
 * `null`/`undefined`) so a template line can bind it directly without a second null check.
 */
export function projectProgramItem(item) {
  if (!item) {
    return null;
  }
  const clipDurationMs = item.clip_duration_ms ?? null;
  const isBreak = item.kind === "tts_break";
  return {
    kind: isBreak ? "voice" : "track",
    t1: item.track_name ?? item.title,
    t2: item.artist_name ?? "",
    dur: Duration.format(isBreak ? clipDurationMs : item.duration_ms),
    scheduledAt: item.scheduled_at,
    durationMs: item.duration_ms,
    clipDurationMs,
    script: item.script ?? null,
    id: item.program_item_id ?? null,
    trackId: item.track_id ?? null,
    albumName: item.album_name ?? "",
  };
}

/** NowResponse.upcoming / StationSummary.upcoming -> queue rows. Both surfaces carry the same NowProgramItem shape and the same 5-item cap; absent/null means nothing upcoming. */
export function projectQueue(upcoming) {
  return (upcoming ?? []).map(projectProgramItem);
}

/* ══════════════════════════════════════════════════════════════════════════
   Playback position — now - scheduled_at, clamped to [0, duration_ms]
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Resolves half of the spec's first Unknown: rather than a fake local start-fraction
 * (`PlaybackClock.load(dur, 0.28)`), position is derived once from real data and the 1 Hz local tick
 * carries it forward between `item_started` events — no drift correction needed because the position
 * is recomputed from `scheduled_at` on every fresh read (page load, reconnect snapshot, item
 * transition), not accumulated locally.
 *
 * `durationMs === null` (unknown duration) can't be clamped against — reports position `0` and lets
 * the caller render "--:--"/an empty progress bar rather than divide-by-null.
 */
export function computePlaybackPosition(scheduledAt, durationMs, nowMs) {
  if (durationMs === null || durationMs === undefined) {
    return 0;
  }
  const scheduledMs = new Date(scheduledAt).getTime();
  const elapsedMs = nowMs - scheduledMs;
  return Math.max(0, Math.min(elapsedMs, durationMs));
}

/* ══════════════════════════════════════════════════════════════════════════
   Stations panel (task 8) — event routing + per-row projections
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Decision 21: `item_started` carries no `duration_ms`/`scheduled_at`, so a row can't be built from
 * the event alone for *any* station, tuned or not — it is purely an invalidation signal. Every
 * `item_started`, regardless of which station it names, means "GET /stations is stale, re-fetch and
 * re-render every row" (that single read already carries every station's current item — see Decision
 * 2). The tuned station is additionally still covered by the narrower `GET /now` refresh from
 * Decision 13, because only `/now` carries the upcoming queue. This function makes that split explicit
 * and independently testable: deleting the "every station, not just the tuned one" rule (i.e. gating
 * `refreshStations` on a station-name match) turns a test red without touching a single DOM line.
 *
 * @param {{kind: string, station: string}} event A RadioEvent frame off GET /events.
 * @param {{tunedStationName: string|null}} tuned The station currently tuned in, or `null`.
 * @returns {{refreshStations: boolean, refreshNow: boolean}}
 */
export function routeItemStarted(event, { tunedStationName } = {}) {
  if (event.kind !== "item_started") {
    return { refreshStations: false, refreshNow: false };
  }
  return {
    refreshStations: true, // every station's row is stale, not just this event's — see doc comment above
    refreshNow: event.station === tunedStationName,
  };
}

/**
 * Routes a `tuned_changed` frame — the transmitter's own "a tune committed / a tune cleared"
 * broadcast (see TunedChangedEvent in AuxRadio.Contracts) — into the tuned-state update RadioApp
 * applies. This is deliberately the ONLY kind routed here: a takeover auto-detune publishes its own
 * `tuned_changed` alongside the journal-worthy `takeover_detuned`, so also routing
 * `takeover_detuned` would just apply the same state change twice. Returns `null` for every other
 * kind (nothing to apply), never a partial object.
 *
 * @param {{kind: string, station: string, tuned?: boolean}} event A RadioEvent frame off GET /events.
 * @returns {{tuned: boolean, stationName: string|null}|null}
 */
export function routeTunedChanged(event) {
  if (event.kind !== "tuned_changed") {
    return null;
  }
  return {
    tuned: event.tuned,
    stationName: event.tuned ? event.station : null,
  };
}

/**
 * A station row's "what's playing" line. `current` is a station's own `projectProgramItem()` result
 * (or `null` — nothing has aired on this station yet). Split out from `projectStationRow()` below so
 * the empty-current placeholder is independently testable, per the spec's row-projection-helper list.
 */
export function projectStationRowContent(current) {
  if (!current) {
    return { isVoice: false, t1: "—", t2: "" };
  }
  return { isVoice: current.kind === "voice", t1: current.t1, t2: current.t2 };
}

/**
 * A station row's live progress bar. Reuses `computePlaybackPosition()` rather than growing a second,
 * per-row timer (the spec's first Unknown, resolved in task 7 and explicitly extended to the dial
 * cards here) — `current` carries the same `scheduledAt`/`durationMs` the now-playing panel derives
 * its own bar from. An unknown duration (`durationMs` null/0, e.g. a `current: null` empty state)
 * reports 0% rather than dividing by it.
 */
export function computeStationRowProgressPercent(current, nowMs) {
  if (!current || !current.durationMs) {
    return 0;
  }
  const positionMs = computePlaybackPosition(current.scheduledAt, current.durationMs, nowMs);
  return (positionMs / current.durationMs) * 100;
}

/**
 * Two independent booleans on the same row (Decision 20): `browsed` is the row the dial/knob/main
 * panel is currently showing (client-only selection, see RadioApp.tuneTo); `onAir` is the server's own
 * `tuned` flag — whichever station the transmitter is actually airing. A station can be either, both,
 * or neither.
 */
export function deriveStationRowState(station, browsedName) {
  return {
    browsed: station.name === browsedName,
    onAir: station.tuned === true,
  };
}

/**
 * The full station-row view-model StationList renders — freq/name plus the two pieces above, kept in
 * one place so aux-radio.js never re-derives row content inline.
 */
export function projectStationRow(station, { nowMs, browsedName }) {
  const content = projectStationRowContent(station.current);
  const state = deriveStationRowState(station, browsedName);
  return {
    name: station.name,
    freq: station.freq,
    isVoice: content.isVoice,
    t1: content.t1,
    t2: content.t2,
    progressPercent: computeStationRowProgressPercent(station.current, nowMs),
    browsed: state.browsed,
    onAir: state.onAir,
  };
}

/* ══════════════════════════════════════════════════════════════════════════
   GET /stations/{station}/aired -> history rows
   ════════════════════════════════════════════════════════════════════════ */

/**
 * `played_at` -> a locale time label ("14:02"). Locale/timeZone are explicit, injectable seams
 * (mirroring the C#-side convention of injecting TimeZoneInfo rather than reaching for an ambient
 * default) — omitted, they fall back to the browser's own locale/timezone, exactly like the
 * mock-era `toLocaleTimeString([], ...)` call this replaces; supplied, they let a test pin an exact
 * literal regardless of the machine it runs on.
 */
export function formatPlayedAt(playedAt, { locale, timeZone } = {}) {
  const options = { hour: "2-digit", minute: "2-digit" };
  if (timeZone !== undefined) {
    options.timeZone = timeZone;
  }
  return new Date(playedAt).toLocaleTimeString(locale, options);
}

/**
 * StationAiredResponse -> history rows (the buildItem() shape plus a `when` time label). The items
 * are the browsed station's own finished NowProgramItems — not the account-wide Spotify journal
 * (GET /journal/plays), which records whatever played on the account regardless of station — so a
 * `tts_break` row projects as `voice` exactly like the queue does. `scheduled_at` is the closest
 * thing a program item has to "played at". An empty/absent `items` list (a station that hasn't
 * aired anything yet) projects to `[]`, not an error.
 */
export function projectAiredHistory(stationAiredResponse, { locale, timeZone } = {}) {
  return (stationAiredResponse?.items ?? []).map(item => ({
    ...projectProgramItem(item),
    when: formatPlayedAt(item.scheduled_at, { locale, timeZone }),
  }));
}

/* ══════════════════════════════════════════════════════════════════════════
   GET /targets -> the target picker's groups/chips/empty-state copy (task 9)
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Distinguishes all four TargetProviderStateValues per provider — this is task 9's resolution of
 * the spec's second Unknown. The same `state` means a different thing for Sonos than for Connect
 * (an empty Sonos list is "no speakers found"; an empty Connect list is "no Spotify app open"), so
 * the copy is keyed by provider first rather than shared. `not_configured`/`needs_auth` read as
 * "go run setup" (task 11's wizard is what those two point at, not built here); `connected` with an
 * empty list and `unavailable` are both genuine answers from the provider, but opposite ones —
 * "nothing to show" vs "couldn't ask" — and their copy must never collide, which is the entire
 * reason `TargetProviderTargets.State` exists on the wire.
 */
const PROVIDER_EMPTY_COPY = {
  sonos: {
    not_configured: "Not set up",
    needs_auth: "Needs sign-in",
    connected: "No speakers found",
    unavailable: "Couldn't reach Sonos",
  },
  connect: {
    not_configured: "Not set up",
    needs_auth: "Needs sign-in",
    connected: "No Spotify app open",
    unavailable: "Couldn't reach Spotify",
  },
};

const PROVIDER_LABELS = { sonos: "Sonos", connect: "Connect" };

/**
 * A stable string key for a TuneTargetContract. Object identity doesn't survive a fresh
 * GET /targets fetch — every call returns a brand new object graph (api.js deliberately caches
 * nothing, see its module doc comment) — so the picker needs something string-comparable to keep
 * "which chip is selected" correct across an explicit refresh. Never used for anything postable:
 * POST /tune always gets the TuneTargetContract itself, carried verbatim on the TargetOption (see
 * projectTargetOption/planTuneAction below) — this key exists purely for UI bookkeeping.
 */
export function targetOptionKey(target) {
  return `${target.kind}|${target.room_name ?? ""}|${target.device_name ?? ""}|${target.group_name ?? ""}`;
}

/** One TargetOption -> the view-model shape the picker renders as a selectable chip. */
export function projectTargetOption(option) {
  return { key: targetOptionKey(option.target), label: option.label, target: option.target };
}

/**
 * One provider's TargetProviderTargets -> the group the picker renders: a label, its chips (empty
 * when the provider has nothing to offer), and — only when there are no chips to show — the
 * state-specific copy from PROVIDER_EMPTY_COPY that tells the user *why* the list is empty rather
 * than leaving a bare empty box. A missing/undefined `providerTargets` (a failed GET /targets, see
 * RadioApp.loadTargets) degrades to `unavailable`, matching what the server itself reports for a
 * provider it couldn't reach.
 */
export function projectTargetGroup(providerKey, providerTargets) {
  const state = providerTargets?.state ?? "unavailable";
  const options = (providerTargets?.targets ?? []).map(projectTargetOption);
  return {
    provider: providerKey,
    label: PROVIDER_LABELS[providerKey],
    state,
    options,
    emptyMessage: options.length === 0 ? PROVIDER_EMPTY_COPY[providerKey][state] : null,
  };
}

/** TargetsResponse -> the two provider groups (Sonos, Connect) the picker renders. */
export function projectTargetPicker(targetsResponse) {
  return {
    sonos: projectTargetGroup("sonos", targetsResponse?.sonos),
    connect: projectTargetGroup("connect", targetsResponse?.connect),
  };
}

/* ══════════════════════════════════════════════════════════════════════════
   Tune-action planner (task 9) — the one decision that may ever authorize
   api.tune()/api.tuneOut(). Browsing (the dial/knob/station rows) only ever
   changes `browsedStationName`, and picking a target only ever changes
   `selectedTarget` — neither alone, nor both together without the user
   clicking the TUNE IN/TUNE OUT control, ever runs this function. See
   AuxRadio.Server.WebTest's structural wiring test for the other half of
   that guarantee: that RadioApp's click handler is the *only* call site of
   api.tune()/api.tuneOut() in aux-radio.js.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Decides what the TUNE IN/TUNE OUT control does on the next click, and why it's disabled when it
 * is. Pure and side-effect free — it only plans the action; RadioApp.handleTuneClick is what
 * actually invokes api.tune()/api.tuneOut() based on the `action` this returns.
 *
 * - `inFlight` -> always `"none"`, whichever branch below would otherwise apply, so a double-click
 *   can't fire a second request while the first is still outstanding.
 * - Browsing the station that's currently tuned (`browsedStationName === transmitterStationName`,
 *   while `transmitterTuned`) -> `"tune_out"`. This is the *only* genuine "stop the radio" case:
 *   you're looking at the thing that's on air and choosing to silence it. POST /tune/out takes no
 *   arguments.
 * - Anything else — a different station browsed, or nothing tuned at all — falls through to the
 *   same "tune" evaluation as the untuned case below. This is deliberate: `Transmitter.TuneInAsync`
 *   already supports retargeting a live transmitter (it reads the previous state and stops it
 *   before starting the new one — see its own doc comment), so posting a fresh `POST /tune` while
 *   something else is on air is a supported, gapless retune, not a client-side restriction to work
 *   around by forcing tune-out-then-tune-in. This is what makes "browse to station B, TUNE IN B"
 *   one click instead of two with a gap of silence in between, straight off the transmitter's own
 *   already-tuned state.
 * - Nothing browsed yet -> `"none"`, with a human-readable reason.
 * - Browsing (a different station, or nothing tuned) but no target selected -> `"none"`, with a
 *   human-readable reason. Browsing alone (a `browsedStationName` with no `selectedTarget`) never
 *   reaches `"tune"` — that is the whole point of the split: browsing must stay free of side
 *   effects, and needs a second, explicit act (picking a target) plus a third (clicking TUNE IN)
 *   before anything is posted.
 * - Both a browsed station and a selected target -> `"tune"`, posting the *browsed* station (never
 *   the transmitter's own station name) and the selected target's TuneTargetContract carried
 *   verbatim, never reconstructed.
 *
 * Deliberately NOT distinguished: retargeting the *same* tuned station to a *different* target
 * (e.g. "move the radio from the Kitchen to the Living Room without stopping it first") would also
 * be a valid `"tune"` case, but this function can't tell that apart from "stop the station I'm
 * looking at" — nothing on the wire tells the client which `TuneTargetContract` is *currently*
 * tuned outside of this tab's own most recent `POST /tune`/`POST /tune/out` response.
 * `NowResponse`/`StationSummary` only carry a human-readable `target_description` string, not a
 * structural target, so a value learned at boot, from an SSE snapshot, or from another tab's retune
 * can't be compared against `selectedTarget` reliably. Doing this properly would need a contract
 * change (a structural target on `GET /now`/the SSE snapshot), which is out of scope here — see the
 * spec's Decisions table. Until then, browsing the tuned station always plans `"tune_out"`,
 * regardless of what's selected in the picker.
 *
 * @param {object} state
 * @param {boolean} state.transmitterTuned
 * @param {string|null} [state.transmitterStationName] The station currently on air, or `null` when untuned.
 * @param {string|null} [state.browsedStationName]
 * @param {object|null} [state.selectedTarget] A TuneTargetContract, or `null` if nothing is picked.
 * @param {boolean} [state.inFlight]
 * @returns {{action: "tune"|"tune_out"|"none", args: object|null, disabledReason: string|null}}
 */
export function planTuneAction({
  transmitterTuned,
  transmitterStationName = null,
  browsedStationName = null,
  selectedTarget = null,
  inFlight = false,
}) {
  if (inFlight) {
    return { action: "none", args: null, disabledReason: "Tuning — please wait…" };
  }

  const browsingTunedStation =
    transmitterTuned && browsedStationName !== null && browsedStationName === transmitterStationName;
  if (browsingTunedStation) {
    return { action: "tune_out", args: {}, disabledReason: null };
  }

  if (!browsedStationName) {
    return { action: "none", args: null, disabledReason: "Browse a station first" };
  }
  if (!selectedTarget) {
    return { action: "none", args: null, disabledReason: "Select a room or device first" };
  }
  return {
    action: "tune",
    args: { station: browsedStationName, target: selectedTarget },
    disabledReason: null,
  };
}

/* ══════════════════════════════════════════════════════════════════════════
   DJ break log (task 10) — one log per station, RadioApp's `djLogsByName`
   the single source of truth; `station.talk` is a projection of it, never a
   second, independently-mutated copy.

   Two producers feed the same log, through two different entry points:
     - `appendItemStartedDjLog()` — a browsed (or tuned) station's own
       `item_started` event, carrying the DJ break's full script text
       (Decision 1). Fires live, the instant the break starts.
     - `reconcileStationDjLogs()` — every `GET /stations` projection, seeding
       a station's log from its own `current` item so a station that was
       already mid-break *before* the page loaded doesn't show an empty DJ
       panel. Reads `current.script` (the full text), not `current.title`
       (the 80-char preview a queue row renders).
     - `mergeDjLog()` — the browsed station's aired history, so a reload
       shows the breaks that ran *before* the page loaded, not just the one
       airing at that instant. Rides the `GET /stations/{station}/aired`
       call the history drawer already makes; see its own doc comment for
       why it is a separate function from `appendDjSegment`.

   Both funnel through `appendDjSegment()`, which owns dedup/upgrade: it is
   the one place that decides whether a candidate segment is the same break
   as what's already logged (a duplicate seed replay, or the seed's
   truncated preview about to be superseded by the event's full script) or a
   genuinely new one.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * How many of a station's most recent DJ breaks `#djLog` keeps. Small on purpose: the panel has no
 * pagination/scrollback affordance of its own (unlike the history drawer), and breaks arrive every
 * few minutes on an active station — 8 covers a good chunk of a listening session without the panel
 * growing unbounded over a multi-hour page session.
 */
export const DJ_LOG_MAX_SEGMENTS = 8;

/**
 * Appends (or dedups/upgrades against) a station's own DJ-break log. `log` is newest-first, per
 * `tpl-dj-segment`'s rendering (index 0 gets `.now-seg`); `candidate` is `{ atIso, text }` — `atIso`
 * the break's identity (an ISO timestamp: `scheduled_at` for a seed, `at` for an event, see the
 * section header), `text` the display text (a truncated title or a full script).
 *
 * Compares `candidate` against only `log[0]` — the newest known break — never the whole list:
 * breaks air in strictly increasing time order on any one station, so the newest entry is the only
 * one a fresh candidate could ever be describing.
 *
 *   - `candidate.atIso` newer than `log[0].atIso` (or the log is empty): a genuinely new break —
 *     prepend it, capped at `DJ_LOG_MAX_SEGMENTS`.
 *   - `candidate.atIso` equal to `log[0].atIso` AND `candidate.text` is longer: the same break, a
 *     fuller script has arrived (the seed's 80-char preview superseded by an `item_started`'s full
 *     text, or vice versa in a race) — replace `log[0]`'s text in place, keep its position/tag.
 *   - Otherwise (older than, or equal-but-not-fuller than, `log[0]`): a duplicate seed replay from a
 *     repeated `GET /stations` refresh of the same still-airing break, or a stale/out-of-order
 *     candidate — no-op, returns `log` unchanged (same reference, so a caller can cheaply tell
 *     nothing changed).
 *
 * Identity is `id` (the `program_items.id`) whenever both sides carry one, and only falls back to
 * `atIso` when either doesn't. The two producers time-stamp the same break differently —
 * `ItemStartedEvent.At` is wall-clock publish time, `scheduled_at` is the item's planned start — so
 * matching on the timestamp alone splits one break into two entries whenever the engine's 1s tick
 * lands late. The id is the same value on both sides by construction, which is what makes a
 * hydrated history entry and a live event for one break collapse into one entry rather than two.
 * The `atIso` fallback keeps a payload that predates the field working, just less precisely.
 */
export function appendDjSegment(log, candidate, { locale, timeZone } = {}) {
  const newest = log[0];
  if (newest && isSameBreak(candidate, newest)) {
    if (candidate.text.length <= newest.txt.length) {
      return log;
    }
    return [{ ...newest, txt: candidate.text }, ...log.slice(1)];
  }
  if (newest && candidate.atIso <= newest.atIso) {
    return log; // older than, or a stale duplicate of, the newest known break
  }
  return [toDjSegment(candidate, { locale, timeZone }), ...log].slice(0, DJ_LOG_MAX_SEGMENTS);
}

/**
 * Do these two describe the same DJ break? Prefers the row id and falls back to the timestamp — see
 * `appendDjSegment`'s doc comment for why the id is the trustworthy half. Either side may be a
 * stored segment (`txt`/`id`) or a fresh candidate (`text`/`id`); only the identity fields are read.
 */
function isSameBreak(a, b) {
  if (a.id != null && b.id != null) {
    return a.id === b.id;
  }
  return a.atIso === b.atIso;
}

/** `{id, atIso, text}` candidate -> the `{tag, txt, atIso, id}` shape `tpl-dj-segment` renders. */
function toDjSegment(candidate, { locale, timeZone } = {}) {
  return {
    tag: formatPlayedAt(candidate.atIso, { locale, timeZone }),
    txt: candidate.text,
    atIso: candidate.atIso,
    id: candidate.id ?? null,
  };
}

/**
 * Merges a station's aired history into its DJ log — the reload path. `appendDjSegment` above is the
 * live path and deliberately only ever looks at `log[0]`, because a live break is always the newest
 * one there is; hydration is the opposite case, inserting a page of breaks that are all *older* than
 * anything already logged, so it needs a full union rather than a head comparison.
 *
 * `historyRows` are `projectAiredHistory()` rows (or any `projectProgramItem()` output): only
 * `voice` rows carrying a `script` are eligible — a track has nothing to log, and a break whose
 * script came back null (blank server-side) would log an empty line.
 *
 * Union is keyed the same way `appendDjSegment` compares, so a break already logged live from an
 * `item_started` is recognised rather than duplicated, and the longer of the two texts wins. The
 * result is re-sorted newest-first and re-capped at `DJ_LOG_MAX_SEGMENTS`.
 *
 * Returns the same `log` reference when the merge changed nothing — including the case where every
 * hydrated entry was immediately dropped by the cap — so a caller can skip a pointless repaint.
 */
export function mergeDjLog(log, historyRows, { locale, timeZone } = {}) {
  const keyOf = segment => (segment.id != null ? `id:${segment.id}` : `at:${segment.atIso}`);
  const byKey = new Map(log.map(segment => [keyOf(segment), segment]));

  for (const row of historyRows ?? []) {
    if (row.kind !== "voice" || !row.script) {
      continue;
    }
    const candidate = { id: row.id ?? null, atIso: row.scheduledAt, text: row.script };
    const key = keyOf(candidate);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, toDjSegment(candidate, { locale, timeZone }));
    } else if (candidate.text.length > existing.txt.length) {
      byKey.set(key, { ...existing, txt: candidate.text });
    }
  }

  const merged = [...byKey.values()]
    .sort((a, b) => (a.atIso < b.atIso ? 1 : a.atIso > b.atIso ? -1 : 0))
    .slice(0, DJ_LOG_MAX_SEGMENTS);

  const unchanged = merged.length === log.length && merged.every((segment, i) => segment === log[i]);
  return unchanged ? log : merged;
}

/**
 * Seeds/reconciles every station's DJ-break log from a fresh `projectStations()`-shaped list —
 * `GET /stations` at boot, and every `item_started`-triggered refresh thereafter (Decision 21). A
 * station whose `current` item is a break (`kind === "voice"`, `projectProgramItem`'s mapping of
 * `tts_break`) gets that break offered to `appendDjSegment()` as a seed candidate; every other
 * station's existing log is carried through untouched. Called on every refresh, not just boot, so it
 * must be (and is, via `appendDjSegment`'s own dedup) safe to call repeatedly with the same payload —
 * `GET /stations` is re-fetched on every `item_started` from every station in the household.
 *
 * Returns both the station list (each with `.talk` set from the reconciled log — the only place
 * `station.talk` is ever assigned outside `projectStation`'s `[]` default) and the updated
 * `djLogsByName` map, so the caller (`RadioApp`) can persist the latter as its running source of
 * truth across calls.
 *
 * @param {ReturnType<typeof projectStation>[]} stations A fresh (or merged) station list.
 * @param {Object<string, {tag: string, txt: string, atIso: string}[]>} djLogsByName Keyed by station name.
 * @returns {{stations: ReturnType<typeof projectStation>[], djLogsByName: object}}
 */
export function reconcileStationDjLogs(stations, djLogsByName, { locale, timeZone } = {}) {
  const updatedLogs = { ...djLogsByName };
  const withTalk = stations.map(station => {
    let log = updatedLogs[station.name] ?? [];
    if (station.current && station.current.kind === "voice" && station.current.script) {
      log = appendDjSegment(
        log,
        { id: station.current.id, atIso: station.current.scheduledAt, text: station.current.script },
        { locale, timeZone },
      );
    }
    updatedLogs[station.name] = log;
    return { ...station, talk: log };
  });
  return { stations: withTalk, djLogsByName: updatedLogs };
}

/**
 * The DJ-log half of an `item_started` event: `{ id, atIso, text }` for `appendDjSegment()` when the
 * event is a `tts_break` item carrying a script, `null` for everything else — a `track` item
 * (nothing to log), or any other event kind (`tts_break`/`tts_break_end` included: see
 * `appendItemStartedDjLog`'s doc comment for why `TtsBreakEvent` must never reach the log through
 * this path or any other).
 *
 * `id` is the event's `program_item_id`, the same `program_items.id` a history row carries as
 * `program_item_id` — the identity that stops a live entry and a hydrated one for the same break
 * from both landing in the log.
 */
export function routeItemStartedDjLog(event) {
  if (event.kind !== "item_started" || event.item_kind !== "tts_break" || !event.script) {
    return null;
  }
  return { id: event.program_item_id ?? null, atIso: event.at, text: event.script };
}

/**
 * Applies one `RadioEvent` to `djLogsByName`, appending only for a `tts_break` `item_started` (via
 * `routeItemStartedDjLog`/`appendDjSegment`); every other event kind — `tts_break`/`tts_break_end`
 * included — returns `djLogsByName` unchanged.
 *
 * This is deliberate, not an oversight: `ItemStartedEvent` already fires for *every* enabled
 * station, tuned included (Decision 1), so the tuned station's own break already reaches the log
 * through this same path. `TtsBreakEvent`/`TtsBreakEndEvent` exist for a narrower purpose entirely —
 * "audio is airing on the tuned station right now", the on-mic caption's job below, not the DJ
 * log's — and routing them into the log too would double the tuned station's own breaks.
 *
 * Returns the same `djLogsByName` reference when nothing changed (an ignored event, or
 * `appendDjSegment`'s own dedup no-op), so a caller can skip a pointless re-render.
 */
export function appendItemStartedDjLog(djLogsByName, event, { locale, timeZone } = {}) {
  const candidate = routeItemStartedDjLog(event);
  if (!candidate) {
    return djLogsByName;
  }
  const existing = djLogsByName[event.station] ?? [];
  const updated = appendDjSegment(existing, candidate, { locale, timeZone });
  if (updated === existing) {
    return djLogsByName;
  }
  return { ...djLogsByName, [event.station]: updated };
}

/* ══════════════════════════════════════════════════════════════════════════
   Host-on-mic caption (task 10) — #djStatus/#nowLabel via HostMic.cutIn()/
   release(). Two independent pieces of state feed one derived boolean:

     1. `onMic` (reduceOnMic/reduceOnMicForTunedState) — is a break actually
        airing on the TUNED station right now? Tracks TtsBreakEvent/
        TtsBreakEndEvent (tuned-only, Decision: TtsBreakEvent keeps its
        exact meaning) plus two self-heals: a `track` item_started on the
        tuned station (a missed tts_break_end can't survive the next track
        starting) and tuning out entirely (nothing can be airing on a
        station that isn't tuned).
     2. `browsedStationName === tunedStationName` — is the panel the user is
        LOOKING at the same one `onMic` describes? `tts_break`/
        `tts_break_end` are tuned-only; browsing a different station must
        never show that station's card as "on mic" for a break airing
        somewhere else.

   `shouldShowMicCaption()` combines both; RadioApp re-derives it (calling
   HostMic.cutIn()/release() accordingly) on every path that can change
   either input — see its own doc comment on RadioApp.syncMicCaption().
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Updates the raw "is a break airing on the tuned station" flag from one `RadioEvent`. Only four
 * transitions exist; everything else leaves `onMic` exactly as it was:
 *
 *   - `tts_break` -> `true` (a break started airing on the tuned station).
 *   - `tts_break_end` -> `false` (it finished).
 *   - `item_started` for a `track` item, on the tuned station -> `false`. Self-heals a
 *     `tts_break_end` missed across an SSE reconnect/drop: a track starting on the tuned station is
 *     definitive proof no break can still be airing, whether or not the end event itself ever
 *     arrived. Gated on `event.station === tunedStationName` — a track starting on some other,
 *     browsed-but-not-tuned station says nothing about what's airing on the tuned one.
 *   - Anything else (an `item_started` for a `tts_break` — the DJ-log's own signal, not this one's;
 *     an `item_started` for a `track` on a non-tuned station; any other event kind) -> unchanged.
 */
export function reduceOnMic(onMic, event, { tunedStationName } = {}) {
  if (event.kind === "tts_break") {
    return true;
  }
  if (event.kind === "tts_break_end") {
    return false;
  }
  if (event.kind === "item_started" && event.item_kind === "track" && event.station === tunedStationName) {
    return false;
  }
  return onMic;
}

/**
 * How long the break currently on mic is audible for, in milliseconds — `null` whenever that is
 * unknown, which covers a silent captions-only break, a clip whose WAV never gave up a length, and
 * every moment no break is airing at all. Rides alongside `onMic` rather than inside it because the
 * caption needs both answers separately: "a break is airing" decides whether to show the cut-in,
 * "for this long" is the detail it shows.
 *
 * Deliberately expressed through `reduceOnMic` rather than by restating its transitions: whatever
 * clears the flag clears the length with it (an end event, a track starting on the tuned station),
 * and whatever leaves the flag alone leaves the length alone. Only a `tts_break` supplies a new one.
 */
export function reduceMicClipDurationMs(clipDurationMs, event, { tunedStationName } = {}) {
  if (event.kind === "tts_break") {
    return Number.isFinite(event.clip_duration_ms) ? event.clip_duration_ms : null;
  }
  return reduceOnMic(true, event, { tunedStationName }) ? clipDurationMs : null;
}

/**
 * The other self-heal, outside the event stream entirely: tuning out clears `onMic` outright rather
 * than leaving it to `shouldShowMicCaption()`'s `tunedStationName !== null` check to merely suppress
 * the caption. Without this, a station tuned out mid-break and later re-tuned (with no intervening
 * `tts_break`/`tts_break_end` to reset it) would resurrect a stale "on mic" caption the instant
 * `browsedStationName` matches the newly-tuned station again — there cannot be a break airing on a
 * station that isn't even tuned, so the flag itself, not just its visibility, must go false.
 */
export function reduceOnMicForTunedState(onMic, transmitterTuned) {
  return transmitterTuned ? onMic : false;
}

/**
 * Whether the DJ panel currently being browsed should show the "on mic" caption — the answer is
 * never `onMic` alone (see the section header's central trap: `tts_break`/`tts_break_end` are
 * tuned-only, but `#djStatus`/`#nowLabel` describe whatever station is browsed).
 */
export function shouldShowMicCaption({ onMic, browsedStationName, tunedStationName }) {
  return Boolean(onMic) && tunedStationName != null && browsedStationName === tunedStationName;
}

/* ══════════════════════════════════════════════════════════════════════════
   WEATHER CHIP — GET /weather, the topbar's one line about outside
   ----------------------------------------------------------------------
   The server hands out a coarse condition label, a raw Celsius temperature
   and a place name; the chip shows a glyph, a rounded temperature and the
   place. Rounding and glyph choice live here rather than server-side on
   purpose: they are presentation, and the same reading also feeds the DJ's
   briefing, which wants the real number.

   `available: false` covers unconfigured coordinates, weather switched off
   and an unreachable forecast alike (see WeatherContracts.cs). All three
   hide the chip — a console that shows a temperature at all should be
   showing the current one, and an empty slot is a smaller lie than a stale
   number with no way to tell it is stale.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * How often the console re-reads GET /weather. Matches the server's own upstream cache window, so
 * a tab polling on this cadence is asking roughly once per genuinely new reading rather than
 * repeatedly collecting the same cached one.
 */
export const WEATHER_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Condition label -> glyph. The label set is fixed server-side (WMO codes collapse to exactly these
 * six), so an unrecognized value here means the server grew a seventh — render no glyph rather than
 * guess, the temperature still carries the chip.
 */
const WEATHER_GLYPHS = Object.freeze({
  clear: "\u2600\uFE0F",
  cloudy: "\u2601\uFE0F",
  fog: "\uD83C\uDF2B\uFE0F",
  rain: "\uD83C\uDF27\uFE0F",
  snow: "\u2744\uFE0F",
  thunderstorm: "\u26C8\uFE0F",
});

/**
 * `WeatherResponse` -> the chip's view-model. `visible` is the single flag the DOM side reads: a
 * reading with neither a temperature nor a condition has nothing to paint even when the server
 * called it available, so it hides too.
 *
 * A missing/failed response is passed in as `null` and projects to the same hidden chip — the
 * caller never has to special-case its own fetch failure.
 */
export function projectWeather(response) {
  const condition = typeof response?.condition === "string" ? response.condition : null;
  const temperatureC = typeof response?.temperature_c === "number" && Number.isFinite(response.temperature_c)
    ? response.temperature_c
    : null;
  const visible = Boolean(response?.available) && (temperatureC !== null || condition !== null);

  return {
    visible,
    glyph: condition === null ? "" : WEATHER_GLYPHS[condition] ?? "",
    temperature: temperatureC === null ? "" : `${Math.round(temperatureC)}\u00B0`,
    location: typeof response?.location === "string" ? response.location : "",
    // Screen readers get the prose the glyph is standing in for; sighted users get the glyph.
    label: describeWeather(condition, temperatureC, response?.location),
  };
}

/** "13° and cloudy in Kävlinge" — every part optional, joined without leaving stray punctuation behind. */
function describeWeather(condition, temperatureC, location) {
  const reading = [
    temperatureC === null ? null : `${Math.round(temperatureC)}\u00B0C`,
    condition,
  ].filter(Boolean).join(" and ");
  if (reading === "") {
    return "";
  }
  return typeof location === "string" && location !== "" ? `${reading} in ${location}` : reading;
}

/* ══════════════════════════════════════════════════════════════════════════
   SETUP WIZARD (task 11) — GET /setup/status gates boot; everything that
   decides *whether* to gate, *what* the gate says, and *when* to stop
   polling for it lives here, pure and DOM-free (see the module header's
   DOM-free/DOM-bound split). aux-radio.js's RadioApp only ever calls these
   functions and paints their result — it never re-derives blocked/warning
   status inline.

   The user's decision on gating (spec Decisions table): hard-block only on
   real blockers (nothing works without Spotify Connect or at least one
   configured station); everything else is a dismissible warning strip above
   a fully-usable console.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * The two real blockers, per the spec's gating decision: Spotify Connect isn't `connected` (it's the
 * one tune target every install has), or there are zero configured stations (nothing to tune to at
 * all). `stations.currently_active === 0` is deliberately NOT checked here — a station sitting
 * outside its activation window is normal, expected operation, not a broken install; only the
 * complete absence of any configured station blocks.
 */
export function isSetupBlocked(status) {
  return status.spotify.state !== "connected" || status.stations.configured === 0;
}

/** Plain-language reasons behind `isSetupBlocked()`'s `true`, for the wizard's intro copy — `[]` when not blocked. */
export function projectSetupBlockReasons(status) {
  const reasons = [];
  if (status.spotify.state !== "connected") {
    reasons.push("Spotify Connect isn't connected yet — nothing can tune in until it is.");
  }
  if (status.stations.configured === 0) {
    reasons.push("No stations are configured — add at least one to stations.json.");
  }
  return reasons;
}

/**
 * Everything that's NOT a hard blocker but is still worth a dismissible strip above the (fully
 * usable) console, each with copy that's honest about the actual consequence rather than implying
 * the radio itself is broken:
 *
 *   - Sonos in any non-`connected` state — genuinely optional, since Spotify Connect is the other
 *     tune target every install has (unlike Spotify, this never blocks).
 *   - Chatterbox unconfigured, or configured but `reachable === false` — only while voice clips are
 *     enabled, since with them off nothing ever calls Chatterbox. The consequence is narrow (DJ
 *     breaks render as text-only in the DJ log via `item_started.script`; nothing else is
 *     affected), so the copy says exactly that rather than "TTS is broken".
 *
 * Voice clips being off is never a warning on its own: it's the documented default (breaks air
 * caption-only), and the setup wizard's voice clips row already says "Disabled".
 *
 * `chatterbox.reachable === null` (unconfigured, or the reachability probe just hasn't run yet) is
 * deliberately NOT treated as a warning on its own — see `describeChatterboxState`'s doc comment;
 * only `configured === false` or an explicit `reachable === false` warn.
 */
export function projectSetupWarnings(status) {
  const warnings = [];
  if (status.sonos.state !== "connected") {
    warnings.push({
      key: "sonos",
      text: `Sonos isn't connected (${describeProviderState(status.sonos.state)}) — Spotify Connect still works as a tune target.`,
    });
  }
  // Nothing calls Chatterbox with voice clips off, so its state only matters while they're on.
  if (!status.voice_clips.enabled) {
    return warnings;
  }
  if (!status.chatterbox.configured) {
    warnings.push({ key: "chatterbox", text: "Chatterbox TTS isn't set up — DJ breaks will show as text-only in the DJ log, with no audio." });
  } else if (status.chatterbox.reachable === false) {
    warnings.push({ key: "chatterbox", text: "Chatterbox TTS is configured but unreachable right now — DJ breaks will show as text-only in the DJ log until it's back." });
  }
  return warnings;
}

/** `ProviderStatusValues` (`not_configured`/`needs_auth`/`connected`/`refresh_failed`) -> plain language. Unknown values pass through verbatim rather than disappearing. */
const SETUP_PROVIDER_STATE_LABELS = {
  not_configured: "Not set up",
  needs_auth: "Needs sign-in",
  connected: "Connected",
  refresh_failed: "Reconnect needed",
};

export function describeProviderState(state) {
  return SETUP_PROVIDER_STATE_LABELS[state] ?? state;
}

/**
 * `ChatterboxStatusSummary` -> plain language. `reachable === null` reads as "checking…", never as a
 * problem: it's "unknown", either because nothing is configured to probe (covered by the `configured`
 * branch first) or the reachability probe simply hasn't run yet — see `ChatterboxStatusSummary`'s own
 * doc comment on the server side. Only an explicit `reachable === false` is a real, reportable
 * problem.
 */
/** Chatterbox's label while voice clips are off: nothing calls it, so its own state doesn't matter. */
const CHATTERBOX_NOT_IN_USE_LABEL = "Not in use (voice clips off)";

export function describeChatterboxState(chatterbox) {
  if (!chatterbox.configured) {
    return "Not set up";
  }
  if (chatterbox.reachable === false) {
    return "Configured, unreachable";
  }
  if (chatterbox.reachable === null) {
    return "Configured, checking…";
  }
  return "Reachable";
}

/**
 * Each OAuth provider's own callback path on this server, plus the name to call it by. A consent
 * flow only completes if the browser comes back to this path — nothing else on this server
 * exchanges the `?code=`.
 */
const OAUTH_PROVIDERS = {
  spotify: { label: "Spotify", callbackPath: "/auth/callback" },
  sonos: { label: "Sonos", callbackPath: "/auth/sonos/callback" },
};

/**
 * The manual address-bar step a provider's consent flow needs before it can finish, or `null` when
 * it needs none. A flow finishes by itself only when the redirect URI registered with the provider
 * is the very address this browser reached the server on; anything else — a loopback default read
 * from another machine, or Sonos's `https://localhost/callback`, which is what a Sonos integration
 * has to be registered with because its authorize page rejects plain-http and explicit-port
 * redirect URIs — strands the operator on a page nothing serves, holding the `?code=` they need.
 * The fix is theirs to type, so the wizard has to say so before they start rather than leave them
 * on a connection error with no idea it was expected.
 *
 * `origin` is the browser's own (`window.location.origin`), never anything the server sends: the
 * server is reached by a different host than it knows itself by often enough — a LAN IP, a
 * Tailscale name, a reverse proxy — that its own guess would be the wrong address to tell someone
 * to type.
 */
export function projectCallbackHandoff(provider, redirectUri, origin) {
  const known = OAUTH_PROVIDERS[provider];
  if (!known || typeof redirectUri !== "string" || redirectUri === "" || typeof origin !== "string" || origin === "") {
    return null;
  }

  const callbackUrl = `${origin}${known.callbackPath}`;
  if (redirectUri === callbackUrl) {
    return null;
  }

  return {
    redirectUri,
    callbackUrl,
    text: `Once you approve, ${known.label} sends you to ${redirectUri}, which this server doesn't answer — `
      + "the browser will show an error page. That page's address still carries the code, so finish the "
      + `connection by editing it: replace everything before the "?" with ${callbackUrl}, keep the `
      + "?code=…&state=… part exactly as it is, and press Enter.",
  };
}

/**
 * SetupStatusResponse -> the wizard's one-row-per-provider/probe view-model. A Connect button is
 * offered for `not_configured` too (`connectable`), not just `needs_auth`/`refresh_failed`: the 409
 * `AuthUrlErrorResponse.reason` naming the exact missing config key is the *only* way the client ever
 * learns which key is missing, so the button has to exist to trigger that 409 in the first place. The
 * three non-OAuth probes (stations/chatterbox/voice_clips) never get a button — there is no OAuth flow
 * behind any of them.
 *
 * `browserOrigin` (the caller's `window.location.origin`) is what decides each connectable OAuth
 * row's `handoff`: see `projectCallbackHandoff()` for why the check needs the browser's own address
 * and not the server's. A connected provider never carries one — it has no flow left to run — and
 * neither does a row whose caller left the origin out.
 */
export function projectSetupRows(status, browserOrigin = "") {
  const spotifyConnectable = status.spotify.state !== "connected";
  const sonosConnectable = status.sonos.state !== "connected";
  return [
    {
      key: "spotify",
      provider: "spotify",
      label: "Spotify Connect",
      status: describeProviderState(status.spotify.state),
      connectable: spotifyConnectable,
      handoff: spotifyConnectable ? projectCallbackHandoff("spotify", status.spotify.redirect_uri, browserOrigin) : null,
    },
    {
      key: "sonos",
      provider: "sonos",
      label: "Sonos",
      status: describeProviderState(status.sonos.state),
      connectable: sonosConnectable,
      handoff: sonosConnectable ? projectCallbackHandoff("sonos", status.sonos.redirect_uri, browserOrigin) : null,
    },
    {
      key: "stations",
      provider: null,
      label: "Stations",
      status: status.stations.configured === 0
        ? "None configured"
        : `${status.stations.configured} configured · ${status.stations.currently_active} active now`,
      connectable: false,
      handoff: null,
    },
    {
      key: "chatterbox",
      provider: null,
      label: "Chatterbox TTS",
      status: status.voice_clips.enabled ? describeChatterboxState(status.chatterbox) : CHATTERBOX_NOT_IN_USE_LABEL,
      connectable: false,
      handoff: null,
    },
    {
      key: "voice_clips",
      provider: null,
      label: "Voice clips",
      status: status.voice_clips.enabled ? "Enabled" : "Disabled",
      connectable: false,
      handoff: null,
    },
  ];
}

/**
 * `GET /auth/{provider}/url`'s failure -> the row's status text. A 409's `AuthUrlErrorResponse.reason`
 * is surfaced verbatim (never paraphrased — it names the exact missing config key, which is the whole
 * point of that endpoint returning a distinguishable 409) via `ApiRequestError.body.reason`. Any other
 * failure (network error, 5xx, an unexpected shape) falls back to `error.message` — `ApiRequestError`'s
 * own best-effort text (see api.js's `messageFor`) or the thrown error's own message — rather than
 * being swallowed silently.
 */
export function describeAuthUrlFailure(error) {
  if (error && error.status === 409 && error.body && typeof error.body.reason === "string") {
    return error.body.reason;
  }
  return error?.message ?? "Couldn't fetch an auth URL.";
}

/**
 * `RadioApp.boot()`'s one decision off a `GET /setup/status` attempt, kept out of the DOM-heavy
 * method entirely: `setupStatusError` set (the call itself failed — network error, 5xx, anything)
 * always wins over whatever `setupStatus`/`isSetupBlocked` would have said, because a bug or hiccup
 * in the wizard's own gate must never be able to lock the user out of a console that would otherwise
 * work fine (the spec's explicit "fail open" requirement). Only once the call itself succeeded does
 * `isSetupBlocked` get a say.
 *
 * @returns {"fail_open"|"blocked"|"ok"}
 */
export function resolveBootMode({ setupStatus, setupStatusError }) {
  if (setupStatusError) {
    return "fail_open";
  }
  if (isSetupBlocked(setupStatus)) {
    return "blocked";
  }
  return "ok";
}

/**
 * Whether RadioApp's background `GET /setup/status` poll should keep running. Only the blocking
 * wizard polls in the background at all (the warning strip gets a manual recheck control instead —
 * see the spec's Decisions table) — the instant a fresh read reports nothing blocking, the console has
 * already been booted (or is about to be) and there is nothing left to wait for, so the poll must stop
 * rather than run behind a healthy console forever. There is no separate "auth flow outstanding" state
 * to track alongside `blocked`: the one provider whose auth flow can ever keep the wizard up is
 * Spotify (the only OAuth provider `isSetupBlocked` checks), so `blocked` staying `true` already means
 * that flow, if any, hasn't completed. A Sonos Connect click made from inside the wizard doesn't
 * itself gate anything (Sonos is a warning, never a blocker — see `projectSetupWarnings`), so it
 * doesn't need the background poll to reflect it either.
 */
export function shouldContinuePolling(blocked) {
  return blocked === true;
}

/**
 * Whether a rendered wizard offers a way to dismiss it and go back to the console (`"dismissible"`),
 * or must stay up with no escape (`"blocking"`). `blocked` must be exactly `isSetupBlocked(status)` —
 * the boot-time gate stays non-dismissible for as long as a real blocker exists, because a dismissible
 * gate is not a gate at all. The *other* mode only exists because the wizard can also be opened
 * on demand from the warning strip's "Finish setup" button (to reach the Sonos/Chatterbox/voice-clips
 * Connect affordances once the console has already booted, where nothing is blocking) — that on-demand
 * open always forces `"dismissible"` explicitly at its own call site (see `RadioApp.openSetupWizard`),
 * never by feeding this function a stale/incorrect `blocked` value.
 */
export function resolveWizardMode(blocked) {
  return blocked ? "blocking" : "dismissible";
}

/* ══════════════════════════════════════════════════════════════════════════
   SSE STREAM STALENESS — the one predicate behind both halves of the
   backgrounded-tab fix: createEventsStream's own heartbeat watchdog, and
   RadioApp's visibilitychange/pageshow-triggered kick(). Kept here rather
   than inline in either caller so the 2x-heartbeat threshold is defined
   exactly once and is trivially unit-testable without a fake EventSource.
   ════════════════════════════════════════════════════════════════════════ */

/** Matches the server's own cadence — EventsSseStream.HeartbeatInterval. Every (re)connect's first frame is always a snapshot, so this interval bounds the gap between ANY two frames on a live connection, snapshot/radio/heartbeat alike. */
export const SSE_HEARTBEAT_INTERVAL_MS = 15000;

/**
 * A frame gap wider than one heartbeat interval could just be an unlucky scheduling jitter, not a
 * dead connection — 2x is the smallest multiple that stops being ambiguous. Below this, a quick
 * tab flip on a live connection must not churn the stream by reconnecting it.
 */
export const STREAM_STALE_THRESHOLD_MS = SSE_HEARTBEAT_INTERVAL_MS * 2;

/**
 * Whether an SSE connection has gone silent long enough to treat as dead rather than merely quiet.
 * `lastFrameAt`/`now` are both epoch milliseconds — the same clock createEventsStream's own `now`
 * seam and `Date.now()` share, so a caller never needs to convert between them. Exactly "older
 * than" the threshold (a gap equal to it is still within a single missed-heartbeat's worth of
 * slack, not yet a second).
 */
export function isStreamStale(lastFrameAt, now) {
  return now - lastFrameAt > STREAM_STALE_THRESHOLD_MS;
}

/* ══════════════════════════════════════════════════════════════════════════
   DECK SWIPE — the pulse phone deck's station-stepping gesture, decided here
   so aux-radio.js's DeckSwipe only measures the drag and acts on the answer.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * The station step a finished drag on the deck art asks for: `1` (next), `-1` (previous) or `0`
 * (no step). Only a horizontal drag counts — `|dx|` must reach `thresholdPx` and outweigh `|dy|`,
 * so a mostly-vertical drag stays a page scroll. Content follows the finger: a leftward drag
 * (`dx < 0`) brings in the next station, a rightward one the previous.
 */
export function resolveDeckSwipeStep({ dx, dy, thresholdPx }) {
  if (Math.abs(dx) < thresholdPx || Math.abs(dx) <= Math.abs(dy)) {
    return 0;
  }
  return dx < 0 ? 1 : -1;
}
