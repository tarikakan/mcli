import { getAdapter } from "./adapters/index.ts";
import { detectPermissionRequest, prependExecutionModePolicy } from "./permissions.ts";
import type { DetectedPermissionRequest } from "./permissions.ts";
import { detectRateLimit, waitWithAbort } from "./rate-limit.ts";
import type { DetectedRateLimit, RateLimitWaitAction } from "./rate-limit.ts";
import { buildPromptWithContext, createMessageId } from "./session.ts";
import { buildSkillsPromptBlock, prependSkillsToPrompt } from "./skills.ts";
import type { SkillInfo } from "./skills.ts";
import { formatTargetLabel } from "./types.ts";
import type {
  AgentId,
  AgentRunResult,
  AgentTarget,
  ChatMessage,
  ExecutionMode,
  McliConfig,
  PermissionMode,
  StreamEvent,
} from "./types.ts";
import {
  detectUserQuestion,
  extractApprovedChecklistPermissions,
  formatUserClarificationBlock,
  summarizeUserDecision,
} from "./user-input.ts";
import type { DetectedUserQuestion, UserInputResponse } from "./user-input.ts";

export type PermissionApprovalDecision = "once" | "session" | "full" | "decline";

export interface DiscussionParticipantOutput {
  target: AgentTarget;
  label: string;
  round: number;
  roundLabel: string;
  result: AgentRunResult;
}

export interface RunDiscussionOptions {
  targets: AgentTarget[];
  userPrompt: string;
  history: ChatMessage[];
  sessionSummary?: string;
  summarizedUpTo?: number;
  transcriptPath?: string;
  skills?: SkillInfo[];
  allowedDirs?: string[];
  allowedTools?: string[];
  executionMode?: ExecutionMode;
  cwd: string;
  config: McliConfig;
  rounds: number;
  synthesize: boolean;
  /** Pause other agents and auto-wait/retry when any participant hits a usage/rate limit (default true). */
  waitOnRateLimit?: boolean;
  signal: AbortSignal;
  /** Runs participants in parallel within each round (default true; set false for sequential terminal stdout). */
  parallel?: boolean;
  onRoundStart?: (info: {
    round: number;
    totalRounds: number;
    phase: "independent" | "discussion" | "synthesis";
    roundLabel: string;
    participants: AgentTarget[];
  }) => void;
  onParticipantStart?: (info: {
    index: number;
    target: AgentTarget;
    roundLabel: string;
    isRetry?: boolean;
  }) => void;
  onParticipantEvent?: (info: {
    index: number;
    target: AgentTarget;
    roundLabel: string;
    event: StreamEvent;
  }) => void;
  onParticipantDone?: (info: {
    index: number;
    target: AgentTarget;
    roundLabel: string;
    result: AgentRunResult;
  }) => void;
  onPermissionRequest?: (info: {
    index: number;
    target: AgentTarget;
    participantLabel: string;
    roundLabel: string;
    request: DetectedPermissionRequest;
  }) => Promise<PermissionApprovalDecision>;
  onRateLimitWait?: (info: {
    index: number;
    target: AgentTarget;
    participantLabel: string;
    roundLabel: string;
    rateLimit: DetectedRateLimit;
    attempt: number;
  }) => Promise<RateLimitWaitAction>;
  onUserInputRequest?: (info: {
    index: number;
    target: AgentTarget;
    participantLabel: string;
    roundLabel: string;
    question: DetectedUserQuestion;
  }) => Promise<UserInputResponse>;
  onUserClarification?: (info: {
    participantLabel?: string;
    roundLabel: string;
    summary: string;
  }) => void;
  /** Optional hook drained between rounds to inject live steering notes typed by the user without interrupting the discussion. */
  consumeSteeringNotes?: () => string[];
}

export interface DiscussionRunResult {
  messages: ChatMessage[];
  sessionIds: Partial<Record<AgentId, string>>;
  hadError: boolean;
  aborted: boolean;
}

function buildTranscriptBlock(entries: DiscussionParticipantOutput[], maxChars = 18000): string {
  const parts: string[] = [];
  let remaining = maxChars;

  for (const entry of entries) {
    const trimmed = entry.result.text.trim();
    const body =
      trimmed ||
      (entry.result.error
        ? `_(No text response produced — error: ${entry.result.error.replace(/\s+/g, " ").trim().slice(0, 240)})_`
        : "");
    if (!body) continue;
    const block = `### ${entry.label} [${entry.roundLabel}]\n${body}`;
    if (block.length > remaining) {
      if (remaining > 300) {
        parts.push(block.slice(0, remaining - 20) + "\n...[truncated]");
      }
      break;
    }
    parts.push(block);
    remaining -= block.length + 2;
  }

  return parts.join("\n\n");
}

function buildDiscussionPrompt(opts: {
  basePromptWithHistory: string;
  userPrompt: string;
  selfLabel: string;
  peerLabels: string[];
  round: number;
  totalRounds: number;
  priorEntries: DiscussionParticipantOutput[];
  userClarifications?: string[];
}): string {
  const transcript = buildTranscriptBlock(opts.priorEntries);
  const clarificationSection =
    opts.userClarifications && opts.userClarifications.length > 0
      ? ["", "User decisions & mid-discussion guidance (authoritative):", ...opts.userClarifications]
      : [];
  return [
    opts.basePromptWithHistory,
    "",
    `<agent_discussion round="${opts.round}" total_rounds="${opts.totalRounds}">`,
    `You are participating as ${opts.selfLabel} in a multi-agent discussion with: ${opts.peerLabels.join(", ")}.`,
    `Original task: ${opts.userPrompt}`,
    ...clarificationSection,
    "",
    `Previous round responses from the participating agents:`,
    "",
    transcript,
    `</agent_discussion>`,
    "",
    `Instructions for Round ${opts.round}/${opts.totalRounds} (Agent Discussion):`,
    `1. Carefully evaluate the other agents' findings above.`,
    `2. Explicitly note what you agree with, challenge any mistakes, gaps, or unsupported claims, and update your own position where a peer made a stronger point.`,
    `3. Follow all user decisions/guidance above if present, and provide your refined, sharper analysis for the user's task.`,
  ].join("\n");
}

function buildSynthesisPrompt(opts: {
  basePromptWithHistory: string;
  userPrompt: string;
  participantLabels: string[];
  allEntries: DiscussionParticipantOutput[];
  userClarifications?: string[];
}): string {
  const transcript = buildTranscriptBlock(opts.allEntries, 24000);
  const clarificationSection =
    opts.userClarifications && opts.userClarifications.length > 0
      ? ["", "User decisions & mid-discussion guidance (authoritative):", ...opts.userClarifications]
      : [];
  return [
    opts.basePromptWithHistory,
    "",
    `<agent_discussion_transcript>`,
    `Participants: ${opts.participantLabels.join(", ")}`,
    `Original task: ${opts.userPrompt}`,
    ...clarificationSection,
    "",
    transcript,
    `</agent_discussion_transcript>`,
    "",
    `Instructions for Final Synthesis:`,
    `Synthesize the multi-agent discussion above into a clear, decisive final response with:`,
    `1. **Consensus & Key Findings** — what the models converged on`,
    `2. **Disagreements / Open Questions** — where models differed and why`,
    `3. **Final Recommendation / Answer** — the strongest consolidated answer`,
  ].join("\n");
}

export async function runAgentDiscussion(
  opts: RunDiscussionOptions,
): Promise<DiscussionRunResult> {
  const totalRounds = Math.max(1, Math.min(6, Math.floor(opts.rounds)));
  const parallel = opts.parallel !== false;
  const messages: ChatMessage[] = [];
  const sessionIds: Partial<Record<AgentId, string>> = {};
  const allEntries: DiscussionParticipantOutput[] = [];
  let hadError = false;

  const participantLabels = opts.targets.map((t) => formatTargetLabel(t));
  const activeSkills = opts.skills ?? [];
  const skillsPromptBlock = buildSkillsPromptBlock(activeSkills);
  const sessionAllowedDirs: string[] = Array.from(
    new Set([...(opts.config.allowedDirs ?? []), ...(opts.allowedDirs ?? [])]),
  );
  const sessionAllowedTools: string[] = Array.from(
    new Set([...(opts.config.allowedTools ?? []), ...(opts.allowedTools ?? [])]),
  );
  const executionMode: ExecutionMode = opts.executionMode ?? opts.config.executionMode ?? "manual";
  let sessionPerm: PermissionMode = executionMode === "auto" ? "full" : opts.config.permissionMode;
  const shouldWaitOnRateLimit = opts.waitOnRateLimit ?? opts.config.waitOnRateLimit !== false;
  const userClarifications: string[] = [];

  const drainSteeringNotes = (roundLabel: string): void => {
    const notes = opts.consumeSteeringNotes?.() ?? [];
    for (const rawNote of notes) {
      const cleaned = rawNote.trim();
      if (!cleaned) continue;
      userClarifications.push(`<user_guidance>\n${cleaned}\n</user_guidance>`);
      opts.onUserClarification?.({ roundLabel, summary: cleaned });
    }
  };

  const mergeList = (base: string[], extra: string[]): string[] =>
    Array.from(new Set([...base, ...extra]));

  const runParticipant = async (
    target: AgentTarget,
    index: number,
    roundLabel: string,
    prompt: string,
    rawUserPrompt: string,
    overrides?: {
      allowedDirs?: string[];
      allowedTools?: string[];
      permissionMode?: PermissionMode;
      isRetry?: boolean;
    },
  ): Promise<AgentRunResult> => {
    const adapter = getAdapter(target.agent);
    const agentConfig = opts.config.agents[target.agent] ?? {};

    opts.onParticipantStart?.({ index, target, roundLabel, isRetry: overrides?.isRetry });

    const effectiveDirs = overrides?.allowedDirs ?? sessionAllowedDirs;
    const effectiveTools = overrides?.allowedTools ?? sessionAllowedTools;
    const effectivePerm = overrides?.permissionMode ?? sessionPerm;

    const res = await adapter.run({
      prompt: prependExecutionModePolicy(
        prependSkillsToPrompt(prompt, activeSkills),
        executionMode,
        opts.cwd,
        effectiveDirs,
      ),
      rawUserPrompt,
      history: opts.history,
      sessionSummary: opts.sessionSummary,
      summarizedUpTo: opts.summarizedUpTo,
      transcriptPath: opts.transcriptPath,
      skillsPromptBlock,
      cwd: opts.cwd,
      model: target.model,
      permissionMode: effectivePerm,
      executionMode,
      allowedDirs: effectiveDirs,
      allowedTools: effectiveTools,
      config: agentConfig,
      signal: opts.signal,
      onEvent: (event) => {
        opts.onParticipantEvent?.({ index, target, roundLabel, event });
      },
    });

    if (res.sessionId) {
      sessionIds[target.agent] = res.sessionId;
    }

    opts.onParticipantDone?.({ index, target, roundLabel, result: res });
    return res;
  };

  for (let round = 1; round <= totalRounds; round++) {
    if (opts.signal.aborted) break;

    const phase = round === 1 ? "independent" : "discussion";
    const roundLabel =
      totalRounds === 1
        ? "Parallel"
        : round === 1
          ? `Round 1/${totalRounds} · Analysis`
          : `Round ${round}/${totalRounds} · Discussion`;

    opts.onRoundStart?.({
      round,
      totalRounds,
      phase,
      roundLabel,
      participants: opts.targets,
    });

    const priorSnapshot = [...allEntries];
    const roundInitialAllowedDirs = [...sessionAllowedDirs];
    const roundInitialAllowedTools = [...sessionAllowedTools];
    const roundInitialPerm = sessionPerm;
    if (round > 1) {
      drainSteeringNotes(roundLabel);
    }

    const buildPromptsForTarget = (target: AgentTarget, idx: number) => {
      const baseWithCtx = buildPromptWithContext({
        userPrompt: opts.userPrompt,
        history: opts.history,
        targetAgent: target.agent,
        config: opts.config,
        sessionSummary: opts.sessionSummary,
        summarizedUpTo: opts.summarizedUpTo,
        transcriptPath: opts.transcriptPath,
      });

      const selfLabel = formatTargetLabel(target);
      const peerLabels = participantLabels.filter((_, i) => i !== idx);

      const prompt =
        round === 1
          ? baseWithCtx
          : buildDiscussionPrompt({
              basePromptWithHistory: baseWithCtx,
              userPrompt: opts.userPrompt,
              selfLabel,
              peerLabels,
              round,
              totalRounds,
              priorEntries: priorSnapshot,
              userClarifications,
            });

      const rawForApi =
        round === 1
          ? opts.userPrompt
          : buildDiscussionPrompt({
              basePromptWithHistory: "",
              userPrompt: opts.userPrompt,
              selfLabel,
              peerLabels,
              round,
              totalRounds,
              priorEntries: priorSnapshot,
              userClarifications,
            }).trim();

      return { selfLabel, prompt, rawForApi };
    };

    const runOne = async (
      target: AgentTarget,
      idx: number,
    ): Promise<{
      entry: DiscussionParticipantOutput;
      prompt: string;
      rawForApi: string;
    }> => {
      const { selfLabel, prompt, rawForApi } = buildPromptsForTarget(target, idx);
      const result = await runParticipant(target, idx, roundLabel, prompt, rawForApi);
      return {
        entry: { target, label: selfLabel, round, roundLabel, result },
        prompt,
        rawForApi,
      };
    };

    let roundRuns: Array<{
      entry: DiscussionParticipantOutput;
      prompt: string;
      rawForApi: string;
    }>;
    if (parallel) {
      roundRuns = await Promise.all(opts.targets.map((t, idx) => runOne(t, idx)));
    } else {
      roundRuns = [];
      for (let idx = 0; idx < opts.targets.length; idx++) {
        if (opts.signal.aborted) break;
        roundRuns.push(await runOne(opts.targets[idx], idx));
      }
    }

    // Rate-limit barrier: if ANY participant hit a usage/rate limit in this round, pause ALL other agents
    // before advancing to the next round, wait for reset/backoff, and retry ONLY the rate-limited participant(s).
    if (shouldWaitOnRateLimit && !opts.signal.aborted) {
      for (let idx = 0; idx < roundRuns.length; idx++) {
        let attempt = 0;
        while (!opts.signal.aborted) {
          const runItem = roundRuns[idx];
          if (runItem.entry.result.aborted) break;
          const rateLimit = detectRateLimit({
            text: runItem.entry.result.text,
            error: runItem.entry.result.error,
            attempt: attempt + 1,
          });
          if (!rateLimit) break;

          attempt++;
          const action: RateLimitWaitAction = opts.onRateLimitWait
            ? await opts.onRateLimitWait({
                index: idx,
                target: runItem.entry.target,
                participantLabel: runItem.entry.label,
                roundLabel: runItem.entry.roundLabel,
                rateLimit,
                attempt,
              })
            : await waitWithAbort(rateLimit.retryAfterMs, opts.signal);

          if (opts.signal.aborted || action === "abort" || action === "skip") {
            break;
          }

          const retryRes = await runParticipant(
            runItem.entry.target,
            idx,
            runItem.entry.roundLabel,
            runItem.prompt,
            runItem.rawForApi,
            { isRetry: true },
          );
          runItem.entry = { ...runItem.entry, result: retryRes };
        }
      }
    }

    // Mid-discussion permission approval: if any participant was blocked on an external dir, tool, or shell perm,
    // pause BEFORE advancing to the next round, ask the user, and immediately retry that participant if approved.
    if (opts.onPermissionRequest && !opts.signal.aborted) {
      for (let idx = 0; idx < roundRuns.length; idx++) {
        if (opts.signal.aborted) break;
        const runItem = roundRuns[idx];
        let usedDirs = [...roundInitialAllowedDirs];
        let usedTools = [...roundInitialAllowedTools];
        let usedPerm: PermissionMode = roundInitialPerm;

        for (let permAttempt = 0; permAttempt < 3; permAttempt++) {
          if (opts.signal.aborted || runItem.entry.result.aborted) break;
          if (
            opts.onUserInputRequest &&
            !(runItem.entry.result.permissionDenials?.length) &&
            detectUserQuestion(runItem.entry.result.text)?.mode === "checklist"
          ) {
            break;
          }

          const detected = detectPermissionRequest({
            text: runItem.entry.result.text,
            error: runItem.entry.result.error,
            permissionDenials: runItem.entry.result.permissionDenials,
            cwd: opts.cwd,
            alreadyAllowedDirs: usedDirs,
            alreadyAllowedTools: usedTools,
            currentPerm: usedPerm,
            agent: runItem.entry.target.agent,
          });
          if (!detected) break;
          // In Full Automate mode, never prompt for operations inside already-authorized directories;
          // only prompt if an agent explicitly asks to reach an unapproved directory outside the list.
          if (executionMode === "auto" && detected.requestedDirs.length === 0) break;

          // If an earlier participant in this same round already got session-wide approval covering this exact request,
          // retry automatically without prompting the user a second time.
          const alreadySatisfiedBySession =
            detected.requestedDirs.every((d) => sessionAllowedDirs.includes(d)) &&
            detected.requestedTools.every((t) => sessionAllowedTools.includes(t)) &&
            (!detected.needsFullPerm || sessionPerm === "full");

          let decision: PermissionApprovalDecision;
          if (alreadySatisfiedBySession) {
            decision = "session";
          } else {
            decision = await opts.onPermissionRequest({
              index: idx,
              target: runItem.entry.target,
              participantLabel: runItem.entry.label,
              roundLabel: runItem.entry.roundLabel,
              request: detected,
            });
          }

          if (opts.signal.aborted || decision === "decline") break;

          const retryDirs = mergeList(mergeList(usedDirs, sessionAllowedDirs), detected.requestedDirs);
          const retryTools = mergeList(mergeList(usedTools, sessionAllowedTools), detected.requestedTools);
          const retryPerm: PermissionMode =
            decision === "full" || detected.needsFullPerm ? "full" : sessionPerm;

          if (decision === "session" || decision === "full") {
            for (const d of detected.requestedDirs) {
              if (!sessionAllowedDirs.includes(d)) sessionAllowedDirs.push(d);
            }
            for (const t of detected.requestedTools) {
              if (!sessionAllowedTools.includes(t)) sessionAllowedTools.push(t);
            }
            if (decision === "full" || detected.needsFullPerm) {
              sessionPerm = "full";
            }
          }

          usedDirs = retryDirs;
          usedTools = retryTools;
          usedPerm = retryPerm;

          const retryRes = await runParticipant(
            runItem.entry.target,
            idx,
            runItem.entry.roundLabel,
            runItem.prompt,
            runItem.rawForApi,
            { allowedDirs: retryDirs, allowedTools: retryTools, permissionMode: retryPerm, isRetry: true },
          );
          runItem.entry = { ...runItem.entry, result: retryRes };
        }
      }
    }

    // Mid-discussion user option / confirmation prompt:
    // In Manual mode, let the user pick right here without interrupting the discussion.
    // In Full Automate mode, never pause for confirmations/checklists — auto-continue autonomously
    // within the upfront-authorized directories.
    if (executionMode === "auto" && !opts.signal.aborted) {
      for (let idx = 0; idx < roundRuns.length; idx++) {
        if (opts.signal.aborted) break;
        const runItem = roundRuns[idx];
        if (runItem.entry.result.aborted) continue;

        const question = detectUserQuestion(runItem.entry.result.text);
        if (!question) continue;

        const unapprovedDirs = detectPermissionRequest({
          text: runItem.entry.result.text,
          error: runItem.entry.result.error,
          permissionDenials: runItem.entry.result.permissionDenials,
          cwd: opts.cwd,
          alreadyAllowedDirs: sessionAllowedDirs,
          alreadyAllowedTools: sessionAllowedTools,
          currentPerm: "full",
          agent: runItem.entry.target.agent,
        });
        if (unapprovedDirs && unapprovedDirs.requestedDirs.length > 0) continue;

        const autoDirective =
          "Full Automate mode is active. Do not pause for confirmation or checklists — proceed autonomously with the recommended/best approach strictly within the authorized directories and complete the task.";
        const retryPrompt = `${runItem.prompt}\n\nYour previous message paused to ask:\n${runItem.entry.result.text.trim()}\n\n<user_decision>\n${autoDirective}\n</user_decision>`;
        const retryRaw = `${runItem.rawForApi}\n\n${autoDirective}`;
        const retryRes = await runParticipant(
          runItem.entry.target,
          idx,
          runItem.entry.roundLabel,
          retryPrompt,
          retryRaw,
          {
            allowedDirs: sessionAllowedDirs,
            allowedTools: sessionAllowedTools,
            permissionMode: "full",
            isRetry: true,
          },
        );
        runItem.entry = { ...runItem.entry, result: retryRes };
      }
    } else if (opts.onUserInputRequest && !opts.signal.aborted) {
      for (let idx = 0; idx < roundRuns.length; idx++) {
        if (opts.signal.aborted) break;
        const runItem = roundRuns[idx];
        if (runItem.entry.result.aborted) continue;

        const question = detectUserQuestion(runItem.entry.result.text);
        if (!question) continue;

        const response = await opts.onUserInputRequest({
          index: idx,
          target: runItem.entry.target,
          participantLabel: runItem.entry.label,
          roundLabel: runItem.entry.roundLabel,
          question,
        });

        if (opts.signal.aborted || response.skipped) continue;

        const clarificationBlock = formatUserClarificationBlock(response, question);
        userClarifications.push(clarificationBlock);
        opts.onUserClarification?.({
          participantLabel: runItem.entry.label,
          roundLabel: runItem.entry.roundLabel,
          summary: summarizeUserDecision(response),
        });

        const granted = extractApprovedChecklistPermissions(
          response,
          opts.cwd,
          runItem.entry.target.agent,
        );
        for (const d of granted.allowedDirs) {
          if (!sessionAllowedDirs.includes(d)) sessionAllowedDirs.push(d);
        }
        for (const t of granted.allowedTools) {
          if (!sessionAllowedTools.includes(t)) sessionAllowedTools.push(t);
        }
        if (granted.needsFullPerm) {
          sessionPerm = "full";
        }

        const retryPrompt = `${runItem.prompt}\n\nYour previous message paused to ask:\n${runItem.entry.result.text.trim()}\n\n${clarificationBlock}`;
        const retryRaw = `${runItem.rawForApi}\n\n${clarificationBlock}`;
        const retryRes = await runParticipant(
          runItem.entry.target,
          idx,
          runItem.entry.roundLabel,
          retryPrompt,
          retryRaw,
          {
            allowedDirs: sessionAllowedDirs,
            allowedTools: sessionAllowedTools,
            permissionMode: sessionPerm,
            isRetry: true,
          },
        );
        runItem.entry = { ...runItem.entry, result: retryRes };
      }
    }

    for (const { entry } of roundRuns) {
      if (entry.result.error) hadError = true;
      allEntries.push(entry);
      const agentConfig = opts.config.agents[entry.target.agent] ?? {};
      messages.push({
        id: createMessageId(),
        role: "assistant",
        agent: entry.target.agent,
        model: entry.target.model ?? agentConfig.model,
        roundLabel: entry.roundLabel,
        content: entry.result.text,
        reasoning: entry.result.reasoning || undefined,
        tools: entry.result.tools.length > 0 ? entry.result.tools : undefined,
        timestamp: new Date().toISOString(),
        durationMs: entry.result.durationMs,
        error: entry.result.error,
        aborted: entry.result.aborted,
      });
    }
  }

  // Final Synthesis step when discussion ran >= 2 rounds and wasn't aborted
  const successfulOutputs = allEntries.filter((e) => e.result.text.trim().length > 0);
  if (
    opts.synthesize &&
    totalRounds >= 2 &&
    !opts.signal.aborted &&
    successfulOutputs.length >= 2
  ) {
    const synthTarget = opts.targets[0];
    const roundLabel = "Final Synthesis";
    drainSteeringNotes(roundLabel);
    opts.onRoundStart?.({
      round: totalRounds + 1,
      totalRounds,
      phase: "synthesis",
      roundLabel,
      participants: [synthTarget],
    });

    const baseWithCtx = buildPromptWithContext({
      userPrompt: opts.userPrompt,
      history: opts.history,
      targetAgent: synthTarget.agent,
      config: opts.config,
      sessionSummary: opts.sessionSummary,
      summarizedUpTo: opts.summarizedUpTo,
      transcriptPath: opts.transcriptPath,
    });

    const synthPrompt = buildSynthesisPrompt({
      basePromptWithHistory: baseWithCtx,
      userPrompt: opts.userPrompt,
      participantLabels,
      allEntries,
      userClarifications,
    });
    const synthRaw = buildSynthesisPrompt({
      basePromptWithHistory: "",
      userPrompt: opts.userPrompt,
      participantLabels,
      allEntries,
      userClarifications,
    }).trim();

    let synthRes = await runParticipant(synthTarget, 0, roundLabel, synthPrompt, synthRaw);

    if (shouldWaitOnRateLimit && !opts.signal.aborted) {
      let synthAttempt = 0;
      while (!opts.signal.aborted && !synthRes.aborted) {
        const rateLimit = detectRateLimit({
          text: synthRes.text,
          error: synthRes.error,
          attempt: synthAttempt + 1,
        });
        if (!rateLimit) break;

        synthAttempt++;
        const action: RateLimitWaitAction = opts.onRateLimitWait
          ? await opts.onRateLimitWait({
              index: 0,
              target: synthTarget,
              participantLabel: formatTargetLabel(synthTarget),
              roundLabel,
              rateLimit,
              attempt: synthAttempt,
            })
          : await waitWithAbort(rateLimit.retryAfterMs, opts.signal);

        if (opts.signal.aborted || action === "abort" || action === "skip") {
          break;
        }

        synthRes = await runParticipant(synthTarget, 0, roundLabel, synthPrompt, synthRaw, {
          isRetry: true,
        });
      }
    }

    if (opts.onPermissionRequest && !opts.signal.aborted && !synthRes.aborted) {
      let synthDirs = [...sessionAllowedDirs];
      let synthTools = [...sessionAllowedTools];
      let synthPerm: PermissionMode = sessionPerm;
      for (let permAttempt = 0; permAttempt < 3; permAttempt++) {
        if (opts.signal.aborted || synthRes.aborted) break;
        const detected = detectPermissionRequest({
          text: synthRes.text,
          error: synthRes.error,
          permissionDenials: synthRes.permissionDenials,
          cwd: opts.cwd,
          alreadyAllowedDirs: synthDirs,
          alreadyAllowedTools: synthTools,
          currentPerm: synthPerm,
          agent: synthTarget.agent,
        });
        if (!detected) break;
        if (executionMode === "auto" && detected.requestedDirs.length === 0) break;
        const decision = await opts.onPermissionRequest({
          index: 0,
          target: synthTarget,
          participantLabel: formatTargetLabel(synthTarget),
          roundLabel,
          request: detected,
        });
        if (opts.signal.aborted || decision === "decline") break;
        const retryDirs = mergeList(mergeList(synthDirs, sessionAllowedDirs), detected.requestedDirs);
        const retryTools = mergeList(mergeList(synthTools, sessionAllowedTools), detected.requestedTools);
        const retryPerm: PermissionMode =
          decision === "full" || detected.needsFullPerm ? "full" : sessionPerm;
        if (decision === "session" || decision === "full") {
          for (const d of detected.requestedDirs) {
            if (!sessionAllowedDirs.includes(d)) sessionAllowedDirs.push(d);
          }
          for (const t of detected.requestedTools) {
            if (!sessionAllowedTools.includes(t)) sessionAllowedTools.push(t);
          }
          if (decision === "full" || detected.needsFullPerm) sessionPerm = "full";
        }
        synthDirs = retryDirs;
        synthTools = retryTools;
        synthPerm = retryPerm;
        synthRes = await runParticipant(synthTarget, 0, roundLabel, synthPrompt, synthRaw, {
          allowedDirs: retryDirs,
          allowedTools: retryTools,
          permissionMode: retryPerm,
          isRetry: true,
        });
      }
    }

    if (synthRes.error) hadError = true;
    const agentConfig = opts.config.agents[synthTarget.agent] ?? {};
    messages.push({
      id: createMessageId(),
      role: "assistant",
      agent: synthTarget.agent,
      model: synthTarget.model ?? agentConfig.model,
      roundLabel,
      content: synthRes.text,
      reasoning: synthRes.reasoning || undefined,
      tools: synthRes.tools.length > 0 ? synthRes.tools : undefined,
      timestamp: new Date().toISOString(),
      durationMs: synthRes.durationMs,
      error: synthRes.error,
      aborted: synthRes.aborted,
    });
  }

  return {
    messages,
    sessionIds,
    hadError,
    aborted: opts.signal.aborted,
  };
}
