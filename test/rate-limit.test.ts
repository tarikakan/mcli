import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDefaultConfig } from "../src/config.ts";
import { runAgentDiscussion } from "../src/discussion.ts";
import {
  detectRateLimit,
  formatWaitDuration,
  parseResetTiming,
} from "../src/rate-limit.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCliScript(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

test("detectRateLimit parses Codex relative duration, wall-clock time, and Claude epoch timestamps", () => {
  const now = new Date("2026-11-29T12:00:00Z").getTime();

  // Codex relative duration
  const rel = detectRateLimit({
    text: "You've hit your usage limit. Try again in 2 hours 15 minutes.",
    nowMs: now,
  });
  assert.ok(rel);
  assert.equal(rel.hasExplicitResetTime, true);
  // 2h15m = 8100s + 5s safety buffer = 8105s
  assert.equal(rel.retryAfterMs, 8_105_000);

  // Codex short relative duration in stderr error
  const shortErr = detectRateLimit({
    text: "",
    error: "HTTP 429 Too Many Requests: Rate limit reached. Please try again in 20s.",
    nowMs: now,
  });
  assert.ok(shortErr);
  assert.equal(shortErr.hasExplicitResetTime, true);
  assert.equal(shortErr.retryAfterMs, 25_000);

  // Claude pipe-epoch format
  const futureEpochSec = Math.floor((now + 600_000) / 1000);
  const claudeEpoch = detectRateLimit({
    text: `Claude AI usage limit reached|${futureEpochSec}`,
    nowMs: now,
  });
  assert.ok(claudeEpoch);
  assert.equal(claudeEpoch.hasExplicitResetTime, true);
  assert.equal(claudeEpoch.retryAfterMs, 605_000);

  // Claude UTC clock time
  const claudeClock = parseResetTiming("You've hit your limit · resets 4pm (UTC)", now);
  assert.ok(claudeClock);
  assert.equal(claudeClock.retryAfterMs, 4 * 3_600_000 + 5_000);

  // Backoff when no explicit reset time is given
  const backoff = detectRateLimit({
    text: "",
    error: "RESOURCE_EXHAUSTED: Quota exceeded for metric",
    attempt: 2,
    nowMs: now,
  });
  assert.ok(backoff);
  assert.equal(backoff.hasExplicitResetTime, false);
  assert.equal(backoff.retryAfterMs, 120_000);
});

test("detectRateLimit does NOT misfire on long normal technical answers discussing HTTP 429", () => {
  const longTutorial =
    "## Handling Rate Limits in Node.js\n\n" +
    "When calling external APIs, you may encounter HTTP 429 Too Many Requests or quota exceeded errors. " +
    "To handle rate limits gracefully, inspect the Retry-After header and apply exponential backoff.\n\n" +
    "x".repeat(950);

  assert.equal(detectRateLimit({ text: longTutorial }), undefined);
});

test("formatWaitDuration formats seconds, minutes, and hours cleanly", () => {
  assert.equal(formatWaitDuration(12_000), "12s");
  assert.equal(formatWaitDuration(125_000), "2m 5s");
  assert.equal(formatWaitDuration(3_725_000), "1h 2m 5s");
});

test("runAgentDiscussion pauses Claude when Codex hits usage limit, retries ONLY Codex, and waits before Round 2", async () => {
  const tmpDir = makeTempDir("mcli-rl-disc-");
  const eventLogPath = path.join(tmpDir, "events.log");
  const codexCountPath = path.join(tmpDir, "codex.count");

  try {
    const fakeCodex = makeFakeCliScript(
      tmpDir,
      "fake-codex.mjs",
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const logPath = ${JSON.stringify(eventLogPath)};
const countPath = ${JSON.stringify(codexCountPath)};
const n = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) + 1 : 1;
fs.writeFileSync(countPath, String(n));

const isSynth = prompt.includes("<agent_discussion_transcript>");
const isRound2 = prompt.includes('round="2"');

if (!isRound2 && !isSynth && n === 1) {
  fs.appendFileSync(logPath, "codex:r1:rate_limited\\n");
  process.stderr.write("You've hit your usage limit. Try again in 1s.\\n");
  process.exit(1);
} else if (isSynth) {
  fs.appendFileSync(logPath, "codex:synth:ok\\n");
  process.stdout.write("SYNTHESIS_OK\\n");
} else if (isRound2) {
  fs.appendFileSync(logPath, "codex:r2:ok\\n");
  process.stdout.write("CODEX_R2: saw_claude=" + prompt.includes("CLAUDE_R1_OK") + "\\n");
} else {
  fs.appendFileSync(logPath, "codex:r1:ok\\n");
  process.stdout.write("CODEX_R1_RECOVERED\\n");
}
`,
    );

    const fakeClaude = makeFakeCliScript(
      tmpDir,
      "fake-claude.mjs",
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : args[args.length - 1] || "";
const logPath = ${JSON.stringify(eventLogPath)};

if (prompt.includes('round="2"')) {
  fs.appendFileSync(logPath, "claude:r2:ok\\n");
  process.stdout.write("CLAUDE_R2: saw_codex=" + prompt.includes("CODEX_R1_RECOVERED") + "\\n");
} else {
  fs.appendFileSync(logPath, "claude:r1:ok\\n");
  process.stdout.write("CLAUDE_R1_OK\\n");
}
`,
    );

    const config = createDefaultConfig();
    config.agents.codex = { command: fakeCodex, outputMode: "text" };
    config.agents.claude = { command: fakeClaude, outputMode: "text" };

    const waitEvents: Array<{ participantLabel: string; roundLabel: string; attempt: number }> = [];

    const res = await runAgentDiscussion({
      targets: [
        { agent: "codex", model: "gpt-5.6-sol" },
        { agent: "claude", model: "opus" },
      ],
      userPrompt: "Joint analysis task",
      history: [],
      cwd: tmpDir,
      config,
      rounds: 2,
      synthesize: true,
      signal: new AbortController().signal,
      parallel: true,
      onRateLimitWait: async ({ participantLabel, roundLabel, attempt }) => {
        waitEvents.push({ participantLabel, roundLabel, attempt });
        fs.appendFileSync(eventLogPath, "wait:codex:r1\n");
        return "retry";
      },
    });

    assert.equal(waitEvents.length, 1);
    assert.match(waitEvents[0].participantLabel, /Codex/);
    assert.equal(waitEvents[0].attempt, 1);

    // Verify exact barrier ordering:
    // Claude MUST NOT run Round 2 until AFTER Codex waited AND recovered in Round 1!
    // And Claude MUST NOT be re-run for Round 1!
    const events = fs.readFileSync(eventLogPath, "utf8").trim().split("\n");
    const claudeR1Count = events.filter((e) => e === "claude:r1:ok").length;
    assert.equal(claudeR1Count, 1, "Claude must NOT be re-run for Round 1 when only Codex hit the limit");

    const waitIdx = events.indexOf("wait:codex:r1");
    const codexRecoverIdx = events.indexOf("codex:r1:ok");
    const claudeR2Idx = events.indexOf("claude:r2:ok");
    assert.ok(waitIdx !== -1 && codexRecoverIdx > waitIdx, "Codex must retry after waiting");
    assert.ok(claudeR2Idx > codexRecoverIdx, "Claude must wait for Codex to recover before starting Round 2");

    // All 5 messages succeeded cleanly
    assert.equal(res.hadError, false);
    assert.equal(res.messages.length, 5);
    assert.match(res.messages[0].content, /CODEX_R1_RECOVERED/);
    assert.match(res.messages[1].content, /CLAUDE_R1_OK/);
    assert.match(res.messages[2].content, /CODEX_R2: saw_claude=true/);
    assert.match(res.messages[3].content, /CLAUDE_R2: saw_codex=true/);
    assert.match(res.messages[4].content, /SYNTHESIS_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAgentDiscussion lets user choose 'skip' to continue without waiting when desired", async () => {
  const tmpDir = makeTempDir("mcli-rl-skip-");
  try {
    const alwaysLimited = makeFakeCliScript(
      tmpDir,
      "limited.mjs",
      `process.stderr.write("You've hit your usage limit. Try again in 2 hours.\\n"); process.exit(1);`,
    );
    const okAgent = makeFakeCliScript(
      tmpDir,
      "ok.mjs",
      `process.stdout.write("CLAUDE_OK\\n");`,
    );

    const config = createDefaultConfig();
    config.agents.codex = { command: alwaysLimited, outputMode: "text" };
    config.agents.claude = { command: okAgent, outputMode: "text" };

    let waited = 0;
    const res = await runAgentDiscussion({
      targets: [{ agent: "codex" }, { agent: "claude" }],
      userPrompt: "Test skip",
      history: [],
      cwd: tmpDir,
      config,
      rounds: 1,
      synthesize: false,
      signal: new AbortController().signal,
      onRateLimitWait: async () => {
        waited++;
        return "skip";
      },
    });

    assert.equal(waited, 1);
    assert.equal(res.messages.length, 2);
    assert.equal(res.messages[1].content.trim(), "CLAUDE_OK");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
