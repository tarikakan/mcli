export interface DetectedRateLimit {
  reason: string;
  excerpt: string;
  retryAfterMs: number;
  resetAt?: Date;
  hasExplicitResetTime: boolean;
}

export type RateLimitWaitAction = "retry" | "skip" | "abort";

// Matches rate/usage/quota limit errors across Claude, Codex, Agy/Gemini, DeepSeek, and Kimi
const RATE_LIMIT_ERROR_REGEX =
  /(?:you'?ve\s+hit\s+your\s+(?:usage\s+)?limit|usage\s+limit\s+(?:reached|exceeded)|claude\s+ai\s+usage\s+limit\s+reached|rate[_\s-]?limit(?:ed|\s+reached|\s+exceeded)?|too\s+many\s+requests|\bhttp\s*429\b|\bstatus\s*(?:code\s*)?429\b|\b429\b.*(?:limit|quota|many\s+requests|throttl)|quota\s+exceeded|insufficient[_\s-]?quota|resource[_\s-]?exhausted|overloaded[_\s-]?error|\b529\b.*overload|limit\s+will\s+reset|try\s+again\s+(?:at|in|after)\s+(?:\d|a\s+few|about)|resets?\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i;

// Stricter regex when the CLI exited 0 and wrote the message to stdout text (no stderr error)
const RATE_LIMIT_TEXT_ONLY_REGEX =
  /(?:you'?ve\s+hit\s+your\s+(?:usage\s+)?limit|usage\s+limit\s+(?:reached|exceeded)|claude\s+ai\s+usage\s+limit\s+reached|rate[_\s-]?limit\s+(?:reached|exceeded)|too\s+many\s+requests|quota\s+exceeded|resource[_\s-]?exhausted|overloaded[_\s-]?error|limit\s+will\s+reset|hit\s+your\s+limit\s*[·•-]\s*resets)/i;

const DEFAULT_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 900_000];
const MAX_WAIT_MS = 12 * 60 * 60 * 1000; // cap parsed wait at 12h
const MIN_WAIT_MS = 2_000;
const SAFETY_BUFFER_MS = 5_000;

export function getBackoffWaitMs(attempt: number): number {
  const idx = Math.max(0, Math.min(DEFAULT_BACKOFF_MS.length - 1, attempt - 1));
  return DEFAULT_BACKOFF_MS[idx];
}

/**
 * Attempts to parse an explicit retry delay or wall-clock reset time from a CLI limit message.
 * Supports:
 * - Claude pipe epoch: `Claude AI usage limit reached|1764420000`
 * - Relative durations: `in 2 hours 15 minutes`, `in 45m`, `in 90 seconds`, `after 30s`, `in 1h 5m 10s`
 * - Clock times: `at 3:45 PM`, `resets 4pm (UTC)`, `resets at 14:30`, `until 18:00`
 */
export function parseResetTiming(
  text: string,
  nowMs = Date.now(),
): { retryAfterMs: number; resetAt: Date } | undefined {
  // 1. Claude epoch format: `usage limit reached|1764420000`
  const epochMatch = text.match(/limit\s+reached\|(\d{10,13})\b/i);
  if (epochMatch) {
    const raw = Number.parseInt(epochMatch[1], 10);
    const targetMs = raw < 1e12 ? raw * 1000 : raw;
    const delta = targetMs - nowMs;
    if (delta > 0 && delta <= MAX_WAIT_MS) {
      const waitMs = Math.max(MIN_WAIT_MS, delta + SAFETY_BUFFER_MS);
      return { retryAfterMs: waitMs, resetAt: new Date(nowMs + waitMs) };
    }
  }

  // 2. Relative duration: `try again in 2 hours 15 minutes`, `resets in 45m`, `retry after 20s`
  const relClause = text.match(
    /(?:try\s+again\s+in|retry\s+(?:in|after)|resets?\s+in|wait(?:\s+for)?|available\s+in)\s+([^\n.,;!?]{1,48})/i,
  );
  if (relClause) {
    const durStr = relClause[1];
    let totalMs = 0;
    let matchedAny = false;
    const unitRegex = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
    for (const m of durStr.matchAll(unitRegex)) {
      const val = Number.parseFloat(m[1]);
      const unit = m[2].toLowerCase();
      if (!Number.isFinite(val) || val < 0) continue;
      matchedAny = true;
      if (unit.startsWith("h")) totalMs += val * 3_600_000;
      else if (unit.startsWith("m")) totalMs += val * 60_000;
      else if (unit.startsWith("s")) totalMs += val * 1_000;
    }
    if (matchedAny && totalMs > 0) {
      // For very short durations (<= 5s, e.g. quick tests or brief 429s), add smaller buffer
      const buffer = totalMs <= 5_000 ? 500 : SAFETY_BUFFER_MS;
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(1_000, Math.round(totalMs + buffer)));
      return { retryAfterMs: waitMs, resetAt: new Date(nowMs + waitMs) };
    }
  }

  // 3. Wall-clock reset time: `try again at 3:45 PM`, `resets 4pm (UTC)`, `resets at 14:30`
  const clockMatch = text.match(
    /(?:try\s+again\s+at|resets?(?:\s+at)?|available\s+at|until)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?(utc|gmt)\)?)?/i,
  );
  if (clockMatch) {
    let hour = Number.parseInt(clockMatch[1], 10);
    const minute = clockMatch[2] ? Number.parseInt(clockMatch[2], 10) : 0;
    const ampm = clockMatch[3]?.toLowerCase();
    const isUtc = Boolean(clockMatch[4]);

    if (minute >= 0 && minute < 60) {
      if (ampm === "pm" && hour >= 1 && hour <= 11) hour += 12;
      else if (ampm === "am" && hour === 12) hour = 0;

      if (hour >= 0 && hour <= 23 && (ampm || clockMatch[2])) {
        const target = new Date(nowMs);
        if (isUtc) {
          target.setUTCHours(hour, minute, 0, 0);
          if (target.getTime() <= nowMs) {
            target.setUTCDate(target.getUTCDate() + 1);
          }
        } else {
          target.setHours(hour, minute, 0, 0);
          if (target.getTime() <= nowMs) {
            target.setDate(target.getDate() + 1);
          }
        }
        const delta = target.getTime() - nowMs;
        if (delta > 0 && delta <= MAX_WAIT_MS) {
          const waitMs = Math.max(MIN_WAIT_MS, delta + SAFETY_BUFFER_MS);
          return { retryAfterMs: waitMs, resetAt: new Date(nowMs + waitMs) };
        }
      }
    }
  }

  return undefined;
}

/**
 * Inspects an agent run result to determine whether it failed due to a usage/rate/quota limit.
 * High precision: will not misfire on long normal responses that merely discuss HTTP 429 in code.
 */
export function detectRateLimit(opts: {
  text: string;
  error?: string;
  attempt?: number;
  nowMs?: number;
}): DetectedRateLimit | undefined {
  const errText = (opts.error ?? "").trim();
  const bodyText = opts.text.trim();

  let matchedSource: string | undefined;
  if (errText && RATE_LIMIT_ERROR_REGEX.test(errText)) {
    matchedSource = errText;
  } else if (bodyText && bodyText.length <= 900 && RATE_LIMIT_TEXT_ONLY_REGEX.test(bodyText)) {
    matchedSource = bodyText;
  } else if (errText && bodyText && bodyText.length <= 1200 && RATE_LIMIT_ERROR_REGEX.test(`${errText}\n${bodyText}`)) {
    matchedSource = `${errText}\n${bodyText}`;
  }

  if (!matchedSource) return undefined;

  const combined = [errText, bodyText].filter(Boolean).join("\n");
  const nowMs = opts.nowMs ?? Date.now();
  const parsedTiming = parseResetTiming(combined, nowMs);
  const attempt = opts.attempt ?? 1;
  const retryAfterMs = parsedTiming?.retryAfterMs ?? getBackoffWaitMs(attempt);
  const resetAt = parsedTiming?.resetAt ?? new Date(nowMs + retryAfterMs);

  const lines = matchedSource
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bestLine =
    lines.find((l) => RATE_LIMIT_ERROR_REGEX.test(l)) ?? lines[0] ?? "Usage/rate limit reached";
  const excerpt = bestLine.length > 140 ? bestLine.slice(0, 139) + "…" : bestLine;

  return {
    reason: "Usage / rate limit reached",
    excerpt,
    retryAfterMs,
    resetAt,
    hasExplicitResetTime: Boolean(parsedTiming),
  };
}

export function formatWaitDuration(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m ${secs}s` : `${hours}h ${secs}s`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * Default non-interactive sleep waiter that respects AbortSignal cleanly.
 */
export function waitWithAbort(ms: number, signal: AbortSignal): Promise<RateLimitWaitAction> {
  if (signal.aborted) return Promise.resolve("abort");
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("abort");
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("retry");
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
