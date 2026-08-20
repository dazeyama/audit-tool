# audit-tool

A static web app for rapidly auditing Magic: the Gathering card lists. Paste a
list, walk it one card at a time at speed — one keystroke per card — and get a
corrected list back out.

Built to be hosted for free on **GitHub Pages** (`https://<username>.github.io/audit-tool/`).

**Desktop only.** Below ~900px wide the app shows a notice instead; every
interaction is a keypress and there is no touch equivalent.

## The audit loop

Two screens: a paste box, then one card at a time.

| Key | Action |
|---|---|
| `1`–`9` | Set the quantity, then advance (when Auto Advance is on) |
| `0` | Remove the current card |
| `Backspace` | Remove the current card (same as `0`) |
| `Z` | Restore the most recently removed card and jump to it — press again to keep walking back |
| `←` / `→` | Previous / next card |
| `Tab` | Open the `[+]` add-card input |

Inside the `[+]` input: typing filters, `Tab` cycles suggestions, `Enter` adds
the highlighted card immediately after the current one (quantity 1, and the
cursor moves onto it), `Escape` cancels.

**Auto Advance** (default on) governs digit entry only. Removal and insertion
always move the cursor, because staying put is not possible.

**Quantities above 9.** The fast path is deliberately one keystroke per card,
so digits `1`–`9` set a quantity outright and there is no multi-digit buffer.
Turn **Auto Advance off** and the quantity box becomes an ordinary numeric
field — digits accumulate, `Backspace` edits the text, removal (`0` /
`Backspace`) applies when the field is empty, and **`Enter` moves to the next
card**. Arrow keys still move between cards in both modes.

**Undo walks back through every removal.** A removed card keeps its tombstone
in the list, so `Z` restores the most recent one and moves the cursor to it,
and pressing `Z` again keeps going back through the ones before it — every card
removed this session is reachable until you start a new list. Because the entry
never left the array, it always comes back exactly where it was.

`Z` does not undo quantity changes — arrow back and retype instead. Resuming a
saved session keeps the tombstones, and the restore order is rebuilt from them.

## Knowing where you are

- A **green progress bar** across the top of the window fills as you work
  through the list.
- **Previews of the previous and next cards** sit either side of the back and
  forward arrows at 75% opacity, so the neighbours are visible in peripheral
  vision. Click one to move to it.
- **`«`** in the top-left corner jumps straight back to the first card, from
  anywhere in the list including the DONE state, and flashes ⏮️ on arrival.
- A **list panel** down the left shows as many lines as fit its height, capped
  at ±50 entries (`LIST_ROWS_MAX` in `config.js`). The current card is always at
  the vertical centre — the ends of the list are padded with blank rows so your
  reading position never moves. Rows read `<export line> <quantity> <name>`:
  - **highlighted, white** — the card on screen
  - **green** — seen: already audited (bold if you changed the quantity or
    added it with `[+]`)
  - **red** — not audited yet (ahead of the cursor)
  - **struck through at 0** — removed. Removed cards stay in the list view at
    quantity 0 so the shape of the list is preserved, and are left out of the
    export entirely.
  - Click any live row to jump to that card.
- Line numbers in the panel are **export line numbers**, so the panel doubles as
  a preview of the file you will get. Removed rows show `—` instead of a number.

**Motion feedback**, tuned not to gate the next keystroke:

- Setting a quantity throws the pressed digit up out of the quantity box like a
  damage number, so you can still read what you hit after the card has moved
  on. **Auto Advance only** — with it off the number stays in the field.
- Advancing forward **jiggles the card** — confirmation the input landed.
- Going backwards flashes **⏪** over the card.
- Adding a card jiggles it and flashes **➕**.
- Restoring a removed card with `Z` flashes **↩️** — it can jump a long way
  back, so it says where it landed.

A flash clears after `GLYPH_FLASH_MS` (350ms) or the moment the next input
arrives, whichever comes first. The jiggle runs off the main thread and is
cancelled and restarted if you advance again mid-animation.

## Completion and export

Advancing past the last card shows it overlaid with a green **DONE**.

Two separate buttons, either usable at any time:

- **`[Copy]`** puts the list on the clipboard as plaintext.
- **`[Download]`** saves `audit-tool-<YYYYMMDD-HHMMSS>.txt`.

Reaching DONE fires **`[Copy]` only** — it costs nothing and leaves no file
behind, and `[Download]` is one click away on the same screen.

The export is `<quantity> <card name>`, one per line, in the original list
order with added cards in their inserted positions and removed cards left out
entirely. Nothing is merged, sorted or reordered — two lines of `Lightning Bolt` stay two separate lines at their
own positions, start to finish. Double-faced cards export with the full
`Front // Back` name; only the on-screen name is truncated to the front face.

The automatic copy fires once per completion, and re-arms if you back out of
DONE and change something.

## Scryfall

All card data comes from the [Scryfall API](https://scryfall.com/docs/api),
in your browser. The transport follows `csvtool` and `pullhelper`:

- **One serialized request queue**, ~100ms between requests, never parallel.
  `429`/`503`/network errors retry with backoff (honouring `Retry-After`).
- Names resolve through `POST /cards/collection`, **75 identifiers per
  request**, deduplicated by name — a name already resolved is never requested
  again, even though its list entries stay separate.
- **Progressive loading**: the first 150 entries resolve behind a loading
  indicator, then the audit starts and the rest resolve in the background,
  keeping ~150 entries ahead of the cursor. The next 5 images are preloaded.
- **Two-stage images**: every lookup returns all image sizes, so a card whose
  full image has not downloaded yet shows the `small` one blurred underneath in
  the meantime. Advancing normally never hits this — those images are already
  preloaded — but a card added with `[+]` appears immediately instead of
  sitting on a blank frame.

**Spelling is corrected from Scryfall.** `lorien revealed` resolves and then
displays and exports as `Lórien Revealed`. Only the spelling of what you
actually wrote is corrected — a front-face-only entry is never silently
expanded into its full `//` name, and unresolved entries are left exactly as
written.

**Unresolved names** — anything in Scryfall's `not_found` — show the
**Fblthp, the Lost** card with a red tint, under *your* name text, and export
as written. There is no fuzzy retry and no rename feature: a misspelling
should stay visible as a misspelling. At DONE they are listed in a panel.

## Input format

`<quantity> <card name>`, one per line.

- `2 Lightning Bolt` and `2x Lightning Bolt` both work.
- Trailing set / collector / finish junk is stripped: `(LEA) 161`, `[LEA]`,
  `*F*`, `*E*`.
- Blank lines and `#` comments are skipped.
- **Any line not starting with a digit is skipped** — that is how `Deck` and
  `Sideboard` headers drop out.
- `//` is *not* a comment marker; it separates the faces of a double-faced card.

## Session

The audit autosaves to `localStorage` on every change. Reopening the app offers
to resume where you stopped. `[Paste]` clears the saved session (and asks first
if you have made changes). The undo slot is session-only.

## How it's structured

| File | Purpose |
|---|---|
| `index.html` | Both screens |
| `styles.css` | Styling |
| `app.js` | Parsing, the audit loop, Scryfall, export, persistence |
| `config.js` | Tunables — request spacing, batch size, image size, lookahead, list rows, feedback timings |
| `card-names.json` | Offline snapshot of Scryfall's card-name catalog, for the `[+]` autocomplete when the live catalog cannot be fetched |
| `background.webp` | Artwork behind the card on the audit screen, drawn at 50% opacity |

No framework, no build step, no npm — plain static files.

## Running it locally

```
start.bat
```

Serves the folder on <http://localhost:8091> and opens it; press SPACE to stop
(or run `stop.bat`). Equivalent to:

```
python -m http.server 8091
```

Edit a file and hard-refresh (Ctrl+F5) to see changes.

## Deploying

Push to GitHub and enable **Pages** for the branch root. There is no build
step, so the files serve as-is.

---

Card data and images from [Scryfall](https://scryfall.com). Not affiliated with
Wizards of the Coast.
