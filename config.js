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

  // Entries resolved behind the loading veil before the audit screen opens.
  INITIAL_RESOLVE: 150,

  // Background resolution keeps this many entries ahead of the cursor...
  LOOKAHEAD_AHEAD: 150,
  // ...and tops up once the resolved run ahead of the cursor drops below this.
  LOOKAHEAD_REFILL: 75,

  // Upcoming card images warmed with new Image() so advancing feels instant.
  PRELOAD_AHEAD: 5,

  // Autocomplete name catalog is refetched when the cached copy is older.
  CARD_NAMES_MAX_AGE_DAYS: 7,

  // Below this viewport width the app shows the desktop-only notice.
  MIN_WIDTH: 900,
};
