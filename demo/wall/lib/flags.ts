/**
 * The demo flags every tile reads, with the type each is read as and the code
 * default a client falls back to when the flag cannot be evaluated.
 *
 * `checkout_button` is left out on purpose: it has a running experiment, and
 * reading it would enrol the wall's clients as visitors.
 */
export const WALL_FLAGS = {
  party_mode: { type: "boolean", codeDefault: false },
  headline: { type: "string", codeDefault: "(code default)" },
  accent_colour: { type: "string", codeDefault: "#3a3f4b" },
  pulse_seconds: { type: "number", codeDefault: 0 },
  banner: { type: "object", codeDefault: { text: "(code default)" } },
} as const;

export type WallFlagKey = keyof typeof WALL_FLAGS;
export type FlagValue = boolean | string | number | { [key: string]: unknown } | null;
export type FlagValues = Record<string, FlagValue>;
