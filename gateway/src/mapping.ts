/**
 * Pure translation between OFREP and Flagsmith. No I/O lives here, so every
 * rule in this file is unit-tested directly.
 */

/** A flag as returned by Flagsmith's `/flags/` and `/identities/` SDK endpoints. */
export interface FlagsmithFlag {
  feature: { id: number; name: string; type?: string };
  feature_state_value: string | number | boolean | null;
  enabled: boolean;
  /** e.g. `STATIC`, `SPLIT; weight=50.0`, `TARGETING_MATCH; segment=beta-users`. */
  reason?: string | null;
  /** Variant key (`control`, or the key of a multivariate option). Identity evaluations only. */
  variant?: string | null;
}

export type OfrepReason = "STATIC" | "TARGETING_MATCH" | "SPLIT" | "DISABLED" | "UNKNOWN";

export type OfrepValue = boolean | string | number | Record<string, unknown>;

export interface OfrepSuccess {
  key: string;
  reason: OfrepReason;
  /**
   * Flagsmith's variant key when it reports one. Otherwise a name for the state
   * the flag is in: the spec makes this optional, but some providers refuse an
   * evaluation without it.
   */
  variant: string;
  /** Absent when the client should fall back to its code default. */
  value?: OfrepValue;
  metadata: Record<string, string | number | boolean>;
}

export interface FlagsmithTrait {
  trait_key: string;
  trait_value: string | number | boolean;
}

export interface FlagsmithIdentity {
  identifier: string;
  traits: FlagsmithTrait[];
}

export class InvalidContextError extends Error {}

export const TRAIT_KEY_MAX_LENGTH = 200;
export const TRAIT_VALUE_MAX_LENGTH = 2000;
export const IDENTIFIER_MAX_LENGTH = 2000;

/**
 * Turns an OFREP evaluation context into a Flagsmith identity.
 *
 * `targetingKey` becomes the identifier; every other property becomes a trait.
 * Flagsmith traits are flat scalars, so nested objects are flattened with dots
 * (`{company: {plan: "pro"}}` -> `company.plan`) and arrays are JSON-encoded.
 *
 * Returns `null` when there is no targeting key: Flagsmith can't evaluate
 * segments or percentage splits without an identity, so the caller falls back
 * to the environment's default flag state.
 */
export function contextToIdentity(context: Record<string, unknown>): FlagsmithIdentity | null {
  const targetingKey = context["targetingKey"];
  if (targetingKey === undefined || targetingKey === null || targetingKey === "") return null;
  if (typeof targetingKey !== "string") {
    throw new InvalidContextError("Context property 'targetingKey' must be a string");
  }
  if (targetingKey.length > IDENTIFIER_MAX_LENGTH) {
    throw new InvalidContextError(
      `Context property 'targetingKey' must be at most ${IDENTIFIER_MAX_LENGTH} characters`,
    );
  }

  const traits: FlagsmithTrait[] = [];
  const visit = (prefix: string, value: unknown): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      push(prefix, JSON.stringify(value));
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(`${prefix}.${k}`, v);
      }
    } else if (typeof value === "string" || typeof value === "boolean") {
      push(prefix, value);
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new InvalidContextError(`Context property '${prefix}' must be a finite number`);
      }
      push(prefix, value);
    } else {
      throw new InvalidContextError(`Context property '${prefix}' has an unsupported type`);
    }
  };
  const push = (key: string, value: string | number | boolean): void => {
    if (key.length > TRAIT_KEY_MAX_LENGTH) {
      throw new InvalidContextError(
        `Context property '${key.slice(0, 40)}…' has a name longer than ${TRAIT_KEY_MAX_LENGTH} characters`,
      );
    }
    if (typeof value === "string" && value.length > TRAIT_VALUE_MAX_LENGTH) {
      throw new InvalidContextError(
        `Context property '${key}' must be at most ${TRAIT_VALUE_MAX_LENGTH} characters`,
      );
    }
    traits.push({ trait_key: key, trait_value: value });
  };

  for (const [key, value] of Object.entries(context)) {
    if (key === "targetingKey") continue;
    visit(key, value);
  }
  return { identifier: targetingKey, traits };
}

/** Flagsmith reasons carry detail after a semicolon; OFREP wants the bare code. */
export function mapReason(reason: string | null | undefined): OfrepReason {
  const code = (reason ?? "").split(";")[0]?.trim().toUpperCase();
  switch (code) {
    case "STATIC":
    case "DEFAULT":
      return "STATIC";
    case "SPLIT":
      return "SPLIT";
    case "TARGETING_MATCH":
    case "IDENTITY_OVERRIDE":
      return "TARGETING_MATCH";
    default:
      return "UNKNOWN";
  }
}

/** A string value that holds a JSON object is delivered as an object flag. */
function parseValue(raw: string | number | boolean): OfrepValue {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON after all: keep the string.
    }
  }
  return raw;
}

/** Everything about an evaluation except its value: key, reason, variant and metadata. */
function describe(flag: FlagsmithFlag): OfrepSuccess {
  const metadata: OfrepSuccess["metadata"] = {
    enabled: flag.enabled,
    featureId: flag.feature.id,
  };
  if (flag.feature.type) metadata["featureType"] = flag.feature.type;
  if (flag.reason) metadata["flagsmithReason"] = flag.reason;

  return { key: flag.feature.name, reason: mapReason(flag.reason), variant: flag.variant || switchName(flag), metadata };
}

/** The name given to a flag's state when Flagsmith reports no variant key for it. */
const switchName = (flag: FlagsmithFlag): string => (flag.enabled ? "enabled" : "disabled");
/** As above, for an enabled flag serving its one configured value. */
const SOLE_VALUE_VARIANT = "default";

/**
 * Translates one Flagsmith flag into an OFREP evaluation.
 *
 * A Flagsmith flag is two things at once, an on/off switch and an optional
 * value, while an OFREP flag has exactly one typed value. The rule:
 *
 * | Flagsmith flag            | OFREP result                                   |
 * |---------------------------|------------------------------------------------|
 * | no value                  | boolean: the switch itself                     |
 * | value, switched on        | the value (string, number, boolean or object)  |
 * | value, switched off       | reason `DISABLED`, no value: use code default  |
 *
 * An empty string counts as no value: it is what a blank value field stores.
 * The switch state is always in `metadata.enabled`, whatever the value type.
 */
export function mapFlag(flag: FlagsmithFlag): OfrepSuccess {
  const result = describe(flag);
  const raw = flag.feature_state_value;
  if (raw === null || raw === "") {
    result.value = flag.enabled;
  } else if (flag.enabled) {
    result.value = parseValue(raw);
    if (!flag.variant) result.variant = SOLE_VALUE_VARIANT;
  } else {
    result.reason = "DISABLED";
  }
  return result;
}

/**
 * `<flag>.enabled` is a virtual boolean flag exposing the on/off switch of a
 * flag that also carries a value, so one flag can gate a feature and configure it.
 */
export const ENABLED_SUFFIX = ".enabled";

export function mapEnabledSwitch(flag: FlagsmithFlag): OfrepSuccess {
  return { ...describe(flag), key: `${flag.feature.name}${ENABLED_SUFFIX}`, value: flag.enabled };
}
