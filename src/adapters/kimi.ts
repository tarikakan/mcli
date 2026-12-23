import { resolveBinary } from "../config.ts";
import { filterExistingDirs } from "../permissions.ts";
import type { AgentAdapter, AgentAvailability, AgentConfig, AgentRunResult, RunAgentOptions } from "../types.ts";
import { expandArgTemplate, runCliProcess } from "./process.ts";

function findBinary(config: AgentConfig): string | undefined {
  const candidates = config.command ? [config.command] : ["kimi"];
  return resolveBinary(candidates);
}

export const kimiAdapter: AgentAdapter = {
  id: "kimi",

  detect(config: AgentConfig): AgentAvailability {
    if (config.enabled === false) {
      return { id: "kimi", available: false, mode: "missing", detail: "Disabled in config" };
    }
    const bin = findBinary(config);
    if (!bin) {
      return {
        id: "kimi",
        available: false,
        mode: "missing",
        detail: "CLI not found (install Kimi Code CLI `kimi` or set agents.kimi.command)",
      };
    }
    return { id: "kimi", available: true, mode: "cli", binaryPath: bin, detail: bin };
  },

  async run(opts: RunAgentOptions): Promise<AgentRunResult> {
    const bin = findBinary(opts.config);
    if (!bin) {
      const error =
        "Kimi CLI not found on PATH. Install Kimi Code CLI (`kimi`) or set `agents.kimi.command` in ~/.mcli/config.json.";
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
        args.push("--output-format", "stream-json");
      } else {
        args.push("--output-format", "text");
      }
      if (model) {
        args.push("--model", model);
      }
      const extra = opts.config.extraArgs ?? [];
      const hasPermFlag = extra.some(
        (a) => a === "--yolo" || a === "-y" || a === "--auto" || a === "--plan",
      );
      if (!hasPermFlag && opts.permissionMode) {
        if (opts.permissionMode === "read-only") {
          args.push("--plan");
        } else if (opts.permissionMode === "edit") {
          args.push("--auto");
        } else if (opts.permissionMode === "full") {
          args.push("--yolo");
        }
      }
      if (opts.allowedDirs?.length) {
        for (const dir of filterExistingDirs(opts.allowedDirs, opts.cwd)) {
          args.push("--add-dir", dir);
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
      dialect: "kimi",
      signal: opts.signal,
      onEvent: opts.onEvent,
    });
  },
};
