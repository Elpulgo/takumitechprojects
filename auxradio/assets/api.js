/* ============================================================================
   AUX RADIO — API client
   ----------------------------------------------------------------------------
   The single place the console talks to the server: thin fetch wrappers over
   the JSON endpoints, plus an EventSource-based client for GET /events with
   snapshot-first delivery and self-managed reconnect. An ES module — Node
   imports it directly for tests, the browser loads it via
   <script type="module"> (wired up by a later spec).

   All wire JSON is snake_case (the server's JsonDefaults use SnakeCaseLower
   globally): response bodies come back with snake_case keys as-is, and this
   module never renames them — a TargetOption's `target` read off GET /targets
   is postable straight back as POST /tune's `target` with no conversion.

   Every effectful primitive — fetch, EventSource construction, the reconnect
   timer, even Math.random for jitter — is an injectable seam defaulting to
   the real browser/Node global, mirroring the C#-side convention of injecting
   TimeProvider/IRandomSource rather than reaching for wall-clock/ambient
   statics. This is what lets the test suite drive reconnect timing
   deterministically without a single real setTimeout.
   ========================================================================== */

"use strict";

import { isStreamStale, SSE_HEARTBEAT_INTERVAL_MS } from "./console-state.js";

/* ══════════════════════════════════════════════════════════════════════════
   REST — fetch wrappers
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Thrown for any non-2xx response from the REST wrappers below. Carries the
 * HTTP status, the parsed JSON body (or the raw text if the body wasn't
 * JSON), and a best-effort human-readable message — pulled from the body's
 * `reason` field when present, since every error body this API returns
 * (AuthUrlErrorResponse, TuneErrorResponse) uses that field name. Losing
 * `reason` here would mean a 409 "AuxRadio:Spotify:ClientId is not
 * configured" flattens into an opaque "request failed", which is exactly the
 * detail the setup wizard needs to show the user.
 */
export class ApiRequestError extends Error {
  constructor(status, body, message) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.body = body;
  }
}

/** Reads a response body as JSON; falls back to the raw text for a non-JSON body rather than throwing. */
async function readBody(response) {
  const text = await response.text();
  if (text === "") {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Prefers the body's `reason` (AuthUrlErrorResponse/TuneErrorResponse) over a generic status line. */
function messageFor(method, path, status, body) {
  if (body && typeof body === "object" && typeof body.reason === "string") {
    return body.reason;
  }
  return `${method} ${path} failed with ${status}`;
}

/**
 * Builds the REST half of the API client. No caching of any kind, anywhere —
 * the household is ~5 stations, the reads are free, and a cache would only
 * add staleness to the one surface (GET /stations, GET /targets) that must
 * look live (Decision 7).
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetch] Defaults to `globalThis.fetch`.
 * @param {string} [options.baseUrl] Defaults to `""` (same origin, relative URLs).
 */
export function createApiClient({ fetch: fetchImpl = globalThis.fetch, baseUrl = "" } = {}) {
  async function request(method, path, jsonBody) {
    const init = { method };
    if (jsonBody !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(jsonBody);
    }

    const response = await fetchImpl(`${baseUrl}${path}`, init);
    const body = await readBody(response);
    if (!response.ok) {
      throw new ApiRequestError(response.status, body, messageFor(method, path, response.status, body));
    }
    return body;
  }

  return {
    /** GET /now -> NowResponse */
    getNow: () => request("GET", "/now"),

    /** GET /stations -> StationsResponse */
    getStations: () => request("GET", "/stations"),

    /** GET /targets -> TargetsResponse */
    getTargets: () => request("GET", "/targets"),

    /**
     * GET /stations/{station}/aired -> StationAiredResponse. One station's finished program items,
     * newest first (distinct from the account-wide Spotify poller feed the journal holds, which
     * is admin-gated and has no console caller). `limit` follows the journal's rules server-side:
     * defaults to 50, clamps to [1, 500].
     */
    getStationAired: (station, { limit } = {}) => {
      const params = new URLSearchParams();
      if (limit !== undefined) {
        params.set("limit", limit);
      }
      const query = params.toString();
      const path = `/stations/${encodeURIComponent(station)}/aired`;
      return request("GET", query === "" ? path : `${path}?${query}`);
    },

    /** GET /weather -> WeatherResponse (always 200 — "no reading" is a body field, not a status code) */
    getWeather: () => request("GET", "/weather"),

    /** GET /setup/status -> SetupStatusResponse */
    getSetupStatus: () => request("GET", "/setup/status"),

    /** GET /auth/{provider}/url -> AuthUrlResponse, or rejects with a 409 ApiRequestError (see AuthUrlErrorResponse.reason) */
    getAuthUrl: provider => request("GET", `/auth/${provider}/url`),

    /**
     * POST /tune -> TransmitterStateResponse, or rejects with a 4xx ApiRequestError
     * (see TuneErrorResponse.reason). `target` is posted verbatim — the caller hands back
     * exactly the TuneTargetContract a TargetOption from GET /targets carried, never a
     * reconstructed one.
     */
    tune: (station, target) => request("POST", "/tune", { station, target }),

    /** POST /tune/out -> TuneOutResponse (always 200 — the tune is cleared whatever the outcome) */
    tuneOut: () => request("POST", "/tune/out"),

    /** GET /health -> {status: "ok"} */
    getHealth: () => request("GET", "/health"),
  };
}

/* ══════════════════════════════════════════════════════════════════════════
   SSE — GET /events, snapshot-first, self-managed reconnect
   ════════════════════════════════════════════════════════════════════════ */

/** Connection-state values handed to `onConnectionStateChange`. */
export const ConnectionState = Object.freeze({
  CONNECTING: "connecting",
  OPEN: "open",
  RECONNECTING: "reconnecting",
});

// Exponential backoff with jitter, capped at a few tens of seconds — enough that a server
// restart doesn't get hammered by every open tab, short enough that reconnection still feels
// prompt on a LAN. Native EventSource retry has neither backoff nor a cap, which is exactly
// why this module manages reconnection itself instead of trusting it.
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;
const RECONNECT_JITTER_RATIO = 0.2; // +/- 20% of the exponential delay

/** `random` at exactly 0.5 (its default-free midpoint) yields zero jitter — the pure exponential value. */
function backoffDelayMs(attempt, random) {
  const exponential = Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** (attempt - 1), MAX_RECONNECT_DELAY_MS);
  const jitter = exponential * RECONNECT_JITTER_RATIO * (random() * 2 - 1);
  return Math.max(0, Math.round(exponential + jitter));
}

/**
 * Opens `GET /events` and keeps it open: snapshot-first (the first frame of every connection,
 * including every reconnect, is a fresh NowResponse — see EventsSseStream), then `radio` events
 * routed to `onEvent` verbatim (the base RadioEvent fields — `station`, `at`, `kind` — are always
 * present, so an event kind this client doesn't know about yet is still forwarded rather than
 * dropped; nothing here switches on `kind`, so there's nothing to throw on an unrecognized one)
 * and `heartbeat` frames used only to know the connection is alive, never as data.
 *
 * Connects immediately, the same way `new EventSource(url)` would. Returns `{ stop, kick,
 * getLastFrameAt }` — `stop()` closes the connection and cancels any pending reconnect (there is
 * no way to resume a stopped stream short of calling this factory again); `kick()` forces an
 * immediate reconnect (see its own doc comment); `getLastFrameAt()` is the liveness clock `kick()`
 * callers use to decide whether a reconnect is even warranted.
 *
 * Every snapshot/radio/heartbeat frame also stamps a last-frame-received clock (`getLastFrameAt()`
 * on the returned object), epoch milliseconds off the `now` seam. This is liveness bookkeeping
 * only — the clock is seeded at stream creation, so a frozen-before-first-frame connection is
 * still measurable as it ages — and is what lets a caller
 * (or this module's own watchdog) answer "has this connection gone quiet?" via
 * `isStreamStale(lastFrameAt, now)` in console-state.js without either side re-deriving the
 * threshold.
 *
 * A background heartbeat watchdog runs for the whole lifetime of the stream, checking that same
 * staleness predicate on the server's own heartbeat cadence and calling `kick()` the instant it
 * trips — this is what catches an open-but-silently-dead EventSource that never fires "error" at
 * all, the one case neither the reconnect-on-error path above nor a caller's own visibility-driven
 * `kick()` can see on its own.
 *
 * @param {object} [options]
 * @param {string} [options.baseUrl] Defaults to `""` (same origin).
 * @param {(url: string) => EventSource} [options.eventSourceFactory]
 *   Defaults to `(url) => new EventSource(url)`. Deliberately not evaluated until first called —
 *   Node has no EventSource, and touching the identifier at module load (rather than inside the
 *   arrow body, resolved lazily) would break every test that overrides this seam.
 * @param {typeof setTimeout} [options.setTimeout] Reconnect-backoff scheduler seam.
 * @param {typeof clearTimeout} [options.clearTimeout] Pairs with `options.setTimeout`.
 * @param {() => number} [options.random]
 *   Defaults to `Math.random`; the jitter source. Injectable for the same reason `IRandomSource`
 *   is injected on the C# side — deterministic tests need a fixed jitter value.
 * @param {() => number} [options.now]
 *   Defaults to `Date.now`; the clock behind the last-frame-received timestamp. Injectable so a
 *   test can drive staleness deterministically instead of racing the wall clock.
 * @param {(snapshot: object) => void} [options.onSnapshot] Called with a NowResponse on every snapshot frame.
 * @param {(event: object) => void} [options.onEvent] Called with a RadioEvent on every radio frame.
 * @param {() => void} [options.onHeartbeat] Called on every heartbeat frame (liveness only — no payload).
 * @param {(state: string) => void} [options.onConnectionStateChange] Called with a ConnectionState value.
 */
export function createEventsStream({
  baseUrl = "",
  eventSourceFactory = url => new EventSource(url),
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
  random = Math.random,
  now = () => Date.now(),
  onSnapshot = () => {},
  onEvent = () => {},
  onHeartbeat = () => {},
  onConnectionStateChange = () => {},
} = {}) {
  let source = null;
  let attempt = 0;
  let retryTimer = null;
  let stopped = false;
  let lastFrameAt = now(); // seeded at creation, not left undefined — an as-yet-frame-less connection still ages measurably

  function markFrame() {
    lastFrameAt = now();
  }

  function teardown() {
    if (source) {
      source.close();
      source = null;
    }
  }

  function scheduleReconnect() {
    attempt += 1;
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      connect();
    }, backoffDelayMs(attempt, random));
  }

  function connect() {
    if (stopped) {
      return;
    }

    onConnectionStateChange(attempt === 0 ? ConnectionState.CONNECTING : ConnectionState.RECONNECTING);
    source = eventSourceFactory(`${baseUrl}/events`);

    source.addEventListener("open", () => {
      attempt = 0; // a live connection resets backoff — the next blip starts cold, not compounded
      onConnectionStateChange(ConnectionState.OPEN);
    });

    source.addEventListener("error", () => {
      // EventSource fires "error" for both a transient blip (readyState CONNECTING — the browser
      // is mid-retry) and a terminal failure (readyState CLOSED). We manage reconnection
      // ourselves rather than trusting EventSource's own unbacked-off retry, so both cases get
      // identical treatment here: stop whatever the browser was about to do (close()) and
      // schedule our own backed-off attempt. There is deliberately no readyState branch.
      teardown();
      scheduleReconnect();
    });

    source.addEventListener("snapshot", event => {
      markFrame();
      onSnapshot(JSON.parse(event.data));
    });
    source.addEventListener("radio", event => {
      markFrame();
      onEvent(JSON.parse(event.data));
    });
    source.addEventListener("heartbeat", () => {
      markFrame();
      onHeartbeat();
    });
  }

  /**
   * Forces an immediate reconnect, bypassing whatever backoff state a prior error left behind —
   * the console's own escape hatch for "this connection is probably dead, don't wait for it to
   * prove it": a stale heartbeat clock (the watchdog below) or a backgrounded tab regaining focus
   * (RadioApp's visibilitychange/pageshow handling) both call this rather than waiting out a
   * pending backoff timer that could still be tens of seconds away.
   *
   * Cancels any pending reconnect timer first — without this, a `kick()` racing a just-scheduled
   * `scheduleReconnect()` would leave that stale timer free to fire later and open a *second*
   * EventSource alongside the one `kick()` just opened. Resetting `attempt` to 0 is what keeps a
   * kick from compounding backoff: the fresh connection this opens is a cold start, not the next
   * step in whatever exponential sequence a prior run of errors had reached, and `connect()`
   * itself reads `attempt` to decide CONNECTING vs RECONNECTING, so the state callback reports
   * this as a fresh connect too. A no-op once `stop()` has run — nothing left to kick back to
   * life, and calling `connect()` post-stop would defeat `stop()`'s own guard.
   */
  function kick() {
    if (stopped) {
      return;
    }
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
    teardown();
    attempt = 0;
    connect();
  }

  let watchdogTimer = null;

  /**
   * Runs for the entire lifetime of the stream (armed once below, re-armed after every check),
   * independently of connect()/reconnect/kick() — it exists precisely for the case none of those
   * paths cover: an EventSource that's still open, has fired neither "open" nor "error" again, and
   * simply stopped delivering frames (the socket died without either side noticing). Desktop tabs
   * can hold exactly this kind of open-but-dead connection with no visibility change to prompt a
   * check, which is why this can't be left to RadioApp's visibilitychange/pageshow handling alone.
   * Checks on the same cadence as the server's own heartbeat — tight enough that a dead connection
   * is caught within about one extra heartbeat of going stale, loose enough not to busy-loop the
   * clock.
   *
   * A pending `retryTimer` means a prior error already put the stream into its own backed-off
   * recovery — that is not the silently-dead case this watchdog exists for, so it must not kick
   * while one is pending. `lastFrameAt` never advances during an outage, so without this guard
   * every tick would find the stream stale and kick, cancelling the pending backoff and resetting
   * `attempt` to 0 — restarting the exponential sequence from scratch every heartbeat interval and
   * never letting it back off further than that.
   */
  function watchdogTick() {
    watchdogTimer = null;
    if (retryTimer === null && isStreamStale(lastFrameAt, now())) {
      kick();
    }
    armWatchdog();
  }

  function armWatchdog() {
    watchdogTimer = setTimeoutImpl(watchdogTick, SSE_HEARTBEAT_INTERVAL_MS);
  }

  function disarmWatchdog() {
    if (watchdogTimer !== null) {
      clearTimeoutImpl(watchdogTimer);
      watchdogTimer = null;
    }
  }

  connect();
  armWatchdog();

  return {
    stop() {
      stopped = true;
      disarmWatchdog();
      if (retryTimer !== null) {
        clearTimeoutImpl(retryTimer);
        retryTimer = null;
      }
      teardown();
    },

    kick,

    /** Epoch milliseconds (off the `now` seam) of the last snapshot/radio/heartbeat frame received. */
    getLastFrameAt() {
      return lastFrameAt;
    },
  };
}
