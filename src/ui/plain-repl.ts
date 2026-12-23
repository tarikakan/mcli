import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { detectAllAgents, getAdapter } from "../adapters/index.ts";
import {
  isAgentId,
  parseExecutionModeValue,
  parseInlineInput,
  parsePermissionModeValue,
} from "../cli-args.ts";
import { getConfigPath, saveConfig } from "../config.ts";
import { runAgentDiscussion } from "../discussion.ts";
import type { PermissionApprovalDecision } from "../discussion.ts";
import {
  getEffectiveContextConfig,
  resolveMemoryScribe,
  runMemoryScribe,
  shouldAutoCompact,
} from "../memory-agent.ts";
import { discoverAllAgentModels, discoverModelsForAgent, resolveModelAlias } from "../models.ts";
import {
  detectPermissionRequest,
  extractPromptExistingDirs,
  getAuthorizedDirectoryList,
  isToolAllowRule,
  normalizeDirPath,
  normalizeToolRule,
  prependExecutionModePolicy,
  resolveExistingDir,
} from "../permissions.ts";
import type { DetectedPermissionRequest } from "../permissions.ts";
import { detectRateLimit, formatWaitDuration, waitWithAbort } from "../rate-limit.ts";
import {
  detectUserQuestion,
  extractApprovedChecklistPermissions,
  formatChecklistItemLabel,
  formatUserClarificationBlock,
  summarizeUserDecision,
} from "../user-input.ts";
import type { DetectedUserQuestion, UserInputResponse } from "../user-input.ts";
import {
  buildPromptWithContext,
  buildSharedContextBlock,
  createMessageId,
  exportSessionMarkdown,
  getSessionTranscriptPath,
  listSessions,
  loadOrCreateSession,
  saveSession,
  saveSessionAs,
} from "../session.ts";
import {
  buildSkillsPromptBlock,
  discoverSkills,
  prependSkillsToPrompt,
  resolveRequestedSkills,
} from "../skills.ts";
import { AGENT_IDS, AGENT_META, formatTargetLabel } from "../types.ts";
import type {
  AgentId,
  AgentTarget,
  ChatMessage,
  ExecutionMode,
  McliConfig,
  PermissionMode,
  SessionData,
  ToolEvent,
} from "../types.ts";
import {
  BOLD,
  DIM,
  FG,
  RESET,
  agentBadge,
  agentFg,
  copyToClipboard,
  formatDuration,
  style,
} from "./ansi.ts";

export function formatDoctorReport(config: McliConfig): string {
  const availability = detectAllAgents(config);
  const lines: string[] = [
    "",
    `${style("mcli", BOLD, FG.brightWhite)} ${style("— Unified Multi-Agent CLI Status", DIM)}`,
    style("─".repeat(64), DIM, FG.gray),
  ];

  for (const id of AGENT_IDS) {
    const info = availability[id];
    const flag = AGENT_META[id].flag.padEnd(11);
    const statusIcon =
      info.mode === "cli"
        ? style("● CLI", BOLD, FG.brightGreen)
        : info.mode === "api"
          ? style("◌ API", BOLD, FG.brightCyan)
          : style("✕ OFF", BOLD, FG.brightRed);
    const defaultMark = config.defaultAgent === id ? style(" (default)", DIM, FG.yellow) : "";
    lines.push(
      `  ${agentFg(id)}${BOLD}${flag}${RESET} ${statusIcon}  ${info.detail}${defaultMark}`,
    );
  }

  lines.push(style("─".repeat(64), DIM, FG.gray));
  lines.push(`  ${style("Config:", DIM)} ${getConfigPath()}`);
  lines.push(
    `  ${style("Shared context:", DIM)} ${config.shareContext ? "enabled" : "disabled"} (max ${config.maxContextTurns} turns / ${config.maxContextChars} chars)`,
  );
  lines.push("");
  return lines.join("\n");
}

export async function formatModelsReport(
  config: McliConfig,
  filterAgents?: AgentId[],
): Promise<string> {
  const targets = filterAgents && filterAgents.length > 0 ? filterAgents : [...AGENT_IDS];
  const allModels = await discoverAllAgentModels(config, {
    agents: targets,
    forceRefresh: true,
  });
  const lines: string[] = [
    "",
    `${style("mcli", BOLD, FG.brightWhite)} ${style("— Models across CLIs", DIM)}`,
    style("─".repeat(68), DIM, FG.gray),
  ];

  for (const id of targets) {
    const configured = config.agents[id]?.model;
    const currentLabel = configured
      ? style(`default: ${configured}`, FG.brightCyan)
      : style("default: CLI default", DIM);
    lines.push(`  ${agentBadge(id, false)} ${style(`(--${id})`, DIM)}  ${currentLabel}`);
    for (const m of allModels[id]) {
      const activeMark = configured === m.id ? style("●", FG.brightGreen) : style("○", DIM);
      const sourceTag =
        m.source === "discovered"
          ? style(" [live]", FG.brightGreen)
          : m.source === "config"
            ? style(" [config]", FG.brightCyan)
            : "";
      const note = m.note ? style(` — ${m.note}`, DIM) : "";
      lines.push(`    ${activeMark} ${style(m.id, FG.brightWhite)}${sourceTag}${note}`);
    }
    lines.push("");
  }

  lines.push(style("─".repeat(68), DIM, FG.gray));
  lines.push(
    `  ${style("Quick select:", DIM)} ${style('mcli --claude:opus "..."', FG.brightWhite)}  or  ${style('mcli --deepseek --model deepseek-reasoner "..."', FG.brightWhite)}`,
  );
  lines.push(
    `  ${style("In TUI:", DIM)} type ${style("--models", BOLD)} for all CLIs, or press ${style("Ctrl+O", BOLD)} / ${style("/model", BOLD)} for the picker`,
  );
  lines.push("");
  return lines.join("\n");
}

export function formatSkillsReport(
  cwd: string,
  config: McliConfig,
  pinnedSkills: string[] = [],
): string {
  const skills = discoverSkills(cwd, config);
  const pinnedSet = new Set(pinnedSkills.map((s) => s.toLowerCase()));
  const lines: string[] = [
    "",
    `${style("mcli", BOLD, FG.brightWhite)} ${style("— Unified Skills across Claude, Codex, Agy, Kimi & Workspace", DIM)}`,
    style("─".repeat(72), DIM, FG.gray),
  ];

  if (skills.length === 0) {
    lines.push(`  ${style("No SKILL.md skills found in ~/.claude/skills, ~/.codex/skills, ~/.agents/skills, or workspace.", DIM)}`);
  } else {
    for (const s of skills) {
      const pinned = pinnedSet.has(s.name.toLowerCase());
      const mark = pinned ? style("●", FG.brightGreen) : style("○", DIM);
      const src = style(`[${s.source}]`, FG.cyan);
      const desc = s.description
        ? style(` — ${s.description.slice(0, 88)}${s.description.length > 88 ? "…" : ""}`, DIM)
        : "";
      lines.push(`  ${mark} ${style(s.name, BOLD, FG.brightWhite)} ${src}${desc}`);
    }
  }

  lines.push(style("─".repeat(72), DIM, FG.gray));
  lines.push(
    `  ${style("Use on any agent:", DIM)} ${style('mcli --codex --skill <name> "..."', FG.brightWhite)}  or inline  ${style("$<name>", FG.brightGreen)}`,
  );
  lines.push(
    `  ${style("In TUI:", DIM)} ${style("/skill use <name>", BOLD)} to pin for session  •  ${style("/skill show <name>", BOLD)} to inspect`,
  );
  lines.push("");
  return lines.join("\n");
}

export interface OneShotOptions {
  agents: AgentId[];
  targets?: AgentTarget[];
  skills?: string[];
  addDirs?: string[];
  prompt: string;
  config: McliConfig;
  session: SessionData;
  cwd: string;
  modelOverride?: string;
  agentModels?: Partial<Record<AgentId, string>>;
  permissionMode?: PermissionMode;
  executionMode?: ExecutionMode;
  discuss?: boolean;
  discussionRounds?: number;
  synthesize?: boolean;
  noContext?: boolean;
  saveToSession?: boolean;
  onPermissionRequest?: (info: {
    participantLabel: string;
    roundLabel?: string;
    request: DetectedPermissionRequest;
  }) => Promise<PermissionApprovalDecision>;
  onUserInputRequest?: (info: {
    participantLabel: string;
    roundLabel?: string;
    question: DetectedUserQuestion;
  }) => Promise<UserInputResponse>;
}

function normalizeTargets(opts: {
  agents: AgentId[];
  targets?: AgentTarget[];
  modelOverride?: string;
  agentModels?: Partial<Record<AgentId, string>>;
}): AgentTarget[] {
  if (opts.targets && opts.targets.length > 0) {
    return opts.targets.map((t) => ({
      agent: t.agent,
      model:
        t.model ??
        opts.agentModels?.[t.agent] ??
        (opts.modelOverride ? resolveModelAlias(t.agent, opts.modelOverride) : undefined),
    }));
  }
  return opts.agents.map((agent) => ({
    agent,
    model:
      opts.agentModels?.[agent] ??
      (opts.modelOverride ? resolveModelAlias(agent, opts.modelOverride) : undefined),
  }));
}

export async function runOneShot(opts: OneShotOptions): Promise<number> {
  const controller = new AbortController();
  const onSigInt = (): void => {
    controller.abort();
  };
  process.on("SIGINT", onSigInt);

  const executionMode: ExecutionMode =
    opts.executionMode ?? opts.session.executionMode ?? opts.config.executionMode ?? "manual";
  const effectivePermMode: PermissionMode =
    executionMode === "auto" ? "full" : (opts.permissionMode ?? opts.config.permissionMode);

  // Interactive one-shot CLI with --full-automate (TTY, no --add-dir supplied yet, not confirmed in session):
  // ask upfront which directories agents may reach before launching the task/discussion.
  const interactiveOneShotAutoSetup =
    executionMode === "auto" &&
    !opts.onPermissionRequest &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
    !(opts.addDirs && opts.addDirs.length > 0) &&
    !opts.session.autoModeDirsConfirmed;

  if (interactiveOneShotAutoSetup) {
    const cwdNorm = normalizeDirPath(opts.cwd, opts.cwd);
    const prefilled = Array.from(
      new Set([
        ...(opts.config.allowedDirs ?? []),
        ...(opts.session.allowedDirs ?? []),
        ...extractPromptExistingDirs(opts.prompt, opts.cwd, [
          ...(opts.config.allowedDirs ?? []),
          ...(opts.session.allowedDirs ?? []),
        ]),
      ]),
    )
      .map((d) => normalizeDirPath(d, opts.cwd))
      .filter((d) => d && d !== cwdNorm);

    process.stderr.write(style("\n⚡ Full Automate — Authorize Directories:\n", BOLD, FG.brightGreen));
    process.stderr.write(`  ${style("✓", FG.brightGreen)} ${opts.cwd} ${style("(workspace · cwd)", DIM)}\n`);
    for (const d of prefilled) {
      process.stderr.write(`  ${style("✓", FG.brightGreen)} ${d}\n`);
    }
    process.stderr.write(
      style(
        '  Type extra directory path to add, "-<path>" to remove, or press Enter to start:\n',
        DIM,
      ),
    );

    const rlSetup = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    try {
      while (true) {
        const raw = await new Promise<string | null>((resolve) => {
          const onClose = (): void => resolve(null);
          rlSetup.once("close", onClose);
          rlSetup.question(style("  Authorize dir (Enter to start): ", FG.brightCyan), (ans) => {
            rlSetup.off("close", onClose);
            resolve(ans);
          });
        });
        if (raw === null) break;
        const trimmed = raw.trim();
        if (!trimmed) break;
        if (trimmed.startsWith("-")) {
          const target = normalizeDirPath(trimmed.slice(1), opts.cwd);
          const idx = prefilled.indexOf(target);
          if (idx !== -1) {
            prefilled.splice(idx, 1);
            process.stderr.write(style(`  Removed: ${target}\n`, FG.yellow));
          }
          continue;
        }
        const resolved = resolveExistingDir(trimmed, opts.cwd);
        const norm = resolved ?? normalizeDirPath(trimmed, opts.cwd);
        if (norm && norm !== cwdNorm && !prefilled.includes(norm)) {
          prefilled.push(norm);
          process.stderr.write(style(`  ✓ Added: ${norm}\n`, FG.brightGreen));
        }
      }
    } finally {
      rlSetup.close();
    }

    opts.session.allowedDirs = prefilled;
    opts.session.executionMode = "auto";
    opts.session.autoModeDirsConfirmed = true;
  }

  const effectiveLimits = getEffectiveContextConfig(
    opts.config,
    opts.noContext ? false : opts.config.shareContext,
  );
  const effectiveConfig: McliConfig = {
    ...opts.config,
    ...effectiveLimits,
    permissionMode: effectivePermMode,
    executionMode,
  };

  const targets = normalizeTargets(opts);
  const historySnapshot = [...opts.session.messages];
  const transcriptPath = getSessionTranscriptPath(opts.session.id);
  const effectiveAllowedDirs = Array.from(
    new Set(
      [
        ...(opts.config.allowedDirs ?? []),
        ...(opts.session.allowedDirs ?? []),
        ...(opts.addDirs ?? []),
      ]
        .map((d) => normalizeDirPath(d, opts.cwd))
        .filter(Boolean),
    ),
  );
  const effectiveAllowedTools = Array.from(
    new Set(
      [...(opts.config.allowedTools ?? []), ...(opts.session.allowedTools ?? [])]
        .map((t) => normalizeToolRule(t))
        .filter(Boolean),
    ),
  );

  // Merge session-pinned skills with per-turn --skill / $skill requests
  const requestedSkillNames = Array.from(
    new Set([...(opts.session.pinnedSkills ?? []), ...(opts.skills ?? [])]),
  );
  const discoveredSkills = requestedSkillNames.length > 0 ? discoverSkills(opts.cwd, opts.config) : [];
  const { resolved: activeSkills, missing: missingSkills } = resolveRequestedSkills(
    requestedSkillNames,
    discoveredSkills,
  );
  const skillsPromptBlock = buildSkillsPromptBlock(activeSkills);

  if (missingSkills.length > 0) {
    process.stderr.write(
      style(`Warning: skill(s) not found: ${missingSkills.join(", ")} (run \`mcli --skills\` to list).\n`, FG.yellow),
    );
  }
  if (activeSkills.length > 0 && Boolean(process.stdout.isTTY)) {
    process.stderr.write(
      style(
        `  ✦ Active skills: ${activeSkills.map((s) => `${s.name} [${s.source}]`).join(", ")}\n`,
        DIM,
        FG.brightGreen,
      ),
    );
  }

  const userMsg: ChatMessage = {
    id: createMessageId(),
    role: "user",
    agent: targets[0]?.agent,
    content: opts.prompt,
    timestamp: new Date().toISOString(),
  };

  let hadError = false;
  const assistantMessages: ChatMessage[] = [];

  try {
    const isTty = Boolean(process.stdout.isTTY);
    const shouldDiscuss = Boolean(opts.discuss ?? opts.config.agentDiscussion) && targets.length >= 2;

    if (shouldDiscuss) {
      const rounds = opts.discussionRounds ?? opts.config.discussionRounds ?? 2;
      const synthesize = opts.synthesize !== false;

      if (isTty) {
        const roster = targets.map((t) => formatTargetLabel(t)).join(" ↔ ");
        process.stderr.write(
          `\n${style("◆ Agent Discussion", BOLD, FG.brightCyan)} ${style(`(${rounds} rounds${synthesize ? " + synthesis" : ""})`, DIM)}\n` +
            `${style(`  Participants: ${roster}`, DIM)}\n`,
        );
      }

      let streamedAnyText = false;
      const discResult = await runAgentDiscussion({
        targets,
        userPrompt: opts.prompt,
        history: historySnapshot,
        sessionSummary: opts.session.summary,
        summarizedUpTo: opts.session.summarizedUpTo,
        transcriptPath,
        skills: activeSkills,
        allowedDirs: effectiveAllowedDirs,
        allowedTools: effectiveAllowedTools,
        executionMode,
        cwd: opts.cwd,
        config: effectiveConfig,
        rounds,
        synthesize,
        signal: controller.signal,
        parallel: false,
        onPermissionRequest: opts.onPermissionRequest
          ? async ({ participantLabel, roundLabel, request }) =>
              opts.onPermissionRequest!({ participantLabel, roundLabel, request })
          : undefined,
        onRateLimitWait: async ({ participantLabel, roundLabel, rateLimit, attempt }) => {
          const waitStr = formatWaitDuration(rateLimit.retryAfterMs);
          process.stderr.write(
            style(
              `\n  ⏳ ${participantLabel} [${roundLabel}] hit usage/rate limit (${rateLimit.excerpt}).\n` +
                `     Pausing all other agents and retrying in ${waitStr} (attempt #${attempt} — press Ctrl+C to cancel)…\n`,
              FG.brightMagenta,
            ),
          );
          return waitWithAbort(rateLimit.retryAfterMs, controller.signal);
        },
        onUserInputRequest: opts.onUserInputRequest
          ? async ({ participantLabel, roundLabel, question }) =>
              opts.onUserInputRequest!({ participantLabel, roundLabel, question })
          : undefined,
        onUserClarification: ({ participantLabel, roundLabel, summary }) => {
          const who = participantLabel ? ` → ${participantLabel}` : "";
          process.stderr.write(
            style(`  ✦ User decision [${roundLabel}${who}]: ${summary}\n`, FG.brightCyan),
          );
        },
        onRoundStart: ({ roundLabel }) => {
          process.stderr.write(`\n${style(`━━ ${roundLabel} ━━`, BOLD, FG.brightCyan)}\n`);
        },
        onParticipantStart: ({ target, roundLabel, isRetry }) => {
          streamedAnyText = false;
          const modelStr = target.model ? style(` (${target.model})`, DIM) : "";
          const retryStr = isRetry ? style(" (retry)", FG.brightGreen) : "";
          process.stderr.write(
            `\n${agentBadge(target.agent, true)} ${style(`--${target.agent}`, DIM)}${modelStr} ${style(`[${roundLabel}]`, DIM, FG.cyan)}${retryStr}\n`,
          );
        },
        onParticipantEvent: ({ target, event }) => {
          if (event.type === "text" && event.text) {
            streamedAnyText = true;
            process.stdout.write(event.text);
          } else if (event.type === "tool" && event.toolName && isTty) {
            const detail = event.toolDetail ? `: ${event.toolDetail}` : "";
            process.stderr.write(style(`  ⚙ ${event.toolName}${detail}\n`, DIM, FG.cyan));
          } else if (event.type === "error" && event.text) {
            process.stderr.write(style(`\n[${target.agent} error] ${event.text}\n`, FG.brightRed));
          }
        },
        onParticipantDone: ({ result }) => {
          if (streamedAnyText && !result.text.endsWith("\n")) {
            process.stdout.write("\n");
          }
          if (isTty) {
            process.stderr.write(style(`  (${formatDuration(result.durationMs)})\n`, DIM));
          }
        },
      });

      hadError = discResult.hadError;
      Object.assign(opts.session.agentSessions, discResult.sessionIds);
      assistantMessages.push(...discResult.messages);

      if (!opts.onPermissionRequest) {
        const missingDirs = new Set<string>();
        let needsFull = false;
        for (const msg of discResult.messages) {
          const det = detectPermissionRequest({
            text: msg.content,
            error: msg.error,
            cwd: opts.cwd,
            alreadyAllowedDirs: effectiveAllowedDirs,
            alreadyAllowedTools: effectiveAllowedTools,
            currentPerm: effectiveConfig.permissionMode,
            agent: msg.agent,
          });
          if (det) {
            for (const d of det.requestedDirs) missingDirs.add(d);
            if (det.needsFullPerm || det.requestedTools.length > 0) needsFull = true;
          }
        }
        const suggestion = [
          ...Array.from(missingDirs).map((d) => `--add-dir "${d}"`),
          ...(needsFull ? ["--yolo"] : []),
        ].join(" ");
        if (suggestion) {
          process.stderr.write(
            style(
              `\nHint: An agent requested extra permissions during discussion. Re-run with: ${suggestion}\n`,
              FG.yellow,
            ),
          );
        }
      }
    } else {
      const multi = targets.length > 1;
      for (const target of targets) {
        if (controller.signal.aborted) break;

        const agent = target.agent;
        const adapter = getAdapter(agent);
        const agentConfig = opts.config.agents[agent] ?? {};
        const resolvedModel = target.model;
        const fullPrompt = prependSkillsToPrompt(
          buildPromptWithContext({
            userPrompt: opts.prompt,
            history: historySnapshot,
            targetAgent: agent,
            config: effectiveConfig,
            sessionSummary: opts.session.summary,
            summarizedUpTo: opts.session.summarizedUpTo,
            transcriptPath,
          }),
          activeSkills,
        );

        if (multi || isTty) {
          process.stderr.write(
            `\n${agentBadge(agent, true)} ${style(`--${agent}`, DIM)}${resolvedModel ? style(` (${resolvedModel})`, DIM) : ""}\n`,
          );
        }

        const tools: ToolEvent[] = [];
        let streamedAnyText = false;

        const runAdapterOnce = async (
          allowedDirs: string[],
          allowedTools: string[],
          permMode: PermissionMode,
          isRetry = false,
          extraSuffix?: string,
        ) => {
          if (isRetry) {
            process.stderr.write(
              `\n${agentBadge(agent, true)} ${style(`--${agent}`, DIM)}${resolvedModel ? style(` (${resolvedModel})`, DIM) : ""} ${style("(retry)", FG.brightGreen)}\n`,
            );
          }
          streamedAnyText = false;
          const baseWithSuffix = extraSuffix ? `${fullPrompt}\n\n${extraSuffix}` : fullPrompt;
          const promptWithPolicy = prependExecutionModePolicy(
            baseWithSuffix,
            executionMode,
            opts.cwd,
            allowedDirs,
          );
          return adapter.run({
            prompt: promptWithPolicy,
            rawUserPrompt: extraSuffix ? `${opts.prompt}\n\n${extraSuffix}` : opts.prompt,
            history: historySnapshot,
            sessionSummary: opts.session.summary,
            summarizedUpTo: opts.session.summarizedUpTo,
            transcriptPath,
            skillsPromptBlock,
            cwd: opts.cwd,
            model: resolvedModel,
            permissionMode: permMode,
            executionMode,
            allowedDirs,
            allowedTools,
            sessionId: opts.session.agentSessions[agent],
            config: agentConfig,
            signal: controller.signal,
            onEvent: (ev) => {
              if (ev.type === "text" && ev.text) {
                streamedAnyText = true;
                process.stdout.write(ev.text);
              } else if (ev.type === "tool" && ev.toolName && isTty) {
                const detail = ev.toolDetail ? `: ${ev.toolDetail}` : "";
                process.stderr.write(style(`  ⚙ ${ev.toolName}${detail}\n`, DIM, FG.cyan));
              } else if (ev.type === "error" && ev.text) {
                process.stderr.write(style(`\n[${agent} error] ${ev.text}\n`, FG.brightRed));
              }
            },
          });
        };

        let result = await runAdapterOnce(
          effectiveAllowedDirs,
          effectiveAllowedTools,
          effectiveConfig.permissionMode,
        );

        if (streamedAnyText && !result.text.endsWith("\n")) {
          process.stdout.write("\n");
        }

        if (effectiveConfig.waitOnRateLimit !== false && !controller.signal.aborted) {
          let rlAttempt = 0;
          while (!controller.signal.aborted && !result.aborted) {
            const rl = detectRateLimit({
              text: result.text,
              error: result.error,
              attempt: rlAttempt + 1,
            });
            if (!rl) break;
            rlAttempt++;
            process.stderr.write(
              style(
                `\n  ⏳ ${formatTargetLabel(target)} hit usage/rate limit (${rl.excerpt}). Retrying in ${formatWaitDuration(rl.retryAfterMs)} (attempt #${rlAttempt} — Ctrl+C to cancel)…\n`,
                FG.brightMagenta,
              ),
            );
            const action = await waitWithAbort(rl.retryAfterMs, controller.signal);
            if (controller.signal.aborted || action !== "retry") break;
            result = await runAdapterOnce(
              effectiveAllowedDirs,
              effectiveAllowedTools,
              effectiveConfig.permissionMode,
              true,
            );
            if (streamedAnyText && !result.text.endsWith("\n")) {
              process.stdout.write("\n");
            }
          }
        }

        let usedDirs = [...effectiveAllowedDirs];
        let usedTools = [...effectiveAllowedTools];
        let usedPerm: PermissionMode = effectiveConfig.permissionMode;
        for (let permAttempt = 0; permAttempt < 3; permAttempt++) {
          if (controller.signal.aborted || result.aborted) break;
          if (
            opts.onUserInputRequest &&
            !(result.permissionDenials?.length) &&
            detectUserQuestion(result.text)?.mode === "checklist"
          ) {
            break;
          }
          const detected = detectPermissionRequest({
            text: result.text,
            error: result.error,
            permissionDenials: result.permissionDenials,
            cwd: opts.cwd,
            alreadyAllowedDirs: usedDirs,
            alreadyAllowedTools: usedTools,
            currentPerm: usedPerm,
            agent,
          });
          if (!detected) break;
          if (executionMode === "auto" && detected.requestedDirs.length === 0) break;
          if (opts.onPermissionRequest) {
            const decision = await opts.onPermissionRequest({
              participantLabel: formatTargetLabel(target),
              request: detected,
            });
            if (controller.signal.aborted || decision === "decline") break;
            const retryDirs = Array.from(
              new Set([...usedDirs, ...effectiveAllowedDirs, ...detected.requestedDirs]),
            );
            const retryTools = Array.from(
              new Set([...usedTools, ...effectiveAllowedTools, ...detected.requestedTools]),
            );
            const retryPerm: PermissionMode =
              decision === "full" || detected.needsFullPerm
                ? "full"
                : effectiveConfig.permissionMode;
            if (decision === "session" || decision === "full") {
              for (const d of detected.requestedDirs) {
                if (!effectiveAllowedDirs.includes(d)) effectiveAllowedDirs.push(d);
              }
              for (const t of detected.requestedTools) {
                if (!effectiveAllowedTools.includes(t)) effectiveAllowedTools.push(t);
              }
              if (decision === "full" || detected.needsFullPerm) {
                effectiveConfig.permissionMode = "full";
              }
            }
            usedDirs = retryDirs;
            usedTools = retryTools;
            usedPerm = retryPerm;
            result = await runAdapterOnce(retryDirs, retryTools, retryPerm, true);
            if (streamedAnyText && !result.text.endsWith("\n")) {
              process.stdout.write("\n");
            }
          } else {
            const dirFlags = detected.requestedDirs.map((d) => `--add-dir "${d}"`).join(" ");
            const permFlag = detected.needsFullPerm || detected.requestedTools.length > 0 ? "--yolo" : "";
            const suggestion = [dirFlags, permFlag].filter(Boolean).join(" ");
            if (suggestion) {
              process.stderr.write(
                style(
                  `\nHint: ${formatTargetLabel(target)} requested extra permissions (${detected.excerpt}). Re-run with: ${suggestion}\n`,
                  FG.yellow,
                ),
              );
            }
            break;
          }
        }

        if (!controller.signal.aborted && !result.aborted) {
          const question = detectUserQuestion(result.text);
          if (question && executionMode === "auto") {
            const unapprovedDirs = detectPermissionRequest({
              text: result.text,
              error: result.error,
              permissionDenials: result.permissionDenials,
              cwd: opts.cwd,
              alreadyAllowedDirs: effectiveAllowedDirs,
              alreadyAllowedTools: effectiveAllowedTools,
              currentPerm: "full",
              agent,
            });
            if (!unapprovedDirs || unapprovedDirs.requestedDirs.length === 0) {
              const autoDirective =
                "Full Automate mode is active. Do not pause for confirmation or checklists — proceed autonomously with the recommended/best approach strictly within the authorized directories and complete the task.";
              const extraSuffix = `Your previous message paused to ask:\n${result.text.trim()}\n\n<user_decision>\n${autoDirective}\n</user_decision>`;
              result = await runAdapterOnce(
                effectiveAllowedDirs,
                effectiveAllowedTools,
                "full",
                true,
                extraSuffix,
              );
              if (streamedAnyText && !result.text.endsWith("\n")) {
                process.stdout.write("\n");
              }
            }
          } else if (question && opts.onUserInputRequest) {
            const response = await opts.onUserInputRequest({
              participantLabel: formatTargetLabel(target),
              question,
            });
            if (!controller.signal.aborted && !response.skipped) {
              process.stderr.write(
                style(
                  `  ✦ User decision → ${formatTargetLabel(target)}: ${summarizeUserDecision(response)}\n`,
                  FG.brightCyan,
                ),
              );
              const clarification = formatUserClarificationBlock(response, question);
              const granted = extractApprovedChecklistPermissions(response, opts.cwd, agent);
              for (const d of granted.allowedDirs) {
                if (!effectiveAllowedDirs.includes(d)) effectiveAllowedDirs.push(d);
              }
              for (const t of granted.allowedTools) {
                if (!effectiveAllowedTools.includes(t)) effectiveAllowedTools.push(t);
              }
              if (granted.needsFullPerm) {
                effectiveConfig.permissionMode = "full";
              }
              const extraSuffix = `Your previous message paused to ask:\n${result.text.trim()}\n\n${clarification}`;
              result = await runAdapterOnce(
                effectiveAllowedDirs,
                effectiveAllowedTools,
                effectiveConfig.permissionMode,
                true,
                extraSuffix,
              );
              if (streamedAnyText && !result.text.endsWith("\n")) {
                process.stdout.write("\n");
              }
            }
          }
        }

        if (result.sessionId) {
          opts.session.agentSessions[agent] = result.sessionId;
        }

        if (result.error) hadError = true;
        tools.push(...result.tools);

        assistantMessages.push({
          id: createMessageId(),
          role: "assistant",
          agent,
          model: resolvedModel ?? agentConfig.model,
          content: result.text,
          reasoning: result.reasoning || undefined,
          tools: tools.length > 0 ? tools : undefined,
          timestamp: new Date().toISOString(),
          durationMs: result.durationMs,
          error: result.error,
          aborted: result.aborted,
        });

        if (isTty) {
          process.stderr.write(style(`  (${formatDuration(result.durationMs)})\n`, DIM));
        }
      }
    }

    if (opts.saveToSession !== false) {
      opts.session.messages.push(userMsg, ...assistantMessages);
      opts.session.activeAgent = targets[targets.length - 1]?.agent ?? opts.session.activeAgent;
      saveSession(opts.session);

      if (!controller.signal.aborted && shouldAutoCompact(opts.session, opts.config)) {
        const res = await runMemoryScribe({
          session: opts.session,
          cwd: opts.cwd,
          config: opts.config,
          signal: controller.signal,
        });
        if (isTty && res.compactedTurns > 0) {
          process.stderr.write(
            style(
              `  ✎ Memory Scribe (${res.scribeLabel}) compacted ${res.compactedTurns} turn(s) — saved ~${res.estimatedTokensSaved.toLocaleString()} tokens/turn\n`,
              DIM,
              FG.cyan,
            ),
          );
        }
      }
    }
  } finally {
    process.off("SIGINT", onSigInt);
  }

  return hadError ? 1 : 0;
}

export interface PlainReplOptions {
  config: McliConfig;
  session: SessionData;
  cwd: string;
  initialAgent: AgentId;
  modelOverride?: string;
  agentModels?: Partial<Record<AgentId, string>>;
  permissionMode?: PermissionMode;
  executionMode?: ExecutionMode;
  addDirs?: string[];
  agentDiscussion?: boolean;
  discussionRounds?: number;
}

export async function runPlainRepl(opts: PlainReplOptions): Promise<void> {
  let activeAgent: AgentId = opts.initialAgent;
  let shareContext = opts.config.shareContext;
  let permissionMode: PermissionMode =
    opts.permissionMode ?? opts.session.permissionMode ?? opts.config.permissionMode;
  let executionMode: ExecutionMode =
    opts.executionMode ?? opts.session.executionMode ?? opts.config.executionMode ?? "manual";
  let agentDiscussion = opts.agentDiscussion ?? opts.config.agentDiscussion;
  let discussionRounds = opts.discussionRounds ?? opts.config.discussionRounds;
  const modelOverrides: Partial<Record<AgentId, string>> = { ...opts.agentModels };
  if (opts.modelOverride) {
    modelOverrides[activeAgent] = resolveModelAlias(activeAgent, opts.modelOverride);
  }

  console.log(formatDoctorReport(opts.config));
  console.log(
    style(
      `Plain REPL mode • session: ${opts.session.name} • prefix any prompt with --claude, --codex, --agy, --deepseek, or --kimi • /help for commands`,
      DIM,
    ),
  );
  console.log("");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  let closed = false;
  rl.on("close", () => {
    closed = true;
  });

  const askLine = (promptText: string): Promise<string | null> =>
    new Promise((resolve) => {
      if (closed) {
        resolve(null);
        return;
      }
      const onClose = (): void => resolve(null);
      rl.once("close", onClose);
      rl.question(promptText, (answer) => {
        rl.off("close", onClose);
        resolve(answer);
      });
    });

  const runFullAutomateDirSetup = async (
    extraDirs: string[] = [],
    promptHint?: string,
  ): Promise<void> => {
    const cwdNorm = normalizeDirPath(opts.cwd, opts.cwd);
    const promptSuggested = promptHint
      ? extractPromptExistingDirs(promptHint, opts.cwd, [
          ...(opts.config.allowedDirs ?? []),
          ...(opts.session.allowedDirs ?? []),
          ...extraDirs,
        ])
      : [];
    const existing = Array.from(
      new Set([
        ...(opts.config.allowedDirs ?? []),
        ...(opts.session.allowedDirs ?? []),
        ...(opts.addDirs ?? []),
        ...extraDirs,
        ...promptSuggested,
      ]),
    )
      .map((d) => normalizeDirPath(d, opts.cwd))
      .filter((d) => d && d !== cwdNorm);

    const printAuthorized = (): void => {
      console.log(style("\nFull Automate — Authorized Directories:", BOLD, FG.brightGreen));
      console.log(`  ${style("✓", FG.brightGreen)} ${opts.cwd} ${style("(workspace · cwd)", DIM)}`);
      for (const d of existing) {
        console.log(`  ${style("✓", FG.brightGreen)} ${d}`);
      }
    };

    printAuthorized();
    console.log(
      style(
        "  All agents will operate freely inside these directories with zero permission prompts.",
        DIM,
      ),
    );
    console.log(
      style(
        '  Type a directory path to add, "-<path>" to remove, or press Enter on an empty line to start.\n',
        DIM,
      ),
    );

    while (!closed) {
      const raw = await askLine(style("  Authorize dir (Enter to confirm): ", FG.brightCyan));
      if (raw === null) break;
      const trimmed = raw.trim();
      if (!trimmed) break;
      if (trimmed.startsWith("-")) {
        const target = normalizeDirPath(trimmed.slice(1), opts.cwd);
        const idx = existing.indexOf(target);
        if (idx !== -1) {
          existing.splice(idx, 1);
          console.log(style(`  Removed: ${target}`, FG.yellow));
        } else {
          console.log(style(`  Not in list: ${target}`, FG.yellow));
        }
        continue;
      }
      const resolved = resolveExistingDir(trimmed, opts.cwd);
      const norm = resolved ?? normalizeDirPath(trimmed, opts.cwd);
      if (!norm) continue;
      if (norm === normalizeDirPath(opts.cwd, opts.cwd)) {
        console.log(style("  Workspace (cwd) is already authorized.", DIM));
        continue;
      }
      if (!existing.includes(norm)) {
        existing.push(norm);
      }
      if (resolved) {
        console.log(style(`  ✓ Added: ${norm}`, FG.brightGreen));
      } else {
        console.log(style(`  ✓ Added (not found on disk yet): ${norm}`, FG.yellow));
      }
    }

    opts.session.allowedDirs = existing;
    opts.session.executionMode = "auto";
    opts.session.autoModeDirsConfirmed = true;
    executionMode = "auto";
    saveSession(opts.session);
    const total = getAuthorizedDirectoryList(opts.cwd, existing).length;
    console.log(
      style(
        `\n⚡ Full Automate mode active (${total} authorized ${total === 1 ? "directory" : "directories"}).\n`,
        BOLD,
        FG.brightGreen,
      ),
    );
  };

  if (process.stdin.isTTY && !closed) {
    if (opts.executionMode === "auto") {
      await runFullAutomateDirSetup();
    } else if (!opts.executionMode && !opts.session.executionMode && !opts.config.executionMode) {
      console.log(style("Choose Execution Mode:", BOLD, FG.brightWhite));
      console.log(`  ${style("[1]", BOLD, FG.brightCyan)} Manual ${style("(default — existing style, asks for permissions)", DIM)}`);
      console.log(`  ${style("[2]", BOLD, FG.brightGreen)} Full Automate ${style("(approve target directories upfront, then zero prompts)", DIM)}`);
      const ans = await askLine(style("Select mode [1/2] (Enter=Manual): ", FG.brightCyan));
      const trimmed = (ans ?? "").trim().toLowerCase();
      if (trimmed === "2" || parseExecutionModeValue(trimmed) === "auto") {
        await runFullAutomateDirSetup();
      } else {
        executionMode = "manual";
        opts.session.executionMode = "manual";
        saveSession(opts.session);
        console.log(style("Mode: Manual (existing style). Switch anytime with /mode auto.\n", DIM));
      }
    } else if (executionMode === "auto" && !opts.session.autoModeDirsConfirmed) {
      await runFullAutomateDirSetup();
    }
  }

  const ask = (): Promise<string | null> => {
    const modeTag = executionMode === "auto" ? `${style("⚡auto ", FG.brightGreen, BOLD)}` : "";
    const promptLabel = `${modeTag}${agentFg(activeAgent)}${BOLD}[--${activeAgent}]${RESET} ❯ `;
    return askLine(promptLabel);
  };

  while (true) {
    const line = await ask();
    if (line === null) break;

    const parsed = parseInlineInput(line);
    if (!parsed.isSlashCommand && !parsed.listModels && !parsed.listSkills && !parsed.switchOnly && !parsed.prompt) {
      continue;
    }

    if (parsed.listModels) {
      console.log(await formatModelsReport(opts.config, parsed.agents));
      continue;
    }

    if (parsed.listSkills) {
      console.log(formatSkillsReport(opts.cwd, opts.config, opts.session.pinnedSkills));
      continue;
    }

    if (parsed.isSlashCommand) {
      const cmd = parsed.command || "";
      const args = parsed.commandArgs || "";

      if (cmd === "exit" || cmd === "quit" || cmd === "q") {
        break;
      } else if (cmd === "help") {
        console.log(
          [
            "",
            style("Inline agent routing:", BOLD),
            "  --claude <prompt>   Route turn to Claude (or just `--claude` to switch default)",
            "  --codex <prompt>    Route turn to Codex",
            "  --agy <prompt>      Route turn to Agy",
            "  --deepseek <prompt> Route turn to DeepSeek",
            "  --kimi <prompt>     Route turn to Kimi",
            "  --claude --codex <prompt>  Ask multiple agents in one turn",
            "",
            style("Commands:", BOLD),
            "  /mode [auto|manual|status|save], /status, /clear, /history, /context [on|off], /model <name>, /session [list|load <name>], /copy, /export <file>, /exit",
            "",
          ].join("\n"),
        );
      } else if (cmd === "mode" || cmd === "auto" || cmd === "automate" || cmd === "full-automate" || cmd === "manual") {
        const rawArg =
          cmd === "auto" || cmd === "automate" || cmd === "full-automate"
            ? "auto"
            : cmd === "manual"
              ? "manual"
              : args.trim();
        const sub = rawArg.toLowerCase();
        if (!sub || sub === "status" || sub === "show") {
          const authDirs = getAuthorizedDirectoryList(opts.cwd, [
            ...(opts.config.allowedDirs ?? []),
            ...(opts.session.allowedDirs ?? []),
          ]);
          console.log(
            [
              `\n${style("Execution Mode:", BOLD)} ${executionMode === "auto" ? style("Full Automate (auto)", BOLD, FG.brightGreen) : style("Manual (manual)", BOLD, FG.brightCyan)}`,
              `  Authorized directories: ${authDirs.join(", ")}`,
              `  Use /mode auto (configure dirs & enable Full Automate), /mode manual, or /mode save.\n`,
            ].join("\n"),
          );
        } else if (sub === "save") {
          opts.config.executionMode = executionMode;
          const savedPath = saveConfig(opts.config);
          console.log(style(`Saved default mode "${executionMode}" to ${savedPath}`, FG.green));
        } else {
          const parsedMode = parseExecutionModeValue(rawArg);
          if (parsedMode === "auto") {
            await runFullAutomateDirSetup();
          } else if (parsedMode === "manual") {
            executionMode = "manual";
            opts.session.executionMode = "manual";
            saveSession(opts.session);
            console.log(style("Switched to Manual mode (existing interactive permission style).", FG.brightCyan));
          } else {
            console.log(style("Usage: /mode [auto | manual | status | save]", FG.yellow));
          }
        }
      } else if (cmd === "status" || cmd === "agents") {
        console.log(formatDoctorReport(opts.config));
      } else if (cmd === "clear") {
        opts.session.messages = [];
        opts.session.agentSessions = {};
        opts.session.summary = undefined;
        opts.session.summarizedUpTo = undefined;
        saveSession(opts.session);
        console.log(style("Cleared conversation history and rolling summary.", FG.green));
      } else if (cmd === "compact") {
        const fast = args.trim().toLowerCase() === "fast";
        const scribe = fast
          ? { label: "local digest ($0)" }
          : resolveMemoryScribe(opts.config);
        console.log(style(`Compacting older turns with Memory Scribe: ${scribe.label}…`, DIM));
        const res = await runMemoryScribe({
          session: opts.session,
          cwd: opts.cwd,
          config: opts.config,
          forceLocal: fast,
        });
        if (res.compactedTurns === 0) {
          console.log(style("Nothing old enough to compact yet (recent turns stay verbatim).", FG.yellow));
        } else {
          console.log(
            style(
              `Compacted ${res.compactedTurns} turn(s) via ${res.scribeLabel} (saved ~${res.estimatedTokensSaved.toLocaleString()} tokens/turn).`,
              FG.green,
            ),
          );
        }
      } else if (cmd === "memory") {
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();
        if (sub === "status" || sub === "show") {
          const scribe = resolveMemoryScribe(opts.config);
          console.log(
            [
              style("\nMemory Scribe Agent:", BOLD),
              `  Assigned Scribe: ${scribe.label}`,
              `  Mode: ${opts.config.memory.mode}  |  Auto-compact: ${opts.config.memory.autoCompact ? "ON" : "OFF"}`,
              `  Use /memory set <claude:haiku|deepseek:chat|auto|local>, /memory mode <lean|balanced|full>, /memory auto <on|off>\n`,
            ].join("\n"),
          );
        } else if (sub === "set" && parts[1]) {
          const cleaned = parts[1].replace(/^(--|@)/, "").toLowerCase();
          if (cleaned === "auto" || cleaned === "local") {
            opts.config.memory.agent = cleaned;
            opts.config.memory.model = undefined;
            saveConfig(opts.config);
            console.log(style(`Memory Scribe set to ${resolveMemoryScribe(opts.config).label}.`, FG.green));
          } else {
            const parsedTarget = parseInlineInput(
              parts.slice(1).join(" ").startsWith("--") ? parts.slice(1).join(" ") : `--${parts.slice(1).join(" ")}`,
            ).targets[0];
            if (parsedTarget) {
              opts.config.memory.agent = parsedTarget.agent;
              opts.config.memory.model = parsedTarget.model;
              saveConfig(opts.config);
              console.log(style(`Memory Scribe set to ${resolveMemoryScribe(opts.config).label}.`, FG.green));
            }
          }
        } else if (sub === "mode" && (parts[1] === "lean" || parts[1] === "balanced" || parts[1] === "full")) {
          opts.config.memory.mode = parts[1];
          saveConfig(opts.config);
          console.log(style(`Memory mode set to "${parts[1]}".`, FG.green));
        } else if (sub === "auto") {
          opts.config.memory.autoCompact = parts[1] === "on" ? true : parts[1] === "off" ? false : !opts.config.memory.autoCompact;
          saveConfig(opts.config);
          console.log(style(`Auto-compact: ${opts.config.memory.autoCompact ? "ON" : "OFF"}.`, FG.green));
        }
      } else if (cmd === "context") {
        if (args === "on") {
          shareContext = true;
          console.log(style("Shared cross-agent context: ON", FG.cyan));
        } else if (args === "off") {
          shareContext = false;
          console.log(style("Shared cross-agent context: OFF", FG.cyan));
        } else if (args === "show" || args === "status") {
          const { stats } = buildSharedContextBlock({
            history: opts.session.messages,
            targetAgent: activeAgent,
            config: { ...opts.config, shareContext },
            sessionSummary: opts.session.summary,
            summarizedUpTo: opts.session.summarizedUpTo,
            transcriptPath: getSessionTranscriptPath(opts.session.id),
          });
          console.log(
            [
              style("\nShared Memory Status:", BOLD),
              `  Enabled: ${shareContext ? "ON" : "OFF"}`,
              `  Rolling summary: ${opts.session.summary ? `present (${opts.session.summarizedUpTo ?? 0} msgs compacted)` : "none (run /compact to create)"}`,
              `  Active context window: ${stats.includedTurns} turn(s) (~${stats.estimatedTokens} tokens, ${stats.contextChars} chars)`,
              `  Folded older discussions: ${stats.foldedDiscussions}`,
              `  Auto-digested overflow turns: ${stats.overflowDigestedTurns}`,
              `  Transcript file: ${stats.transcriptPath ?? "n/a"}\n`,
            ].join("\n"),
          );
        } else {
          shareContext = !shareContext;
          console.log(style(`Shared cross-agent context: ${shareContext ? "ON" : "OFF"}`, FG.cyan));
        }
      } else if (cmd === "yolo") {
        permissionMode = "full";
        opts.session.permissionMode = "full";
        saveSession(opts.session);
        console.log(
          style(
            'Permission mode set to "full" (--yolo) for this session. Use /perm full for global default.',
            FG.green,
          ),
        );
      } else if (cmd === "perm" || cmd === "permission" || cmd === "permissions") {
        const parsedPerm = parsePermissionModeValue(args);
        if (!args) {
          console.log(
            style(
              `Permission mode: ${permissionMode} (use /perm read-only | /perm edit | /perm full, or /yolo for session)`,
              FG.cyan,
            ),
          );
        } else if (parsedPerm) {
          permissionMode = parsedPerm;
          opts.session.permissionMode = parsedPerm;
          opts.config.permissionMode = parsedPerm;
          saveSession(opts.session);
          saveConfig(opts.config);
          console.log(style(`Permission mode set to "${permissionMode}" (saved to ~/.mcli/config.json).`, FG.green));
        } else {
          console.log(style("Usage: /perm [read-only | edit | full]", FG.yellow));
        }
      } else if (cmd === "allow" || cmd === "add-dir" || cmd === "dirs") {
        const trimmedArgs = args.trim();
        const parts = trimmedArgs.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "list").toLowerCase();
        if (!trimmedArgs || sub === "list" || sub === "show") {
          console.log(style("\nAllowed Directories (--add-dir) & Tool Rules (--allowedTools):", BOLD));
          console.log(`  Workspace (cwd): ${opts.cwd}`);
          console.log(`  Session dirs:    ${(opts.session.allowedDirs ?? []).join(", ") || "none"}`);
          console.log(`  Config dirs:     ${(opts.config.allowedDirs ?? []).join(", ") || "none"}`);
          console.log(`  Session tools:   ${(opts.session.allowedTools ?? []).join(", ") || "none"}`);
          console.log(`  Config tools:    ${(opts.config.allowedTools ?? []).join(", ") || "none"}\n`);
        } else if (sub === "clear") {
          opts.session.allowedDirs = [];
          opts.session.allowedTools = [];
          saveSession(opts.session);
          console.log(style("Cleared session-allowed directories and tool rules.", FG.green));
        } else if ((sub === "remove" || sub === "rm" || sub === "del") && parts.length >= 2) {
          const rawTarget = trimmedArgs.replace(/^(?:remove|rm|del)\s+/i, "");
          if (isToolAllowRule(rawTarget)) {
            const normTool = normalizeToolRule(rawTarget);
            opts.session.allowedTools = (opts.session.allowedTools ?? []).filter(
              (t) => normalizeToolRule(t) !== normTool,
            );
            saveSession(opts.session);
            console.log(style(`Removed tool rule ${normTool}`, FG.cyan));
          } else {
            const norm = normalizeDirPath(rawTarget, opts.cwd);
            opts.session.allowedDirs = (opts.session.allowedDirs ?? []).filter(
              (d) => normalizeDirPath(d, opts.cwd) !== norm,
            );
            saveSession(opts.session);
            console.log(style(`Removed ${norm}`, FG.cyan));
          }
        } else {
          const rawTarget = sub === "add" && parts.length >= 2 ? trimmedArgs.replace(/^add\s+/i, "") : trimmedArgs;
          const toolTokens = rawTarget
            .split(/[,\s]+/)
            .map((t) => normalizeToolRule(t))
            .filter(Boolean);
          if (toolTokens.length > 0 && toolTokens.every((t) => isToolAllowRule(t))) {
            opts.session.allowedTools = Array.from(
              new Set([...(opts.session.allowedTools ?? []), ...toolTokens]),
            );
            saveSession(opts.session);
            console.log(style(`Allowed tool rule(s) for session: ${toolTokens.join(", ")}`, FG.green));
          } else {
            const existing = resolveExistingDir(rawTarget, opts.cwd);
            const targetDir = existing ?? normalizeDirPath(rawTarget, opts.cwd);
            if (targetDir) {
              opts.session.allowedDirs = Array.from(new Set([...(opts.session.allowedDirs ?? []), targetDir]));
              saveSession(opts.session);
              console.log(
                style(
                  existing
                    ? `Allowed directory for session: ${targetDir}`
                    : `Added ${targetDir} (warning: path does not exist yet).`,
                  existing ? FG.green : FG.yellow,
                ),
              );
            }
          }
        }
      } else if (cmd === "discuss" || cmd === "discussion") {
        const parts = args.split(/\s+/).filter(Boolean);
        if (parts[0] === "wait") {
          const next =
            parts[1] === "on"
              ? true
              : parts[1] === "off"
                ? false
                : !(opts.config.waitOnRateLimit !== false);
          opts.config.waitOnRateLimit = next;
          saveConfig(opts.config);
          console.log(
            style(
              `Rate-limit wait barrier: ${next ? "ON (other agents wait when any agent hits a limit)" : "OFF"} (saved).`,
              FG.cyan,
            ),
          );
          continue;
        }
        if (parts[0] === "on") {
          agentDiscussion = true;
        } else if (parts[0] === "off") {
          agentDiscussion = false;
        } else if (parts[0] === "rounds" && parts[1]) {
          const n = Number.parseInt(parts[1], 10);
          if (Number.isFinite(n) && n >= 1) {
            discussionRounds = Math.min(6, n);
            agentDiscussion = true;
          }
        } else {
          agentDiscussion = !agentDiscussion;
        }
        console.log(
          style(
            `Agent discussion: ${agentDiscussion ? `ON (${discussionRounds} rounds + synthesis)` : "OFF (use --discuss or --agent discussion per job)"}`,
            FG.cyan,
          ),
        );
      } else if (cmd === "skills") {
        console.log(formatSkillsReport(opts.cwd, opts.config, opts.session.pinnedSkills));
      } else if (cmd === "skill") {
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "list").toLowerCase();
        const available = discoverSkills(opts.cwd, opts.config);
        if (sub === "list") {
          console.log(formatSkillsReport(opts.cwd, opts.config, opts.session.pinnedSkills));
        } else if (sub === "clear") {
          opts.session.pinnedSkills = [];
          saveSession(opts.session);
          console.log(style("Cleared all pinned session skills.", FG.green));
        } else if ((sub === "use" || sub === "add" || sub === "pin") && parts[1]) {
          const { resolved, missing } = resolveRequestedSkills(parts.slice(1), available);
          const current = new Set(opts.session.pinnedSkills ?? []);
          for (const s of resolved) current.add(s.name);
          opts.session.pinnedSkills = Array.from(current);
          saveSession(opts.session);
          if (resolved.length > 0) {
            console.log(style(`Pinned skill(s): ${resolved.map((s) => s.name).join(", ")}`, FG.green));
          }
          if (missing.length > 0) {
            console.log(style(`Not found: ${missing.join(", ")}`, FG.yellow));
          }
        } else if ((sub === "off" || sub === "remove" || sub === "unpin") && parts[1]) {
          const drop = new Set(parts.slice(1).map((p) => p.toLowerCase()));
          opts.session.pinnedSkills = (opts.session.pinnedSkills ?? []).filter(
            (n) => !drop.has(n.toLowerCase()),
          );
          saveSession(opts.session);
          console.log(style(`Updated pinned skills: ${(opts.session.pinnedSkills ?? []).join(", ") || "none"}`, FG.cyan));
        } else if (sub === "show" && parts[1]) {
          const { resolved } = resolveRequestedSkills([parts[1]], available);
          if (resolved[0]) {
            console.log(`\n${style(resolved[0].name, BOLD)} [${resolved[0].source}] — ${resolved[0].filePath}\n\n${resolved[0].body}\n`);
          } else {
            console.log(style(`Skill "${parts[1]}" not found.`, FG.yellow));
          }
        } else {
          console.log(style("Usage: /skill [list | use <name> | off <name> | clear | show <name>]", FG.yellow));
        }
      } else if (cmd === "models") {
        const filter = args
          .split(/\s+/)
          .filter(Boolean)
          .map((t) => t.replace(/^--/, "").toLowerCase())
          .filter(isAgentId);
        console.log(await formatModelsReport(opts.config, filter));
      } else if (cmd === "model") {
        const parts = args.split(/\s+/).filter(Boolean);
        if (parts.length === 0) {
          const models = await discoverModelsForAgent(activeAgent, opts.config.agents[activeAgent] ?? {}, true);
          const cur = modelOverrides[activeAgent] ?? opts.config.agents[activeAgent]?.model ?? "(CLI default)";
          console.log(`\n${agentBadge(activeAgent, false)} current model: ${style(cur, BOLD)}`);
          for (const m of models) {
            console.log(`  - ${style(m.id, FG.brightWhite)}${m.note ? style(` — ${m.note}`, DIM) : ""}`);
          }
          console.log(style("  Use `/model <name>`, `/model <agent> <name>`, `/model default`, `/model save`, or `--models` for all CLIs.\n", DIM));
        } else if (parts[0] === "save") {
          for (const id of AGENT_IDS) {
            if (modelOverrides[id] !== undefined) {
              opts.config.agents[id] = { ...opts.config.agents[id], model: modelOverrides[id] };
            }
          }
          const savedPath = saveConfig(opts.config);
          console.log(style(`Saved model defaults to ${savedPath}`, FG.green));
        } else if (parts.length >= 2 && isAgentId(parts[0].toLowerCase())) {
          const target = parts[0].toLowerCase() as AgentId;
          const val = parts.slice(1).join(" ");
          if (val === "default") {
            delete modelOverrides[target];
            console.log(style(`Reset model override for --${target}.`, FG.cyan));
          } else {
            const resolved = resolveModelAlias(target, val);
            modelOverrides[target] = resolved;
            console.log(style(`Set --${target} model to ${resolved}.`, FG.cyan));
          }
        } else if (parts[0] === "default") {
          delete modelOverrides[activeAgent];
          console.log(style(`Reset model override for --${activeAgent}.`, FG.cyan));
        } else {
          const resolved = resolveModelAlias(activeAgent, parts.join(" "));
          modelOverrides[activeAgent] = resolved;
          console.log(style(`Set --${activeAgent} model to ${resolved}.`, FG.cyan));
        }
      } else if (cmd === "history") {
        if (opts.session.messages.length === 0) {
          console.log(style("No messages yet.", DIM));
        } else {
          for (const msg of opts.session.messages) {
            const who = msg.role === "user" ? "You" : AGENT_META[msg.agent ?? "claude"].label;
            const preview = msg.content.replace(/\s+/g, " ").slice(0, 90);
            console.log(`  ${style(who, BOLD)}: ${preview}`);
          }
        }
      } else if (cmd === "session") {
        const [sub, ...rest] = args.split(/\s+/).filter(Boolean);
        const name = rest.join("-");
        if (!sub || sub === "list") {
          const all = listSessions();
          for (const s of all.slice(0, 15)) {
            const sumMark = s.hasSummary ? " [summary]" : "";
            console.log(`  ${s.id} (${s.messageCount} msgs${sumMark}) — ${s.cwd}`);
          }
        } else if (sub === "save" && name) {
          opts.session = saveSessionAs(opts.session, name);
          console.log(
            style(
              `Saved session snapshot as "${opts.session.id}" (${getSessionTranscriptPath(opts.session.id)}).`,
              FG.green,
            ),
          );
        } else if ((sub === "load" || sub === "new") && name) {
          opts.session = loadOrCreateSession({
            name,
            cwd: opts.cwd,
            activeAgent,
            fresh: sub === "new",
          });
          console.log(style(`Switched to session "${opts.session.name}" (${opts.session.messages.length} msgs).`, FG.green));
        }
      } else if (cmd === "copy") {
        const last = [...opts.session.messages].reverse().find((m) => m.role === "assistant" && m.content);
        if (!last) {
          console.log(style("No assistant message to copy.", FG.yellow));
        } else if (copyToClipboard(last.content)) {
          console.log(style("Copied last assistant response to clipboard.", FG.green));
        } else {
          console.log(style("Clipboard utility not available.", FG.yellow));
        }
      } else if (cmd === "export") {
        const filePath = path.resolve(opts.cwd, args || `${opts.session.id}.md`);
        fs.writeFileSync(filePath, exportSessionMarkdown(opts.session), "utf8");
        console.log(style(`Exported session to ${filePath}`, FG.green));
      } else {
        console.log(style(`Unknown command: /${cmd}. Type /help.`, FG.yellow));
      }
      continue;
    }

    if (parsed.switchOnly) {
      if (parsed.agents.length > 0) {
        activeAgent = parsed.agents[0];
        opts.session.activeAgent = activeAgent;
      }
      for (const [ag, mod] of Object.entries(parsed.agentModels)) {
        if (mod) modelOverrides[ag as AgentId] = mod;
      }
      if (parsed.modelOverride) {
        modelOverrides[activeAgent] = resolveModelAlias(activeAgent, parsed.modelOverride);
      }
      if (parsed.executionMode === "auto") {
        await runFullAutomateDirSetup();
      } else if (parsed.executionMode === "manual") {
        executionMode = "manual";
        opts.session.executionMode = "manual";
      }
      saveSession(opts.session);
      const modLabel = modelOverrides[activeAgent] ? ` (model: ${modelOverrides[activeAgent]})` : "";
      console.log(
        style(
          `Active agent: --${activeAgent} (${AGENT_META[activeAgent].label})${modLabel} · mode: ${executionMode}`,
          agentFg(activeAgent),
        ),
      );
      continue;
    }

    const targets: AgentTarget[] =
      parsed.targets.length > 0
        ? parsed.targets.map((t) => ({
            agent: t.agent,
            model:
              t.model ??
              (parsed.modelOverride ? resolveModelAlias(t.agent, parsed.modelOverride) : undefined) ??
              modelOverrides[t.agent],
          }))
        : [
            {
              agent: activeAgent,
              model:
                (parsed.modelOverride ? resolveModelAlias(activeAgent, parsed.modelOverride) : undefined) ??
                modelOverrides[activeAgent],
            },
          ];

    if (targets.length === 1 && parsed.targets.length === 1) {
      activeAgent = targets[0].agent;
    }

    const useDiscuss = parsed.discuss ?? agentDiscussion;
    if (useDiscuss && targets.length < 2) {
      console.log(
        style("Note: --agent discussion needs 2+ agents/models (e.g. --codex --gpt-5.6-sol --claude --opus). Running single agent.", FG.yellow),
      );
    }

    const askApproval = async (info: {
      participantLabel: string;
      roundLabel?: string;
      request: DetectedPermissionRequest;
    }): Promise<PermissionApprovalDecision> => {
      if (closed || !process.stdin.isTTY) return "decline";
      console.log(
        `\n${style("⚠ Permission Request", BOLD, FG.brightYellow)} — ${info.participantLabel}${info.roundLabel ? ` [${info.roundLabel}]` : ""}`,
      );
      console.log(`  Requested: ${info.request.excerpt}`);
      if (info.request.requestedTools.length > 0) {
        console.log(`  Tools:     ${info.request.requestedTools.join(", ")}`);
      }
      if (info.request.requestedDirs.length > 0) {
        console.log(`  Directory: ${info.request.requestedDirs.join(", ")}`);
      }
      if (info.request.needsFullPerm) {
        console.log(`  Escalation: perm "${permissionMode}" → "full"`);
      }
      const answer = await new Promise<string>((resolve) => {
        rl.question(
          style("  [y] Approve once & retry / [a] Allow for session / [f] Allow + full perm / [N] Decline: ", FG.brightCyan),
          (ans) => resolve(ans.trim().toLowerCase()),
        );
      });
      if (answer === "y" || answer === "yes") return "once";
      if (answer === "a" || answer === "always" || answer === "session") {
        opts.session.allowedDirs = Array.from(
          new Set([...(opts.session.allowedDirs ?? []), ...info.request.requestedDirs]),
        );
        opts.session.allowedTools = Array.from(
          new Set([...(opts.session.allowedTools ?? []), ...info.request.requestedTools]),
        );
        if (info.request.needsFullPerm) {
          permissionMode = "full";
          opts.session.permissionMode = "full";
        }
        saveSession(opts.session);
        return "session";
      }
      if (answer === "f" || answer === "full") {
        opts.session.allowedDirs = Array.from(
          new Set([...(opts.session.allowedDirs ?? []), ...info.request.requestedDirs]),
        );
        opts.session.allowedTools = Array.from(
          new Set([...(opts.session.allowedTools ?? []), ...info.request.requestedTools]),
        );
        permissionMode = "full";
        opts.session.permissionMode = "full";
        saveSession(opts.session);
        return "full";
      }
      return "decline";
    };

    const askUserInput = async (info: {
      participantLabel: string;
      roundLabel?: string;
      question: DetectedUserQuestion;
    }): Promise<UserInputResponse> => {
      if (closed || !process.stdin.isTTY) return { skipped: true };
      const { question } = info;
      const checklistItems = question.checklistItems ?? [];
      const isChecklist = question.mode === "checklist" && checklistItems.length > 0;
      if (isChecklist) {
        console.log(
          `\n${style("❓ Approve / Reject Items", BOLD, FG.brightCyan)} — ${info.participantLabel}${info.roundLabel ? ` [${info.roundLabel}]` : ""}`,
        );
        if (question.questions[0]) {
          console.log(`  ${style(question.questions[0] + ":", BOLD, FG.brightYellow)}`);
        }
        for (const item of checklistItems) {
          console.log(
            `  ${style("[✓]", BOLD, FG.brightGreen)} ${style(`[${item.index}]`, BOLD, FG.brightCyan)} ${formatChecklistItemLabel(item)}`,
          );
        }
        const raw = await new Promise<string>((resolve) => {
          rl.question(
            style(
              `  Enter/all=approve all • none=reject all • "-3 -5"=reject #3,#5 • "only 1,2" • or note ("s"=skip): `,
              FG.brightCyan,
            ),
            (ans) => resolve(ans.trim()),
          );
        });
        const lower = raw.toLowerCase();
        if (lower === "s" || lower === "skip") return { skipped: true };
        if (!raw || lower === "all" || lower === "y" || lower === "yes") {
          return {
            checklistDecisions: checklistItems.map((item) => ({ item, approved: true })),
          };
        }
        if (lower === "none" || lower === "n" || lower === "no" || lower === "reject") {
          return {
            checklistDecisions: checklistItems.map((item) => ({ item, approved: false })),
          };
        }
        const onlyMatch = raw.match(/^only\s+([\d,\s]+)(?:[;:\s]+(.*))?$/i);
        if (onlyMatch) {
          const allowSet = new Set(
            onlyMatch[1]
              .split(/[,\s]+/)
              .map((n) => Number.parseInt(n, 10))
              .filter(Number.isFinite),
          );
          return {
            checklistDecisions: checklistItems.map((item) => ({
              item,
              approved: allowSet.has(item.index),
            })),
            note: onlyMatch[2]?.trim() || undefined,
          };
        }
        const rejectTokens = Array.from(raw.matchAll(/(?:^|\s)-(\d+)\b/g)).map((m) =>
          Number.parseInt(m[1], 10),
        );
        if (rejectTokens.length > 0) {
          const rejectSet = new Set(rejectTokens);
          const remainingNote = raw.replace(/(?:^|\s)-\d+\b/g, " ").trim() || undefined;
          return {
            checklistDecisions: checklistItems.map((item) => ({
              item,
              approved: !rejectSet.has(item.index),
            })),
            note: remainingNote,
          };
        }
        return {
          checklistDecisions: checklistItems.map((item) => ({ item, approved: true })),
          note: raw,
        };
      }

      console.log(
        `\n${style("❓ Decision Needed", BOLD, FG.brightCyan)} — ${info.participantLabel}${info.roundLabel ? ` [${info.roundLabel}]` : ""}`,
      );
      if (question.options.length > 0) {
        for (const opt of question.options) {
          const rec = opt.recommended ? style(" ★ recommended", FG.brightYellow) : "";
          console.log(
            `  ${style(`[${opt.index}]`, BOLD, FG.brightCyan)} ${style(opt.label, BOLD)}${rec} — ${opt.description}`,
          );
        }
      }
      for (const q of question.questions.slice(0, 2)) {
        console.log(`  ${style("Q:", BOLD, FG.brightYellow)} ${q}`);
      }
      const defaultIdx = (question.recommendedIndex ?? 0) + 1;
      const promptMsg =
        question.options.length > 0
          ? style(
              `  Pick [1-${question.options.length}] (Enter=${defaultIdx}, or "2 yes, confirmed", or "s" to skip): `,
              FG.brightCyan,
            )
          : style(`  Reply (Enter=confirm & proceed, or type answer, or "s" to skip): `, FG.brightCyan);

      const raw = await new Promise<string>((resolve) => {
        rl.question(promptMsg, (ans) => resolve(ans.trim()));
      });
      if (raw.toLowerCase() === "s" || raw.toLowerCase() === "skip") {
        return { skipped: true };
      }
      if (question.options.length > 0) {
        if (!raw) {
          return { selectedOption: question.options[question.recommendedIndex ?? 0] };
        }
        const leadNum = raw.match(/^(\d+)(?:\s+(.*))?$/);
        if (leadNum) {
          const idx = Number.parseInt(leadNum[1], 10) - 1;
          if (idx >= 0 && idx < question.options.length) {
            return { selectedOption: question.options[idx], note: leadNum[2]?.trim() || undefined };
          }
        }
        const byLabel = question.options.find(
          (o) => raw.toLowerCase() === o.label.toLowerCase() || raw.toLowerCase().startsWith(o.label.toLowerCase() + " "),
        );
        if (byLabel) {
          const rest = raw.slice(byLabel.label.length).trim();
          return { selectedOption: byLabel, note: rest || undefined };
        }
        return {
          selectedOption: question.options[question.recommendedIndex ?? 0],
          note: raw,
        };
      }
      return { note: raw || undefined };
    };

    const turnExecutionMode = parsed.executionMode ?? executionMode;

    if (
      parsed.executionMode === "auto" &&
      (executionMode !== "auto" || !opts.session.autoModeDirsConfirmed)
    ) {
      await runFullAutomateDirSetup(parsed.addDirs, parsed.prompt);
    }

    await runOneShot({
      agents: targets.map((t) => t.agent),
      targets,
      skills: parsed.skills,
      addDirs: parsed.addDirs,
      prompt: parsed.prompt,
      config: { ...opts.config, shareContext, permissionMode, executionMode: turnExecutionMode, agentDiscussion, discussionRounds },
      session: opts.session,
      cwd: opts.cwd,
      permissionMode: turnExecutionMode === "auto" ? "full" : (parsed.permissionMode ?? permissionMode),
      executionMode: turnExecutionMode,
      discuss: useDiscuss,
      discussionRounds: parsed.discussionRounds ?? discussionRounds,
      synthesize: !parsed.noSynthesis,
      saveToSession: true,
      onPermissionRequest: askApproval,
      onUserInputRequest: turnExecutionMode === "auto" ? undefined : askUserInput,
    });
  }

  rl.close();
}
