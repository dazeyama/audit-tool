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

let undoSlot = null;    // { entry, index } — single slot, session only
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
function cardImage(card) {
  const size = CFG.IMAGE_SIZE;
  const uris = card.image_uris;
  if (uris && uris[size]) return uris[size];
  for (const f of card.card_faces || []) {
    if (f.image_uris && f.image_uris[size]) return f.image_uris[size];
  }
  return "";
}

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
  };
}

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
      if (screenIsAudit()) renderCard();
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
  if (!isPending(entry)) { applyCache(entry); renderCard(); return; }
  await resolveBatch([entry.displayName]);
  applyCache(entry);
  if (screenIsAudit()) renderCard();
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
      if (screenIsAudit()) renderCard();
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
  render();
}

// ---------------------------------------------------------------- rendering
function render() {
  els.progress.textContent =
    Math.min(state.index + 1, state.entries.length) + " / " + state.entries.length;
  els.autoAdvance.checked = state.autoAdvance;
  els.autoAdvanceLabel.classList.toggle("off", !state.autoAdvance);
  els.backBtn.disabled = !state.done && state.index <= 0;
  renderCard();
  renderQty();
  focusQty();
  save();
}

function renderCard() {
  const entry = state.entries[state.done ? state.entries.length - 1 : state.index];
  if (!entry) return;

  const pending = !state.done && isPending(entry);
  const src = entry.resolved ? entry.imageUrl : fblthpUrl;

  els.cardLoading.hidden = !pending;
  els.doneOverlay.hidden = !state.done;
  els.cardWrap.classList.toggle("unresolved", !pending && !entry.resolved);

  if (pending) {
    els.cardImg.classList.add("hidden");
    els.cardFallback.hidden = true;
  } else if (src) {
    if (els.cardImg.getAttribute("src") !== src) els.cardImg.src = src;
    els.cardImg.classList.remove("hidden");
    els.cardImg.alt = entry.displayName;
    els.cardFallback.hidden = true;
  } else {
    // No image at all (Fblthp never loaded) — plain styled placeholder frame.
    els.cardImg.classList.add("hidden");
    els.cardFallback.hidden = false;
    els.cardFallback.textContent = entry.displayName;
  }

  // The user's own name text, always — never Fblthp's.
  els.cardName.textContent = entry.displayName;
  els.cardName.classList.toggle("unresolved", !pending && !entry.resolved);
  fitName();
  preload();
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
  const entry = state.entries[state.done ? state.entries.length - 1 : state.index];
  if (!entry) return;
  els.qty.placeholder = String(entry.originalQuantity);
  els.qty.value = entry.quantity === entry.originalQuantity ? "" : String(entry.quantity);
}

function preload() {
  for (let i = state.index + 1; i <= state.index + CFG.PRELOAD_AHEAD; i++) {
    const e = state.entries[i];
    if (e && e.resolved && e.imageUrl) new Image().src = e.imageUrl;
  }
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
  const next = state.index + delta;
  if (next < 0) return;
  if (next >= state.entries.length) { enterDone(); return; }
  state.index = next;
  state.done = false;
  render();
  maybePump();
}

function advance() { go(1); }

function removeCurrent() {
  const entry = state.entries[state.index];
  if (!entry) return;
  state.entries.splice(state.index, 1);
  undoSlot = { entry, index: state.index };   // one slot; the previous one is gone
  if (resolveCursor > state.index) resolveCursor--;
  markDirty();

  if (!state.entries.length) { reset(); showPaste("List is empty."); return; }
  // The cursor holds its index, which now contains what was the next card.
  if (state.index >= state.entries.length) { enterDone(); return; }
  render();
  maybePump();
}

function undoRemove() {
  if (!undoSlot) return;
  const at = Math.min(undoSlot.index, state.entries.length);
  state.entries.splice(at, 0, undoSlot.entry);
  if (resolveCursor >= at) resolveCursor++;
  applyCache(undoSlot.entry);
  state.index = at;
  state.done = false;
  undoSlot = null;                            // one restore per removal
  markDirty();
  els.unresolvedPanel.hidden = true;
  render();
  maybePump();
}

function enterDone() {
  if (!state.entries.length) { reset(); showPaste("List is empty."); return; }
  state.done = true;
  state.index = state.entries.length;
  render();
  renderUnresolvedPanel();
  if (state.exportArmed) {
    state.exportArmed = false;
    doExport();
  }
}

function renderUnresolvedPanel() {
  const missing = state.entries.filter((e) => !e.resolved && !isPending(e));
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

  const k = e.key;

  if (state.done) {
    if (k === "ArrowLeft") { e.preventDefault(); state.done = false; state.index = state.entries.length - 1; els.unresolvedPanel.hidden = true; render(); }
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
    if (k >= "1" && k <= "9") { e.preventDefault(); setQty(parseInt(k, 10)); advance(); return; }
    if (k === "0" || k === "Backspace") { e.preventDefault(); removeCurrent(); return; }
    if (!e.ctrlKey && !e.metaKey) e.preventDefault();   // nothing else types here
    return;
  }

  // Auto Advance OFF: the quantity field is an ordinary numeric input, so a
  // quantity above 9 can be typed. Removal moves onto an empty field.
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
  state.entries.splice(state.index + 1, 0, entry);
  if (resolveCursor > state.index) resolveCursor++;
  state.index += 1;                       // the cursor moves onto the new card
  state.done = false;
  applyCache(entry);
  markDirty();
  closeAdd();
  render();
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
  return state.entries.map((e) => e.quantity + " " + e.exportName).join("\n") + "\n";
}

function doExport() {
  const text = exportText();

  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "audit-tool-" + stamp(new Date()) + ".txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  copyText(text)
    .then(() => toast("Exported — downloaded and copied to clipboard"))
    .catch(() => toast("Exported — downloaded (clipboard blocked)"));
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
  undoSlot = null;
  resolveCursor = 0;
  clearSession();
}

// ----------------------------------------------------------------- startup
async function startAudit(entries, index, autoAdvance) {
  reset();
  state.entries = entries;
  state.index = Math.min(Math.max(index || 0, 0), entries.length - 1);
  state.autoAdvance = autoAdvance !== false;
  nextId = entries.reduce((m, e) => Math.max(m, e.id || 0), 0) + 1;

  // A resumed session already knows its images; seed the cache so those names
  // are not looked up again.
  for (const e of entries) {
    if (e.resolved && e.imageUrl) {
      nameCache.set(keyOf(e), { img: e.imageUrl, name: e.exportName, face: e.displayName });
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
    "cardLoading", "doneOverlay", "cardName", "pasteBtn", "exportBtn", "addPanel", "addInput",
    "addSugg", "unresolvedPanel", "unresolvedList", "veil", "veilMsg", "toast"];
  for (const id of ids) els[id] = ID(id);
  els.namebar = document.querySelector(".namebar");

  els.auditBtn.addEventListener("click", onAudit);
  els.pasteBtn.addEventListener("click", onPasteButton);
  els.exportBtn.addEventListener("click", () => { doExport(); focusQty(); });
  els.backBtn.addEventListener("click", () => {
    if (state.done) { state.done = false; state.index = state.entries.length - 1; els.unresolvedPanel.hidden = true; render(); }
    else go(-1);
  });
  els.fwdBtn.addEventListener("click", () => { if (!state.done) go(1); });
  els.addBtn.addEventListener("click", () => (addOpen ? closeAdd() : openAdd()));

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

  window.addEventListener("resize", () => { if (screenIsAudit()) fitName(); });

  loadFblthp();

  const saved = loadSession();
  if (saved) {
    const stoppedAt = Math.min(saved.index + 1, saved.entries.length);
    els.resumeText.textContent =
      `Resume your previous audit? (${saved.entries.length} cards, stopped at ${stoppedAt})`;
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
