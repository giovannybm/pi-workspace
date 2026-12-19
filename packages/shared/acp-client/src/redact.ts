const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Google API keys (AIza...)
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_GOOGLE_API_KEY]"],
  // Google OAuth access tokens (ya29....)
  [/\bya29\.[0-9A-Za-z._-]{15,}\b/g, "[REDACTED_OAUTH_TOKEN]"],
  // Generic provider keys (sk-..., ghp_..., github_pat_...)
  [/\b(?:sk-[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/g, "[REDACTED_KEY]"],
  // Authorization headers
  [/(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"',;]+/gi, "$1[REDACTED]"],
  // JSON token/secret/apiKey fields
  [
    /("(?:access_token|refresh_token|id_token|api_key|apiKey|token|secret|authorization)"\s*:\s*")([^"]+)(")/gi,
    "$1[REDACTED]$3",
  ],
];

/**
 * Scrubs API keys, OAuth tokens, and credential headers from diagnostic text
 * (e.g. captured stderr tails) before surfacing them to UI or error messages.
 */
export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const QUOTA_NOTICE_PATTERN =
  /\b(?:quota\s+(?:exceeded|reached|exhausted|limit)|third-party\s+quota\s+reached|resource_exhausted|rate\s*limit(?:ed)?|too\s+many\s+requests|429)\b/i;

/**
 * Detects quota / rate-limit notices (including hyphenated "Third-party quota reached",
 * inspired by EstebanForge/pi-extensions issues #39 and #43).
 */
export function isQuotaNotice(text: string): boolean {
  return QUOTA_NOTICE_PATTERN.test(text);
}

/**
 * Parses boolean config/flag values safely without treating `"off"` or `"false"` as truthy
 * (EstebanForge/pi-extensions issue #23).
 */
export function parseSafeBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return fallback;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "on" || normalized === "1" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "off" || normalized === "0" || normalized === "no") {
      return false;
    }
  }
  return fallback;
}
