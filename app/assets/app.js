"use strict";

// ---- persistent settings (native bridge in-app, localStorage in a browser) ----
const store = {
  get(k, d = "") {
    try { return window.Android ? Android.getPref(k, d) : (localStorage.getItem(k) ?? d); }
    catch (e) { return d; }
  },
  set(k, v) {
    try { window.Android ? Android.setPref(k, v) : localStorage.setItem(k, v); }
    catch (e) {}
  }
};
const hasNative = !!window.Android;

// The native shell appends ?tv=1 when the device reports itself a television.
// A TV has no pointer and many sets overscan, so the UI switches to visible
// D-pad focus, 10-foot type and edge-safe padding.
const IS_TV = new URLSearchParams(location.search).has("tv");
if (IS_TV) document.documentElement.classList.add("tv");
function toast(m) { try { if (window.Android) Android.toast(m); else console.log(m); } catch (e) {} }

// species cache keyed by event id, so the gallery can show known IDs
const speciesCache = JSON.parse(store.get("speciesCache", "{}") || "{}");
function rememberSpecies(id, name) {
  speciesCache[id] = name;
  store.set("speciesCache", JSON.stringify(speciesCache));
}

const $ = sel => document.querySelector(sel);
const el = (tag, props = {}, kids = []) => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  for (const k of [].concat(kids)) n.append(k);
  return n;
};
const DEFAULT_CAPTURE_URL = "https://birdfy.k8s.dnavinci.com";
const captureBase = () => {
  const o = store.get("captureUrl", "").trim().replace(/\/$/, "");
  if (o) return o;
  // Served from the sidecar in a desktop/phone browser: use same origin, so the
  // same PWA works everywhere with no configuration. The Android APK runs from
  // file://, so it falls back to the cluster copy unless Settings overrides it.
  if (location.protocol === "http:" || location.protocol === "https:") return location.origin;
  return DEFAULT_CAPTURE_URL;
};
const mediaUrl = (date, file) => `${captureBase()}/api/media/${date}/${encodeURIComponent(file)}`;

// ---- view switching ----
let currentView = "gallery";
function show(view) {
  currentView = view;
  for (const v of ["gallery", "detail", "settings"]) $("#" + v).hidden = (v !== view);
}

// The remote's Back key. MainActivity asks here first and only leaves the app
// when this returns false, so Back walks detail -> gallery instead of quitting.
window.goBack = function () {
  if (currentView === "gallery") return false;
  show("gallery");
  loadGallery();
  return true;
};
document.querySelectorAll("[data-back]").forEach(b => b.onclick = () => { show("gallery"); loadGallery(); });
$("#settingsBtn").onclick = () => show("settings");
$("#refreshBtn").onclick = () => loadGallery();

// ---- gallery ----
async function loadGallery() {
  show("gallery");
  const base = captureBase();
  const status = $("#status"), days = $("#days");
  days.innerHTML = "";
  if (!base) { status.textContent = "Set your capture server URL in Settings."; return; }
  status.textContent = "Loading…";
  try {
    const dayList = await fetchJson(`${base}/api/days`);
    if (!dayList.length) { status.textContent = ""; days.append(el("div", { className: "empty", textContent: "No events yet. Wave at the feeder." })); return; }
    status.textContent = "";
    for (const date of dayList.sort().reverse()) {
      const events = await fetchJson(`${base}/api/events/${date}`).catch(() => []);
      if (!events.length) continue;
      const grid = el("div", { className: "grid" });
      // newest event first within each day (reverse-chronological scroll)
      for (const ev of events.slice().reverse()) grid.append(eventCard(date, ev));
      days.append(el("div", { className: "day" }, [el("h2", { textContent: prettyDay(date) }), grid]));
    }
    if (!days.children.length) days.append(el("div", { className: "empty", textContent: "No events yet." }));
    // Give the remote a starting point: with nothing focused, the first D-pad
    // press has nowhere to go from.
    if (IS_TV) { const first = days.querySelector(".card"); if (first) first.focus(); }
  } catch (e) {
    status.textContent = "Can't reach the capture server. Check the URL and that you're on the LAN.";
  }
}

function eventCard(date, ev) {
  // Design B: prefer the species the backend already resolved for this event
  // (from nvts /event/list, keyed by event id); fall back to local cache.
  const sp = ev.species || speciesCache[ev.event_id];
  const img = el("img", { loading: "lazy", src: ev.thumbnail ? mediaUrl(date, ev.thumbnail) : "" });
  img.onerror = () => { img.style.visibility = "hidden"; };
  const cap = el("div", { className: "cap" }, [
    el("span", { className: "sp", textContent: sp || "—" }),
    el("span", { className: "tm", textContent: hhmm(ev.time) })
  ]);
  const card = el("div", { className: "card", tabIndex: 0 }, [img, cap]);
  card.setAttribute("role", "button");
  const open = () => openDetail(date, ev);
  card.onclick = open;
  // A TV remote has no pointer, so a click handler alone makes the card
  // unreachable: it needs to take D-pad focus and fire on the centre key.
  // Some devices deliver that as keyCode 23 rather than Enter.
  card.onkeydown = e => {
    if (e.key === "Enter" || e.keyCode === 13 || e.keyCode === 23) { e.preventDefault(); open(); }
  };
  // Keep the focused card on screen as focus walks the grid.
  card.onfocus = () => card.scrollIntoView({ block: "nearest" });
  return card;
}

// Event ids come from the feeder's upload path and species names from a remote
// recogniser, so these build text nodes rather than assigning innerHTML.
function showSpecies(elm, name, confidence) {
  elm.textContent = "";
  elm.append(document.createTextNode("Species: "), el("b", { textContent: name }));
  if (confidence != null) {
    elm.append(document.createTextNode(" "),
               el("span", { className: "muted", textContent: `(${confidence}%)` }));
  }
}

function showStatus(elm, text) {
  elm.textContent = "";
  elm.append(el("span", { className: "muted", textContent: text }));
}

// ---- detail ----
function openDetail(date, ev) {
  show("detail");
  const body = $("#detailBody");
  body.innerHTML = "";
  const base = captureBase();

  const poster = ev.thumbnail ? mediaUrl(date, ev.thumbnail) : "";
  const videoUrl = `${base}/api/event/${date}/${encodeURIComponent(ev.event_id)}/video.mp4`;
  const video = el("video", { controls: true, playsInline: true, preload: "metadata", hidden: true });
  video.poster = poster;
  // WebView's own control bar is not reachable by D-pad, so on a remote the
  // centre key has to drive playback directly.
  video.tabIndex = 0;
  video.onkeydown = e => {
    if (e.key === "Enter" || e.keyCode === 13 || e.keyCode === 23) {
      e.preventDefault();
      if (video.paused) playBig(video); else video.pause();
    }
  };
  const hero = el("img", { className: "hero", src: poster }); // shown until we know video exists
  // Cheap HEAD probe: show the player only if the server can produce an MP4.
  fetch(videoUrl, { method: "HEAD" }).then(r => {
    if (r.ok) {
      video.src = videoUrl; video.hidden = false; hero.hidden = true;
      // On a TV the video is the point of the screen: put focus on it so the
      // centre key works without hunting for it first.
      if (IS_TV) video.focus();
    }
  }).catch(() => {});

  const meta = el("div", { className: "meta" });
  meta.append(document.createTextNode(fmtTime(ev.time)), el("br"),
              document.createTextNode("event "),
              el("code", { textContent: ev.event_id || "" }));
  if (ev.segments) {
    meta.append(el("br"), document.createTextNode(`${ev.segments.length} segment(s)`));
  }

  const species = el("div", { className: "species" });
  const known = ev.species || speciesCache[ev.event_id];
  if (known) showSpecies(species, known);
  else showStatus(species, "Not identified yet.");

  const idBtn = el("button", { className: "primary", textContent: "Identify species" });
  idBtn.onclick = () => identify(date, ev, species, idBtn);

  body.append(video, hero, meta, species, el("div", { className: "row" }, [idBtn]));
}

// On a television, playback belongs fullscreen rather than in a page-width box.
// Fullscreen is requested before play() so the gesture still counts, and failure
// is non-fatal: playback continues inline if the host will not grant it.
function playBig(video) {
  if (IS_TV) {
    const req = video.requestFullscreen || video.webkitRequestFullscreen
             || video.webkitEnterFullscreen;
    if (req) { try { req.call(video); } catch (e) {} }
  }
  const p = video.play();
  if (p && p.catch) p.catch(() => {});
}

// ---- species recognition (config-driven; contract filled once captured) ----
// On demand: the sidecar sends this one thumbnail to the recogniser and caches
// the result. Nothing leaves the LAN unless you tap this.
async function identify(date, ev, speciesEl, btn) {
  btn.disabled = true; btn.textContent = "Identifying…";
  try {
    const r = await fetch(`${captureBase()}/api/identify/${date}/${encodeURIComponent(ev.event_id)}`,
                          { method: "POST" });
    const data = await r.json();
    if (r.ok && data.species) {
      showSpecies(speciesEl, data.species, data.confidence);
      rememberSpecies(ev.event_id, data.species);
    } else {
      showStatus(speciesEl, data.error || "No bird detected");
    }
  } catch (e) {
    showStatus(speciesEl, `Couldn't reach the recogniser: ${e.message}`);
  } finally {
    btn.disabled = false; btn.textContent = "Identify species";
  }
}

// ---- settings ----
const SETTING_KEYS = ["captureUrl", "ntfyUrl", "ntfyTopic", "ntfyToken"];
function loadSettings() {
  const f = $("#settingsForm");
  for (const k of SETTING_KEYS) if (f[k]) f[k].value = store.get(k, "");
}
$("#settingsForm").onsubmit = e => {
  e.preventDefault();
  const f = e.target;
  for (const k of SETTING_KEYS) if (f[k]) store.set(k, f[k].value.trim());
  toast("Saved");
  show("gallery"); loadGallery();
};

// ---- watch toggle (native ntfy service) ----
function syncWatchBtn() {
  // Background watch is an Android foreground service reached over the WebView
  // bridge. In a browser there is no bridge, so the control can never do
  // anything but explain itself -- hide it rather than show a dead toggle.
  if (!hasNative) { $("#watchBtn").hidden = true; return; }
  const on = hasNative && (() => { try { return Android.isWatching(); } catch (e) { return false; } })();
  const b = $("#watchBtn");
  b.textContent = "Watch: " + (on ? "on" : "off");
  b.classList.toggle("on", !!on);
}
$("#watchBtn").onclick = () => {
  if (!hasNative) { toast("Background watch needs the installed app"); return; }
  const on = (() => { try { return Android.isWatching(); } catch (e) { return false; } })();
  if (on) Android.stopWatch(); else {
    if (!store.get("ntfyUrl") || !store.get("ntfyTopic")) { show("settings"); toast("Set ntfy server + topic first"); return; }
    Android.startWatch();
  }
  setTimeout(syncWatchBtn, 300);
};

// ---- notification deep-link: body is "date/eventId" ----
window.openEvent = async function (combined) {
  try {
    const [date, ...rest] = combined.split("/");
    const eventId = rest.join("/");
    const events = await fetchJson(`${captureBase()}/api/events/${date}`);
    const ev = events.find(e => e.event_id === eventId);
    if (ev) openDetail(date, ev); else { show("gallery"); loadGallery(); }
  } catch (e) { show("gallery"); loadGallery(); }
};

// ---- helpers ----
async function fetchJson(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
function prettyDay(d) {
  try {
    const dt = new Date(d + "T00:00:00");
    return dt.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  } catch (e) { return d; }
}
function hhmm(t) { try { return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } }
function fmtTime(t) { try { return new Date(t).toLocaleString(); } catch (e) { return t || ""; } }

// ---- boot ----
loadSettings();
syncWatchBtn();
const pending = hasNative ? (() => { try { return Android.takePendingEvent(); } catch (e) { return ""; } })() : "";
if (pending) window.openEvent(pending); else loadGallery();
