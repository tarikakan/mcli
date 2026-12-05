import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir, isToolAllowRule, normalizeToolRule } from "./permissions.ts";
import type { AgentId } from "./types.ts";

export interface DetectedOption {
  index: number; // 1-based display index
  label: string;
  description: string;
  recommended?: boolean;
}

export interface DetectedChecklistItem {
  index: number; // 1-based display index
  category: string;
  text: string;
  isPermission?: boolean;
  defaultApproved: boolean;
}

export interface DetectedUserQuestion {
  mode?: "choice" | "checklist";
  options: DetectedOption[];
  checklistItems?: DetectedChecklistItem[];
  questions: string[];
  recommendedIndex?: number; // 0-based index into options
  summary: string;
}

export interface ChecklistDecision {
  item: DetectedChecklistItem;
  approved: boolean;
}

export interface UserInputResponse {
  skipped?: boolean;
  selectedOption?: DetectedOption;
  checklistDecisions?: ChecklistDecision[];
  note?: string;
}

export interface ApprovedChecklistPermissions {
  allowedDirs: string[];
  allowedTools: string[];
  needsFullPerm: boolean;
}

// Explicit signals that the agent is pausing for user selection or confirmation
const STRONG_CHOICE_PROMPT_REGEX =
  /(?:please\s+(?:also\s+)?confirm|could\s+you\s+(?:please\s+)?confirm|can\s+you\s+(?:please\s+)?confirm|please\s+(?:choose|select|pick|specify|indicate|reply)|which\s+(?:option|mode|level|tier|approach|variant|one|path|scope)\b|choose\s+(?:one|an\s+option|between)|select\s+(?:one|an\s+option)|pick\s+(?:one|an\s+option)|before\s+(?:i|we)\s+proceed|before\s+proceeding|how\s+would\s+you\s+like\s+(?:to\s+proceed|me\s+to)|do\s+you\s+mean\b|should\s+i\s+(?:proceed|use|run|go\s+with)|confirm\s+(?:which|whether|if|that)|let\s+me\s+know\s+which\b|reply\s+with\b)/i;

// Headings that introduce a multi-item checklist of decisions / permissions needed from the user
const CHECKLIST_HEADING_REGEX =
  /^(?:what\s+(?:i|we)\s+need\s+from\s+you|need(?:ed)?\s+from\s+you|(?:i|we)\s+need\s+your\s+(?:approval|confirmation|input|decision|permissions?)|needs?\s+your\s+(?:approval|confirmation|input|decision|permissions?)|approvals?\s+(?:needed|required)|decisions?\s+(?:needed|required)|permissions?\s+(?:needed|required|requested)|questions?\s+(?:for\s+you|before\s+(?:i|we)\s+(?:start|begin|proceed))|before\s+(?:i|we)\s+(?:start|begin|proceed|continue|run|make\s+changes)|sizden\s+(?:istediklerim|beklediklerim|gerekenler|onay)|onayınız\s+gereken\w*|onay\s+gereken\w*|devam\s+etmek\s+için\s+(?:gereken\w*|onay|izin\w*)|başlamadan\s+önce)$/iu;

const RECOMMEND_OPTION_REGEX =
  /\b(?:i\s+recommend|recommended(?:\s+option|\s+mode|\s+level)?\s*[:\-]?|recommend\s+(?:starting\s+with|using|going\s+with))\s+[`"']?\*{0,2}([A-Za-z0-9][A-Za-z0-9._-]{0,36})\*{0,2}[`"']?/i;

// Generic polite closings at the end of a completed response that should NOT pause the flow
const POLITE_CLOSING_REGEX =
  /^(?:let\s+me\s+know\s+if\s+you\s+(?:have\s+any|need|want|would\s+like)|if\s+you(?:'d|\s+would)\s+like,\s+i\s+can|feel\s+free\s+to\s+ask|happy\s+to\s+help)/i;

// Bullet / numbered option line:
//   •  basic  — feasibility test and concise technical report
//   - **standard**: article-level analysis
//   1. `advanced` - deeper analysis
//   2) q1_targeted — submission-grade
const OPTION_LINE_REGEX =
  /^\s*(?:(?:[•●▪▸◦*-])|(?:\d{1,2}[.)])|(?:[A-Da-d][.)]))\s+[`"']?\*{0,2}([^—–:\n`*"']{1,48}?)\*{0,2}[`"']?\s*(?:[—–]|(?:\s+-\s+)|(?::\s+))\s*(.+?)\s*$/;

const PERMISSION_CATEGORY_REGEX =
  /(?:permission|izin|onay|access|command|komut|action|işlem|tool|araç)/iu;

const COMMON_CLI_COMMANDS = new Set([
  "git",
  "pytest",
  "python",
  "python3",
  "uv",
  "pip",
  "pip3",
  "soffice",
  "unzip",
  "zip",
  "npm",
  "npx",
  "node",
  "pnpm",
  "yarn",
  "cargo",
  "make",
  "cmake",
  "pdflatex",
  "xelatex",
  "lualatex",
  "bash",
  "sh",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "curl",
  "rsync",
  "docker",
]);

function cleanLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^[*`"'(\[]+|[*`"')\].,:;]+$/g, "")
    .replace(/\s+/g, " ");
}

function cleanDescription(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function normalizeHeadingLine(line: string): string {
  return line
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/^[*_`]+|[*_`]+$/g, "")
    .replace(/[:.\s]+$/, "")
    .trim();
}

function extractChecklistBlock(lines: string[]): { heading: string; items: DetectedChecklistItem[] } | undefined {
  let headingIdx = -1;
  let headingText = "";

  for (let i = 0; i < lines.length; i++) {
    const norm = normalizeHeadingLine(lines[i]);
    if (!norm || norm.length > 90) continue;
    if (CHECKLIST_HEADING_REGEX.test(norm)) {
      headingIdx = i;
      headingText = norm;
    }
  }
  if (headingIdx === -1) return undefined;

  const items: DetectedChecklistItem[] = [];
  let activeGroupCategory = "";
  let activeGroupIndent = -1;
  let currentItem: DetectedChecklistItem | null = null;
  let blankStreak = 0;

  const numberedRe = /^(\s*)(\d{1,2}[.)])\s+(.*)$/;
  const bulletRe = /^(\s*)([•●▪▸◦*-])\s+(.*)$/;
  const groupOnlyRe = /^[`"']?\*{0,2}([^:\n`*"']{1,40}?)\*{0,2}[`"']?\s*:\s*$/;
  const inlineCatRe = /^[`"']?\*{0,2}([^:\n`*"']{1,36}?)\*{0,2}[`"']?\s*:\s+(.+)$/;

  for (let i = headingIdx + 1; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      blankStreak++;
      if (items.length > 0 && blankStreak >= 2) break;
      continue;
    }
    blankStreak = 0;

    // Stop if we hit a new Markdown heading or horizontal rule after collecting items
    if (/^(?:#{1,6}\s+|---+|===+|\*\*\*+)/.test(trimmed)) {
      if (items.length > 0) break;
      continue;
    }

    const numMatch = rawLine.match(numberedRe);
    const bulMatch = rawLine.match(bulletRe);

    if (numMatch) {
      const indent = numMatch[1].length;
      const body = numMatch[3].trim();
      activeGroupCategory = "";
      activeGroupIndent = -1;
      currentItem = null;

      const grp = body.match(groupOnlyRe);
      if (grp) {
        activeGroupCategory = cleanLabel(grp[1]);
        activeGroupIndent = indent;
        continue;
      }

      const inline = body.match(inlineCatRe);
      if (inline && cleanLabel(inline[1]).split(/\s+/).length <= 4) {
        const category = cleanLabel(inline[1]);
        const text = cleanDescription(inline[2]);
        const item: DetectedChecklistItem = {
          index: items.length + 1,
          category,
          text,
          isPermission: PERMISSION_CATEGORY_REGEX.test(category) || undefined,
          defaultApproved: true,
        };
        items.push(item);
        currentItem = item;
      } else {
        const item: DetectedChecklistItem = {
          index: items.length + 1,
          category: "",
          text: cleanDescription(body),
          isPermission: undefined,
          defaultApproved: true,
        };
        items.push(item);
        currentItem = item;
      }
      continue;
    }

    if (bulMatch) {
      const indent = bulMatch[1].length;
      const body = bulMatch[3].trim();
      currentItem = null;

      const grp = body.match(groupOnlyRe);
      if (grp && indent <= (activeGroupIndent === -1 ? indent : activeGroupIndent)) {
        activeGroupCategory = cleanLabel(grp[1]);
        activeGroupIndent = indent;
        continue;
      }

      const category = activeGroupCategory && indent >= activeGroupIndent ? activeGroupCategory : "";
      const inline = !category ? body.match(inlineCatRe) : null;
      if (inline && cleanLabel(inline[1]).split(/\s+/).length <= 4) {
        const cat = cleanLabel(inline[1]);
        const item: DetectedChecklistItem = {
          index: items.length + 1,
          category: cat,
          text: cleanDescription(inline[2]),
          isPermission: PERMISSION_CATEGORY_REGEX.test(cat) || undefined,
          defaultApproved: true,
        };
        items.push(item);
        currentItem = item;
      } else {
        const item: DetectedChecklistItem = {
          index: items.length + 1,
          category,
          text: cleanDescription(body),
          isPermission:
            (category ? PERMISSION_CATEGORY_REGEX.test(category) : false) || undefined,
          defaultApproved: true,
        };
        items.push(item);
        currentItem = item;
      }
      continue;
    }

    // Wrapped continuation line for the current list item
    if (currentItem && !POLITE_CLOSING_REGEX.test(trimmed)) {
      currentItem.text = cleanDescription(`${currentItem.text} ${trimmed}`);
      continue;
    }

    if (items.length > 0) {
      break;
    }
  }

  if (items.length < 1 || items.length > 12) return undefined;
  const hasPermissionItem = items.some((it) => it.isPermission);
  if (items.length < 2 && !hasPermissionItem) return undefined;

  return { heading: headingText, items };
}

function extractOptionGroups(lines: string[]): DetectedOption[][] {
  const groups: DetectedOption[][] = [];
  let current: DetectedOption[] = [];

  const flush = (): void => {
    if (current.length >= 2 && current.length <= 9) {
      groups.push(
        current.map((opt, idx) => ({
          ...opt,
          index: idx + 1,
        })),
      );
    }
    current = [];
  };

  for (const line of lines) {
    const m = line.match(OPTION_LINE_REGEX);
    if (m) {
      const label = cleanLabel(m[1]);
      const description = cleanDescription(m[2]);
      // Skip labels that look like full sentences (> 5 words) or Markdown headings/citations
      const wordCount = label.split(/\s+/).filter(Boolean).length;
      if (label && description && wordCount <= 5 && !label.startsWith("#")) {
        const inlineRec = /\(recommended\)|\brecommended\b/i.test(line);
        current.push({
          index: current.length + 1,
          label,
          description,
          recommended: inlineRec || undefined,
        });
        continue;
      }
    }
    if (line.trim() === "") {
      // Allow a single blank line inside a spaced bullet list only if we haven't ended the list
      continue;
    }
    flush();
  }
  flush();

  return groups;
}

function extractQuestionLines(text: string): string[] {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const questions: string[] = [];

  for (const line of lines) {
    if (POLITE_CLOSING_REGEX.test(line)) continue;
    const isExplicitPrompt = STRONG_CHOICE_PROMPT_REGEX.test(line);
    const endsWithQuestionMark = line.endsWith("?") && line.length >= 12 && line.length <= 280;
    if (isExplicitPrompt || (endsWithQuestionMark && /\b(?:confirm|mean|prefer|proceed|choose|select|option|mode|which|should\s+i|do\s+you|would\s+you)\b/i.test(line))) {
      // Avoid duplicating pure option lines
      if (!OPTION_LINE_REGEX.test(line)) {
        const cleaned = line.replace(/\s+/g, " ");
        if (!questions.includes(cleaned)) {
          questions.push(cleaned);
        }
      }
    }
  }
  return questions.slice(-3);
}

/**
 * Inspects an agent's response to detect when it paused to offer:
 *  - a multi-item approval/decision checklist ("What I need from you", "Permissions:", etc.), OR
 *  - selectable radio options and/or an explicit confirmation question before proceeding.
 *
 * Designed to have high precision so completed technical reports containing ordinary
 * bullet points or polite closings do not trigger false pauses.
 */
export function detectUserQuestion(text: string): DetectedUserQuestion | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  // Focus on the tail for long responses so an earlier bullet list in a completed report doesn't misfire
  const inspectText = trimmed.length > 2600 ? trimmed.slice(-2200) : trimmed;
  const tailText = trimmed.length > 1500 ? trimmed.slice(-1500) : trimmed;

  // 1. Multi-item approval / decision checklist (e.g. "What I need from you" with Subject/Framing/Permissions)
  const checklist = extractChecklistBlock(inspectText.split("\n"));
  if (checklist) {
    const summary = `${checklist.heading} (${checklist.items.length} item${checklist.items.length === 1 ? "" : "s"})`;
    return {
      mode: "checklist",
      options: [],
      checklistItems: checklist.items,
      questions: [checklist.heading],
      summary: summary.length > 140 ? summary.slice(0, 139) + "…" : summary,
    };
  }

  const hasStrongPrompt = STRONG_CHOICE_PROMPT_REGEX.test(tailText);
  const recMatch = tailText.match(RECOMMEND_OPTION_REGEX);
  const recommendedName = recMatch?.[1]?.trim().toLowerCase();

  const optionGroups = extractOptionGroups(inspectText.split("\n"));
  // Prefer the last option group in the response (closest to the closing prompt)
  const bestOptions = optionGroups.length > 0 ? optionGroups[optionGroups.length - 1] : [];

  // Mark recommended option if matched by name or inline tag
  let recommendedIndex: number | undefined;
  if (bestOptions.length > 0) {
    for (let i = 0; i < bestOptions.length; i++) {
      const opt = bestOptions[i];
      if (
        opt.recommended ||
        (recommendedName && opt.label.toLowerCase() === recommendedName)
      ) {
        opt.recommended = true;
        recommendedIndex = i;
        break;
      }
    }
  }

  const questions = extractQuestionLines(tailText);

  // Trigger conditions (high precision):
  // 1. Extracted 2..9 options AND (a recommendation matched one of them OR an explicit choice/confirm prompt is present)
  // 2. OR no options, but an explicit confirmation/clarification prompt appears in a concise/tail question
  const hasMatchedOptions =
    bestOptions.length >= 2 && (recommendedIndex !== undefined || hasStrongPrompt);

  const hasStandaloneConfirmation =
    bestOptions.length === 0 &&
    hasStrongPrompt &&
    questions.length > 0 &&
    // Standalone confirmation questions usually happen when the agent paused rather than wrote a massive final report
    (trimmed.length <= 2200 || /before\s+(?:i|we)\s+proceed|before\s+proceeding|please\s+(?:also\s+)?confirm/i.test(tailText));

  if (!hasMatchedOptions && !hasStandaloneConfirmation) {
    return undefined;
  }

  const summary =
    questions[0] ??
    (recommendedIndex !== undefined
      ? `Choose an option (recommended: ${bestOptions[recommendedIndex].label})`
      : `Choose one of ${bestOptions.length} options to continue`);

  return {
    mode: "choice",
    options: hasMatchedOptions ? bestOptions : [],
    questions,
    recommendedIndex: hasMatchedOptions ? recommendedIndex : undefined,
    summary: summary.length > 140 ? summary.slice(0, 139) + "…" : summary,
  };
}

/**
 * Extracts external directories and CLI tool rules from APPROVED checklist items
 * so mcli can automatically grant `--add-dir` / `--allowedTools` (or escalate perm)
 * for approved actions while never granting permissions for rejected items.
 */
export function extractApprovedChecklistPermissions(
  response: UserInputResponse,
  cwd: string,
  agent?: AgentId,
): ApprovedChecklistPermissions {
  const allowedDirs: string[] = [];
  const allowedTools: string[] = [];
  const seenDirs = new Set<string>();
  const seenTools = new Set<string>();
  let sawShellCommand = false;

  const decisions = response.checklistDecisions ?? [];
  const cwdAbs = path.resolve(cwd);

  const resolveNearestGrantableDir = (rawPath: string): string | undefined => {
    const cleaned = rawPath.replace(/[.,;:!?"'`)>\]]+$/, "").replace(/\/+$/, "");
    if (!cleaned || cleaned.startsWith("/dev/") || cleaned.startsWith("/proc/")) return undefined;

    let candidate = path.resolve(cleaned);
    // If it looks like a file, start from its parent
    if (/\.[a-zA-Z][a-zA-Z0-9]{0,7}$/.test(path.basename(candidate))) {
      candidate = path.dirname(candidate);
    }
    // Walk up if target directory is about to be created and does not exist yet
    let current = candidate;
    for (let depth = 0; depth < 3; depth++) {
      try {
        if (fs.statSync(current).isDirectory()) {
          return isPathInsideDir(current, cwdAbs) ? undefined : current;
        }
      } catch {
        // does not exist yet; try parent if not a top-level root like / or /Volumes
      }
      const parent = path.dirname(current);
      if (!parent || parent === current || parent === "/" || parent === "/Volumes" || parent === "/Users") {
        break;
      }
      current = parent;
    }
    return isPathInsideDir(candidate, cwdAbs) ? undefined : candidate;
  };

  for (const { item, approved } of decisions) {
    if (!approved) continue;

    // 1. External directory paths (e.g. "Creating /Volumes/TA_4TB/Hadrons/scientific_research_spin/")
    const pathRegex = /(?:^|[\s"'`(])((?:\/[A-Za-z0-9._@+-]+){2,}\/?)/g;
    for (const m of item.text.matchAll(pathRegex)) {
      const grantDir = resolveNearestGrantableDir(m[1]);
      if (grantDir && !seenDirs.has(grantDir)) {
        seenDirs.add(grantDir);
        allowedDirs.push(grantDir);
      }
    }

    // 2. Explicit Claude tool allow rules like Bash(pytest:*)
    const explicitRuleRe =
      /\b((?:Bash|Read|Edit|Write|MultiEdit|Glob|Grep|WebFetch|NotebookEdit|mcp__[A-Za-z0-9_.-]+)\([^()\r\n]{1,120}\))/g;
    for (const m of item.text.matchAll(explicitRuleRe)) {
      const rule = normalizeToolRule(m[1]);
      if (isToolAllowRule(rule) && !seenTools.has(rule)) {
        seenTools.add(rule);
        allowedTools.push(rule);
        if (rule.startsWith("Bash")) sawShellCommand = true;
      }
    }

    // 3. Common CLI commands inside permission items (e.g. "git init", "Running pytest")
    if (item.isPermission) {
      const tokenMatches = item.text.matchAll(/\b([a-z][a-z0-9._-]{1,24})\b/gi);
      for (const m of tokenMatches) {
        const lower = m[1].toLowerCase();
        if (COMMON_CLI_COMMANDS.has(lower)) {
          const rule = `Bash(${lower}:*)`;
          sawShellCommand = true;
          if (!seenTools.has(rule)) {
            seenTools.add(rule);
            allowedTools.push(rule);
          }
        }
      }
    }
  }

  const supportsGranularTools = !agent || agent === "claude";
  return {
    allowedDirs,
    allowedTools: supportsGranularTools ? allowedTools : [],
    needsFullPerm: !supportsGranularTools && sawShellCommand,
  };
}

export function formatChecklistItemLabel(item: DetectedChecklistItem): string {
  return item.category ? `${item.category}: ${item.text}` : item.text;
}

export function formatUserClarificationBlock(
  response: UserInputResponse,
  question?: DetectedUserQuestion,
): string {
  const lines: string[] = ["<user_decision>"];

  if (response.checklistDecisions && response.checklistDecisions.length > 0) {
    const approved = response.checklistDecisions.filter((d) => d.approved);
    const rejected = response.checklistDecisions.filter((d) => !d.approved);

    if (approved.length > 0) {
      lines.push("Approved items:");
      for (const d of approved) {
        lines.push(`- [APPROVED] ${formatChecklistItemLabel(d.item)}`);
      }
    }
    if (rejected.length > 0) {
      lines.push("Rejected / declined items (DO NOT perform these):");
      for (const d of rejected) {
        lines.push(`- [REJECTED] ${formatChecklistItemLabel(d.item)}`);
      }
    }
    const cleanNote = response.note?.trim();
    if (cleanNote) {
      lines.push(`Additional user instructions: ${cleanNote}`);
    }
    if (approved.length === 0) {
      lines.push(
        "The user rejected all proposed items above. Do not execute any rejected actions; acknowledge and wait for new instructions or propose alternatives.",
      );
    } else {
      lines.push(
        "Proceed directly with the approved items and strictly respect every rejected item. Do not stop to ask for confirmation again.",
      );
    }
    lines.push("</user_decision>");
    return lines.join("\n");
  }

  if (response.selectedOption) {
    lines.push(
      `Selected option: ${response.selectedOption.label} — ${response.selectedOption.description}`,
    );
  }
  const cleanNote = response.note?.trim();
  if (cleanNote) {
    lines.push(`User confirmation / instructions: ${cleanNote}`);
  } else if (question && question.questions.length > 0) {
    lines.push("User confirmed the proposed defaults/assumptions. Proceed directly.");
  }
  lines.push(
    "Proceed directly with the full analysis/execution using this decision. Do not stop to ask for confirmation again.",
  );
  lines.push("</user_decision>");
  return lines.join("\n");
}

export function summarizeUserDecision(response: UserInputResponse): string {
  const parts: string[] = [];
  if (response.checklistDecisions && response.checklistDecisions.length > 0) {
    const total = response.checklistDecisions.length;
    const approved = response.checklistDecisions.filter((d) => d.approved);
    const rejected = response.checklistDecisions.filter((d) => !d.approved);
    if (rejected.length === 0) {
      parts.push(`approved all ${total}`);
    } else if (approved.length === 0) {
      parts.push(`rejected all ${total}`);
    } else {
      const rejNums = rejected.map((d) => `#${d.item.index}`).join(",");
      parts.push(`approved ${approved.length}/${total} (rejected ${rejNums})`);
    }
  }
  if (response.selectedOption) {
    parts.push(`option: ${response.selectedOption.label}`);
  }
  if (response.note?.trim()) {
    parts.push(response.note.trim());
  }
  if (parts.length === 0) {
    return "confirmed — proceed";
  }
  return parts.join(" · ");
}
