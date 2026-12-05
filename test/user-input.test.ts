import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDefaultConfig } from "../src/config.ts";
import { runAgentDiscussion } from "../src/discussion.ts";
import {
  detectUserQuestion,
  extractApprovedChecklistPermissions,
  formatUserClarificationBlock,
  summarizeUserDecision,
} from "../src/user-input.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCliScript(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

test("detectUserQuestion parses bulleted option tiers, recommendation, and confirmation question", () => {
  const codexReply = `
Before running the analysis, pick a depth tier:

    •  basic  — feasibility test and concise technical report
    •  standard  — article-level analysis with uncertainties and novelty check
    •  advanced  — deeper analysis with multiple independent validations
    •  q1_targeted  — submission-grade, exhaustive validation and review

    I recommend  standard  for applying the entropy/MEM excited-state gate to the state with the
    OPE truncated at \\(D\\le5\\).

    Please also confirm: by  D=<5 , do you mean include dimensions \\(D=0,3,4,5\\), excluding \\(D\\ge6\\)?
`;

  const detected = detectUserQuestion(codexReply);
  assert.ok(detected, "expected options + confirmation question to be detected");
  assert.equal(detected.options.length, 4);
  assert.deepEqual(
    detected.options.map((o) => o.label),
    ["basic", "standard", "advanced", "q1_targeted"],
  );
  assert.equal(detected.recommendedIndex, 1);
  assert.equal(detected.options[1].recommended, true);
  assert.equal(detected.questions.length, 1);
  assert.match(detected.questions[0], /Please also confirm:/i);
});

test("detectUserQuestion parses numbered options and standalone confirmation prompts", () => {
  const numbered = `
Which approach would you like me to use?
1. fast — quick heuristic check
2. thorough — full cross-validation (recommended)
`;
  const det1 = detectUserQuestion(numbered);
  assert.ok(det1);
  assert.equal(det1.options.length, 2);
  assert.equal(det1.recommendedIndex, 1);

  const confirmOnly = `Before I proceed, please confirm whether you want to overwrite the existing output table?`;
  const det2 = detectUserQuestion(confirmOnly);
  assert.ok(det2);
  assert.equal(det2.options.length, 0);
  assert.equal(det2.questions.length, 1);
});

test("detectUserQuestion does NOT misfire on completed reports with bullet lists or polite closings", () => {
  const completedReport = `
## Summary of Findings

We verified all three modules and updated the configuration:

- **parser.ts** — fixed edge-case quoting
- **config.ts** — added default fallback values
- **session.ts** — ensured atomic file writes

All 42 unit tests pass. Let me know if you have any questions!
`;
  assert.equal(detectUserQuestion(completedReport), undefined);
});

test("formatUserClarificationBlock formats selected option and confirmation note cleanly", () => {
  const block = formatUserClarificationBlock({
    selectedOption: {
      index: 2,
      label: "standard",
      description: "article-level analysis with uncertainties",
      recommended: true,
    },
    note: "yes, D=0,3,4,5 excluding D>=6",
  });
  assert.match(block, /<user_decision>/);
  assert.match(block, /Selected option: standard/);
  assert.match(block, /yes, D=0,3,4,5 excluding D>=6/);
});

test("runAgentDiscussion lets user pick options mid-discussion, retries immediately, and propagates decision + steering notes to Round 2", async () => {
  const tmpDir = makeTempDir("mcli-user-input-disc-");
  try {
    const fakeCodex = makeFakeCliScript(
      tmpDir,
      "fake-codex.mjs",
      `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const hasDecision = prompt.includes("<user_decision>");
const isRound2 = prompt.includes('round="2"');
const isSynth = prompt.includes("<agent_discussion_transcript>");

if (isSynth) {
  process.stdout.write("SYNTHESIS: opt=" + prompt.includes("Selected option: standard") + " steer=" + prompt.includes("keep tables concise") + "\\n");
} else if (isRound2) {
  process.stdout.write("CODEX_R2: opt=" + prompt.includes("Selected option: standard") + " confirm=" + prompt.includes("D=0,3,4,5") + " steer=" + prompt.includes("keep tables concise") + "\\n");
} else if (!hasDecision) {
  process.stdout.write([
    "• basic — feasibility test",
    "• standard — article-level analysis",
    "• advanced — deeper validation",
    "",
    "I recommend standard for this calculation.",
    "Please also confirm: by D<=5 do you mean D=0,3,4,5?"
  ].join("\\n") + "\\n");
} else {
  process.stdout.write("CODEX_R1_DONE: running standard with D=0,3,4,5\\n");
}
`,
    );

    const fakeClaude = makeFakeCliScript(
      tmpDir,
      "fake-claude.mjs",
      `
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : args[args.length - 1] || "";
if (prompt.includes('round="2"')) {
  process.stdout.write("CLAUDE_R2: saw_codex_done=" + prompt.includes("CODEX_R1_DONE") + " saw_decision=" + prompt.includes("Selected option: standard") + " steer=" + prompt.includes("keep tables concise") + "\\n");
} else {
  process.stdout.write("CLAUDE_R1_DONE: independent derivation complete.\\n");
}
`,
    );

    const config = createDefaultConfig();
    config.agents.codex = { command: fakeCodex, outputMode: "text" };
    config.agents.claude = { command: fakeClaude, outputMode: "text" };

    let inputPrompts = 0;
    const clarificationsLogged: string[] = [];
    const pendingSteering = ["keep tables concise"];

    const res = await runAgentDiscussion({
      targets: [
        { agent: "codex", model: "gpt-5.6-sol" },
        { agent: "claude", model: "opus" },
      ],
      userPrompt: "Run entropy/MEM excited-state gate with D<=5",
      history: [],
      cwd: tmpDir,
      config,
      rounds: 2,
      synthesize: true,
      signal: new AbortController().signal,
      parallel: true,
      onUserInputRequest: async ({ question }) => {
        inputPrompts++;
        assert.equal(question.options.length, 3);
        assert.equal(question.recommendedIndex, 1);
        return {
          selectedOption: question.options[1],
          note: "yes, D=0,3,4,5",
        };
      },
      onUserClarification: ({ summary }) => {
        clarificationsLogged.push(summary);
      },
      consumeSteeringNotes: () => pendingSteering.splice(0),
    });

    assert.equal(inputPrompts, 1, "should prompt user once for Codex's Round 1 options");
    assert.ok(clarificationsLogged.some((s) => s.includes("option: standard")));
    assert.ok(clarificationsLogged.some((s) => s.includes("keep tables concise")));

    assert.equal(res.messages.length, 5);
    assert.match(res.messages[0].content, /CODEX_R1_DONE: running standard with D=0,3,4,5/);
    assert.match(res.messages[1].content, /CLAUDE_R1_DONE/);
    assert.match(res.messages[2].content, /CODEX_R2: opt=true confirm=true steer=true/);
    assert.match(res.messages[3].content, /CLAUDE_R2: saw_codex_done=true saw_decision=true steer=true/);
    assert.match(res.messages[4].content, /SYNTHESIS: opt=true steer=true/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectUserQuestion parses 'What I need from you' checklist with nested Permissions and extracts permissions only for approved items", () => {
  const agentReply = `
    What I need from you

    1. Subject: accept the spin-validation subject, or prefer the spectral reproduction as a
    basic-tier project.
    2. Framing: is a methods-leaning paper acceptable, with the spin-response physics as a secondary
    result?
    3. Permissions:
       •  git init  with a snapshot commit in  nrqcd_py .
       • Creating  /Volumes/TA_4TB/Hadrons/scientific_research_spin/ .
       • Running  pytest .
       • Adding the bug-reproduction tests. Steps 1–2 don't change the package source.
  `;

  const detected = detectUserQuestion(agentReply);
  assert.ok(detected, "expected multi-item checklist to be detected");
  assert.equal(detected.mode, "checklist");
  assert.ok(detected.checklistItems);
  assert.equal(detected.checklistItems.length, 6);

  assert.equal(detected.checklistItems[0].category, "Subject");
  assert.match(detected.checklistItems[0].text, /spin-validation subject.*basic-tier project/);
  assert.equal(detected.checklistItems[1].category, "Framing");
  assert.match(detected.checklistItems[1].text, /methods-leaning paper acceptable.*secondary result\?/);

  assert.equal(detected.checklistItems[2].category, "Permissions");
  assert.equal(detected.checklistItems[2].isPermission, true);
  assert.match(detected.checklistItems[2].text, /git init/);

  assert.equal(detected.checklistItems[3].category, "Permissions");
  assert.match(detected.checklistItems[3].text, /\/Volumes\/TA_4TB\/Hadrons\/scientific_research_spin\//);

  assert.equal(detected.checklistItems[4].category, "Permissions");
  assert.match(detected.checklistItems[4].text, /Running pytest/);

  assert.equal(detected.checklistItems[5].category, "Permissions");
  assert.match(detected.checklistItems[5].text, /Adding the bug-reproduction tests/);

  // User approves items 1, 2, 4, 5 and rejects items 3 (git init) and 6 (bug-repro tests)
  const response = {
    checklistDecisions: detected.checklistItems.map((item, idx) => ({
      item,
      approved: idx !== 2 && idx !== 5,
    })),
    note: "Accept spin-validation subject",
  };

  assert.equal(
    summarizeUserDecision(response),
    "approved 4/6 (rejected #3,#6) · Accept spin-validation subject",
  );

  const block = formatUserClarificationBlock(response, detected);
  assert.match(block, /\[APPROVED\] Subject:/);
  assert.match(block, /\[APPROVED\] Permissions: Running pytest/);
  assert.match(block, /\[REJECTED\] Permissions: git init/);
  assert.match(block, /\[REJECTED\] Permissions: Adding the bug-reproduction tests/);

  const granted = extractApprovedChecklistPermissions(response, "/Users/alice/nrqcd_py", "claude");
  assert.deepEqual(granted.allowedDirs, ["/Volumes/TA_4TB/Hadrons/scientific_research_spin"]);
  assert.deepEqual(granted.allowedTools, ["Bash(pytest:*)"]);
  assert.equal(granted.allowedTools.includes("Bash(git:*)"), false, "rejected git init must not be granted");
});

test("runAgentDiscussion applies approved checklist permissions (--allowedTools) and sends [APPROVED]/[REJECTED] on retry", async () => {
  const tmpDir = makeTempDir("mcli-checklist-disc-");
  try {
    const fakeClaude = makeFakeCliScript(
      tmpDir,
      "fake-claude.mjs",
      `
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const hasPytest = args.includes("Bash(pytest:*)");
const hasGit = args.includes("Bash(git:*)");
if (prompt.includes("<user_decision>")) {
  const approvedPytest = prompt.includes("[APPROVED] Permissions: Running pytest.");
  const rejectedGit = prompt.includes("[REJECTED] Permissions: git init in repo.");
  process.stdout.write("CLAUDE_DONE: hasPytest=" + hasPytest + " hasGit=" + hasGit + " ok=" + (approvedPytest && rejectedGit) + "\\n");
} else if (prompt.includes('round="2"') || prompt.includes("<agent_discussion_transcript>")) {
  process.stdout.write("CLAUDE_FOLLOWUP\\n");
} else {
  process.stdout.write([
    "What I need from you",
    "",
    "1. Subject: accept spin validation.",
    "2. Permissions:",
    "   • git init in repo.",
    "   • Running pytest.",
  ].join("\\n") + "\\n");
}
`,
    );

    const fakeCodex = makeFakeCliScript(
      tmpDir,
      "fake-codex.mjs",
      `process.stdout.write("CODEX_OK\\n");`,
    );

    const config = createDefaultConfig();
    config.agents.claude = { command: fakeClaude, outputMode: "text" };
    config.agents.codex = { command: fakeCodex, outputMode: "text" };

    const res = await runAgentDiscussion({
      targets: [{ agent: "claude" }, { agent: "codex" }],
      userPrompt: "Plan and execute spin study",
      history: [],
      cwd: tmpDir,
      config,
      rounds: 1,
      synthesize: false,
      signal: new AbortController().signal,
      onUserInputRequest: async ({ question }) => {
        assert.equal(question.mode, "checklist");
        assert.equal(question.checklistItems?.length, 3);
        return {
          checklistDecisions: question.checklistItems!.map((item) => ({
            item,
            approved: !item.text.includes("git init"),
          })),
        };
      },
    });

    assert.equal(res.hadError, false);
    assert.match(res.messages[0].content, /CLAUDE_DONE: hasPytest=true hasGit=false ok=true/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
