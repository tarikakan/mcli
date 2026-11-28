export interface DetectedOption {
  index: number; // 1-based display index
  label: string;
  description: string;
  recommended?: boolean;
}

export interface DetectedUserQuestion {
  options: DetectedOption[];
  questions: string[];
  recommendedIndex?: number; // 0-based index into options
  summary: string;
}

export interface UserInputResponse {
  skipped?: boolean;
  selectedOption?: DetectedOption;
  note?: string;
}

// Explicit signals that the agent is pausing for user selection or confirmation
const STRONG_CHOICE_PROMPT_REGEX =
  /(?:please\s+(?:also\s+)?confirm|could\s+you\s+(?:please\s+)?confirm|can\s+you\s+(?:please\s+)?confirm|please\s+(?:choose|select|pick|specify|indicate|reply)|which\s+(?:option|mode|level|tier|approach|variant|one|path|scope)\b|choose\s+(?:one|an\s+option|between)|select\s+(?:one|an\s+option)|pick\s+(?:one|an\s+option)|before\s+(?:i|we)\s+proceed|before\s+proceeding|how\s+would\s+you\s+like\s+(?:to\s+proceed|me\s+to)|do\s+you\s+mean\b|should\s+i\s+(?:proceed|use|run|go\s+with)|confirm\s+(?:which|whether|if|that)|let\s+me\s+know\s+which\b|reply\s+with\b)/i;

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

function cleanLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^[*`"'(\[]+|[*`"')\].,:;]+$/g, "")
    .replace(/\s+/g, " ");
}

function cleanDescription(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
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
 * Inspects an agent's response to detect when it paused to offer selectable options
 * and/or ask an explicit confirmation question before proceeding.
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
    options: hasMatchedOptions ? bestOptions : [],
    questions,
    recommendedIndex: hasMatchedOptions ? recommendedIndex : undefined,
    summary: summary.length > 140 ? summary.slice(0, 139) + "…" : summary,
  };
}

export function formatUserClarificationBlock(
  response: UserInputResponse,
  question?: DetectedUserQuestion,
): string {
  const lines: string[] = ["<user_decision>"];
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
