import { resolveBinary } from "../config.ts";
import { filterExistingDirs } from "../permissions.ts";
import type { AgentAdapter, AgentAvailability, AgentConfig, AgentRunResult, RunAgentOptions } from "../types.ts";
import { expandArgTemplate, runCliProcess } from "./process.ts";

function findBinary(config: AgentConfig): string | undefined {
  const candidates = config.command ? [config.command] : ["claude"];
  return resolveBinary(candidates);
}

export const claudeAdapter: AgentAdapter = {
  id: "claude",

  detect(config: AgentConfig): AgentAvailability {
    if (config.enabled === false) {
      return { id: "claude", available: false, mode: "missing", detail: "Disabled in config" };
    }
    const bin = findBinary(config);
    if (!bin) {
      return {
        id: "claude",
        available: false,
        mode: "missing",
        detail: "CLI not found (install Claude Code or set agents.claude.command)",
      };
    }
    return { id: "claude", available: true, mode: "cli", binaryPath: bin, detail: bin };
  },

  async run(opts: RunAgentOptions): Promise<AgentRunResult> {
    const bin = findBinary(opts.config);
    if (!bin) {
      const error =
        "Claude CLI not found on PATH. Install Claude Code (`claude`) or set `agents.claude.command` in ~/.mcli/config.json.";
      opts.onEvent({ type: "error", text: error });
      opts.onEvent({ type: "done" });
      return { text: "", reasoning: "", tools: [], durationMs: 0, error };
    }

    const outputMode = opts.config.outputMode ?? "stream-json";
    const model = opts.model ?? opts.config.model;
    let args: string[];

    if (opts.config.args && opts.config.args.length > 0) {
      args = expandArgTemplate(opts.config.args, opts.prompt);
    } else {
      args = ["-p", opts.prompt];
      if (outputMode === "stream-json") {
        args.push("--output-format", "stream-json", "--verbose", "--include-partial-messages");
      } else {
        args.push("--output-format", "text");
      }
      if (model) {
        args.push("--model", model);
      }
      const extra = opts.config.extraArgs ?? [];
      const hasPermFlag = extra.some(
        (a) => a === "--permission-mode" || a.startsWith("--permission-mode=") || a === "--dangerously-skip-permissions",
      );
      if (!hasPermFlag && opts.permissionMode) {
        if (opts.permissionMode === "read-only") {
          args.push("--permission-mode", "plan");
        } else if (opts.permissionMode === "edit") {
          args.push("--permission-mode", "acceptEdits");
        } else if (opts.permissionMode === "full") {
          args.push("--permission-mode", "bypassPermissions");
        }
      }
      if (opts.allowedDirs?.length) {
        for (const dir of filterExistingDirs(opts.allowedDirs, opts.cwd)) {
          args.push("--add-dir", dir);
        }
      }
      const hasAllowedToolsFlag = extra.some(
        (a) =>
          a === "--allowedTools" ||
          a.startsWith("--allowedTools=") ||
          a === "--allowed-tools" ||
          a.startsWith("--allowed-tools="),
      );
      if (!hasAllowedToolsFlag && opts.permissionMode !== "full" && opts.allowedTools?.length) {
        for (const tool of opts.allowedTools) {
          if (tool.trim()) {
            args.push("--allowedTools", tool.trim());
          }
        }
      }
      if (extra.length) {
        args.push(...extra);
      }
    }

    return runCliProcess({
      binary: bin,
      args,
      cwd: opts.cwd,
      env: opts.config.env,
      outputMode,
      dialect: "claude",
      signal: opts.signal,
      onEvent: opts.onEvent,
    });
  },
};
