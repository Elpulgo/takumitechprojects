/* Stands in for the AUX Radio server when the console is shown as a picture on the product page:
   answers its API with sample data and holds the clock still. Loaded before the console's own
   module. The frame's hash picks what is shown: #<theme>[.<mobile tab>]. */
(() => {
  "use strict";

  const [theme, startTab] = (location.hash.slice(1) || "console-dark").split(".");
  const readItem = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key) {
    return key === "aux-theme-v2" ? theme : readItem.call(this, key);
  };

  // Stop time: each timer fires once, which paints the progress bars, and there are
  // only enough animation frames to draw the spectrum. Those run on timers, because browsers
  // hold real ones back until the picture scrolls into view.
  const booted = Date.now();
  Date.now = () => booted;
  window.setInterval = callback => setTimeout(callback, 1500);
  let frames = 60;
  window.requestAnimationFrame = callback => (frames-- > 0 ? setTimeout(callback, 0) : 0);
  const still = document.createElement("style");
  still.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; }";
  document.head.append(still);

  const track = (name, artist, seconds) => ({ name, artist, ms: seconds * 1000 });
  const say = script => ({ script, ms: 0 });

  const DIAL = [
    {
      name: "Default", dj: "AUX", avatar: "midnight-oscillator", alwaysOn: true, offset: 95,
      persona: "Steady, familiar rotation. Calm, low-key delivery.",
      program: [
        track("Teardrop", "Massive Attack", 330),
        say("Whatever you're doing right now, Midnight City is about to make it roughly forty percent better. That's science. M83, take it away."),
        track("Midnight City", "M83", 243),
        track("Digital Love", "Daft Punk", 301),
        say("I flipped a coin between two songs earlier and Paper Planes by M.I.A. won. Best coin flip I've made all week."),
        track("Paper Planes", "M.I.A.", 205),
        track("Time to Pretend", "MGMT", 261),
      ],
    },
    {
      name: "Morning Show", dj: "Sunny", avatar: "dawn-chorus", offset: 140,
      activation: { weekdays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], start_time: "07:30" },
      persona: "Upbeat morning briefing: weather, then familiar tracks.",
      program: [
        track("Lovely Day", "Bill Withers", 254),
        say("Coming right up: Earth, Wind & Fire, September. Turn it up a notch. Your neighbors will understand. Probably."),
        track("September", "Earth, Wind & Fire", 215),
        track("Golden", "Jill Scott", 231),
        say("If this next one doesn't get your head nodding, check your pulse. Move On Up by Curtis Mayfield, incoming."),
        track("Move On Up", "Curtis Mayfield", 534),
      ],
    },
    {
      name: "Deep Cuts", dj: "Vera", avatar: "crate-digger", alwaysOn: true, offset: 60,
      persona: "Curious crate-digger. Places an unfamiliar track next to something you already know.",
      program: [
        track("No One Knows", "Queens of the Stone Age", 278),
        say("Next track is Figure It Out. Some songs you listen to, some songs you feel. This one's the second kind."),
        track("Figure It Out", "Royal Blood", 184),
        track("Gold on the Ceiling", "The Black Keys", 224),
        track("Hurricane", "Bob Dylan", 513),
      ],
    },
    {
      name: "Orbit", dj: "Slim Orbit", avatar: "orbit-diver", alwaysOn: true, offset: 175,
      persona: "Orbits around the world in search for the perfect track",
      program: [
        track("Eple", "Röyksopp", 216),
        track("Destroy Everything You Touch", "Ladytron", 276),
        say("Big one coming. Kiasmos. Looped. That's it. That's the announcement."),
        track("Looped", "Kiasmos", 351),
        track("Inspector Norse", "Todd Terje", 400),
      ],
    },
  ];

  // Each program loops. Slots are numbered without end, so ids stay unique across laps.
  DIAL.forEach((station, s) => {
    station.lap = station.program.reduce((sum, item) => sum + item.ms, 0);
    station.origin = booted - station.offset * 1000 - station.lap; // one lap already aired
    station.at = slot => {
      const count = station.program.length;
      const lap = Math.floor(slot / count);
      const index = slot % count;
      const before = station.program.slice(0, index).reduce((sum, item) => sum + item.ms, 0);
      const item = station.program[index];
      const isBreak = item.script !== undefined;
      return {
        kind: isBreak ? "tts_break" : "track",
        title: isBreak ? item.script.slice(0, 80) : `${item.name} — ${item.artist}`,
        track_id: isBreak ? null : `${s}-${index}`,
        track_name: isBreak ? null : item.name,
        artist_name: isBreak ? null : item.artist,
        album_name: null,
        scheduled_at: new Date(station.origin + lap * station.lap + before).toISOString(),
        duration_ms: isBreak ? null : item.ms,
        clip_duration_ms: isBreak ? 9000 : null,
        script: isBreak ? item.script : null,
        program_item_id: (s + 1) * 100000 + slot,
      };
    };
    station.slot = () => {
      const elapsed = Date.now() - station.origin;
      let left = elapsed % station.lap;
      let index = 0;
      while (left >= station.program[index].ms) {
        left -= station.program[index].ms;
        index += 1;
      }
      return Math.floor(elapsed / station.lap) * station.program.length + index;
    };
  });

  const room = name => ({ label: name, target: { kind: "room", room_name: name, device_name: null, group_name: null } });
  const tuned = { station: "Default", target: room("Kitchen").target };

  const upcoming = station => {
    const slot = station.slot();
    return [1, 2, 3, 4, 5].map(step => station.at(slot + step));
  };
  const summary = station => ({
    name: station.name,
    active: true,
    tuned: tuned.station === station.name,
    always_on: Boolean(station.alwaysOn),
    activation: station.activation ?? null,
    current: station.at(station.slot()),
    upcoming: upcoming(station),
    dj_name: station.dj,
    persona: station.persona,
    avatar_url: `assets/avatars/${station.avatar}.svg`,
  });
  const now = () => {
    const station = DIAL.find(entry => entry.name === tuned.station);
    return {
      as_of: new Date().toISOString(),
      tuned: true,
      station_name: station.name,
      target_description: tuned.target.room_name,
      target: tuned.target,
      current: station.at(station.slot()),
      upcoming: upcoming(station),
    };
  };

  const routes = {
    "GET /now": now,
    "GET /stations": () => ({ stations: DIAL.map(summary) }),
    "GET /weather": () => ({ as_of: new Date().toISOString(), available: true, condition: "cloudy", temperature_c: 13, location: "Stockholm" }),
    "GET /health": () => ({ status: "ok" }),
    "GET /setup/status": () => ({
      spotify: { state: "connected" }, sonos: { state: "connected" },
      chatterbox: { configured: true, reachable: true }, voice_clips: { enabled: true },
      stations: { configured: DIAL.length, currently_active: DIAL.length },
    }),
    "GET /targets": () => ({
      sonos: {
        state: "connected",
        targets: [room("Kitchen"), room("Living Room"), room("Office"),
          { label: "Everywhere", target: { kind: "everywhere", room_name: null, device_name: null, group_name: null } }],
      },
      connect: {
        state: "connected",
        targets: [{ label: "Phone", target: { kind: "device", room_name: null, device_name: "Phone", group_name: null } }],
      },
    }),
  };

  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

  window.fetch = async (url, init = {}) => {
    const path = decodeURIComponent(String(url).split("?")[0]);
    const aired = /^\/stations\/(.+)\/aired$/.exec(path);
    if (aired) {
      const station = DIAL.find(entry => entry.name === aired[1]);
      const slot = station.slot();
      const items = [1, 2, 3, 4, 5].map(step => station.at(slot - step)).filter(item => item.scheduled_at);
      return json({ station: station.name, items });
    }
    const route = routes[`${init.method ?? "GET"} ${path}`];
    return route ? json(route()) : json({ reason: "Not part of this demo" }, 404);
  };

  window.EventSource = class extends EventTarget {
    constructor() {
      super();
      setTimeout(() => {
        this.dispatchEvent(new Event("open"));
        this.dispatchEvent(new MessageEvent("snapshot", { data: JSON.stringify(now()) }));
      }, 0);
    }

    close() {}
  };

  // Placeholder sleeves: real cover art belongs to its labels.
  const sleeve = id => {
    const seed = [...id].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7);
    const palettes = [
      ["#16324f", "#f2a541", "#e4572e"], ["#2b2d42", "#ef8354", "#f7e7ce"], ["#7a1e48", "#f6c28b", "#2f9c95"],
      ["#0f4c5c", "#fb8b24", "#e8e1d0"], ["#d8472b", "#f4d35e", "#1d2f4d"], ["#3d2c5e", "#e86a92", "#f7e4be"],
    ];
    const [ground, main, spark] = palettes[seed % palettes.length];
    const forms = [
      `<circle cx="200" cy="230" r="120" fill="${main}"/><path d="M0 270h400v130H0z" fill="${spark}"/><path d="M0 300h400M0 330h400M0 360h400" stroke="${ground}" stroke-width="10"/>`,
      [150, 118, 86, 54, 22].map((r, i) => `<circle cx="260" cy="150" r="${r * 1.5}" fill="${i % 2 ? ground : i === 4 ? spark : main}"/>`).join(""),
      `<path d="M0 400L150 90l110 200 50-80 90 190z" fill="${main}"/><path d="M150 90l110 200-60 110H150z" fill="${ground}" opacity=".35"/><circle cx="310" cy="95" r="42" fill="${spark}"/>`,
      `<path d="M0 0h200v200H0zM200 200h200v200H200z" fill="${main}"/><path d="M200 200A200 200 0 0 1 400 0v200z" fill="${spark}"/><path d="M200 200A200 200 0 0 1 0 400V200z" fill="${spark}"/>`,
    ];
    return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><path d="M0 0h400v400H0z" fill="${ground}"/>${forms[(seed >> 2) % forms.length]}</svg>`)}`;
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...src,
    set(value) {
      src.set.call(this, String(value).startsWith("/art/") ? sleeve(String(value).slice(5)) : value);
    },
  });

  // The offline shell has no place inside a frame.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register = () => Promise.reject(new Error("off in the demo"));
  }

  window.addEventListener("load", () => {
    if (startTab) {
      document.querySelector(`.mtab[data-tab="${startTab}"]`)?.click();
    }
  });
})();
