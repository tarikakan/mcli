import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { kimiAdapter } from "../src/adapters/kimi.ts";
import { parseCliArgs, parseExecutionModeValue, parseInlineInput } from "../src/cli-args.ts";
import { createDefaultConfig } from "../src/config.ts";
import { runAgentDiscussion } from "../src/discussion.ts";
import {
  buildFullAutomatePromptPrefix,
  extractPromptExistingDirs,
  normalizeDirPath,
  prependExecutionModePolicy,
} from "../src/permissions.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCliScript(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

describe("execution modes: Full Automate vs Manual", () => {
  it("parses --mode, --auto, --full-automate, and --manual on CLI and inline", () => {
    assert.equal(parseExecutionModeValue("auto"), "auto");
    assert.equal(parseExecutionModeValue("full-automate"), "auto");
    assert.equal(parseExecutionModeValue("automate"), "auto");
    assert.equal(parseExecutionModeValue("manual"), "manual");
    assert.equal(parseExecutionModeValue("interactive"), "manual");
    assert.equal(parseExecutionModeValue("unknown"), undefined);

    const cliAuto = parseCliArgs(["--auto", "--add-dir", "/tmp/data", "--claude", "run task"]);
    assert.equal(cliAuto.executionMode, "auto");
    assert.deepEqual(cliAuto.addDirs, ["/tmp/data"]);
    assert.equal(cliAuto.prompt, "run task");
    assert.deepEqual(cliAuto.unknownFlags, []);

    const cliFullAutomate = parseCliArgs(["--full-automate", "--codex", "fix tests"]);
    assert.equal(cliFullAutomate.executionMode, "auto");
    assert.equal(cliFullAutomate.prompt, "fix tests");

    const cliModeEq = parseCliArgs(["--mode=manual", "--claude", "explain"]);
    assert.equal(cliModeEq.executionMode, "manual");
    assert.equal(cliModeEq.prompt, "explain");

    const cliModeSpace = parseCliArgs(["--mode", "auto", "build"]);
    assert.equal(cliModeSpace.executionMode, "auto");
    assert.equal(cliModeSpace.prompt, "build");

    const inlineSwitchAuto = parseInlineInput("--auto");
    assert.equal(inlineSwitchAuto.executionMode, "auto");
    assert.equal(inlineSwitchAuto.switchOnly, true);

    const inlineSwitchManual = parseInlineInput("--manual");
    assert.equal(inlineSwitchManual.executionMode, "manual");
    assert.equal(inlineSwitchManual.switchOnly, true);

    const inlineWithPrompt = parseInlineInput("--full-automate --claude --codex refactor auth");
    assert.equal(inlineWithPrompt.executionMode, "auto");
    assert.equal(inlineWithPrompt.switchOnly, false);
    assert.equal(inlineWithPrompt.prompt, "refactor auth");

    // --full-automate combined with --agent discussion at start, middle, or end
    const cliDiscMid = parseCliArgs([
      "--codex",
      "--claude",
      "--agent",
      "discussion",
      "--full-automate",
      "investigate bugs",
    ]);
    assert.equal(cliDiscMid.discuss, true);
    assert.equal(cliDiscMid.executionMode, "auto");
    assert.deepEqual(cliDiscMid.agents, ["codex", "claude"]);
    assert.equal(cliDiscMid.prompt, "investigate bugs");

    const cliDiscEnd = parseCliArgs([
      "--codex",
      "--claude",
      "investigate bugs",
      "--agent",
      "discussion",
      "--full-automate",
    ]);
    assert.equal(cliDiscEnd.discuss, true);
    assert.equal(cliDiscEnd.executionMode, "auto");
    assert.equal(cliDiscEnd.prompt, "investigate bugs");

    const inlineDisc = parseInlineInput(
      "--codex --gpt-5.6-sol --claude --opus --agent discussion --full-automate fix build and run tests",
    );
    assert.equal(inlineDisc.discuss, true);
    assert.equal(inlineDisc.executionMode, "auto");
    assert.deepEqual(inlineDisc.targets, [
      { agent: "codex", model: "gpt-5.6-sol" },
      { agent: "claude", model: "opus" },
    ]);
    assert.equal(inlineDisc.prompt, "fix build and run tests");

    const inlineEnd = parseInlineInput("refactor src/index.ts --claude --full-automate");
    assert.equal(inlineEnd.executionMode, "auto");
    assert.deepEqual(inlineEnd.agents, ["claude"]);
    assert.equal(inlineEnd.prompt, "refactor src/index.ts");
  });

  it("extracts existing external directories mentioned in a prompt while ignoring cwd and binaries", () => {
    const cwd = makeTempDir("mcli-prompt-cwd-");
    const extDir = makeTempDir("mcli-prompt-ext-");
    const extFile = path.join(extDir, "notes.txt");
    fs.writeFileSync(extFile, "data", "utf8");
    try {
      const found = extractPromptExistingDirs(
        `Compare ${extFile} with ${cwd} using /usr/bin/python3 and ignore /nonexistent/path/xyz`,
        cwd,
      );
      assert.deepEqual(found, [extDir]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("builds Full Automate directory scope policy only in auto mode and unescapes dragged paths", () => {
    const cwd = "/Users/alice/workspace";
    const extra = "/Volumes/My Drive/Dataset";

    assert.equal(normalizeDirPath("/Volumes/My\\ Drive/Dataset", cwd), extra);

    const prefix = buildFullAutomatePromptPrefix(cwd, [extra]);
    assert.match(prefix, /<execution_mode mode="full-automate">/);
    assert.ok(prefix.includes(cwd));
    assert.ok(prefix.includes(extra));
    assert.match(prefix, /Stay strictly within the authorized directories/i);

    assert.equal(prependExecutionModePolicy("hello", "manual", cwd, [extra]), "hello");
    assert.equal(prependExecutionModePolicy("hello", undefined, cwd, [extra]), "hello");
    const autoPrompt = prependExecutionModePolicy("hello", "auto", cwd, [extra]);
    assert.ok(autoPrompt.startsWith('<execution_mode mode="full-automate">'));
    assert.ok(autoPrompt.endsWith("hello"));
  });

  it("passes permission flags and --add-dir to kimiAdapter", async () => {
    const tmpDir = makeTempDir("mcli-kimi-mode-");
    const extraDir = makeTempDir("mcli-kimi-ext-");
    try {
      const fakeKimi = makeFakeCliScript(
        tmpDir,
        "kimi",
        `process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");`,
      );

      const ctrl = new AbortController();
      const fullRes = await kimiAdapter.run({
        prompt: "hi",
        rawUserPrompt: "hi",
        history: [],
        cwd: tmpDir,
        permissionMode: "full",
        allowedDirs: [extraDir],
        config: { command: fakeKimi, outputMode: "text" },
        signal: ctrl.signal,
        onEvent: () => {},
      });
      const fullArgs = JSON.parse(fullRes.text.trim()) as string[];
      assert.ok(fullArgs.includes("--yolo"));
      assert.equal(fullArgs[fullArgs.indexOf("--add-dir") + 1], extraDir);

      const roRes = await kimiAdapter.run({
        prompt: "hi",
        rawUserPrompt: "hi",
        history: [],
        cwd: tmpDir,
        permissionMode: "read-only",
        config: { command: fakeKimi, outputMode: "text" },
        signal: ctrl.signal,
        onEvent: () => {},
      });
      const roArgs = JSON.parse(roRes.text.trim()) as string[];
      assert.ok(roArgs.includes("--plan"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(extraDir, { recursive: true, force: true });
    }
  });

  it("runs discussions autonomously in Full Automate mode without prompting inside authorized dirs, while protecting outside dirs", async () => {
    const tmpDir = makeTempDir("mcli-auto-disc-");
    const allowedDir = makeTempDir("mcli-auto-allowed-");
    const outsideDir = makeTempDir("mcli-auto-outside-");

    try {
      const fakeClaude = makeFakeCliScript(
        tmpDir,
        "claude",
        `
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const permIdx = args.indexOf("--permission-mode");
const perm = permIdx !== -1 ? args[permIdx + 1] : "";
const addDirs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--add-dir" && args[i + 1]) addDirs.push(args[i + 1]);
}
let text;
if (prompt.includes("ASK_CONFIRM") && !prompt.includes("<user_decision>")) {
  text = "Should I proceed with refactoring the files inside the workspace? Please confirm before I continue.";
} else if (prompt.includes("NEED_OUTSIDE") && !addDirs.includes(${JSON.stringify(outsideDir)})) {
  text = "I need Read access to " + ${JSON.stringify(outsideDir)} + " to inspect external files.";
} else {
  text = "CLAUDE_DONE perm=" + perm + " has_policy=" + prompt.includes('<execution_mode mode="full-automate">') + " has_allowed=" + addDirs.includes(${JSON.stringify(allowedDir)});
}
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
`,
      );

      const fakeCodex = makeFakeCliScript(
        tmpDir,
        "codex",
        `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const hasBypass = args.includes("--dangerously-bypass-approvals-and-sandbox");
const addDirs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--add-dir" && args[i + 1]) addDirs.push(args[i + 1]);
}
const text = "CODEX_DONE bypass=" + hasBypass + " has_policy=" + prompt.includes('<execution_mode mode="full-automate">') + " has_allowed=" + addDirs.includes(${JSON.stringify(allowedDir)});
console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text } }));
`,
      );

      const config = createDefaultConfig();
      config.permissionMode = "edit"; // deliberately manual default to verify Full Automate overrides to "full"
      config.agents.claude = { command: fakeClaude, outputMode: "stream-json" };
      config.agents.codex = { command: fakeCodex, outputMode: "stream-json" };

      // 1. In Full Automate mode: zero permission or user-input prompts for authorized dirs,
      //    and routine confirmation pauses auto-continue autonomously!
      let permPrompts = 0;
      let userInputPrompts = 0;
      const autoRes = await runAgentDiscussion({
        targets: [{ agent: "claude" }, { agent: "codex" }],
        userPrompt: "ASK_CONFIRM refactor files",
        history: [],
        allowedDirs: [allowedDir],
        executionMode: "auto",
        cwd: tmpDir,
        config,
        rounds: 1,
        synthesize: false,
        signal: new AbortController().signal,
        parallel: true,
        onPermissionRequest: async () => {
          permPrompts++;
          return "decline";
        },
        onUserInputRequest: async () => {
          userInputPrompts++;
          return { skipped: true };
        },
      });

      assert.equal(permPrompts, 0, "should not prompt for permissions inside authorized dirs");
      assert.equal(userInputPrompts, 0, "should not pause for user confirmation in Full Automate mode");
      assert.equal(autoRes.messages[0].content, "CLAUDE_DONE perm=bypassPermissions has_policy=true has_allowed=true");
      assert.equal(autoRes.messages[1].content, "CODEX_DONE bypass=true has_policy=true has_allowed=true");

      // 2. If an agent asks for an UNAPPROVED directory outside the authorized list, boundary is still protected
      let requestedOutside: string[] = [];
      await runAgentDiscussion({
        targets: [{ agent: "claude" }, { agent: "codex" }],
        userPrompt: "NEED_OUTSIDE inspect external dir",
        history: [],
        allowedDirs: [allowedDir],
        executionMode: "auto",
        cwd: tmpDir,
        config,
        rounds: 1,
        synthesize: false,
        signal: new AbortController().signal,
        parallel: true,
        onPermissionRequest: async ({ request }) => {
          requestedOutside = request.requestedDirs;
          return "decline";
        },
      });
      assert.deepEqual(requestedOutside, [outsideDir]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(allowedDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("runs one-shot CLI with --auto and --add-dir passing full permissions and directory policy", () => {
    const tmpDir = makeTempDir("mcli-auto-cli-");
    const extraDir = makeTempDir("mcli-auto-cli-ext-");
    try {
      const fakeClaude = makeFakeCliScript(
        tmpDir,
        "claude",
        `
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const hasBypass = args.includes("bypassPermissions");
const hasDir = args.includes(${JSON.stringify(extraDir)});
const hasPolicy = prompt.includes('<execution_mode mode="full-automate">');
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "OK bypass=" + hasBypass + " dir=" + hasDir + " policy=" + hasPolicy }] } }));
`,
      );

      fs.writeFileSync(
        path.join(tmpDir, "config.json"),
        JSON.stringify({
          defaultAgent: "claude",
          permissionMode: "edit",
          agents: { claude: { command: fakeClaude, outputMode: "stream-json" } },
        }),
      );

      const binPath = path.resolve(process.cwd(), "bin/mcli.mjs");
      const run = spawnSync(
        process.execPath,
        [binPath, "--claude", "--auto", "--add-dir", extraDir, "--new", "do everything"],
        {
          cwd: tmpDir,
          env: { ...process.env, MCLI_HOME: tmpDir },
          encoding: "utf8",
        },
      );

      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /OK bypass=true dir=true policy=true/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(extraDir, { recursive: true, force: true });
    }
  });
});
