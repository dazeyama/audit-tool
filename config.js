// ---------------------------------------------------------------------------
// audit-tool configuration
// ---------------------------------------------------------------------------

window.AUDIT_TOOL_CONFIG = {
  // Milliseconds to wait between Scryfall API calls (their guidance: 50-100ms).
  SCRYFALL_DELAY_MS: 100,

  // Identifiers per POST /cards/collection request (Scryfall's maximum is 75).
  BATCH_SIZE: 75,

  // Scryfall image size to display. Drop to "normal" if speed demands it.
  IMAGE_SIZE: "large",

  // Stand-in shown while IMAGE_SIZE downloads. Both URLs arrive in the same
  // API response, so this costs no extra lookup — only a ~15KB image fetch.
  THUMB_IMAGE_SIZE: "small",

  // Entries resolved behind the loading veil before the audit screen opens.
  INITIAL_RESOLVE: 150,

  // Background resolution keeps this many entries ahead of the cursor...
  LOOKAHEAD_AHEAD: 150,
  // ...and tops up once the resolved run ahead of the cursor drops below this.
  LOOKAHEAD_REFILL: 75,

  // Feedback: how long a glyph flashes over the card (rewind when moving
  // backwards, plus when a card is added), and how long the card jiggles when
  // advancing. Both are short enough not to gate the next keystroke, and a
  // flash also clears the moment the next input arrives.
  GLYPH_FLASH_MS: 350,

  // How long the pressed quantity hangs on screen after the card advances.
  QTY_POP_MS: 430,
  JIGGLE_MS: 130,

  // The list panel shows as many rows as fit its height, with the current card
  // always at the vertical centre. This caps that at +/- 50 entries either side.
  LIST_ROWS_MAX: 101,

  // Upcoming card images warmed with new Image() so advancing feels instant.
  PRELOAD_AHEAD: 5,

  // Autocomplete name catalog is refetched when the cached copy is older.
  CARD_NAMES_MAX_AGE_DAYS: 7,

  // Below this viewport width the app shows the desktop-only notice. The
  // breakpoint itself lives in the styles.css media query — keep them in step.
  MIN_WIDTH: 900,
};
