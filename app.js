// ---------------------------------------------------------------------------
// Audit Tool — audit a Magic: the Gathering card list one keystroke at a time.
//
// Two screens: paste a list, then walk it card by card. The list is an ordered
// array of line entries; duplicate names stay separate entries at their own
// positions and are never merged, sorted or reordered — at parse time, during
// the audit, or on export.
//
// Scryfall access follows csvtool / pullhelper: one serialized request queue,
// ~100ms between requests, POST /cards/collection in batches of 75, and names
// deduplicated so each one is only ever requested once.
// ---------------------------------------------------------------------------

const CFG = window.AUDIT_TOOL_CONFIG;

const SCRYFALL_COLLECTION = "https://api.scryfall.com/cards/collection";
const SCRYFALL_NAMED = "https://api.scryfall.com/cards/named";
const SCRYFALL_CARD_NAMES = "https://api.scryfall.com/catalog/card-names";

const STORE_SESSION = "auditTool.session";
const STORE_NAMES = "auditTool.cardNames";
const STORE_FBLTHP = "auditTool.fblthp";

const els = {};
const ID = (id) => document.getElementById(id);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- app state
const state = {
  entries: [],        // ordered line entries — never merged, never reordered
  index: 0,
  autoAdvance: true,
  done: false,
  dirty: false,       // a quantity was edited, or a card added / removed
  exportArmed: true,  // auto-export fires once per completion
};

let removedStack = [];  // every entry still carrying a tombstone, oldest first
let addOpen = false;
let suggIndex = 0;
let suggList = [];
let cardNames = null;   // Scryfall card-name catalog for the [+] autocomplete
let fblthpUrl = "";     // placeholder image for unresolved names
let nextId = 1;

// name (lowercased front face) -> { img } when found, null when not found.
// Absence means "not looked up yet".
const nameCache = new Map();

// Index of the first entry not yet handed to the resolver.
let resolveCursor = 0;
let pumping = false;

// ------------------------------------------------------- Scryfall transport
// A single serialized queue: every request waits for the one before it, and
// requests are spaced by SCRYFALL_DELAY_MS. Nothing is ever fired in parallel.
let chain = Promise.resolve();
let lastRequestAt = 0;

function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

// Rate-limited, retrying fetch (from pullhelper). Retries 429/503 and network
// errors with backoff. Returns the Response (including 404), or null if it
// keeps failing.
async function scryfallFetch(url, opts = {}, tries = 5) {
  for (let attempt = 0; attempt < tries; attempt++) {
    const since = Date.now() - lastRequestAt;
    if (since < CFG.SCRYFALL_DELAY_MS) await sleep(CFG.SCRYFALL_DELAY_MS - since);
    lastRequestAt = Date.now();

    let res;
    try {
      res = await fetch(url, { ...opts, headers: { Accept: "application/json", ...(opts.headers || {}) } });
    } catch (e) {
      await sleep(400 * (attempt + 1)); // network hiccup -> back off and retry
      continue;
    }

    if (res.status === 429 || res.status === 503) {
      const retryAfter = parseFloat(res.headers.get("Retry-After"));
      const waitMs = (isNaN(retryAfter) ? 0.5 * (attempt + 1) : retryAfter) * 1000 + 250;
      await sleep(waitMs);
      continue;
    }
    return res; // 200, 404, etc. — caller decides
  }
  return null;
}

// A card's image at the configured size, front face for double-faced cards.
function cardImageAt(card, size) {
  const uris = card.image_uris;
  if (uris && uris[size]) return uris[size];
  for (const f of card.card_faces || []) {
    if (f.image_uris && f.image_uris[size]) return f.image_uris[size];
  }
  return "";
}

const cardImage = (card) => cardImageAt(card, CFG.IMAGE_SIZE);

// Compare names ignoring case, accents and punctuation, so a name that comes
// back under a slightly different canonical spelling still matches.
const loose = (s) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Index a card under its own name and each face name (DFCs / splits), so a
// list entry can be matched back to whatever it asked for.
function indexCard(card, loosely) {
  const faces = card.card_faces || [];
  const rec = {
    img: cardImage(card),
    thumb: cardImageAt(card, CFG.THUMB_IMAGE_SIZE),   // stand-in while img loads
    name: card.name,                                  // canonical full name
    face: (faces[0] && faces[0].name) || card.name,   // canonical front face
  };
  const put = (n) => { if (n && !nameCache.get(n.toLowerCase())) nameCache.set(n.toLowerCase(), rec); };
  put(card.name);
  for (const f of faces) put(f.name);
  if (loosely) {
    loosely.set(loose(card.name), rec);
    for (const f of faces) if (f.name) loosely.set(loose(f.name), rec);
  }
}

// Resolve a batch of unique names via POST /cards/collection (75 max).
async function resolveBatch(names) {
  const res = await enqueue(() =>
    scryfallFetch(SCRYFALL_COLLECTION, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: names.map((n) => ({ name: n })) }),
    })
  );

  if (!res || !res.ok) {
    // Even after retries this batch failed — treat the names as unresolved
    // rather than leaving them spinning forever.
    for (const n of names) if (!nameCache.has(n.toLowerCase())) nameCache.set(n.toLowerCase(), null);
    return;
  }

  let data;
  try { data = await res.json(); } catch (e) { data = {}; }
  const byLoose = new Map();
  for (const card of data.data || []) indexCard(card, byLoose);

  // Names in the not_found array are unresolved. There is no fuzzy retry: a
  // misspelling should stay visible as a misspelling.
  const notFound = new Set((data.not_found || []).map((nf) => (nf.name || "").toLowerCase()));
  for (const n of names) {
    const k = n.toLowerCase();
    if (nameCache.has(k)) continue;
    const rec = notFound.has(k) ? undefined : byLoose.get(loose(n));
    nameCache.set(k, rec || null);
  }
}

// ------------------------------------------------------------------ parsing
// Trailing set / collector / finish annotations: "(LEA) 161", "[LEA]", "*F*".
// The bracket rule only fires on 2-6 alphanumerics so real parenthetical card
// names ("Erase (Not the Urza's Legacy One)") survive.
function stripAnnotations(name) {
  let n = name.trim();
  n = n.replace(/\s*[([][A-Za-z0-9]{2,6}[)\]].*$/, "").trim();
  while (/\*[A-Za-z]\*\s*$/.test(n)) n = n.replace(/\s*\*[A-Za-z]\*\s*$/, "").trim();
  return n;
}

function makeEntry(quantity, exportName) {
  return {
    id: nextId++,
    quantity,
    originalQuantity: quantity,
    exportName,                                        // keeps the "//" back face
    displayName: exportName.split("//")[0].trim(),     // front face only
    resolved: false,
    imageUrl: "",
    thumbUrl: "",       // small image, shown while the full one downloads
    removed: false,     // tombstone: still shown in the list, absent from export
    added: false,       // inserted with [+]
  };
}

// Removed entries stay in place so the list view can show them at quantity 0,
// so navigation skips over them and the export leaves them out.
const isLive = (e) => e && !e.removed;
const isEdited = (e) => e && (e.added || e.quantity !== e.originalQuantity);

function liveCount() {
  let n = 0;
  for (const e of state.entries) if (isLive(e)) n++;
  return n;
}

// The nearest live entry at or after `from`, walking in direction `dir`.
function nextLive(from, dir) {
  for (let i = from; i >= 0 && i < state.entries.length; i += dir) {
    if (isLive(state.entries[i])) return i;
  }
  return -1;
}

const lastLiveIndex = () => nextLive(state.entries.length - 1, -1);

// 1-based position among live entries — the line this card will export on.
function livePos(idx) {
  let n = 0;
  for (let i = 0; i <= idx && i < state.entries.length; i++) if (isLive(state.entries[i])) n++;
  return n;
}

// The entry on screen: the current one, or the last live one in the DONE state.
const focusIndex = () => (state.done ? lastLiveIndex() : state.index);

// "<quantity> <card name>", one per line. Lines that do not start with a digit
// are skipped — that is deliberately how "Deck" / "Sideboard" headers drop out.
// "//" is NOT a comment marker; it separates the faces of a double-faced card.
function parseList(text) {
  const out = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) continue;
    if (!/^\d/.test(line)) continue;

    const m = line.match(/^(\d+)\s*[xX]?\s+(.+)$/);
    if (!m) continue;
    const qty = parseInt(m[1], 10) || 1;
    const name = stripAnnotations(m[2]);
    if (name) out.push(makeEntry(qty, name));
  }
  return out;
}

// -------------------------------------------------------------- resolution
const keyOf = (entry) => entry.displayName.toLowerCase();

// A resolved entry takes Scryfall's spelling: "Lorien Revealed" typed in a list
// becomes "Lórien Revealed" on screen and in the export. Only the spelling of
// what the user actually wrote is corrected — a front-face-only entry is never
// silently expanded into its "//" full name. Unresolved entries are left
// exactly as written.
function canonicalExport(exportName, rec) {
  if (loose(exportName) === loose(rec.name)) return rec.name;
  const parts = exportName.split("//");
  if (loose(parts[0]) === loose(rec.face)) {
    if (parts.length === 1) return rec.face;
    return rec.face + " // " + parts.slice(1).map((s) => s.trim()).join(" // ");
  }
  return exportName;
}

function applyCache(entry) {
  const rec = nameCache.get(keyOf(entry));
  if (rec === undefined) return false;      // not looked up yet
  entry.resolved = !!rec;
  entry.imageUrl = rec ? rec.img : "";
  entry.thumbUrl = rec ? rec.thumb || "" : "";
  if (rec) {
    entry.exportName = canonicalExport(entry.exportName, rec);
    if (loose(entry.displayName) === loose(rec.face)) entry.displayName = rec.face;
  }
  return true;
}

const isPending = (entry) => !nameCache.has(keyOf(entry));

// Walk forward from resolveCursor collecting unique unlooked-up names, and
// resolve them in batches until the lookahead ahead of the cursor is full.
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (true) {
      const target = Math.min(state.entries.length, state.index + CFG.LOOKAHEAD_AHEAD);
      if (resolveCursor >= target) break;

      const names = [];
      const seen = new Set();
      let i = resolveCursor;
      for (; i < state.entries.length && names.length < CFG.BATCH_SIZE; i++) {
        if (i >= target && names.length) break;   // lookahead full, batch has work
        const e = state.entries[i];
        const k = keyOf(e);
        if (!nameCache.has(k) && !seen.has(k)) { seen.add(k); names.push(e.displayName); }
        if (i >= target && !names.length) break;
      }
      resolveCursor = i;

      if (names.length) await resolveBatch(names);
      for (const e of state.entries) applyCache(e);
      if (screenIsAudit()) refreshVisuals();
    }
  } finally {
    pumping = false;
  }
}

// Called on every move: top the lookahead up once the resolved run ahead of
// the cursor drops below LOOKAHEAD_REFILL.
function maybePump() {
  if (resolveCursor - state.index < CFG.LOOKAHEAD_REFILL) pump();
}

// A card added with [+] is on screen right now, so it jumps the queue.
async function resolveNow(entry) {
  if (!isPending(entry)) { applyCache(entry); refreshVisuals(); return; }
  await resolveBatch([entry.displayName]);
  applyCache(entry);
  if (screenIsAudit()) refreshVisuals();
}

async function loadFblthp() {
  const cached = localStorage.getItem(STORE_FBLTHP);
  if (cached) { fblthpUrl = cached; return; }
  const res = await enqueue(() =>
    scryfallFetch(SCRYFALL_NAMED + "?exact=" + encodeURIComponent("Fblthp, the Lost"))
  );
  if (res && res.ok) {
    try {
      fblthpUrl = cardImage(await res.json());
      if (fblthpUrl) localStorage.setItem(STORE_FBLTHP, fblthpUrl);
      if (screenIsAudit()) refreshVisuals();
    } catch (e) { /* fall back to the plain placeholder frame */ }
  }
}

// ------------------------------------------------------- card-name catalog
async function loadCardNames() {
  if (cardNames) return cardNames;

  const maxAge = CFG.CARD_NAMES_MAX_AGE_DAYS * 86400000;
  let stale = null;
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_NAMES) || "null");
    if (raw && Array.isArray(raw.names) && raw.names.length) {
      if (Date.now() - (raw.ts || 0) < maxAge) { cardNames = raw.names; return cardNames; }
      stale = raw.names;                       // usable if the refresh fails
    }
  } catch (e) { /* ignore a corrupt cache */ }

  const res = await enqueue(() => scryfallFetch(SCRYFALL_CARD_NAMES));
  if (res && res.ok) {
    try {
      const data = await res.json();
      if (Array.isArray(data.data) && data.data.length) {
        cardNames = data.data;
        try {
          localStorage.setItem(STORE_NAMES, JSON.stringify({ ts: Date.now(), names: cardNames }));
        } catch (e) { /* quota — the catalog still works for this session */ }
        return cardNames;
      }
    } catch (e) { /* fall through */ }
  }

  if (stale) { cardNames = stale; return cardNames; }

  // Offline fallback: the snapshot committed alongside the app.
  try {
    const snap = await fetch("./card-names.json", { cache: "no-cache" });
    if (snap.ok) cardNames = await snap.json();
  } catch (e) { cardNames = []; }
  return cardNames || (cardNames = []);
}

// ------------------------------------------------------------------ screens
const screenIsAudit = () => !els.auditScreen.hidden;

function showPaste(msg) {
  els.auditScreen.hidden = true;
  els.pasteScreen.hidden = false;
  els.unresolvedPanel.hidden = true;
  closeAdd();
  els.pasteMsg.hidden = !msg;
  els.pasteMsg.textContent = msg || "";
  els.listInput.value = "";
  els.listInput.focus();
}

function showAudit() {
  els.pasteScreen.hidden = true;
  els.auditScreen.hidden = false;
  els.resumeBar.hidden = true;
  invalidateListRows();      // the panel had no height while it was hidden
  render();
}

// ---------------------------------------------------------------- rendering
function render() {
  const live = liveCount();
  const pos = state.done ? live : livePos(state.index);
  els.progress.textContent = pos + " / " + live;
  els.progressFill.style.width = (live ? (pos / live) * 100 : 0) + "%";
  els.autoAdvance.checked = state.autoAdvance;
  els.autoAdvanceLabel.classList.toggle("off", !state.autoAdvance);
  els.backBtn.disabled = !state.done && nextLive(state.index - 1, -1) === -1;
  els.firstBtn.disabled = !state.done && nextLive(0, 1) === state.index;
  renderCard();
  renderQty();
  renderThumbs();
  renderList();
  focusQty();
  save();
}

function renderCard() {
  const entry = state.entries[focusIndex()];
  if (!entry) return;

  const pending = !state.done && isPending(entry);
  const src = entry.resolved ? entry.imageUrl : fblthpUrl;

  els.cardLoading.hidden = !pending;
  els.doneOverlay.hidden = !state.done;
  els.cardWrap.classList.toggle("unresolved", !pending && !entry.resolved);

  if (pending) {
    imgToken++;
    els.cardImg.classList.add("hidden");
    els.cardThumb.hidden = true;
    els.cardFallback.hidden = true;
  } else if (src) {
    showCardImage(entry, src);
    els.cardImg.alt = entry.displayName;
    els.cardFallback.hidden = true;
  } else {
    // No image at all (Fblthp never loaded) — plain styled placeholder frame.
    imgToken++;
    els.cardImg.classList.add("hidden");
    els.cardThumb.hidden = true;
    els.cardFallback.hidden = false;
    els.cardFallback.textContent = entry.displayName;
  }

  // The user's own name text, always — never Fblthp's.
  els.cardName.textContent = entry.displayName;
  els.cardName.classList.toggle("unresolved", !pending && !entry.resolved);
  fitName();
  preload();
}

// Show the full-size image, falling back to the small one in the meantime.
// A card reached by advancing normally has already been preloaded, so the
// probe resolves from cache and the stand-in never appears; a card added with
// [+] has not, and gets the small image immediately instead of a blank frame.
let imgToken = 0;

function showCardImage(entry, src) {
  const token = ++imgToken;

  if (els.cardImg.getAttribute("src") === src) {   // already the image on screen
    els.cardThumb.hidden = true;
    els.cardImg.classList.remove("hidden");
    return;
  }

  const show = () => {
    if (token !== imgToken) return;                // moved on before this landed
    els.cardImg.src = src;
    els.cardImg.classList.remove("hidden");
    els.cardThumb.hidden = true;
  };

  const thumb = entry.resolved ? entry.thumbUrl : "";
  if (thumb && thumb !== src) {
    els.cardThumb.src = thumb;
    els.cardThumb.hidden = false;
    els.cardImg.classList.add("hidden");           // do not leave the old card up
  } else {
    els.cardThumb.hidden = true;
    els.cardImg.classList.remove("hidden");
  }

  const probe = new Image();
  probe.onload = show;
  probe.onerror = show;
  probe.src = src;
  if (probe.complete) show();                      // already cached: no stand-in
}

// Shrink the name to fit on one line; never wrap, never ellipsize.
function fitName() {
  const el = els.cardName;
  const max = els.namebar.clientWidth - 16;
  let size = 54;
  el.style.fontSize = size + "px";
  while (el.offsetWidth > max && size > 15) {
    size -= 2;
    el.style.fontSize = size + "px";
  }
}

// An edited quantity shows as a real value; an untouched one shows the pasted
// value as a faded placeholder.
function renderQty() {
  const entry = state.entries[focusIndex()];
  if (!entry) return;
  els.qty.readOnly = state.done;
  els.qty.placeholder = String(entry.originalQuantity);
  els.qty.value = entry.quantity === entry.originalQuantity ? "" : String(entry.quantity);
}

function preload() {
  let i = state.index;
  for (let n = 0; n < CFG.PRELOAD_AHEAD; n++) {
    i = nextLive(i + 1, 1);
    if (i === -1) return;
    const e = state.entries[i];
    if (e.resolved && e.imageUrl) new Image().src = e.imageUrl;
  }
}

// Small previews of the cards either side of this one, so the neighbours are
// visible in peripheral vision. Hidden in the DONE state, where there is no
// next card and the last card is already the one on screen.
// ---- motion feedback ------------------------------------------------------
// Both cues run off the main thread and are never awaited, so neither one can
// delay the next keystroke. A cue that is still running when the next input
// arrives is simply replaced.
let jiggleAnim = null;
let flashTimer = null;

function jiggle() {
  if (!els.cardWrap.animate) return;          // no Web Animations API: skip silently
  if (jiggleAnim) jiggleAnim.cancel();
  jiggleAnim = els.cardWrap.animate([
    { transform: "translateX(0) rotate(0deg)" },
    { transform: "translateX(5px) rotate(0.9deg)" },
    { transform: "translateX(-3px) rotate(-0.6deg)" },
    { transform: "translateX(0) rotate(0deg)" },
  ], { duration: CFG.JIGGLE_MS, easing: "ease-out" });
}

function flashGlyph(glyph) {
  els.glyphFlash.textContent = glyph;
  els.glyphFlash.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { els.glyphFlash.hidden = true; }, CFG.GLYPH_FLASH_MS);
}

const flashRewind = () => flashGlyph("⏪");        // going backwards
const flashAdded = () => flashGlyph("➕");         // card inserted with [+]
const flashRestore = () => flashGlyph("↩️");   // tombstone restored with Z
const flashFirst = () => flashGlyph("⏮️");    // jumped back to the first card

// The digit you just pressed, thrown out of the quantity box like a damage
// number: it pops out of the box and flies up out of the way. Only used with
// Auto Advance on: with it off the number stays in the field, so there is
// nothing to miss. Each press spawns its own element with a little horizontal
// scatter, so a fast run of keys reads as separate hits.
function popQuantity(digit) {
  const el = document.createElement("span");
  el.className = "qty-pop";
  el.textContent = digit;
  els.qtyFx.appendChild(el);

  const drop = () => el.remove();
  if (!el.animate) { setTimeout(drop, CFG.QTY_POP_MS); return; }

  const dx = (Math.random() * 2 - 1) * 18;
  // Full opacity is held to 60%, then dropped on an ease-in so nearly all of
  // the fade happens in the last stretch — the digit stays readable for most
  // of its flight instead of dimming the whole way up.
  const anim = el.animate([
    { transform: "translate(0, 0) scale(0.6)", opacity: 0 },
    { transform: `translate(${dx * 0.35}px, -18px) scale(1.45)`, opacity: 1, offset: 0.15 },
    { transform: `translate(${dx * 0.75}px, -70px) scale(1.05)`, opacity: 1, offset: 0.6,
      easing: "cubic-bezier(0.55, 0, 0.9, 0.25)" },
    { transform: `translate(${dx}px, -112px) scale(0.9)`, opacity: 0 },
  ], { duration: CFG.QTY_POP_MS, easing: "cubic-bezier(0.1, 0.85, 0.3, 1)" });
  anim.onfinish = drop;
  anim.oncancel = drop;
}

function clearFlash() {
  clearTimeout(flashTimer);
  flashTimer = null;
  els.glyphFlash.hidden = true;
}

function refreshVisuals() {
  renderCard();
  renderThumbs();
}

function renderThumbs() {
  const focus = focusIndex();
  setThumb(els.prevThumb, state.done ? -1 : nextLive(focus - 1, -1));
  setThumb(els.nextThumb, state.done ? -1 : nextLive(focus + 1, 1));
}

function setThumb(img, idx) {
  const entry = idx === -1 ? null : state.entries[idx];
  const src = entry ? (entry.resolved ? entry.imageUrl : fblthpUrl) : "";
  img.hidden = !src;
  if (!src) return;
  if (img.getAttribute("src") !== src) img.src = src;
  img.title = entry.displayName;
  img.alt = entry.displayName;
}

// As many rows as fit the panel, capped at CFG.LIST_ROWS_MAX, with the current
// card always at the vertical centre — the ends of the list are padded with
// blank rows so the reading position never moves. Only visible rows are built,
// so a 5,000-card list costs the same per keystroke as a 20-card one.
// Measuring the panel forces a style/layout recalc, so the count is cached and
// only recomputed when the window resizes or the audit screen opens.
let listRowsCache = 0;

function invalidateListRows() { listRowsCache = 0; }

function listRowCount() {
  if (listRowsCache) return listRowsCache;
  const h = els.listRows.clientHeight;
  if (!h) return 1;                           // panel not laid out yet; do not cache
  const rowH = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--row-h")
  ) || 20;
  let rows = Math.min(Math.floor(h / rowH), CFG.LIST_ROWS_MAX);
  if (rows % 2 === 0) rows -= 1;              // odd, so there is a true middle
  listRowsCache = Math.max(rows, 1);
  return listRowsCache;
}

function renderList() {
  const total = state.entries.length;
  const focus = focusIndex();
  const rows = listRowCount();
  const start = focus - Math.floor(rows / 2);  // may run past either end

  const live = liveCount();
  const gone = total - live;
  els.listCount.textContent = live + " cards" + (gone ? " · " + gone + " removed" : "");

  let n = 0;                                   // live entries before the window
  for (let i = 0; i < start && i < total; i++) if (isLive(state.entries[i])) n++;

  const frag = document.createDocumentFragment();
  for (let i = start; i < start + rows; i++) {
    if (i < 0 || i >= total) {
      const blank = document.createElement("div");
      blank.className = "row blank";
      frag.appendChild(blank);
      continue;
    }
    const e = state.entries[i];
    const live_ = isLive(e);
    if (live_) n++;

    const row = document.createElement("div");
    row.className = "row" +
      (i === focus ? " current" : "") +
      (!live_ ? " gone"
        : isEdited(e) ? " edited"
        : i > focus ? " ahead"
        : i < focus ? " passed"
        : "");

    const rn = document.createElement("span");
    rn.className = "rn";
    rn.textContent = live_ ? n : "—";     // numbering matches the export

    const rq = document.createElement("span");
    rq.className = "rq";
    rq.textContent = live_ ? e.quantity : 0;   // removed cards read as 0

    const name = document.createElement("span");
    name.className = "rname";
    name.textContent = e.displayName;

    row.append(rn, rq, name);
    if (live_) row.addEventListener("click", () => jumpTo(i));
    frag.appendChild(row);
  }
  els.listRows.replaceChildren(frag);
}

function jumpTo(i) {
  if (!isLive(state.entries[i])) return;
  state.index = i;
  state.done = false;
  els.unresolvedPanel.hidden = true;
  render();
  maybePump();
}

function focusQty() {
  if (addOpen || !screenIsAudit()) return;
  if (document.activeElement !== els.qty) els.qty.focus();
}

// ---------------------------------------------------------------- the loop
function setQty(n) {
  const entry = state.entries[state.index];
  if (!entry || entry.quantity === n) return;
  entry.quantity = n;
  markDirty();
}

function markDirty() {
  state.dirty = true;
  state.exportArmed = true;   // a change re-arms the auto-export at DONE
  save();
}

function go(delta) {
  const dir = delta > 0 ? 1 : -1;
  const next = nextLive(state.index + dir, dir);
  if (next === -1) {
    if (dir > 0) enterDone();   // past the last card
    return;                     // already on the first card
  }
  state.index = next;
  state.done = false;
  render();
  if (dir > 0) jiggle(); else flashRewind();
  maybePump();
}

function advance() { go(1); }

// Straight back to the top of the list, from anywhere including DONE.
function goFirst() {
  const at = nextLive(0, 1);
  if (at === -1) return;
  if (!state.done && state.index === at) return;   // already there
  state.index = at;
  state.done = false;
  els.unresolvedPanel.hidden = true;
  render();
  flashFirst();
  maybePump();
}

function removeCurrent() {
  const entry = state.entries[state.index];
  if (!isLive(entry)) return;
  entry.removed = true;                       // stays in place, shown at 0
  removedStack.push(entry);
  markDirty();

  if (liveCount() === 0) { reset(); showPaste("List is empty."); return; }
  // The cursor moves onto what was the next card.
  const next = nextLive(state.index, 1);
  if (next === -1) { enterDone(); return; }
  state.index = next;
  render();
  maybePump();
}

// Z walks back through the tombstones, most recently removed first, restoring
// one per press and jumping the cursor to it. Because a removed entry never
// leaves the array, it always comes back exactly where it was.
function undoRemove() {
  let at = -1;
  while (removedStack.length) {
    const entry = removedStack.pop();
    if (!entry.removed) continue;             // already restored
    const i = state.entries.indexOf(entry);
    if (i === -1) continue;                   // belongs to a list since discarded
    entry.removed = false;
    at = i;
    break;
  }
  if (at === -1) return;                      // no tombstones left

  state.index = at;
  state.done = false;
  markDirty();
  els.unresolvedPanel.hidden = true;
  render();
  flashRestore();       // Z can jump a long way back; say that it landed
  maybePump();
}

function enterDone() {
  if (liveCount() === 0) { reset(); showPaste("List is empty."); return; }
  state.done = true;
  render();
  renderUnresolvedPanel();
  if (state.exportArmed) {
    state.exportArmed = false;
    copyExport();
  }
}

function leaveDone() {
  state.done = false;
  state.index = lastLiveIndex();
  els.unresolvedPanel.hidden = true;
  render();
  flashRewind();
}

function renderUnresolvedPanel() {
  const missing = state.entries.filter((e) => isLive(e) && !e.resolved && !isPending(e));
  els.unresolvedPanel.hidden = !missing.length;
  if (!missing.length) return;
  els.unresolvedList.innerHTML = "";
  const seen = new Set();
  for (const e of missing) {
    if (seen.has(e.exportName)) continue;
    seen.add(e.exportName);
    const li = document.createElement("li");
    li.textContent = e.exportName;
    els.unresolvedList.appendChild(li);
  }
}

// ------------------------------------------------------------------ hotkeys
function onKeyDown(e) {
  if (!screenIsAudit()) return;
  if (addOpen) return;                 // the [+] input handles its own keys

  clearFlash();                        // any input clears the glyph flash
  const k = e.key;

  if (state.done) {
    if (k === "ArrowLeft") { e.preventDefault(); leaveDone(); }
    else if (k === "z" || k === "Z") { e.preventDefault(); undoRemove(); }
    else if (!e.ctrlKey && !e.metaKey) { e.preventDefault(); }
    return;
  }

  // Tab is bound here and inside the [+] input, and never moves browser focus.
  if (k === "Tab") { e.preventDefault(); openAdd(); return; }
  if (k === "ArrowLeft") { e.preventDefault(); go(-1); return; }
  if (k === "ArrowRight") { e.preventDefault(); go(1); return; }
  if (k === "z" || k === "Z") { e.preventDefault(); undoRemove(); return; }

  if (state.autoAdvance) {
    // Fast path: one keystroke per card, no buffering, quantity capped at 9.
    if (k >= "1" && k <= "9") {
      e.preventDefault();
      setQty(parseInt(k, 10));
      popQuantity(k);           // the card is about to move; show what was pressed
      advance();
      return;
    }
    if (k === "0" || k === "Backspace") { e.preventDefault(); removeCurrent(); return; }
    if (!e.ctrlKey && !e.metaKey) e.preventDefault();   // nothing else types here
    return;
  }

  // Auto Advance OFF: the quantity field is an ordinary numeric input, so a
  // quantity above 9 can be typed. Removal moves onto an empty field, and
  // Enter takes the place of the digit keypress that would have advanced.
  if (k === "Enter") { e.preventDefault(); advance(); return; }
  const empty = els.qty.value === "";
  if ((k === "0" || k === "Backspace") && empty) { e.preventDefault(); removeCurrent(); return; }
  if (/^[0-9]$/.test(k)) return;
  if (k === "Backspace" || k === "Delete" || k === "Home" || k === "End") return;
  if (e.ctrlKey || e.metaKey) return;
  e.preventDefault();
}

function onQtyInput() {
  const entry = state.entries[state.index];
  if (!entry) return;
  const raw = els.qty.value.replace(/\D/g, "");
  if (raw !== els.qty.value) els.qty.value = raw;
  // An empty field means "unchanged" — the placeholder is the pasted value.
  const val = raw === "" ? entry.originalQuantity : parseInt(raw, 10);
  if (val !== entry.quantity) { entry.quantity = val; markDirty(); }
}

// ------------------------------------------------------------------- [+]
function openAdd() {
  if (!state.entries.length || state.done) return;
  addOpen = true;
  els.addPanel.hidden = false;
  els.addInput.value = "";
  suggList = [];
  suggIndex = 0;
  els.addSugg.innerHTML = cardNames ? "" : '<div class="sugg">Loading card names…</div>';
  els.addInput.focus();
  loadCardNames().then(() => { if (addOpen) renderSugg(els.addInput.value); });
}

function closeAdd() {
  addOpen = false;
  els.addPanel.hidden = true;
  els.addSugg.innerHTML = "";
  suggList = [];
  focusQty();
}

const deaccent = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Prefix matches rank above interior matches (csvtool's ranking).
function renderSugg(q) {
  const query = deaccent((q || "").trim());
  if (!query || !cardNames) {
    suggList = [];
    els.addSugg.innerHTML = cardNames ? "" : '<div class="sugg">Loading card names…</div>';
    return;
  }
  const starts = [], contains = [];
  for (const n of cardNames) {
    const l = deaccent(n);
    if (l.startsWith(query)) { if (starts.length < 12) starts.push(n); }
    else if (l.includes(query)) { if (contains.length < 12) contains.push(n); }
    if (starts.length >= 12) break;
  }
  suggList = starts.concat(contains).slice(0, 12);
  suggIndex = 0;
  paintSugg();
}

function paintSugg() {
  els.addSugg.innerHTML = "";
  suggList.forEach((n, i) => {
    const div = document.createElement("div");
    div.className = "sugg" + (i === suggIndex ? " on" : "");
    div.textContent = n;
    div.addEventListener("mousedown", (ev) => { ev.preventDefault(); insertCard(n); });
    els.addSugg.appendChild(div);
  });
}

function onAddKeyDown(e) {
  if (e.key === "Tab") {
    e.preventDefault();
    if (suggList.length) { suggIndex = (suggIndex + 1) % suggList.length; paintSugg(); }
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    const pick = suggList[suggIndex] || els.addInput.value.trim();
    if (pick) insertCard(pick);
    return;
  }
  if (e.key === "Escape") { e.preventDefault(); closeAdd(); return; }
  e.stopPropagation();
}

function insertCard(name) {
  const entry = makeEntry(1, stripAnnotations(name));
  entry.added = true;
  // Inserted before the current card, and selected: you set its quantity first,
  // then the card you were on comes next. state.index already points at the new
  // entry, since everything from here on shifted down one.
  state.entries.splice(state.index, 0, entry);
  if (resolveCursor >= state.index) resolveCursor++;
  state.done = false;
  applyCache(entry);
  markDirty();
  closeAdd();
  render();
  jiggle();
  flashAdded();
  resolveNow(entry);
}

// -------------------------------------------------------------------- export
function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" +
         p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// Original order, added cards in place, removed cards absent, full "//" names.
function exportText() {
  return state.entries.filter(isLive).map((e) => e.quantity + " " + e.exportName).join("\n") + "\n";
}

function downloadExport() {
  const name = "audit-tool-" + stamp(new Date()) + ".txt";
  const blob = new Blob([exportText()], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("Downloaded " + name);
}

function copyExport() {
  copyText(exportText())
    .then(() => toast("Copied to clipboard"))
    .catch(() => toast("Clipboard blocked — use Download instead"));
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    focusQty();
    ok ? resolve() : reject(new Error("copy failed"));
  });
}

let toastTimer = null;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2600);
}

// -------------------------------------------------------------- persistence
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!state.entries.length) return;
    try {
      localStorage.setItem(STORE_SESSION, JSON.stringify({
        entries: state.entries,
        index: state.index,
        autoAdvance: state.autoAdvance,
        savedAt: Date.now(),
      }));
    } catch (e) { /* storage full or blocked — the audit still works */ }
  }, 200);
}

function clearSession() {
  clearTimeout(saveTimer);
  try { localStorage.removeItem(STORE_SESSION); } catch (e) { /* ignore */ }
}

function loadSession() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_SESSION) || "null");
    if (raw && Array.isArray(raw.entries) && raw.entries.length) return raw;
  } catch (e) { /* ignore a corrupt session */ }
  return null;
}

function reset() {
  state.entries = [];
  state.index = 0;
  state.done = false;
  state.dirty = false;
  state.exportArmed = true;
  removedStack = [];
  resolveCursor = 0;
  clearSession();
}

// ----------------------------------------------------------------- startup
async function startAudit(entries, index, autoAdvance) {
  reset();
  state.entries = entries;
  const wanted = Math.min(Math.max(index || 0, 0), entries.length - 1);
  const at = nextLive(wanted, 1);
  state.index = at !== -1 ? at : nextLive(entries.length - 1, -1);
  if (state.index === -1) { reset(); showPaste("List is empty."); return; }
  state.autoAdvance = autoAdvance !== false;
  nextId = entries.reduce((m, e) => Math.max(m, e.id || 0), 0) + 1;

  // A resumed session keeps its tombstones, so rebuild the restore order from
  // them — otherwise Z would have nothing to walk back through.
  removedStack = entries.filter((e) => e.removed);

  // A resumed session already knows its images; seed the cache so those names
  // are not looked up again.
  for (const e of entries) {
    if (e.resolved && e.imageUrl) {
      nameCache.set(keyOf(e), {
        img: e.imageUrl, thumb: e.thumbUrl || "", name: e.exportName, face: e.displayName,
      });
    }
  }

  els.veilMsg.textContent = "Looking up cards…";
  els.veil.hidden = false;
  try {
    await pump();                       // first CFG.INITIAL_RESOLVE entries
  } finally {
    els.veil.hidden = true;
  }
  showAudit();
  setTimeout(() => { loadCardNames(); }, 1500);   // warm the [+] catalog
}

function onAudit() {
  const entries = parseList(els.listInput.value);
  if (!entries.length) {
    els.pasteMsg.hidden = false;
    els.pasteMsg.textContent = "No card lines found. Each line needs a quantity first, like “2 Lightning Bolt”.";
    return;
  }
  els.pasteMsg.hidden = true;
  startAudit(entries, 0, state.autoAdvance);
}

function onPasteButton() {
  if (state.dirty && !confirm("Discard the current audit and start a new list?")) return;
  reset();
  showPaste("");
}

function init() {
  const ids = ["pasteScreen", "auditScreen", "listInput", "auditBtn", "pasteMsg", "resumeBar",
    "resumeText", "resumeBtn", "startNewBtn", "backBtn", "fwdBtn", "autoAdvance",
    "autoAdvanceLabel", "progress", "qty", "addBtn", "cardWrap", "cardImg", "cardFallback",
    "cardLoading", "doneOverlay", "cardName", "pasteBtn", "copyBtn", "downloadBtn", "addPanel", "addInput",
    "addSugg", "unresolvedPanel", "unresolvedList", "veil", "veilMsg", "toast",
    "progressFill", "prevThumb", "nextThumb", "listPanel", "listRows", "listCount", "firstBtn",
    "glyphFlash", "qtyFx", "cardThumb"];
  for (const id of ids) els[id] = ID(id);
  els.namebar = document.querySelector(".namebar");

  els.auditBtn.addEventListener("click", onAudit);
  els.pasteBtn.addEventListener("click", onPasteButton);
  els.copyBtn.addEventListener("click", () => { copyExport(); focusQty(); });
  els.downloadBtn.addEventListener("click", () => { downloadExport(); focusQty(); });
  els.backBtn.addEventListener("click", () => {
    if (state.done) leaveDone();
    else go(-1);
  });
  els.fwdBtn.addEventListener("click", () => { if (!state.done) go(1); });
  els.firstBtn.addEventListener("click", goFirst);
  els.addBtn.addEventListener("click", () => (addOpen ? closeAdd() : openAdd()));
  els.prevThumb.addEventListener("click", () => els.backBtn.click());
  els.nextThumb.addEventListener("click", () => els.fwdBtn.click());

  els.autoAdvance.addEventListener("change", () => {
    state.autoAdvance = els.autoAdvance.checked;
    els.autoAdvanceLabel.classList.toggle("off", !state.autoAdvance);
    save();
    focusQty();
  });

  els.qty.addEventListener("input", onQtyInput);
  els.qty.addEventListener("blur", () => setTimeout(focusQty, 0));
  els.addInput.addEventListener("input", (e) => renderSugg(e.target.value));
  els.addInput.addEventListener("keydown", onAddKeyDown);

  document.addEventListener("keydown", onKeyDown, true);

  // Any click that is not a control puts the cursor back in the quantity field.
  document.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("#addPanel, #addBtn")) return;
    if (addOpen) { closeAdd(); return; }
    if (e.target === els.qty) return;
    focusQty();
  });

  window.addEventListener("resize", () => {
    if (!screenIsAudit()) return;
    fitName();
    invalidateListRows();   // the row count follows the panel height
    renderList();
  });

  loadFblthp();

  const saved = loadSession();
  if (saved) {
    const cards = saved.entries.filter((e) => !e.removed).length;
    const stoppedAt = Math.min(saved.index + 1, cards);
    els.resumeText.textContent =
      `Resume your previous audit? (${cards} cards, stopped at ${stoppedAt})`;
    els.resumeBar.hidden = false;
    els.resumeBtn.addEventListener("click", () => {
      els.resumeBar.hidden = true;
      startAudit(saved.entries, saved.index, saved.autoAdvance);
    });
    els.startNewBtn.addEventListener("click", () => {
      els.resumeBar.hidden = true;
      clearSession();
      els.listInput.focus();
    });
  }

  els.listInput.focus();
}

document.addEventListener("DOMContentLoaded", init);
