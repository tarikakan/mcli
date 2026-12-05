import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId, PermissionDenial, PermissionMode } from "./types.ts";

export interface DetectedPermissionRequest {
  requestedDirs: string[];
  requestedTools: string[];
  needsFullPerm: boolean;
  excerpt: string;
}

export function normalizeDirPath(rawPath: string, cwd: string): string {
  const cleaned = rawPath.trim().replace(/^["'`(<[]+|[.,;:!?"'`)>\]]+$/g, "");
  if (!cleaned) return "";
  const expanded =
    cleaned === "~"
      ? os.homedir()
      : cleaned.startsWith("~/")
        ? path.join(os.homedir(), cleaned.slice(2))
        : path.resolve(cwd, cleaned);
  return expanded;
}

/**
 * Resolves a path to an existing directory (if given an existing file path, uses its parent dir).
 * Returns undefined if the directory does not exist (so unmounted/missing paths are never passed to CLIs).
 */
export function resolveExistingDir(rawPath: string, cwd: string): string | undefined {
  const normalized = normalizeDirPath(rawPath, cwd);
  if (!normalized) return undefined;
  try {
    const stat = fs.statSync(normalized);
    if (stat.isDirectory()) return normalized;
    if (stat.isFile()) return path.dirname(normalized);
  } catch {
    // Only fall back to parent dir if the missing path explicitly looks like a file (e.g. new output.tex)
    if (/\.[a-zA-Z][a-zA-Z0-9]{0,7}$/.test(path.basename(normalized))) {
      const parent = path.dirname(normalized);
      try {
        if (parent && parent !== normalized && fs.statSync(parent).isDirectory()) {
          return parent;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  return undefined;
}

export function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function filterExistingDirs(dirs: string[], cwd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    const resolved = resolveExistingDir(d, cwd);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

const KNOWN_TOOL_NAMES =
  /^(?:Bash|Read|Edit|Write|MultiEdit|Glob|Grep|WebFetch|WebSearch|NotebookEdit|TodoWrite|Task|mcp__[A-Za-z0-9_.-]+)$/;

export function normalizeToolRule(raw: string): string {
  return raw.trim().replace(/^["'`]+|["'`,;]+$/g, "");
}

/**
 * Checks whether a token is a Claude-style tool permission rule
 * such as `Bash(python3:*)`, `Bash(git *)`, `Read`, `WebFetch(domain:example.com)`, or `mcp__*`.
 */
export function isToolAllowRule(raw: string): boolean {
  const cleaned = normalizeToolRule(raw);
  if (!cleaned) return false;
  const parenMatch = cleaned.match(/^([A-Za-z_][A-Za-z0-9_.-]*)\(([^()]+)\)$/);
  if (parenMatch) {
    return KNOWN_TOOL_NAMES.test(parenMatch[1]) && parenMatch[2].trim().length > 0;
  }
  return KNOWN_TOOL_NAMES.test(cleaned);
}

function isToolAlreadyAllowed(rule: string, alreadyAllowed: string[]): boolean {
  if (alreadyAllowed.includes(rule)) return true;
  const baseName = rule.split("(")[0];
  if (baseName && alreadyAllowed.includes(baseName)) return true;
  if (baseName === "Bash" && alreadyAllowed.includes("Bash(*)")) return true;
  return false;
}

/**
 * Returns true for system / application executable paths (e.g. `/Applications/LibreOffice.app/Contents/MacOS/soffice`,
 * `/usr/bin/python3`, `/opt/homebrew/bin/uv`) that should be treated as executable binaries rather than `--add-dir` data directories.
 */
function isSystemBinaryPath(absPath: string): boolean {
  return (
    /^\/Applications\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/i.test(absPath) ||
    /^\/(?:usr\/local\/|usr\/|opt\/homebrew\/|opt\/local\/)?s?bin\/[^/]+$/i.test(absPath) ||
    /^\/Library\/TeX\/texbin\/[^/]+$/i.test(absPath)
  );
}

const PERMISSION_TRIGGER_REGEX =
  /(?:read\s+access\s+to|write\s+access\s+to|access\s+to|permission\s+(?:wasn't|was\s+not|not)\s+granted|haven't\s+granted|has\s+not\s+been\s+granted|was\s+blocked|was\s+denied|auto-?denied|permission\s+denied|not\s+permitted|requires?\s+(?:user\s+)?(?:approval|permission|authorization|access)|grant\s+(?:read|write)?\s*access|outside\s+(?:the\s+)?(?:workspace|sandbox|allowed\s+directories)|blocked\s+by\s+(?:the\s+)?sandbox|cannot\s+(?:read|write|access)\s+outside|need(?:s)?\s+(?:read|write)?\s*access\s+to|running\s+non-interactively|non-interactive\s+(?:mode|session)|approval\s+(?:cannot|could\s+not)\s+be\s+given|\.claude\/settings(?:\.local)?\.json|etkileşimsiz\s+(?:çalışıyor|oturum|mod)|onay\s+verilemediği\s+için\s+reddedil|onay\s+(?:verilemedi|verilmedi|gerekiyor|bekliyor)|izin\s+(?:verin|verilmedi|verilmiyor|gerekiyor|ayarların[ıi]|listesi|sorulduğunda|yok)|izni\s+(?:yok|verilmedi|gerekiyor)|engellenenler\s*:|(?:komut|araç|betik|erişim)\w*[^\n]{0,60}(?:reddedil(?:di|iyor)|engellend|çalıştırılam[ıi]yor))/iu;

const SHELL_BLOCKED_REGEX =
  /(?:shell\s+(?:copy|command|exec|execution)\b.*(?:blocked|denied|not\s+permitted|not\s+granted)|bash\b.*(?:blocked|denied|not\s+permitted|not\s+granted)|command\s+(?:was\s+)?(?:blocked|denied)|sandbox\s+blocked\s+command|cannot\s+(?:run|execute)\s+(?:shell|bash|commands?)|unable\s+to\s+(?:run|execute)\s+(?:shell|bash|commands?)|running\s+non-interactively|non-interactive\s+(?:mode|session)|\.claude\/settings(?:\.local)?\.json|etkileşimsiz\s+(?:çalışıyor|oturum|mod)|onay\s+verilemediği\s+için\s+reddedil|engellenenler\s*:|(?:python3?|unzip|uv|soffice|bash|sh|node|npm)\b[^\n]{0,50}(?:çalıştırılam[ıi]yor|reddedil|engellend)|izin\s+(?:listesi|ayarların[ıi]|verin))/iu;

const EXPLICIT_TOOL_RULE_REGEX =
  /\b((?:Bash|Read|Edit|Write|MultiEdit|Glob|Grep|WebFetch|NotebookEdit|mcp__[A-Za-z0-9_.-]+)\([^()\r\n]{1,120}\))/g;

/**
 * Inspects an agent response / error text and any structured CLI permission denials
 * to detect whether the agent hit a headless permission block (external directory,
 * specific blocked tools/commands like `Bash(python3:*)`, or full shell escalation).
 */
export function detectPermissionRequest(opts: {
  text: string;
  error?: string;
  permissionDenials?: PermissionDenial[];
  cwd: string;
  alreadyAllowedDirs: string[];
  alreadyAllowedTools?: string[];
  currentPerm: PermissionMode;
  agent?: AgentId;
}): DetectedPermissionRequest | undefined {
  const combined = [opts.text, opts.error ?? ""].filter(Boolean).join("\n");
  const denials = opts.permissionDenials ?? [];
  if (!combined.trim() && denials.length === 0) return undefined;

  const triggerMatch = combined ? combined.match(PERMISSION_TRIGGER_REGEX) : null;
  if (!triggerMatch && denials.length === 0) return undefined;

  const allowedRoots = [path.resolve(opts.cwd), ...opts.alreadyAllowedDirs.map((d) => path.resolve(d))];
  const alreadyAllowedTools = opts.alreadyAllowedTools ?? [];

  const requestedDirs: string[] = [];
  const seenDirs = new Set<string>();
  const requestedTools: string[] = [];
  const seenTools = new Set<string>();
  let hasNonDirDenial = false;

  const addToolRule = (rawRule: string): void => {
    const rule = normalizeToolRule(rawRule);
    if (!rule || !isToolAllowRule(rule)) return;
    if (seenTools.has(rule) || isToolAlreadyAllowed(rule, alreadyAllowedTools)) return;
    seenTools.add(rule);
    requestedTools.push(rule);
  };

  const addDirCandidate = (rawCandidate: string, allowBinaryAsTool: boolean): void => {
    const cleaned = rawCandidate.replace(/[.,;:!?"'`)>\]]+$/, "");
    if (!cleaned || cleaned.startsWith("/dev/") || cleaned.startsWith("/proc/")) return;

    if (isSystemBinaryPath(cleaned)) {
      if (allowBinaryAsTool) {
        addToolRule(`Bash(${cleaned}:*)`);
      }
      return;
    }

    let dirPath = cleaned.replace(/\/+$/, "");
    try {
      const st = fs.statSync(dirPath);
      if (st.isFile()) dirPath = path.dirname(dirPath);
    } catch {
      if (/\.[a-zA-Z][a-zA-Z0-9]{0,7}$/.test(path.basename(dirPath))) {
        dirPath = path.dirname(dirPath);
      }
    }

    const abs = path.resolve(dirPath);
    if (seenDirs.has(abs)) return;
    if (allowedRoots.some((root) => isPathInsideDir(abs, root))) return;
    seenDirs.add(abs);
    requestedDirs.push(abs);
  };

  // 1. Structured permission denials emitted directly by CLI stream (language-independent)
  for (const denial of denials) {
    const isFileTool = /^(?:Read|Edit|Write|MultiEdit|Glob|Grep)$/i.test(denial.toolName);
    if (isFileTool && denial.detail && path.isAbsolute(denial.detail)) {
      addDirCandidate(denial.detail, false);
    } else {
      hasNonDirDenial = true;
      if (denial.allowRule) {
        addToolRule(denial.allowRule);
      }
    }
  }

  // 2. Explicit Claude-style tool allow rules in text (e.g. `"allow": ["Bash(python3:*)", ...]`)
  if (combined) {
    for (const m of combined.matchAll(EXPLICIT_TOOL_RULE_REGEX)) {
      addToolRule(m[1]);
    }
  }

  // 3. Absolute Unix paths mentioned in permission/access text
  if (combined) {
    const pathRegex = /(?:^|[\s"'`(])((?:\/[A-Za-z0-9._@+-]+){2,}\/?)/g;
    for (const m of combined.matchAll(pathRegex)) {
      addDirCandidate(m[1], true);
    }
  }

  const supportsGranularTools = !opts.agent || opts.agent === "claude";
  const shellBlocked = SHELL_BLOCKED_REGEX.test(combined);
  const hasOnlyGenericBash =
    requestedTools.length > 0 && requestedTools.every((t) => t === "Bash" || t === "Bash(*)");

  const needsFullPerm =
    opts.currentPerm !== "full" &&
    ((!supportsGranularTools && (shellBlocked || hasNonDirDenial || requestedTools.length > 0)) ||
      hasOnlyGenericBash ||
      (requestedTools.length === 0 &&
        (shellBlocked ||
          hasNonDirDenial ||
          (requestedDirs.length === 0 &&
            Boolean(
              triggerMatch &&
                /permission|blocked|approval|sandbox|denied|izin|onay|reddedil|engellend|etkileşimsiz/i.test(
                  triggerMatch[0],
                ),
            )))));

  // For non-Claude agents that don't support --allowedTools, rely on needsFullPerm instead of requestedTools
  const finalTools = supportsGranularTools && opts.currentPerm !== "full" ? requestedTools : [];

  if (requestedDirs.length === 0 && finalTools.length === 0 && !needsFullPerm) {
    return undefined;
  }

  // Extract a concise user-facing excerpt
  let excerpt = "";
  if (triggerMatch && combined) {
    const lines = combined.split("\n");
    const matchedLine =
      lines.find((l) => PERMISSION_TRIGGER_REGEX.test(l))?.trim() ?? triggerMatch[0];
    excerpt = matchedLine;
  } else if (denials.length > 0) {
    excerpt =
      denials[0].message ??
      `${denials[0].toolName}${denials[0].detail ? `(${denials[0].detail})` : ""} permission denied`;
  }
  if (excerpt.length > 140) {
    excerpt = excerpt.slice(0, 139) + "…";
  }

  return {
    requestedDirs,
    requestedTools: finalTools,
    needsFullPerm,
    excerpt,
  };
}
