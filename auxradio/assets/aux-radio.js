/* ============================================================================
   AUX RADIO — console behaviour
   ----------------------------------------------------------------------------
   Loaded as an ES module: this wwwroot copy is always served by the AuxRadio
   server over HTTP (that's the whole point of task 5's static-file wiring),
   so the file:// origin policy that blocks ES modules never applies here.
   `import`s below pull in api.js (the REST/SSE client) and console-state.js
   (every DOM-free projection: server contracts -> the view-model shapes this
   file renders). The repo-root index2.html deliberately stays a classic
   deferred script instead — it's the frozen design reference, meant to still
   open straight off disk, exactly the divergence Decision 9 anticipated.

   Everything still lives inside one IIFE; the internal structure is
   module-per-concern:

     data          THEMES
     utilities     Artwork, dom helpers
     controllers   ThemeController, ThemeMenu, TunerDial, TunerKnob,
                   PlaybackClock, Spectrum, WallClock, WeatherChip,
                   HistoryDrawer, TargetPicker, HostMic, StationList
     views         StationView — paints one station across every panel
     RadioApp      fetches live state, opens the events stream, wires the
                   above together

   Rendering clones the <template> elements in index2.html and assigns through
   textContent. No innerHTML, no HTML string concatenation, and no style=""
   attributes: dynamic geometry is handed to CSS as custom properties.
   ========================================================================== */

import { createApiClient, createEventsStream } from "./api.js";
import {
  Dial,
  Duration,
  projectStations,
  projectProgramItem,
  projectQueue,
  projectAiredHistory,
  computePlaybackPosition,
  routeItemStarted,
  routeTunedChanged,
  projectStationRowContent,
  computeStationRowProgressPercent,
  projectTargetPicker,
  targetOptionKey,
  planTuneAction,
  reconcileStationDjLogs,
  mergeDjLog,
  appendItemStartedDjLog,
  reduceMicClipDurationMs,
  reduceOnMic,
  reduceOnMicForTunedState,
  shouldShowMicCaption,
  isSetupBlocked,
  projectSetupBlockReasons,
  projectSetupWarnings,
  projectSetupRows,
  describeAuthUrlFailure,
  resolveBootMode,
  shouldContinuePolling,
  resolveWizardMode,
  projectWeather,
  WEATHER_REFRESH_INTERVAL_MS,
  resolveDeckSwipeStep,
  isStreamStale,
} from "./console-state.js";

(function () {
  "use strict";

  /* ══════════════════════════════════════════════════════════════════════════
     DATA
     ════════════════════════════════════════════════════════════════════════ */

  /**
   * Theme registry. `id` must match a :root[data-theme="…"] block in
   * aux-radio.themes.css and a .theme-swatch[data-theme-id="…"] rule.
   */
  const THEMES = [
    { id: "console-dark",  name: "Console Dark",  note: "VFD",    scheme: "dark"  },
    { id: "console-light", name: "Console Light", note: "Paper",  scheme: "light" },
    { id: "foobar",        name: "foobar2000",    note: "Grey",   scheme: "light" },
    { id: "soundcloud",    name: "SoundCloud",    note: "Orange", scheme: "light" },
    { id: "winamp",        name: "Winamp",        note: "LCD",    scheme: "dark"  },
    { id: "orbit-light",   name: "Orbit Light",   note: "Plex",   scheme: "light" },
    { id: "orbit-dark",    name: "Orbit Dark",    note: "Plex",   scheme: "dark"  },
    // orbit-<palette> variants: an existing palette's tokens (aliased onto the id in
    // aux-radio.themes.css) under the orbit layout, which keys off the `orbit-` id prefix.
    { id: "orbit-console-dark",  name: "Orbit · Console Dark",  note: "VFD",    scheme: "dark"  },
    { id: "orbit-console-light", name: "Orbit · Console Light", note: "Paper",  scheme: "light" },
    { id: "orbit-soundcloud",    name: "Orbit · SoundCloud",    note: "Orange", scheme: "light" },
    { id: "orbit-winamp",        name: "Orbit · Winamp",        note: "LCD",    scheme: "dark"  },
    // The accent follows the browsed station's hue — see the token block's comment.
    { id: "pulse-deck",          name: "Pulse Deck",            note: "Art",    scheme: "dark"  },
  ];

  const DEFAULT_THEME_DARK = "console-dark";
  const DEFAULT_THEME_LIGHT = "console-light";
  const THEME_STORAGE_KEY = "aux-theme-v2";

  /** Shown wherever the tune target is summarised — the status bar cell and the rooms drawer's
      collapsed head — so the two can never drift into different words for the same state. */
  const NO_TARGET_LABEL = "No target selected";

  /**
   * The live station list, in dial order — populated once by RadioApp.loadStations() from
   * GET /stations. Module-level (rather than only `RadioApp.prototype.stations`) because
   * TunerKnob.select() reads it directly, a pre-existing pattern kept as-is rather than
   * refactored while replacing the data layer underneath it.
   */
  let STATIONS = [];

  /* ══════════════════════════════════════════════════════════════════════════
     UTILITIES
     ════════════════════════════════════════════════════════════════════════ */

  const byId = id => document.getElementById(id);

  /** Clones the single root element out of a <template>. */
  function cloneTemplate(templateId) {
    const tpl = byId(templateId);
    return tpl.content.firstElementChild.cloneNode(true);
  }

  /** Replaces a container's children with a fresh list of nodes, in one write. */
  function replaceChildren(container, nodes) {
    container.replaceChildren(...nodes);
  }

  /** Offline-safe cover art: an inline SVG data URI, hue-keyed per station. */
  const Artwork = {
    cover(hue, label) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400">
        <defs><radialGradient id="g" cx="34%" cy="30%">
          <stop offset="0%" stop-color="hsl(${hue},68%,54%)"/>
          <stop offset="100%" stop-color="hsl(${hue},58%,11%)"/>
        </radialGradient></defs>
        <rect width="400" height="400" fill="url(#g)"/>
        <circle cx="200" cy="200" r="98" fill="none" stroke="rgba(0,0,0,.32)" stroke-width="40"/>
        <circle cx="200" cy="200" r="20" fill="rgba(8,8,10,.85)"/>
        <text x="26" y="374" font-family="monospace" font-size="22"
              fill="rgba(255,255,255,.72)" letter-spacing="3">${label}</text>
      </svg>`;
      return "data:image/svg+xml;utf8," + encodeURIComponent(svg);
    },
  };

  /* ══════════════════════════════════════════════════════════════════════════
     THEMING
     ════════════════════════════════════════════════════════════════════════ */

  /**
   * Owns the active theme: resolves it on boot, writes data-theme on <html>,
   * persists the choice and notifies subscribers (the canvas needs to re-read
   * its colours, since it cannot inherit custom properties).
   */
  class ThemeController {
    constructor(themes) {
      this.themes = themes;
      this.listeners = [];
      this.current = this.resolveInitial();
    }

    resolveInitial() {
      const stored = this.read();
      if (stored && this.themes.some(t => t.id === stored)) {
        return stored;
      }
      return window.matchMedia("(prefers-color-scheme: light)").matches
        ? DEFAULT_THEME_LIGHT
        : DEFAULT_THEME_DARK;
    }

    read() {
      try {
        return window.localStorage.getItem(THEME_STORAGE_KEY);
      } catch (err) {
        return null; // private mode / disabled storage — fall back to defaults
      }
    }

    persist(id) {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, id);
      } catch (err) {
        /* non-fatal: the theme simply won't survive a reload */
      }
    }

    get theme() {
      return this.themes.find(t => t.id === this.current);
    }

    onChange(listener) {
      this.listeners.push(listener);
    }

    apply(id, { persist = true } = {}) {
      if (!this.themes.some(t => t.id === id)) {
        return;
      }
      this.current = id;
      document.documentElement.setAttribute("data-theme", id);
      this.syncThemeColor();
      if (persist) {
        this.persist(id);
      }
      this.listeners.forEach(listener => listener(id));
    }

    /**
     * Mirrors the active theme's --bg onto <meta name="theme-color"> — the browser UI tint, and
     * in an installed PWA the status/title bar itself. It shipped hardcoded to one dark-console
     * accent, which is wrong for eleven of the twelve themes and glaring on the light ones.
     *
     * Read from the *resolved* custom property rather than a colour in THEMES: aux-radio.themes.css
     * already owns every palette, and restating one of its values in the registry would be a second
     * source of truth that silently drifts. Runs inside apply(), so it covers the initial
     * apply(current, {persist:false}) at construction as well as every later switch.
     */
    syncThemeColor() {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) {
        return;
      }
      const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
      if (bg) {
        meta.setAttribute("content", bg);
      }
    }

    /** Steps to the next theme in registry order — bound to the T key. */
    cycle() {
      const index = this.themes.findIndex(t => t.id === this.current);
      this.apply(this.themes[(index + 1) % this.themes.length].id);
    }
  }

  /** The theme dropdown: swatch + name, roving focus, Escape to dismiss. */
  class ThemeMenu {
    constructor(controller) {
      this.controller = controller;
      this.root = byId("themePicker");
      this.button = byId("themeBtn");
      this.buttonSwatch = byId("themeBtnSwatch");
      this.buttonLabel = byId("themeBtnLabel");
      this.menu = byId("themeMenu");
      this.options = new Map();

      this.buildOptions();
      this.bind();
      this.sync(controller.current);
      controller.onChange(id => this.sync(id));
    }

    buildOptions() {
      const nodes = this.controller.themes.map(theme => {
        const item = cloneTemplate("tpl-theme-option");
        const button = item.querySelector(".theme-option");
        const swatch = item.querySelector(".theme-swatch");

        swatch.dataset.themeId = theme.id;
        item.querySelector(".theme-name").textContent = theme.name;
        item.querySelector(".theme-note").textContent = theme.note;
        button.dataset.themeId = theme.id;
        button.addEventListener("click", () => {
          this.controller.apply(theme.id);
          this.close({ refocus: true });
        });

        this.options.set(theme.id, button);
        return item;
      });

      replaceChildren(this.menu, nodes);
    }

    bind() {
      this.button.addEventListener("click", () => this.toggle());

      this.menu.addEventListener("keydown", event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
          return;
        }
        event.preventDefault();
        this.moveFocus(event.key === "ArrowDown" ? 1 : -1);
      });

      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && this.isOpen) {
          this.close({ refocus: true });
        }
      });

      document.addEventListener("pointerdown", event => {
        if (this.isOpen && !this.root.contains(event.target)) {
          this.close();
        }
      });
    }

    get isOpen() {
      return !this.menu.hidden;
    }

    toggle() {
      if (this.isOpen) {
        this.close({ refocus: true });
      } else {
        this.open();
      }
    }

    open() {
      this.menu.hidden = false;
      this.button.setAttribute("aria-expanded", "true");
      const active = this.options.get(this.controller.current);
      if (active) {
        active.focus();
      }
    }

    close({ refocus = false } = {}) {
      this.menu.hidden = true;
      this.button.setAttribute("aria-expanded", "false");
      if (refocus) {
        this.button.focus();
      }
    }

    moveFocus(step) {
      const buttons = [...this.options.values()];
      const from = buttons.indexOf(document.activeElement);
      const next = (from + step + buttons.length) % buttons.length;
      buttons[next].focus();
    }

    sync(id) {
      const theme = this.controller.themes.find(t => t.id === id);
      this.buttonSwatch.dataset.themeId = id;
      this.buttonLabel.textContent = theme.name;
      this.options.forEach((button, optionId) => {
        button.setAttribute("aria-checked", String(optionId === id));
      });
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
     TUNING
     ════════════════════════════════════════════════════════════════════════ */

  /** The horizontal dial: station ticks, the needle, and click-to-tune. */
  class TunerDial {
    constructor(stations, onSelect) {
      this.stations = stations;
      this.scale = byId("scale");
      this.ticks = byId("ticks");
      this.needle = byId("needle");
      this.tickElements = [];

      this.build();
      this.scale.addEventListener("click", event => onSelect(this.nearestTo(event)));
    }

    build() {
      this.tickElements = this.stations.map(station => {
        const tick = cloneTemplate("tpl-station-tick");
        tick.style.setProperty("--pos", `${Dial.percentOf(station.freq)}%`);
        tick.querySelector(".lbl").textContent = station.name;
        tick.querySelector(".hz").textContent = station.freq;
        return tick;
      });
      replaceChildren(this.ticks, this.tickElements);
    }

    nearestTo(event) {
      const bounds = this.scale.getBoundingClientRect();
      const x = ((event.clientX - bounds.left) / bounds.width) * 100;

      return this.stations.reduce((best, station, index) => {
        const distance = Math.abs(Dial.percentOf(station.freq) - x);
        return distance < best.distance ? { index, distance } : best;
      }, { index: 0, distance: Infinity }).index;
    }

    select(index) {
      this.tickElements.forEach((tick, i) => tick.classList.toggle("active", i === index));
      const station = this.stations[index];
      if (station) {
        this.needle.style.setProperty("--pos", `${Dial.percentOf(station.freq)}%`);
      }
    }
  }

  /** The rotary knob: drag, scroll and arrow keys, all mapping onto a station. */
  class TunerKnob {
    static MIN_ANGLE = -135;
    static MAX_ANGLE = 135;

    constructor(stationCount, onChange) {
      this.count = stationCount;
      this.onChange = onChange;
      this.knob = byId("knob");
      this.pointer = byId("knobPointer");
      this.dragging = false;

      this.knob.setAttribute("aria-valuemax", String(Math.max(stationCount - 1, 0)));
      this.bind();
    }

    // A single-station (or empty) dial has nothing to rotate between — station counts used to be a
    // fixed 5 under the mock data, so this guard only matters now that a household can configure any
    // number of stations.
    angleFor(index) {
      if (this.count <= 1) {
        return TunerKnob.MIN_ANGLE;
      }
      const span = TunerKnob.MAX_ANGLE - TunerKnob.MIN_ANGLE;
      return TunerKnob.MIN_ANGLE + (index / (this.count - 1)) * span;
    }

    indexFor(angle) {
      if (this.count <= 1) {
        return 0;
      }
      const span = TunerKnob.MAX_ANGLE - TunerKnob.MIN_ANGLE;
      const raw = Math.round(((angle - TunerKnob.MIN_ANGLE) / span) * (this.count - 1));
      return Math.max(0, Math.min(this.count - 1, raw));
    }

    angleFromPointer(event) {
      const bounds = this.knob.getBoundingClientRect();
      const cx = bounds.left + bounds.width / 2;
      const cy = bounds.top + bounds.height / 2;
      const raw = (Math.atan2(event.clientX - cx, -(event.clientY - cy)) * 180) / Math.PI;
      return Math.max(TunerKnob.MIN_ANGLE, Math.min(TunerKnob.MAX_ANGLE, raw));
    }

    setAngle(angle) {
      this.pointer.style.setProperty("--angle", `${angle}deg`);
    }

    bind() {
      const drag = event => {
        if (!this.dragging) {
          return;
        }
        const angle = this.angleFromPointer(event);
        this.setAngle(angle); // keep the pointer under the finger while dragging
        this.onChange(this.indexFor(angle));
      };

      this.knob.addEventListener("pointerdown", event => {
        this.dragging = true;
        this.knob.setPointerCapture(event.pointerId);
        drag(event);
      });
      this.knob.addEventListener("pointermove", drag);

      const release = event => {
        if (!this.dragging) {
          return;
        }
        this.dragging = false;
        if (this.knob.hasPointerCapture(event.pointerId)) {
          this.knob.releasePointerCapture(event.pointerId);
        }
        this.settle(); // snap back onto the detent for the selected station
      };
      this.knob.addEventListener("pointerup", release);
      this.knob.addEventListener("pointercancel", release);

      this.knob.addEventListener("wheel", event => {
        event.preventDefault();
        this.onChange(this.selected + (event.deltaY > 0 ? 1 : -1), { wrap: true });
      }, { passive: false });

      this.knob.addEventListener("keydown", event => {
        const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
        if (step === undefined) {
          return;
        }
        event.preventDefault();
        this.onChange(this.selected + step, { wrap: true });
      });
    }

    settle() {
      this.setAngle(this.angleFor(this.selected));
    }

    select(index) {
      this.selected = index;
      this.knob.setAttribute("aria-valuenow", String(index));
      const station = STATIONS[index];
      if (station) {
        this.knob.setAttribute("aria-valuetext", station.name);
      }
      if (!this.dragging) {
        this.settle();
      }
    }
  }

  /**
   * The fifth panel (Decision 20): one row per station, painting whatever it is playing right now —
   * DJ breaks included — so the whole household is visible without retuning. Clicking a row browses it
   * through the exact same local-only `onSelect` path TunerDial/TunerKnob already use, so the row, the
   * tick, the needle and the knob all stay in sync in both directions.
   */
  class StationList {
    constructor(onSelect) {
      this.onSelect = onSelect;
      this.container = byId("stationRows");
      this.emptyEl = byId("stationsEmpty");
      this.stations = [];
      this.browsedName = null;
      this.rows = [];
    }

    /** Rebuilds every row from a fresh station list — cheap at household scale (Decision 7). */
    render(stations, { browsedName = this.browsedName } = {}) {
      this.stations = stations;
      this.browsedName = browsedName;

      if (stations.length === 0) {
        replaceChildren(this.container, []);
        this.rows = [];
        this.emptyEl.textContent = RadioApp.EMPTY_STATION_MESSAGE;
        this.emptyEl.hidden = false;
        return;
      }

      this.emptyEl.hidden = true;
      this.rows = stations.map((station, index) => this.buildRow(station, index));
      replaceChildren(this.container, this.rows.map(row => row.el));
      this.paintStates();
      this.paintProgress();
    }

    buildRow(station, index) {
      const el = cloneTemplate("tpl-station-row");
      el.addEventListener("click", () => this.onSelect(index));

      const content = projectStationRowContent(station.current);
      el.querySelector(".row-freq").textContent = station.freq;
      el.querySelector(".row-name").textContent = station.name;
      el.querySelector(".ic").hidden = !content.isVoice;
      el.querySelector(".t1").textContent = content.t1;
      el.querySelector(".t2").textContent = content.t2;

      return { el, station, fill: el.querySelector(".row-bar-fill") };
    }

    /** Sets which row is browsed without touching content — called whenever the dial/knob/rows change the browsed station. */
    setBrowsed(name) {
      this.browsedName = name;
      this.paintStates();
    }

    paintStates() {
      this.rows.forEach(row => {
        row.el.classList.toggle("browsed", row.station.name === this.browsedName);
        row.el.classList.toggle("onair", row.station.tuned === true);
      });
    }

    /** Called on every PlaybackClock tick (1 Hz) — recomputed fresh from scheduledAt/durationMs each time, nothing accumulated locally. */
    paintProgress() {
      const nowMs = Date.now();
      this.rows.forEach(row => {
        const pct = computeStationRowProgressPercent(row.station.current, nowMs);
        row.fill.style.setProperty("--progress", `${pct}%`);
      });
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
     PANELS
     ════════════════════════════════════════════════════════════════════════ */

  /**
   * Advances the now-playing position once a second and paints the bar. `durationMs` may be `null`
   * (an unknown duration — see NowProgramItem's doc comment); both tick() and paint() treat that as
   * "nothing to animate toward" rather than dividing by it.
   */
  class PlaybackClock {
    constructor() {
      this.track = byId("barTrack");
      this.position = byId("tPos");
      this.duration = byId("tDur");
      this.durationMs = null;
      this.positionMs = 0;
      this.tickListeners = []; // e.g. StationList's per-row progress bars — see onTick()
      window.setInterval(() => this.tick(), 1000);
    }

    /**
     * Lets another controller piggyback on this single 1 Hz interval instead of growing its own
     * timer — the dial cards' per-row progress bars (StationList.paintProgress) reuse it exactly the
     * way the spec's first Unknown anticipated.
     */
    onTick(listener) {
      this.tickListeners.push(listener);
    }

    /**
     * `positionMs`/`durationMs` are real numbers (or `durationMs === null`) computed from
     * `scheduled_at`/`duration_ms` — see console-state.js's computePlaybackPosition. There is no
     * fake start fraction to fabricate any more: the position is derived once from the authoritative
     * read (page load, reconnect snapshot, item transition) and this 1 Hz tick just carries it
     * forward locally in between, so nothing here can drift out of sync with the server.
     */
    load(positionMs, durationMs) {
      this.durationMs = durationMs;
      this.positionMs = positionMs;
      this.paint();
    }

    tick() {
      if (this.durationMs !== null && this.durationMs !== undefined) {
        this.positionMs = Math.min(this.positionMs + 1000, this.durationMs);
        this.paint();
      }
      // Tick listeners fire every second regardless of whether *this* (the main panel's) duration is
      // known — each dial card recomputes its own progress fresh from its own station's data.
      this.tickListeners.forEach(listener => listener());
    }

    paint() {
      const pct = this.durationMs ? (this.positionMs / this.durationMs) * 100 : 0;
      this.track.style.setProperty("--progress", `${pct}%`);
      this.position.textContent = Duration.format(this.positionMs);
      this.duration.textContent = Duration.format(this.durationMs);
    }
  }

  /** Paints one station across the header, now-playing, DJ and queue panels; history is global, painted separately via renderHistory(). */
  class StationView {
    static HISTORY_SIZE = 25;

    constructor(playback) {
      this.playback = playback;
      this.artKey = null; // renderArt()'s dedup guard — unset until the first render paints something
      this.el = {
        freq: byId("freq"),
        stationName: byId("stationName"),
        stationTag: byId("stationTag"),
        topDj: byId("topDj"),
        art: byId("art"),
        track: byId("track"),
        artist: byId("artist"),
        album: byId("album"),
        djAva: byId("djAva"),
        djHandle: byId("djHandle"),
        djChan: byId("djChan"),
        djVibe: byId("djVibe"),
        djLog: byId("djLog"),
        queueOn: byId("queueOn"),
        upNext: byId("upNext"),
        histInner: byId("histInner"),
      };
    }

    render(station) {
      // Read by hue-keyed theme tokens (pulse-deck); inert under every other theme.
      document.documentElement.style.setProperty("--station-hue", String(station.hue));
      this.renderHeader(station);
      this.renderNowPlaying(station);
      this.renderDj(station);
      this.renderQueue(station);
    }

    renderHeader(station) {
      // rebuilt rather than templated: it is one number plus a static unit
      this.el.freq.replaceChildren(station.freq);
      const unit = document.createElement("span");
      unit.className = "unit";
      unit.textContent = "FM";
      this.el.freq.appendChild(unit);

      this.el.stationName.textContent = station.name;
      this.el.stationTag.textContent = station.tag;
      this.el.topDj.textContent = `with ${station.dj.handle}`;
    }

    /**
     * `station.current.t1`/`.t2` are the track/artist split from `track_name`/`artist_name` (see
     * console-state.js's projectProgramItem). `station.current` is `null` when nothing is airing on
     * this station yet, which the template's own "—" defaults already cover.
     */
    renderNowPlaying(station) {
      const current = station.current;
      const label = current ? current.t1 : station.name;
      this.renderArt(current, station.hue, label.toUpperCase());
      this.el.track.textContent = current ? current.t1 : "—";
      this.el.artist.textContent = current ? current.t2 : "—";
      this.el.album.textContent = current ? current.albumName : "";

      const positionMs = current
        ? computePlaybackPosition(current.scheduledAt, current.durationMs, Date.now())
        : 0;
      this.playback.load(positionMs, current ? current.durationMs : null);
    }

    /**
     * Real cover art for a track item that named an id, `Artwork.cover` for everything else — every
     * `tts_break`, every idle station, and any track whose id the server never captured. `render()`
     * runs on every poll, so a same-item re-render must not reassign `art.src`: the browser would
     * re-request (and repaint) an image already on screen. `artKey` is the dedup guard — the track
     * id when there is one, otherwise the placeholder's own inputs, so two consecutive breaks or an
     * idle station polled twice in a row are no-ops exactly like an unchanged track is.
     *
     * When the key *does* change, the placeholder goes on first so `art.src` is never left pointing
     * at the previous item's `/art/{oldId}` once the new item turns out to have no id of its own.
     * For a track item that assignment is superseded in the same task, so the browser paints no
     * intermediate frame — the previous image stays up until the new one arrives, the ordinary way
     * an `<img>` behaves — and the placeholder is instead the baseline `onerror` returns to. That
     * handler clears itself in the same breath, so a fallback that somehow also failed to load
     * could never re-fire into a loop.
     */
    renderArt(current, hue, label) {
      const trackId = current && current.kind === "track" ? current.trackId : null;
      const artKey = trackId ? `track:${trackId}` : `fallback:${hue}:${label}`;
      if (artKey === this.artKey) {
        return;
      }
      this.artKey = artKey;

      const fallback = Artwork.cover(hue, label);
      this.el.art.onerror = null;
      this.el.art.src = fallback;
      this.el.art.alt = `${label} — album art`;

      if (!trackId) {
        return; // no id, nothing to ask the server for — the placeholder above is the whole render
      }

      this.el.art.onerror = () => {
        this.el.art.onerror = null;
        this.el.art.src = fallback;
      };
      this.el.art.src = `/art/${trackId}`;
    }

    renderDj(station) {
      this.renderDjAvatar(station.dj);
      this.el.djHandle.textContent = station.dj.handle;
      this.el.djChan.textContent = `${station.name} · ${station.freq}`;
      this.el.djVibe.textContent = station.dj.vibe; // the station's persona prose off GET /stations; "" when unset

      const segments = station.talk.map((segment, i) => {
        const node = cloneTemplate("tpl-dj-segment");
        node.classList.toggle("now-seg", i === 0);
        node.querySelector(".tag").textContent = segment.tag;
        node.querySelector(".txt").textContent = segment.txt;
        return node;
      });
      replaceChildren(this.el.djLog, segments); // station.talk is RadioApp's djLogsByName map, reconciled per station — see reconcileStationDjLogs
    }

    /**
     * The bubble holds either avatar art or the host's initials, never both. The initials are the
     * fallback in two senses: no configured avatar, and a configured one whose file doesn't load —
     * an avatar that 404s must degrade to the same bubble every un-avatared station shows, not to a
     * broken-image box. That second case is why `onerror` is wired before `src`: setting `src`
     * first can fire the error synchronously off a cached failure, before a later-assigned handler
     * exists to catch it.
     */
    renderDjAvatar(dj) {
      if (!dj.avatarUrl) {
        this.el.djAva.replaceChildren(dj.ava);
        return;
      }

      const img = document.createElement("img");
      img.alt = ""; // decorative: the handle it sits next to already names the DJ
      img.onerror = () => this.el.djAva.replaceChildren(dj.ava);
      img.src = dj.avatarUrl;
      this.el.djAva.replaceChildren(img);
    }

    renderQueue(station) {
      this.el.queueOn.textContent = `on ${station.name}`;

      const queue = station.upNext.map((item, i) => {
        const node = this.buildItem("tpl-queue-item", item);
        node.querySelector(".ord").textContent = String(i + 1);
        return node;
      });
      replaceChildren(this.el.upNext, queue);
    }

    /**
     * Per-station: the drawer shows what the *browsed* station already aired
     * (GET /stations/{station}/aired), so RadioApp.loadHistory() re-renders it on every browse
     * change and on each item_started for the browsed station — not once at boot.
     */
    renderHistory(rows) {
      const history = rows.map(item => {
        const node = this.buildItem("tpl-history-item", item);
        node.querySelector(".when").textContent = item.when;
        return node;
      });
      replaceChildren(this.el.histInner, history);
    }

    buildItem(templateId, item) {
      const node = cloneTemplate(templateId);
      const isVoice = item.kind === "voice";
      node.classList.toggle("voice", isVoice);
      node.querySelector(".ic").hidden = !isVoice;
      node.querySelector(".t1 .label").textContent = item.t1;
      node.querySelector(".t2").textContent = item.t2;
      node.querySelector(".dur").textContent = item.dur;
      return node;
    }
  }

  /**
   * The "on mic" cut-in: flips the status pill and the now-playing kicker. Only ever called from
   * RadioApp.syncMicCaption() — never directly from an event handler — because whether to show it
   * depends on more than the raw on-mic state; see that method's and shouldShowMicCaption's doc
   * comments for the browsed-vs-tuned trap this exists to avoid.
   */
  class HostMic {
    constructor() {
      this.status = byId("djStatus");
      this.label = byId("nowLabel");
      this.timer = null;
    }

    /**
     * `clipDurationMs` is how long the break is audible for, straight off the `tts_break` event —
     * `null` for a silent captions-only break and for a clip whose length was never read, in which
     * case the caption simply says nothing about length rather than guessing at one. It is
     * deliberately not the item's planned duration: a break costs the program almost no airtime, so
     * that number describes the schedule, not the talking.
     */
    cutIn(clipDurationMs = null) {
      this.status.textContent = "on mic";
      this.status.classList.add("live");
      this.label.textContent = clipDurationMs === null
        ? "Host on mic"
        : `Host on mic · ${Duration.format(clipDurationMs)}`;
    }

    release() {
      this.status.textContent = "between tracks";
      this.status.classList.remove("live");
      this.label.textContent = "Now on air";
    }
  }

  /**
   * The status bar along the bottom. Only the foobar layout displays it, but it
   * is kept current regardless — a layout switch must never reveal stale text.
   */
  class StatusBar {
    constructor() {
      this.station = byId("statusStation");
      this.queue = byId("statusQueue");
      this.rooms = byId("statusRooms");
      this.theme = byId("statusTheme");
    }

    setStation(station) {
      this.station.textContent = `${station.name} · ${station.freq} FM`;
      this.queue.textContent = `${station.upNext.length} queued`;
    }

    /** `label` is the selected TargetOption's label, or `null` when nothing is picked yet. */
    setTarget(label) {
      this.rooms.textContent = label ?? NO_TARGET_LABEL;
    }

    setTheme(name) {
      this.theme.textContent = name;
    }
  }

  /**
   * The tune target picker: two labelled, single-select groups (Sonos rooms/groups/everywhere,
   * Connect devices) rendered from GET /targets via console-state.js's projectTargetPicker(). Only
   * one target may ever be selected across *both* groups at once — POST /tune takes exactly one
   * TuneTargetContract, and a group or "everywhere" is already itself one target (see the spec's
   * Decision on single-select) — so the chips are role="radio"/aria-checked inside one logical
   * role="radiogroup" (#targetPicker in index.html), not two independent ones. Selecting a chip never
   * calls the API itself; it only updates `selectedTarget`, which RadioApp.handleTuneClick reads when
   * the user explicitly clicks TUNE IN.
   */
  class TargetPicker {
    constructor(onSelect) {
      this.onSelect = onSelect;
      this.groups = {
        sonos: { chips: byId("sonosChips"), empty: byId("sonosEmpty") },
        connect: { chips: byId("connectChips"), empty: byId("connectEmpty") },
      };
      this.chipsByKey = new Map();
      this.optionsByKey = new Map();
      this.selectedKey = null;
      this.selectedTarget = null;
      // The target the transmitter is actually broadcasting to (NowResponse.target — server truth,
      // possibly tuned from another device entirely), as opposed to this tab's local selection.
      this.tunedTarget = null;
      this.tunedKey = null;
    }

    /** Rebuilds every chip from a fresh projectTargetPicker() result — called at boot and on explicit refresh. */
    render(picker) {
      this.chipsByKey = new Map();
      this.optionsByKey = new Map();

      for (const providerKey of ["sonos", "connect"]) {
        const group = picker[providerKey];
        const { chips, empty } = this.groups[providerKey];

        if (group.options.length === 0) {
          replaceChildren(chips, []);
          empty.textContent = group.emptyMessage;
          empty.hidden = false;
          continue;
        }

        empty.hidden = true;
        const nodes = group.options.map(option => this.buildChip(option));
        replaceChildren(chips, nodes);
      }

      // A refresh can drop the previously-selected target (e.g. a Sonos room that left the household) —
      // don't leave a selection pointing at a chip that no longer exists.
      if (this.selectedKey !== null && !this.chipsByKey.has(this.selectedKey)) {
        this.selectedKey = null;
        this.selectedTarget = null;
      }
      // Re-derive the on-air marker (and re-attempt adoption) against the fresh chips — the tuned
      // target itself didn't change just because the chip list was rebuilt.
      this.syncTuned(this.tunedTarget);
    }

    buildChip(option) {
      const chip = cloneTemplate("tpl-room-chip");
      chip.querySelector(".label").textContent = option.label;
      chip.addEventListener("click", () => this.select(option));
      this.chipsByKey.set(option.key, chip);
      this.optionsByKey.set(option.key, option);
      return chip;
    }

    select(option) {
      this.selectedKey = option.key;
      this.selectedTarget = option.target;
      this.paint();
      this.onSelect(option);
    }

    /**
     * The selected option's label, or `null` when nothing is picked. Read rather than remembered
     * because render() can drop a selection on its own (a Sonos room that left the household)
     * without going through select(), so anything caching the label from onSelect would keep
     * showing a device that no longer exists.
     */
    get selectedLabel() {
      if (this.selectedKey === null) {
        return null;
      }
      return this.optionsByKey.get(this.selectedKey)?.label ?? null;
    }

    /**
     * Applies the server-confirmed tuned target (`NowResponse.target`/`TransmitterStateResponse.target`,
     * or `null` when untuned): marks its chip as live, and — only when this tab has no selection of
     * its own — adopts it as the selection, so a console opened while the household is already
     * broadcasting shows *which* device is playing instead of an unhighlighted picker. A selection
     * the user made explicitly is never overridden, and a tune-out never clears one: the marker goes
     * away, the user's pick stays.
     */
    syncTuned(target) {
      this.tunedTarget = target ?? null;
      this.tunedKey = this.tunedTarget === null ? null : targetOptionKey(this.tunedTarget);

      const tunedOption = this.tunedKey === null ? null : this.optionsByKey.get(this.tunedKey);
      if (this.selectedKey === null && tunedOption !== undefined && tunedOption !== null) {
        this.select(tunedOption); // paints via select()
        return;
      }
      this.paint();
    }

    paint() {
      this.chipsByKey.forEach((chip, key) => {
        const on = key === this.selectedKey;
        chip.classList.toggle("on", on);
        chip.classList.toggle("live", key === this.tunedKey);
        chip.setAttribute("aria-checked", String(on));
      });
    }
  }

  /**
   * The rooms & devices picker as a collapsible drawer, animated via grid-template-rows exactly
   * like HistoryDrawer — deliberately the same idiom rather than a second one for the same
   * interaction.
   *
   * Wired unconditionally; CSS decides whether it means anything. Above 1000px .rooms-drawer is
   * forced open and the chevron/summary are hidden, so flipping it there is a no-op on an inert
   * control (the same arrangement MobileTabs has on a non-orbit theme). It earns its keep at
   * phone width, where orbit pins the transport to the bottom of the TUNE tab and two labelled
   * chip groups would eat a third of the viewport permanently.
   */
  class RoomsDrawer {
    constructor() {
      this.toggle = byId("roomsToggle");
      this.drawer = byId("roomsDrawer");
      this.summary = byId("roomsSummary");
      // Guards revealIfUnset() — see its doc comment.
      this.autoRevealed = false;
      this.toggle.addEventListener("click", () => this.flip());
      byId("roomsClose").addEventListener("click", () => this.setOpen(false));
    }

    flip() {
      this.setOpen(!this.drawer.classList.contains("open"));
    }

    setOpen(open) {
      this.drawer.classList.toggle("open", open);
      this.toggle.classList.toggle("open", open);
      this.toggle.setAttribute("aria-expanded", String(open));
    }

    /** `label` is the selected TargetOption's label, or `null` when nothing is picked yet. */
    setTarget(label) {
      this.summary.textContent = label ?? NO_TARGET_LABEL;
    }

    /**
     * Opens the drawer once, on the first targets load, when nothing is selected — a console that
     * has never been tuned must not hide its only picker behind a tap on a collapsed head.
     *
     * Exactly once, whatever the outcome: re-running it on every refresh would re-open a drawer
     * the user had deliberately collapsed, and a target that disappears from the household
     * (TargetPicker.render drops the selection) would pop it open again mid-session.
     */
    revealIfUnset(selectedTarget) {
      if (this.autoRevealed) {
        return;
      }
      this.autoRevealed = true;
      if (selectedTarget === null) {
        this.setOpen(true);
      }
    }
  }

  /** Collapsible "recently played" drawer, animated via grid-template-rows. */
  class HistoryDrawer {
    constructor() {
      this.toggle = byId("histToggle");
      this.drawer = byId("history");
      this.toggle.addEventListener("click", () => this.flip());
    }

    flip() {
      const open = this.drawer.classList.toggle("open");
      this.toggle.classList.toggle("open", open);
      this.toggle.setAttribute("aria-expanded", String(open));
    }
  }

  class WallClock {
    constructor() {
      this.el = byId("clock");
      this.paint();
      window.setInterval(() => this.paint(), 1000);
    }

    paint() {
      this.el.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
  }

  /**
   * The topbar's weather chip. Purely a painter — it holds no reading of its own and never fetches:
   * RadioApp owns the poll and hands it whatever projectWeather() made of the response, including
   * the hidden projection a failed read produces. That split is what lets the chip's rules
   * (rounding, glyph, when to hide) be tested without a DOM.
   */
  class WeatherChip {
    constructor() {
      this.el = byId("weather");
      this.glyphEl = byId("weatherGlyph");
      this.tempEl = byId("weatherTemp");
      this.placeEl = byId("weatherPlace");
      this.labelEl = byId("weatherLabel");
    }

    render(weather) {
      this.el.hidden = !weather.visible;
      this.glyphEl.textContent = weather.glyph;
      this.tempEl.textContent = weather.temperature;
      this.placeEl.textContent = weather.location;
      this.labelEl.textContent = weather.label;
    }
  }

  /**
   * The phone-width bottom tab bar (#mobileTabs). Pure presentation state: the pressed tab is
   * mirrored onto body[data-mobile-tab] and the layout CSS decides which panels that shows —
   * this class never touches panel visibility itself. The bar is optional chrome (hidden unless
   * the active theme's layout opts in), but wiring it unconditionally is harmless: on themes
   * that never show it the attribute just sits unused. Not persisted — "now" is the right
   * landing tab every visit.
   */
  class MobileTabs {
    constructor(onChange) {
      this.onChange = onChange;
      this.tabs = Array.from(byId("mobileTabs").querySelectorAll(".mtab"));
      this.select("now");
      this.tabs.forEach(tab => {
        tab.addEventListener("click", () => this.select(tab.dataset.tab));
      });
    }

    select(id) {
      document.body.dataset.mobileTab = id;
      this.tabs.forEach(tab => {
        tab.setAttribute("aria-current", String(tab.dataset.tab === id));
      });
      if (this.onChange) {
        this.onChange(id);
      }
    }
  }

  /**
   * Horizontal swipe on the now-playing art steps to the previous/next station — the deck gesture
   * of the pulse themes at phone width. Gated on both, so other themes (and the desktop pulse
   * layout) keep the art inert. Browsing only: `onStep` lands in RadioApp.tuneTo, never a retune.
   * The layout CSS sets `touch-action: pan-y` on the art there, so the browser keeps vertical page
   * scrolling and a horizontal drag arrives as pointer events. Which drags step, and which way, is
   * resolveDeckSwipeStep's call in console-state.js.
   */
  class DeckSwipe {
    static THRESHOLD_PX = 48;

    constructor(onStep) {
      this.onStep = onStep;
      this.narrow = window.matchMedia("(max-width: 1000px)");
      this.start = null;
      const surface = document.querySelector(".now-top");
      surface.addEventListener("pointerdown", event => this.begin(event));
      surface.addEventListener("pointerup", event => this.end(event));
      surface.addEventListener("pointercancel", () => { this.start = null; });
    }

    get enabled() {
      const theme = document.documentElement.dataset.theme || "";
      return theme.startsWith("pulse") && this.narrow.matches;
    }

    begin(event) {
      if (!this.enabled) {
        return;
      }
      this.start = { x: event.clientX, y: event.clientY };
    }

    end(event) {
      if (!this.start) {
        return;
      }
      const dx = event.clientX - this.start.x;
      const dy = event.clientY - this.start.y;
      this.start = null;
      const step = resolveDeckSwipeStep({ dx, dy, thresholdPx: DeckSwipe.THRESHOLD_PX });
      if (step !== 0) {
        this.onStep(step);
      }
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
     SETUP WIZARD (task 11) — the full-screen blocking gate and the dismissible
     warning strip above the console. Both surfaces are painted from
     console-state.js's projections; this class only ever paints, it never
     decides blocked/warning/copy itself — see that module's "SETUP WIZARD"
     section for the actual decisions.
     ════════════════════════════════════════════════════════════════════════ */

  /**
   * Owns both DOM surfaces — the wizard overlay (`#setupWizard`) and the dismissible strip
   * (`#setupWarningStrip`) — since they're mutually exclusive (never both visible at once) and share
   * the same "paint from a SetupStatusResponse" shape. Neither element lives inside `.console`'s grid
   * (see index.html) — a wizard panel of unknown row count must never become a grid area, and the
   * strip sits above the whole shell, not as a sixth panel.
   *
   * The wizard has two modes (`resolveWizardMode()` in console-state.js): `"blocking"`, the boot-time
   * gate with no way out, and `"dismissible"`, the same overlay opened on demand from the strip's
   * "Finish setup" button once the console has already booted — e.g. to reach Sonos's Connect button,
   * which `isSetupBlocked` never requires but the console otherwise has no affordance for at all. Mode
   * gates every dismiss path (`Escape`, the close button, clicking the scrim) at a single point,
   * `closeIfDismissible()`, so the blocking gate can never accidentally grow an escape hatch.
   */
  class SetupPanel {
    constructor({ onConnect, onRecheck, onOpenWizard, onCloseWizard }) {
      this.onConnect = onConnect;
      this.onRecheck = onRecheck;
      this.onOpenWizard = onOpenWizard;
      this.onCloseWizard = onCloseWizard;
      this.mode = "blocking"; // set on every showWizard() call — see resolveWizardMode()

      this.wizardEl = byId("setupWizard");
      this.wizardReasonsEl = byId("setupWizardReasons");
      this.wizardRowsEl = byId("setupWizardRows");
      this.wizardCloseBtn = byId("setupWizardClose");

      this.stripEl = byId("setupWarningStrip");
      this.stripMessagesEl = byId("setupStripMessages");
      this.stripOpenWizardBtn = byId("setupStripOpenWizard");
      this.stripRecheckBtn = byId("setupStripRecheck");

      this.stripRecheckBtn.addEventListener("click", () => this.onRecheck());
      this.stripOpenWizardBtn.addEventListener("click", () => this.onOpenWizard());
      this.wizardCloseBtn.addEventListener("click", () => this.closeIfDismissible());
      // The scrim: only a click on the overlay backdrop itself (never inside the panel) counts.
      this.wizardEl.addEventListener("click", event => {
        if (event.target === this.wizardEl) {
          this.closeIfDismissible();
        }
      });
      document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          this.closeIfDismissible();
        }
      });
    }

    /**
     * The one gate every dismiss path (close button, scrim click, Escape) runs through. Bails out
     * whenever the wizard isn't actually open, or — the requirement this exists to enforce — whenever
     * `this.mode !== "dismissible"`: the blocking gate must never grow an escape hatch, or it stops
     * gating.
     */
    closeIfDismissible() {
      if (this.wizardEl.hidden || this.mode !== "dismissible") {
        return;
      }
      this.onCloseWizard();
    }

    /**
     * Renders the wizard overlay from a fresh SetupStatusResponse, hiding the strip (they never
     * coexist). `mode` drives whether the close button/scrim/Escape do anything at all — see
     * `closeIfDismissible()`.
     */
    showWizard(status, { reasons = [], rowErrors = {}, mode = "blocking" } = {}) {
      this.mode = mode;
      this.stripEl.hidden = true;
      this.wizardEl.hidden = false;
      this.wizardCloseBtn.hidden = mode !== "dismissible";
      this.wizardReasonsEl.textContent = reasons.join(" ");

      const rows = projectSetupRows(status, window.location.origin).map(row => {
        const override = row.provider ? rowErrors[row.provider] : undefined;
        return override === undefined ? row : { ...row, status: override };
      });
      replaceChildren(this.wizardRowsEl, rows.map(row => this.buildRow(row)));
    }

    buildRow(row) {
      const el = cloneTemplate("tpl-setup-row");
      el.querySelector(".setup-row-label").textContent = row.label;
      el.querySelector(".setup-row-status").textContent = row.status;

      const button = el.querySelector(".setup-row-connect");
      if (row.connectable) {
        button.hidden = false;
        button.addEventListener("click", () => this.onConnect(row.provider));
      } else {
        button.hidden = true;
      }

      // The address-bar step this provider's consent flow can't take by itself. Rendered next to
      // the Connect button rather than after the click, so it's read before the popup is opened —
      // once the operator is staring at the error page, this tab is the only place the
      // instructions could still be, and they'd have to know to come back for them.
      const handoffEl = el.querySelector(".setup-row-handoff");
      handoffEl.hidden = row.handoff === null;
      handoffEl.textContent = row.handoff === null ? "" : row.handoff.text;
      return el;
    }

    /**
     * Renders the dismissible strip: either the warnings from `projectSetupWarnings()`, or — on the
     * fail-open path, when `GET /setup/status` itself couldn't be read — a single message saying so.
     * An empty warning list with no fetch failure hides the strip outright; there is nothing to show
     * above a fully healthy console. The "Finish setup" button (the wizard's on-demand entry point)
     * is hidden on the fail-open path — there is no successful SetupStatusResponse yet to render rows
     * from.
     */
    showStrip(warnings, { statusFetchFailed = false } = {}) {
      this.wizardEl.hidden = true;

      if (!statusFetchFailed && warnings.length === 0) {
        this.stripEl.hidden = true;
        return;
      }

      this.stripEl.hidden = false;
      this.stripOpenWizardBtn.hidden = statusFetchFailed;
      const messages = statusFetchFailed
        ? ["Couldn't check setup status — the console booted anyway (see Constraints: fail open). Click Recheck to try again."]
        : warnings.map(w => w.text);
      this.stripMessagesEl.textContent = messages.join(" · ");
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
     SPECTRUM
     ════════════════════════════════════════════════════════════════════════ */

  /**
   * Slim analyser: jumpy random targets, fast attack / slow release, and
   * falling peak-hold caps. Canvas cannot inherit custom properties, so the
   * palette is re-read from the computed root style whenever the theme changes.
   */
  class Spectrum {
    static BARS = 48;
    static GAP = 2;

    constructor() {
      this.canvas = byId("viz");
      this.ctx = this.canvas.getContext("2d");
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.active = true;
      this.frames = 0;
      this.energy = 0.6;

      this.value = new Array(Spectrum.BARS).fill(0);
      this.target = new Array(Spectrum.BARS).fill(0);
      this.peak = new Array(Spectrum.BARS).fill(0);

      this.refreshPalette();
      this.resize();
      window.addEventListener("resize", () => this.resize());
      window.requestAnimationFrame(() => this.frame());
    }

    refreshPalette() {
      const style = getComputedStyle(document.documentElement);
      this.colorTop = style.getPropertyValue("--viz-top").trim();
      this.colorBottom = style.getPropertyValue("--viz-bot").trim();
      this.colorPeak = style.getPropertyValue("--viz-peak").trim();
    }

    resize() {
      this.width = this.canvas.clientWidth;
      this.height = this.canvas.clientHeight;
      this.canvas.width = this.width * this.dpr;
      this.canvas.height = this.height * this.dpr;
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }

    retarget() {
      // drift a global energy so the whole field breathes unpredictably
      if (this.frames % 24 === 0) {
        this.energy = 0.35 + Math.random() * 0.6;
      }
      // stagger the re-rolls so neighbouring bars never move in lockstep
      for (let i = 0; i < Spectrum.BARS; i++) {
        if ((this.frames + i * 5) % (14 + (i % 9)) === 0) {
          const spread = 1 - Math.abs(i / (Spectrum.BARS - 1) - 0.5) * 0.7;
          this.target[i] = Math.random() * Math.random() * this.energy * spread;
        }
      }
    }

    frame() {
      this.frames++;
      this.retarget();

      const { ctx, width: W, height: H } = this;
      ctx.clearRect(0, 0, W, H);

      const barWidth = (W - Spectrum.GAP * (Spectrum.BARS - 1)) / Spectrum.BARS;

      for (let i = 0; i < Spectrum.BARS; i++) {
        // fast attack, slow release — the classic analyser feel
        const target = this.active ? this.target[i] : this.target[i] * 0.06;
        this.value[i] += (target - this.value[i]) * (target > this.value[i] ? 0.55 : 0.09);

        const barHeight = Math.max(1.5, this.value[i] * (H - 6));
        const x = i * (barWidth + Spectrum.GAP);
        const y = H - barHeight;

        const gradient = ctx.createLinearGradient(0, y, 0, H);
        gradient.addColorStop(0, this.colorTop);
        gradient.addColorStop(1, this.colorBottom);
        ctx.fillStyle = gradient;
        ctx.fillRect(x, y, barWidth, barHeight);

        // peak-hold cap falls under gravity
        this.peak[i] = Math.max(this.peak[i] - 0.9, barHeight);
        ctx.fillStyle = this.colorPeak;
        ctx.fillRect(x, H - this.peak[i] - 1.5, barWidth, 1.5);
      }

      window.requestAnimationFrame(() => this.frame());
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
     APPLICATION
     ════════════════════════════════════════════════════════════════════════ */

  class RadioApp {
    /** Shown in the now-playing panel when GET /stations comes back with nothing to paint. */
    static EMPTY_STATION_MESSAGE = "No stations configured — add one to stations.json to get started.";

    /**
     * How often the blocking setup wizard re-polls GET /setup/status while it's up (Decision: task
     * 11's poll cadence). Chosen to comfortably outlast a browser-side OAuth round trip (the
     * provider's consent page plus the redirect back through /auth/{provider}/callback) without
     * feeling laggy once the user is done — long enough that a hasty user isn't hammering the
     * endpoint while still filling in a form on the provider's own site, short enough that "connected"
     * flips within a few seconds of the callback actually landing. Only ever runs while the wizard is
     * up (see shouldContinuePolling/stopSetupPolling) — never behind a healthy console.
     */
    static SETUP_STATUS_POLL_INTERVAL_MS = 4000;

    constructor() {
      this.api = createApiClient();
      this.stations = [];
      this.active = 0;
      this.painted = false;
      this.userBrowsed = false; // once the dial/knob is used, live "follow the tuned station" stops overriding the browsed view
      this.historyStationName = null; // which station's aired history the drawer currently shows — loadHistory()'s stale-response guard and renderStation()'s only-on-change trigger

      this.consoleBooted = false; // set true the instant bootConsole() runs — guards against running it twice (once from boot(), once from a later poll clearing the blockers)
      this.setupRowErrors = {}; // provider ("spotify"/"sonos") -> the last describeAuthUrlFailure() text, surfaced on that row until the user retries — see handleSetupConnectClick
      this.lastSetupStatus = null; // the most recent SetupStatusResponse, kept so a Connect click's error can re-render the wizard without waiting for the next poll tick
      this.setupPollTimer = null; // guards startSetupPolling()/stopSetupPolling() against a duplicate interval
      this.setupPollInFlight = false; // guards pollSetupStatus() the same way refreshStations() guards itself — see its doc comment
      this.setupWizardOpen = false; // true only while the on-demand (dismissible) wizard is open — never set by the blocking gate path; lets recheckSetupStatus() know whether to repaint the wizard rows or the strip

      this.transmitterTuned = false; // real server truth — drives the TUNE IN/TUNE OUT control directly, see syncTuneButton
      this.transmitterStationName = null;
      this.stationsRefreshInFlight = false; // guards refreshStations() — see its doc comment
      this.stationsRefreshQueued = false;

      this.tuneInFlight = false; // guards handleTuneClick() — see its doc comment
      this.tuneInFlightAction = null; // "tune"/"tune_out" — which outstanding request, for syncTuneButton's in-flight label only
      this.tuneError = null; // TuneErrorResponse.reason / TuneOutResponse.stop_failure_reason, cleared on the next attempt or target change
      this.targetsLoadInFlight = false; // guards loadTargets() against an overlapping explicit refresh click

      this.djLogsByName = {}; // every station's DJ-break log, keyed by name — the single source of truth station.talk is projected from; see reconcileStationDjLogs/appendItemStartedDjLog
      this.onMic = false; // is a break actually airing on the TUNED station right now — see reduceOnMic/reduceOnMicForTunedState and syncMicCaption
      this.micClipDurationMs = null; // how long that break is audible for, null when unknown — see reduceMicClipDurationMs

      this.weatherPollTimer = null; // guards startWeatherPolling() against a duplicate interval
      this.weatherRefreshInFlight = false; // guards refreshWeather() the same way refreshStations() guards itself

      this.playback = new PlaybackClock();
      this.view = new StationView(this.playback);
      this.spectrum = new Spectrum();
      this.mic = new HostMic(); // driven exclusively by syncMicCaption() — see its doc comment
      this.status = new StatusBar();
      this.stationList = new StationList(index => this.tuneTo(index));
      this.playback.onTick(() => this.stationList.paintProgress());
      // Before the picker: TargetPicker.render()/syncTuned() can adopt a selection on their own,
      // which reaches handleTargetSelected -> syncTargetLabel -> this.roomsDrawer.
      this.roomsDrawer = new RoomsDrawer();
      this.targetPicker = new TargetPicker(() => this.handleTargetSelected());
      this.setupPanel = new SetupPanel({
        onConnect: provider => this.handleSetupConnectClick(provider),
        onRecheck: () => this.recheckSetupStatus(),
        onOpenWizard: () => this.openSetupWizard(),
        onCloseWizard: () => this.closeSetupWizard(),
      });

      this.themes = new ThemeController(THEMES);
      this.themes.onChange(() => {
        this.spectrum.refreshPalette(); // canvas can't inherit custom properties
        this.status.setTheme(this.themes.theme.name);
      });
      this.themes.apply(this.themes.current, { persist: false });
      this.themeMenu = new ThemeMenu(this.themes);

      new WallClock();
      this.weather = new WeatherChip();
      new HistoryDrawer();
      // Re-measure the canvas when the NOW tab comes back: a window resize while its
      // panel was display:none left the canvas at 0×0.
      new MobileTabs(() => this.spectrum.resize());
      new DeckSwipe(step => this.tuneTo(this.active + step, { wrap: true }));
      this.syncTargetLabel();

      this.bindTransport();
      this.bindShortcuts();
      this.bindVisibility();

      this.boot();
    }

    /**
     * The setup wizard's gate (task 11), ahead of everything else boot() used to do unconditionally.
     * resolveBootMode() is the one decision (see console-state.js): a GET /setup/status that itself
     * errors always fails OPEN — the console boots anyway with the failure surfaced in the warning
     * strip, because a bug/hiccup in the wizard's own gate must never be able to lock the user out of
     * a radio that would otherwise work (see the spec's Constraints). Only a *successful* read that
     * reports a real blocker (isSetupBlocked) stops the console from booting at all: no REST calls,
     * no SSE connection — there is nothing to show and every one of those calls would come back empty
     * against an unconfigured install.
     */
    async boot() {
      let setupStatus = null;
      let setupStatusError = null;
      try {
        setupStatus = await this.api.getSetupStatus();
      } catch (err) {
        setupStatusError = err;
      }
      this.lastSetupStatus = setupStatus;

      const mode = resolveBootMode({ setupStatus, setupStatusError });

      if (mode === "fail_open") {
        console.error("GET /setup/status failed — failing open: booting the console anyway (see boot()'s doc comment)", setupStatusError);
        this.setupPanel.showStrip([], { statusFetchFailed: true });
        await this.bootConsole();
        return;
      }

      if (mode === "blocked") {
        this.renderSetupWizard(setupStatus);
        this.startSetupPolling();
        return; // console not rendered, SSE not opened — every read would come back empty anyway
      }

      // mode === "ok"
      this.setupPanel.showStrip(projectSetupWarnings(setupStatus));
      await this.bootConsole();
    }

    /**
     * Everything boot() used to do unconditionally — split out so both the "nothing blocked" path and
     * the wizard's own poll (once its blockers clear) can reach it without duplicating the sequence.
     * Each read isolated with its own try/catch, log-and-continue: GET /stations and GET /targets
     * failing (or being empty, on a fresh install) must not starve each other or blank the page (see
     * loadStations/loadTargets). The history drawer has no boot step of its own — loadStations()'s
     * initial renderStation() kicks off loadHistory() for whichever station comes up browsed. SSE
     * connects last and independently of whether any REST read succeeded — the console must render
     * from the REST reads alone even while the stream is still connecting/reconnecting.
     */
    async bootConsole() {
      this.consoleBooted = true;
      await this.loadStations();
      await this.loadTargets();
      this.refreshWeather(); // deliberately not awaited — the chip is ambient, the stream is not
      this.startWeatherPolling();
      this.connectEvents();
    }

    /**
     * One read of GET /weather into the chip. Isolated the same way every other boot read is:
     * a failed read paints the hidden projection (projectWeather(null)) and the next tick tries
     * again, because a weather outage must never blank or block the console around it.
     */
    async refreshWeather() {
      if (this.weatherRefreshInFlight) {
        return;
      }
      this.weatherRefreshInFlight = true;
      try {
        this.weather.render(projectWeather(await this.api.getWeather()));
      } catch (err) {
        console.error("GET /weather failed — hiding the chip until the next read succeeds", err);
        this.weather.render(projectWeather(null));
      } finally {
        this.weatherRefreshInFlight = false;
      }
    }

    /**
     * The chip's own poll, on the server's cache cadence. Runs for the console's whole life rather
     * than stopping on a failure — unlike the setup poll, there is no state it can reach that ends
     * it, and the read is one small request every several minutes.
     */
    startWeatherPolling() {
      if (this.weatherPollTimer !== null) {
        return; // already running — never a second overlapping interval
      }
      this.weatherPollTimer = window.setInterval(() => this.refreshWeather(), WEATHER_REFRESH_INTERVAL_MS);
    }

    /**
     * Paints the wizard from a fresh SetupStatusResponse, carrying forward any surfaced Connect-click
     * errors. `mode` defaults to `resolveWizardMode(isSetupBlocked(status))` — every call site inside
     * the actual boot-time gate (boot()'s blocked branch, pollSetupStatus() while still blocked) only
     * ever runs while `isSetupBlocked(status)` is true, so that default always resolves to
     * `"blocking"` there without needing to say so explicitly. The on-demand path
     * (openSetupWizard()/rerenderSetupWizardIfKnown() while `setupWizardOpen`) passes `"dismissible"`
     * explicitly instead of trusting the default, because recheckSetupStatus() deliberately never
     * re-blocks an already-booted console (see its own doc comment) — an on-demand wizard must stay
     * dismissible even if a fresh read happens to report a blocker.
     */
    renderSetupWizard(status, { mode } = {}) {
      this.setupPanel.showWizard(status, {
        reasons: projectSetupBlockReasons(status),
        rowErrors: this.setupRowErrors,
        mode: mode ?? resolveWizardMode(isSetupBlocked(status)),
      });
    }

    startSetupPolling() {
      if (this.setupPollTimer !== null) {
        return; // already running — never a second overlapping interval
      }
      this.setupPollTimer = window.setInterval(() => this.pollSetupStatus(), RadioApp.SETUP_STATUS_POLL_INTERVAL_MS);
    }

    /** Stops the background poll — called the instant a fresh read reports nothing blocking, so no timer is ever left running behind a healthy console. */
    stopSetupPolling() {
      if (this.setupPollTimer !== null) {
        window.clearInterval(this.setupPollTimer);
        this.setupPollTimer = null;
      }
    }

    /**
     * One tick of the wizard's background poll. Guarded against overlap the same way
     * refreshStations() guards itself — a slow response must not stack a second concurrent request
     * behind the next timer tick. Re-derives shouldContinuePolling() from the fresh read on every
     * tick: the moment it reports `false`, the poll stops itself and — if boot() never got to run
     * bootConsole() because the wizard was up at boot — runs it now, taking the wizard down.
     */
    async pollSetupStatus() {
      if (this.setupPollInFlight) {
        return;
      }
      this.setupPollInFlight = true;
      try {
        const status = await this.api.getSetupStatus();
        this.lastSetupStatus = status;
        const blocked = isSetupBlocked(status);
        if (shouldContinuePolling(blocked)) {
          this.renderSetupWizard(status);
        } else {
          this.stopSetupPolling();
          this.setupPanel.showStrip(projectSetupWarnings(status));
          if (!this.consoleBooted) {
            await this.bootConsole();
          }
        }
      } catch (err) {
        // Leaves the wizard exactly as it was and tries again next tick — a transient blip mid-poll
        // must not tear the wizard down or spuriously flip it into the fail-open strip (that path is
        // boot()'s alone, for the very first read).
        console.error("GET /setup/status poll failed — leaving the wizard as-is and retrying next tick", err);
      } finally {
        this.setupPollInFlight = false;
      }
    }

    /**
     * The manual, one-shot refresh behind both the strip's Recheck button and — deliberately reused
     * rather than starting the background poll (that stays reserved for the boot-time gate, see
     * startSetupPolling()'s doc comment) — a successful Connect click made from the on-demand wizard.
     * Re-fetches GET /setup/status and repaints whichever surface is currently up: the wizard's own
     * rows while `setupWizardOpen` (so a Connect click's effect shows up without closing the wizard
     * out from under the user), the strip otherwise. Never re-blocks an already-booted console — even
     * if the fresh read reports a blocker, an on-demand wizard stays dismissible (renderSetupWizard()
     * is passed `"dismissible"` explicitly here, not left to its own blocked-based default) and the
     * strip path doesn't consult isSetupBlocked() at all. Also how a fail-open failure (boot()'s own
     * GET /setup/status having errored) gets a retry without a page reload.
     */
    async recheckSetupStatus() {
      try {
        const status = await this.api.getSetupStatus();
        this.lastSetupStatus = status;
        if (this.setupWizardOpen) {
          this.renderSetupWizard(status, { mode: "dismissible" });
        } else {
          this.setupPanel.showStrip(projectSetupWarnings(status));
        }
      } catch (err) {
        console.error("Manual GET /setup/status recheck failed — leaving the strip as-is", err);
        this.setupPanel.showStrip([], { statusFetchFailed: true });
      }
    }

    /**
     * Opens the wizard on demand from the strip's "Finish setup" button — the console's only
     * affordance for the Sonos/Chatterbox/voice-clips Connect/status rows once boot has already
     * cleared the real blockers (isSetupBlocked is false, so the boot-time gate never renders these
     * rows at all). Always dismissible: forcing `"dismissible"` here, rather than trusting
     * renderSetupWizard()'s blocked-based default, means even a stale/regressed `lastSetupStatus`
     * can't accidentally reopen an inescapable gate over an already-working console.
     */
    openSetupWizard() {
      if (!this.lastSetupStatus) {
        return; // nothing to render without a successful GET /setup/status read yet (the fail-open path)
      }
      this.setupWizardOpen = true;
      this.renderSetupWizard(this.lastSetupStatus, { mode: "dismissible" });
    }

    /** Closes the on-demand wizard and repaints the strip from the latest known status. */
    closeSetupWizard() {
      this.setupWizardOpen = false;
      this.setupPanel.showStrip(projectSetupWarnings(this.lastSetupStatus));
    }

    /**
     * The wizard's Connect button. Trap 1 (single-use auth `state`): exactly one GET
     * /auth/{provider}/url call per click, fetched fresh here rather than pre-fetched at render time —
     * a second fetch for the same provider before this one is opened would silently invalidate it
     * (SpotifyClientProvider.BuildAuthorizationUri() overwrites `_pendingState` on every call). Trap 2
     * (popup blocking): `window.open` runs synchronously, before any `await` — browsers only honour it
     * inside the synchronous part of a user-gesture handler, so fetching the URL first and opening
     * after would be silently blocked. A `null` return (the browser blocked the popup outright, e.g. a
     * strict popup blocker) surfaces a visible fallback on the row rather than failing silently; a
     * failed fetch closes the blank tab it opened and surfaces describeAuthUrlFailure()'s text the
     * same way. Reachable from either wizard mode — the blocking gate (Spotify) and the on-demand
     * wizard (Sonos, opened from the strip's "Finish setup" button) share this one code path; when
     * fired from the on-demand wizard (`setupWizardOpen`), a successful fetch also triggers a one-shot
     * recheckSetupStatus() refresh rather than starting the background poll, which stays reserved for
     * the blocking gate (see startSetupPolling()'s doc comment).
     */
    async handleSetupConnectClick(provider) {
      const popup = window.open("", "_blank");
      if (!popup) {
        this.setupRowErrors = { ...this.setupRowErrors, [provider]: "Your browser blocked the popup — allow popups for this site and click Connect again." };
        this.rerenderSetupWizardIfKnown();
        return;
      }

      this.setupRowErrors = { ...this.setupRowErrors };
      delete this.setupRowErrors[provider];
      this.rerenderSetupWizardIfKnown();

      try {
        const { url } = await this.api.getAuthUrl(provider);
        popup.location = url;
        if (this.setupWizardOpen) {
          await this.recheckSetupStatus();
        }
      } catch (err) {
        popup.close();
        this.setupRowErrors = { ...this.setupRowErrors, [provider]: describeAuthUrlFailure(err) };
        this.rerenderSetupWizardIfKnown();
      }
    }

    /**
     * Repaints the wizard from the last known status — used after a Connect click changes
     * setupRowErrors, without waiting for the next poll tick. Forces `"dismissible"` while
     * `setupWizardOpen`, for the same reason recheckSetupStatus() does: this repaint must never
     * accidentally turn the on-demand wizard into an inescapable one.
     */
    rerenderSetupWizardIfKnown() {
      if (!this.lastSetupStatus) {
        return;
      }
      this.renderSetupWizard(this.lastSetupStatus, this.setupWizardOpen ? { mode: "dismissible" } : {});
    }

    async loadStations() {
      let stations = [];
      let tunedIndex = -1;
      try {
        const response = await this.api.getStations();
        stations = projectStations(response);
        tunedIndex = stations.findIndex(station => station.tuned);
      } catch (err) {
        console.error("GET /stations failed — rendering the empty-dial state", err);
      }

      // Seeds every station's DJ-break log from its own `current` item — a station already mid-break
      // before this page ever loaded must not show an empty DJ panel; see reconcileStationDjLogs.
      const reconciled = reconcileStationDjLogs(stations, this.djLogsByName);
      this.djLogsByName = reconciled.djLogsByName;
      stations = reconciled.stations;

      STATIONS = stations; // module-level — see the STATIONS declaration for why
      this.stations = stations;
      this.transmitterTuned = tunedIndex !== -1;
      this.transmitterStationName = this.transmitterTuned ? stations[tunedIndex].name : null;
      this.onMic = reduceOnMicForTunedState(this.onMic, this.transmitterTuned);
      this.micClipDurationMs = this.onMic ? this.micClipDurationMs : null;
      this.syncTuneButton();

      this.dial = new TunerDial(this.stations, index => this.tuneTo(index));
      this.knob = new TunerKnob(Math.max(this.stations.length, 1), (index, opts) => this.tuneTo(index, opts));

      if (this.stations.length === 0) {
        this.stationList.render(this.stations); // renders the EMPTY_STATION_MESSAGE placeholder
        this.renderEmptyState();
        this.syncMicCaption();
        return;
      }

      this.stationList.render(this.stations);
      this.renderStation(tunedIndex !== -1 ? tunedIndex : 0);
    }

    /**
     * The browsed station's aired history (GET /stations/{station}/aired) — kicked off by
     * renderStation() whenever the browsed station changes and by applyEvent() on each item_started
     * for that station (the item that just ended is now history). Guards against out-of-order
     * responses by re-checking `historyStationName` after the await: browse quickly from A to B and
     * A's slower response must not overwrite B's drawer.
     */
    async loadHistory(stationName) {
      let rows = [];
      try {
        const response = await this.api.getStationAired(stationName, { limit: StationView.HISTORY_SIZE });
        rows = projectAiredHistory(response);
      } catch (err) {
        console.error(`GET /stations/${stationName}/aired failed — rendering an empty history panel`, err);
      }
      if (this.historyStationName !== stationName) {
        return; // stale — the user browsed elsewhere while this request was in flight
      }
      this.view.renderHistory(rows);

      // The same rows also hydrate this station's DJ log. Nothing else fills it on a fresh page
      // load: the live item_started path only ever sees breaks that start after the page opened,
      // and reconcileStationDjLogs' seed only catches one that happens to be mid-air right now —
      // so before this, a reload emptied the panel while the drawer above it still listed every
      // script. Inside the stale guard on purpose: a slow response for a station the user has
      // already browsed away from must not write that station's log either.
      const merged = mergeDjLog(this.djLogsByName[stationName] ?? [], rows);
      if (merged !== this.djLogsByName[stationName]) {
        this.djLogsByName = { ...this.djLogsByName, [stationName]: merged };
        this.applyDjLogToStation(stationName);
      }
    }

    /**
     * GET /targets -> the picker's two provider groups. Not polled (Decision 8: every call is a
     * fresh, up-to-5s Sonos topology refresh — polling this on a timer would repeatedly pay that
     * cost for no reason) — fetched once at boot, plus on the explicit refresh affordance next to
     * the Rooms label (#targetsRefreshBtn, see bindTransport), since household grouping drifts
     * through the day and reloading the page is the only other way to re-ask right now. A failure
     * degrades both provider groups to `unavailable` (via projectTargetPicker(undefined)) rather
     * than taking down the rest of the console.
     */
    async loadTargets() {
      if (this.targetsLoadInFlight) {
        return;
      }
      this.targetsLoadInFlight = true;
      if (this.targetsRefreshBtn) {
        this.targetsRefreshBtn.disabled = true;
      }

      let picker;
      try {
        const response = await this.api.getTargets();
        picker = projectTargetPicker(response);
      } catch (err) {
        console.error("GET /targets failed — rendering the picker as unavailable", err);
        picker = projectTargetPicker(undefined);
      }
      this.targetPicker.render(picker);

      this.targetsLoadInFlight = false;
      if (this.targetsRefreshBtn) {
        this.targetsRefreshBtn.disabled = false;
      }
      this.syncTargetLabel(); // render() can drop a selection without ever calling onSelect
      this.roomsDrawer.revealIfUnset(this.targetPicker.selectedTarget); // first load only
      this.syncTuneButton(); // a dropped selection (see TargetPicker.render) can flip the disabled reason
    }

    /** A chip in the target picker was clicked — local-only, never a transmitter retune (POST /tune is handleTuneClick's job). */
    handleTargetSelected() {
      this.syncTargetLabel();
      this.clearTuneError();
    }

    /**
     * Pushes the current selection to both places that summarise it — the foobar status bar cell
     * and the rooms drawer's collapsed head. Reads TargetPicker.selectedLabel rather than taking
     * a label argument so the two can't disagree, and so the paths that change the selection
     * *without* a click (render() dropping a vanished device, syncTuned() adopting the
     * transmitter's target) stay covered by the same one call.
     */
    syncTargetLabel() {
      const label = this.targetPicker.selectedLabel;
      this.status.setTarget(label);
      this.roomsDrawer.setTarget(label);
    }

    /** A visible, plain-language stand-in for "nothing configured" rather than a blank console. */
    renderEmptyState() {
      const empty = {
        name: "No stations configured",
        freq: "--",
        hue: 0,
        tag: "",
        alwaysOn: false,
        dj: { handle: "—", ava: "--", vibe: "" },
        current: {
          kind: "track",
          t1: RadioApp.EMPTY_STATION_MESSAGE,
          t2: "",
          dur: "--:--",
          scheduledAt: null,
          durationMs: null,
        },
        upNext: [],
        talk: [],
      };
      this.view.render(empty);
      this.status.setStation(empty);
    }

    connectEvents() {
      this.events = createEventsStream({
        onSnapshot: snapshot => this.applySnapshot(snapshot),
        onEvent: event => this.applyEvent(event),
      });
    }

    /**
     * The snapshot frame (a NowResponse) establishes tuned state and the current item on every
     * (re)connect. `NowResponse` carries no "is a break airing" signal of its own, so `onMic` is
     * only ever cleared here (on an untune), never set — a break in progress across a reconnect is
     * instead picked up by the next `tts_break` (if it hasn't ended yet) or self-healed by the next
     * track's `item_started` (see reduceOnMic), matching the spec's SSE-reconnect self-heal note.
     *
     * Also the console's one full self-heal: every reconnect — cold boot, a network blip, or a
     * backgrounded tab resuming — repaints every panel, not just this one. A tab parked in the
     * background misses every live `item_started` while frozen, and those events never replay; the
     * snapshot is the one frame every (re)connect is guaranteed to deliver, so it is the one place
     * that can repair `#history` and every `.station-row`'s on-air line regardless of how long the
     * tab was away. `refreshStations()`/`loadHistory()` guard themselves against overlapping/stale
     * requests (see their own doc comments), so calling them unconditionally here is safe even when
     * a snapshot arrives mid-flight of an already-running refresh. `loadHistory()` only runs when a
     * station is actually browsed — `historyStationName` is still `null` on the very first snapshot
     * of a fresh boot, before `loadStations()`'s initial `renderStation()` has set it.
     */
    applySnapshot(now) {
      this.transmitterTuned = now.tuned;
      this.transmitterStationName = now.tuned ? now.station_name : null;
      this.onMic = reduceOnMicForTunedState(this.onMic, this.transmitterTuned);
      this.micClipDurationMs = this.onMic ? this.micClipDurationMs : null;
      this.targetPicker.syncTuned(now.tuned ? now.target : null);
      this.applyNowToStation(now);
      this.followTuned();
      this.syncTuneButton();
      this.syncMicCaption();

      this.refreshStations();
      if (this.historyStationName) {
        this.loadHistory(this.historyStationName);
      }
    }

    /**
     * Decision 21: routeItemStarted() is the pure routing decision (event-kind + tuned-station-name
     * match, nothing else) — this method is just the DOM-side dispatch of whatever it returns.
     * `item_started` on *any* station means "GET /stations is stale, re-fetch every row"; the tuned
     * station additionally keeps its narrower GET /now refresh (Decision 13) for the upcoming queue.
     *
     * Also the single dispatch point for the two DJ-break concerns task 10 adds, since `onEvent`
     * forwards every RadioEvent kind here regardless of what routeItemStarted cares about:
     *   - `reduceOnMic`/`syncMicCaption` — the on-mic caption, driven by tts_break/tts_break_end and
     *     self-healed by a track item_started on the tuned station.
     *   - `appendItemStartedDjLog` — the browsed station's own DJ-break log, appended live off this
     *     event's script rather than waiting for the refreshStations() round trip below.
     */
    applyEvent(event) {
      this.micClipDurationMs = reduceMicClipDurationMs(
        this.micClipDurationMs, event, { tunedStationName: this.transmitterStationName });
      this.onMic = reduceOnMic(this.onMic, event, { tunedStationName: this.transmitterStationName });
      this.syncMicCaption();

      this.djLogsByName = appendItemStartedDjLog(this.djLogsByName, event);
      this.applyDjLogToStation(event.station);

      const routing = routeItemStarted(event, { tunedStationName: this.transmitterStationName });
      if (routing.refreshStations) {
        this.refreshStations();
      }
      if (routing.refreshNow) {
        this.refreshTunedNow();
      }
      // A new item starting on the browsed station means the previous one just finished airing —
      // it belongs in the history drawer now. Other stations' item_starteds don't repaint the
      // drawer; their history is re-fetched fresh when the user browses to them.
      if (event.kind === "item_started" && event.station === this.historyStationName) {
        this.loadHistory(event.station);
      }

      const tunedChange = routeTunedChanged(event);
      if (tunedChange) {
        this.applyTunedChange(tunedChange);
      }
    }

    /**
     * Applies a `tuned_changed` frame — another device's (or this tab's own, echoed back) tune
     * committing or clearing on the transmitter. Mirrors what applyTransmitterState does for this
     * tab's own POST /tune response, plus the two things only the remote case needs: re-fetching
     * GET /now (the event carries no program items, and the queue panel must repaint for the newly
     * tuned station), and moving the dial. The dial only follows when the tuned *station* actually
     * changed — for this tab's own tune the echo is a no-op there — and a remote retune deliberately
     * resets `userBrowsed`: the household just moved the radio, which supersedes this tab's earlier
     * local browsing the same way a fresh SSE snapshot would.
     */
    applyTunedChange({ tuned, stationName }) {
      const stationChanged = stationName !== this.transmitterStationName;
      this.transmitterTuned = tuned;
      this.transmitterStationName = stationName;
      this.onMic = reduceOnMicForTunedState(this.onMic, tuned);
      this.stations.forEach(station => {
        station.tuned = tuned && station.name === stationName;
      });
      this.stationList.paintStates();

      if (tuned) {
        // The event carries no target/program items — the GET /now refresh brings both (and syncs
        // the target picker's live marker).
        this.refreshTunedNow();
        if (stationChanged) {
          this.userBrowsed = false;
          this.followTuned();
        }
      } else {
        this.targetPicker.syncTuned(null);
      }

      this.syncTuneButton();
      this.syncMicCaption();
    }

    /**
     * Repaints `stationName`'s DJ panel from `this.djLogsByName` immediately, without waiting for
     * the async refreshStations() round trip applyEvent also kicks off — a browsed, non-tuned
     * station's whole reason for having a DJ log is showing its break text live, off the same
     * item_started every other station on the dial also just received. A no-op for a station this
     * dial doesn't know about (a boot-time race, same guard as applyNowToStation).
     */
    applyDjLogToStation(stationName) {
      const index = this.stations.findIndex(station => station.name === stationName);
      if (index === -1) {
        return;
      }
      this.stations[index].talk = this.djLogsByName[stationName] ?? [];
      if (index === this.active) {
        this.view.renderDj(this.stations[index]);
      }
    }

    /**
     * ItemStartedEvent carries no duration_ms — GET /now already has the full authoritative
     * NowProgramItem shape (kind, title, scheduled_at, duration_ms), so re-fetching it keeps one
     * projection code path instead of a second, partial one built from the event's own fields.
     * Also called right after a successful POST /tune (handleTuneClick), for the same reason:
     * TransmitterStateResponse has no program items, and the queue must not wait for the next
     * item_started to paint.
     */
    async refreshTunedNow() {
      try {
        const now = await this.api.getNow();
        this.targetPicker.syncTuned(now.tuned ? now.target : null);
        this.applyNowToStation(now);
      } catch (err) {
        console.error("GET /now refresh failed — keeping the last-painted queue", err);
      }
    }

    /**
     * Re-fetches GET /stations to repaint every dial-card row (Decision 21). Guarded against
     * overlapping callers: stations advancing together on the engine side each publish their own
     * item_started, and without this guard every one of them would fire its own concurrent,
     * functionally-identical GET /stations. A call that lands mid-fetch is coalesced into a single
     * trailing re-fetch once the in-flight one settles, rather than either stacking a second request
     * or being silently dropped.
     */
    async refreshStations() {
      if (this.stationsRefreshInFlight) {
        this.stationsRefreshQueued = true;
        return;
      }
      this.stationsRefreshInFlight = true;
      try {
        const response = await this.api.getStations();
        this.applyStationsUpdate(projectStations(response));
      } catch (err) {
        console.error("GET /stations refresh after item_started failed — keeping the last-known rows", err);
      } finally {
        this.stationsRefreshInFlight = false;
      }
      if (this.stationsRefreshQueued) {
        this.stationsRefreshQueued = false;
        await this.refreshStations();
      }
    }

    /**
     * Repaints every station row from a fresh GET /stations without moving what the user is looking
     * at: the browsed station is re-matched by name (never by index, in case station order/config
     * changed) and only its content is refreshed — a station advancing on the far end of the dial must
     * never move the main panel or the dial/knob selection.
     *
     * `stations` (a fresh `projectStations()` result) replaces `this.stations` wholesale —
     * `/stations` carries every station's own `upcoming` alongside `current`, so the payload is
     * authoritative for the whole row including the Playlist Editor queue. (An earlier
     * `mergeStationRefresh` step existed only because `/stations` lacked `upcoming`, and a plain
     * replacement back then blanked the queue on every `item_started`.)
     *
     * Also refreshes `transmitterTuned`/`transmitterStationName` from this same payload's per-station
     * `tuned` flags, same as `loadStations()` already does at boot from the very same endpoint — see
     * that method. `/stations` is as authoritative for "who's tuned" as `GET /now`/the SSE snapshot are;
     * keeping this in sync here (rather than leaving it solely to the snapshot, which the server only
     * re-sends on (re)connect, not on every retune) closes the gap where another tab's retune would
     * otherwise go unnoticed here until this tab's next reconnect. It can't fight the snapshot path:
     * both read the same server-side truth, so whichever settles last simply reflects the more current
     * state — and both feed the same `syncTuneButton()`, which reads `transmitterTuned` directly rather
     * than a separate local toggle, so a retune from another tab flips this tab's TUNE IN/TUNE OUT
     * control too.
     */
    applyStationsUpdate(stations) {
      // Reconciles every station's DJ-break log against this same refresh (Decision 21 fires this on
      // every item_started, tuned or not) — see reconcileStationDjLogs's doc comment on why this must
      // be idempotent against a repeated, still-current break rather than re-appending it.
      const reconciled = reconcileStationDjLogs(stations, this.djLogsByName);
      this.djLogsByName = reconciled.djLogsByName;
      const withTalk = reconciled.stations;
      STATIONS = withTalk; // module-level — see the STATIONS declaration for why

      const tunedIndex = withTalk.findIndex(station => station.tuned);
      this.transmitterTuned = tunedIndex !== -1;
      this.transmitterStationName = this.transmitterTuned ? withTalk[tunedIndex].name : null;
      this.onMic = reduceOnMicForTunedState(this.onMic, this.transmitterTuned);
      this.micClipDurationMs = this.onMic ? this.micClipDurationMs : null;

      if (withTalk.length === 0) {
        this.stations = withTalk;
        this.stationList.render(withTalk);
        this.renderEmptyState();
        this.syncTuneButton();
        this.syncMicCaption();
        return;
      }

      const browsedName = this.stations[this.active]?.name;
      this.stations = withTalk;
      const matched = withTalk.findIndex(station => station.name === browsedName);
      this.active = matched !== -1 ? matched : Math.min(this.active, withTalk.length - 1);

      this.view.render(this.stations[this.active]);
      this.status.setStation(this.stations[this.active]);
      this.stationList.render(this.stations, { browsedName: this.stations[this.active].name });
      this.syncTuneButton();
      this.syncMicCaption();
    }

    applyNowToStation(now) {
      if (!now.tuned || now.station_name === null) {
        return;
      }
      const index = this.stations.findIndex(station => station.name === now.station_name);
      if (index === -1) {
        return; // tuned to a station this dial doesn't know about (a boot-time race, or a config change since load) — nothing to paint
      }

      this.stations[index].current = projectProgramItem(now.current);
      this.stations[index].upNext = projectQueue(now.upcoming);
      if (index === this.active) {
        this.view.render(this.stations[index]);
      }
    }

    /** Defaults the browsed view to whatever's tuned, until the user explicitly browses elsewhere via the dial/knob. */
    followTuned() {
      if (this.userBrowsed || !this.transmitterTuned) {
        return;
      }
      const index = this.stations.findIndex(station => station.name === this.transmitterStationName);
      if (index !== -1) {
        this.renderStation(index);
      }
    }

    renderStation(index, { wrap = false } = {}) {
      const count = this.stations.length;
      if (count === 0) {
        return;
      }
      const next = wrap
        ? ((index % count) + count) % count
        : Math.max(0, Math.min(count - 1, index));

      if (next !== this.active || !this.painted) {
        this.active = next;
        this.view.render(this.stations[next]);
        this.spectrum.refreshPalette(); // a hue-keyed theme just changed --viz-* under the canvas
        this.painted = true;
      }
      // The history drawer follows the browsed station. Only-on-change, not on every repaint —
      // renderStation runs for pure re-renders too (refreshStations, DJ-log updates), and those
      // must not hammer GET /stations/{station}/aired. Fire-and-forget: the drawer fills in when
      // the response lands, everything above already painted.
      if (this.stations[next].name !== this.historyStationName) {
        this.historyStationName = this.stations[next].name;
        this.loadHistory(this.historyStationName);
      }
      this.dial.select(next);
      this.knob.select(next);
      this.stationList.setBrowsed(this.stations[next].name);
      this.status.setStation(this.stations[next]);
      // Whether TUNE IN is enabled depends on *which* station is browsed (planTuneAction needs a
      // browsedStationName) — every browse must re-evaluate it, purely to update the button's
      // enabled/disabled state and its visible reason. This never calls api.tune()/api.tuneOut()
      // itself; see syncTuneButton/handleTuneClick.
      this.syncTuneButton();
      // Same reasoning for the on-mic caption: browsing to/away from the tuned station must flip it
      // immediately, not wait for the next tts_break/tts_break_end — see syncMicCaption.
      this.syncMicCaption();
    }

    /** Dial/knob/station-row browsing — local-only selection, never a transmitter retune (POST /tune is handleTuneClick's job). */
    tuneTo(index, opts = {}) {
      this.userBrowsed = true;
      this.renderStation(index, opts);
    }

    bindTransport() {
      this.tuneButton = byId("tuneBtn");
      this.tuneLabel = byId("tuneLabel");
      this.tuneStatusEl = byId("tuneStatus");
      this.targetsRefreshBtn = byId("targetsRefreshBtn");

      // The ONLY click handler in this file that may call api.tune()/api.tuneOut() — see
      // handleTuneClick's doc comment and the spec's "selecting never calls /tune" guard test.
      this.tuneButton.addEventListener("click", () => this.handleTuneClick());
      this.targetsRefreshBtn.addEventListener("click", () => this.loadTargets());
    }

    /**
     * The single call site of api.tune()/api.tuneOut() in this file (see the wiring test in
     * AuxRadio.Server.WebTest that pins exactly that). Computes `planTuneAction()` fresh on every
     * click — never trusts a stale disabled state — and bails out on `"none"` (nothing selected/
     * browsed, or a request already in flight) without touching the network at all.
     */
    async handleTuneClick() {
      const plan = planTuneAction({
        transmitterTuned: this.transmitterTuned,
        transmitterStationName: this.transmitterStationName,
        browsedStationName: this.stations[this.active]?.name ?? null,
        selectedTarget: this.targetPicker.selectedTarget,
        inFlight: this.tuneInFlight,
      });

      if (plan.action === "none") {
        return;
      }

      this.tuneInFlight = true;
      this.tuneInFlightAction = plan.action; // remembered purely for syncTuneButton's in-flight label — see its doc comment
      this.tuneError = null;
      this.syncTuneButton();

      try {
        if (plan.action === "tune") {
          const state = await this.api.tune(plan.args.station, plan.args.target);
          this.applyTransmitterState(state);
          // TransmitterStateResponse carries no program items — without this refresh the Up-next
          // queue stays empty until the next item_started (a whole track away). GET /now has the
          // current+upcoming items for the station we just tuned; paint them immediately.
          await this.refreshTunedNow();
        } else {
          const result = await this.api.tuneOut();
          this.applyTransmitterState(result.state);
          // "was_not_tuned" isn't an error — the tune is cleared either way. Only "stop_failed"
          // leaves a speaker audibly playing, which the caller has to be told about (see
          // TuneOutResponse's doc comment) rather than reading it off a server log.
          if (result.outcome === "stop_failed") {
            this.tuneError = result.stop_failure_reason ?? "Couldn't stop the speaker — it may still be playing.";
          }
        }
      } catch (err) {
        // err.message is already ApiRequestError's best-effort human text — TuneErrorResponse.reason
        // when the server sent one (see api.js's messageFor), a generic status line otherwise.
        // console.error alone would bury this; the whole point of surfacing it is that the user can
        // act on it.
        console.error("Tune action failed", err);
        this.tuneError = err.message;
      } finally {
        this.tuneInFlight = false;
        this.tuneInFlightAction = null;
        this.syncTuneButton();
      }
    }

    /**
     * Applies a TransmitterStateResponse (from a successful POST /tune or POST /tune/out) to local
     * state and repaints immediately — the ON AIR marker on the station rows (task 8) must move as
     * soon as the response lands, not wait for the next item_started/SSE snapshot.
     */
    applyTransmitterState(state) {
      this.transmitterTuned = state.tuned;
      this.transmitterStationName = state.tuned ? state.station_name : null;
      this.onMic = reduceOnMicForTunedState(this.onMic, this.transmitterTuned);
      this.micClipDurationMs = this.onMic ? this.micClipDurationMs : null;
      this.targetPicker.syncTuned(state.tuned ? state.target : null);
      this.stations.forEach(station => {
        station.tuned = this.transmitterTuned && station.name === this.transmitterStationName;
      });
      this.stationList.paintStates();
      this.syncMicCaption();
    }

    clearTuneError() {
      this.tuneError = null;
      this.syncTuneButton();
    }

    /**
     * Re-derives and repaints the "on mic" caption (HostMic.cutIn()/release()) from two inputs —
     * whether a break is actually airing on the tuned station (`this.onMic`, see
     * reduceOnMic/reduceOnMicForTunedState) and whether the browsed station IS the tuned one
     * (shouldShowMicCaption, console-state.js) — never from `this.onMic` alone. Called on every path
     * that can change either input: the tts_break/tts_break_end/track-item_started events (via
     * applyEvent), browsing to a different station (renderStation), and every tuned-state change
     * (loadStations/applySnapshot/applyStationsUpdate/applyTransmitterState) — a user parked on a
     * station that isn't tuned must never see "Host on mic" just because something else, elsewhere, is
     * mid-break.
     */
    syncMicCaption() {
      const show = shouldShowMicCaption({
        onMic: this.onMic,
        browsedStationName: this.stations[this.active]?.name ?? null,
        tunedStationName: this.transmitterStationName,
      });
      if (show) {
        this.mic.cutIn(this.micClipDurationMs);
      } else {
        this.mic.release();
      }
    }

    /**
     * Repaints the TUNE IN/TUNE OUT control from `planTuneAction()` — enabled/disabled, its label,
     * and the reason line (`#tuneStatus`): a disabled reason when nothing is selected/browsed, or a
     * surfaced TuneErrorResponse/stop_failure_reason after a failed attempt. Called on every event
     * that could change what the plan would be: boot, browsing, target selection/refresh, a tune
     * attempt starting/finishing, and any server-confirmed tuned-state change (this tab's own tune,
     * another tab's retune relayed through applyStationsUpdate/applySnapshot).
     *
     * The button's own look/label is driven by `plan.action`, never directly by `this.transmitterTuned`
     * — those two only agree when the browsed station happens to be the tuned one. Browsing a
     * *different* station while something else is on air must read "Tune in" (clicking it retunes to
     * what's browsed), not "Tuned in" — the label would otherwise lie about what the click does. See
     * `document.body.dataset.tuned`/`spectrum.active` below for the one place this method still cares
     * about the raw transmitter state directly: the ON AIR glow/spectrum reflect what's actually
     * broadcasting, independent of what's browsed, and stay task 8's concern.
     */
    syncTuneButton() {
      const plan = planTuneAction({
        transmitterTuned: this.transmitterTuned,
        transmitterStationName: this.transmitterStationName,
        browsedStationName: this.stations[this.active]?.name ?? null,
        selectedTarget: this.targetPicker.selectedTarget,
        inFlight: this.tuneInFlight,
      });

      // planTuneAction always reports "none" while in flight (its own guard) — tuneInFlightAction
      // remembers which request that "none" is standing in for, purely so the in-flight label can
      // still say "Tuning out…" vs "Tuning in…" instead of collapsing both to one generic string.
      const willTuneOut = this.tuneInFlight
        ? this.tuneInFlightAction === "tune_out"
        : plan.action === "tune_out";

      this.tuneButton.classList.toggle("tuned", willTuneOut);
      this.tuneButton.disabled = plan.action === "none";
      this.tuneLabel.textContent = this.tuneInFlight
        ? (willTuneOut ? "Tuning out…" : "Tuning in…")
        : (willTuneOut ? "Tune out" : "Tune in");

      const message = this.tuneError ?? plan.disabledReason ?? "";
      this.tuneStatusEl.textContent = message;
      this.tuneStatusEl.classList.toggle("error", Boolean(this.tuneError));

      document.body.dataset.tuned = this.transmitterTuned ? "on" : "off";
      this.spectrum.active = this.transmitterTuned;
    }

    bindShortcuts() {
      document.addEventListener("keydown", event => {
        const typing = event.target instanceof HTMLElement
          && (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName));
        if (typing || event.metaKey || event.ctrlKey || event.altKey) {
          return;
        }
        if (event.key === "t" || event.key === "T") {
          this.themes.cycle();
        }
      });
    }

    /**
     * The other half of the reconnect-on-return fix (the watchdog inside createEventsStream is the
     * first half): a backgrounded tab is exactly where a mobile browser is most likely to freeze the
     * page for minutes without ever tearing down the EventSource, so returning to it shouldn't have
     * to wait for the watchdog's own next tick. `visibilitychange` fires every time the tab regains
     * focus, so it's staleness-guarded the same way the watchdog is — kickStreamIfStale() only forces
     * a reconnect when the last frame is actually old enough to be suspicious, so a quick tab flip on
     * a live connection never churns the stream.
     *
     * `pageshow` is the one case that guard must NOT apply to: a page restored from the back/forward
     * cache (`event.persisted === true`) resumes with whatever EventSource object it froze with, and
     * that object is dead regardless of how fresh `lastFrameAt` still looks — the freeze itself never
     * advanced the clock the staleness check reads. A non-bfcache `pageshow` (the normal case, right
     * after a fresh navigation) behaves exactly like `visibilitychange` and gets the same guard.
     */
    bindVisibility() {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          this.kickStreamIfStale();
          this.refreshWeatherIfBooted();
        }
      });

      window.addEventListener("pageshow", event => {
        this.refreshWeatherIfBooted();
        if (event.persisted) {
          this.events?.kick();
          return;
        }
        this.kickStreamIfStale();
      });
    }

    /**
     * The chip's half of the return-from-background repair. A frozen tab's interval never fired
     * while it was away, so the reading on screen is as old as the freeze — and unlike the program
     * panels, nothing else repaints it. Guarded on `consoleBooted` because both listeners are bound
     * in the constructor: without it, tab-flipping in front of a blocking setup wizard would start
     * issuing reads against an install that has nothing configured yet.
     */
    refreshWeatherIfBooted() {
      if (this.consoleBooted) {
        this.refreshWeather();
      }
    }

    /** this.events is only set once connectEvents() has run — still null while the setup wizard is blocking boot. */
    kickStreamIfStale() {
      if (!this.events) {
        return;
      }
      if (isStreamStale(this.events.getLastFrameAt(), Date.now())) {
        this.events.kick();
      }
    }
  }

  /**
   * Registers the service worker (wwwroot/sw.js) — what makes the console installable, and what
   * gives an installed one a shell that survives a dead LAN.
   *
   * The `in navigator` guard is not defensive boilerplate, it is the normal path: service workers
   * require a secure context, and this console is usually served over plain http on a LAN IP,
   * where `navigator.serviceWorker` is simply undefined. Without the guard every phone that opens
   * the console today would throw here. The whole feature is expected to evaporate silently on
   * that origin and take effect on http://localhost or behind whatever TLS the deployment grows.
   *
   * Deferred to `load` so registration never competes with the console's own boot fetches, and
   * the rejection is swallowed: a worker that won't install must not look like a broken console.
   */
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
      return;
    }
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(err => {
        console.debug("[sw] registration failed:", err);
      });
    });
  }

  new RadioApp();
  registerServiceWorker();
})();
