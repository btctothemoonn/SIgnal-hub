// How long 1m card bars are kept: a four-hour window plus one five-minute bucket of slack.
export const CARD_CANDLE_MS = 5 * 60_000;
export const CARD_WINDOW_MS = 48 * CARD_CANDLE_MS;
