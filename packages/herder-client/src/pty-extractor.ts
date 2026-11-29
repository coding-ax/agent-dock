/**
 * PTY output sanitizer & incremental diff extractor for Herdr `recent_unwrapped` reads.
 * Guarantees clean final assistant text (preserving XML output plugin blocks like
 * `<agentdock-ask-user-question>` / `<agentdock-confirm-action>` intact) for any CLI
 * without a local structured JSONL transcript sidecar.
 */

// Comprehensive ANSI CSI / OSC / control sequence matcher
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /(?:\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r)/g;

// Decorative TUI chrome lines (box-drawing borders, pure spinner bars, empty prompt lines)
const CHROME_LINE_PATTERN = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼╭╮╰╯│┃\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]+$/;

// Known interactive CLI footer / status-bar chrome lines that should not leak into assistant replies or PTY previews
const TUI_FOOTER_PATTERNS: readonly RegExp[] = [
  /^\*\s+(?:Crunched|Worked|Cooked|Churned|Baked|Brewed|Cogitated|Sautéed)\s+for\s+\d+[smh]\b/i,
  /^Worked for \d+[smh]\b/i,
  /^✔\s*Update installed\b/i,
  /^[▸►⏵⏸]+\s*(?:bypass permissions|accept edits|plan mode|auto mode)\b/i,
  /\bbypass permissions on\b/i,
  /\bshift\+tab to cycle\b/i,
  /^\?\s*for shortcuts\b/i,
  /^←\s*for agents\b/i,
  /\?\s*for shortcuts\b.*\bf2 to view\b/i,
  /^(?:esc to (?:cancel|interrupt)|ctrl\+o to expand|ctrl\+t to expand)\b/i,
  /\besc to (?:cancel|interrupt)\b.*\b(?:Gemini|auto|for agents)\b/i,
  /^→\s*Add a follow-up$/i,
  /^›\s*Ask (?:Codex|TRAE)\b/i,
  /^Auto\s*·\s*\d+(?:\.\d+)?%$/i,
  /^auto\s*·\s*Gemini\b/i,
  /^~\/[^\n]*·\s*[^\s]+$/
];

const BARE_PROMPT_LINE_RE = /^(?:[❯›>$%]\s*|claude>\s*|codex>\s*|agy>\s*|trae(?:cli)?>\s*|omp>\s*|grok>\s*)$/i;

function isTuiFooterChrome(trimmed: string): boolean {
  return TUI_FOOTER_PATTERNS.some(pattern => pattern.test(trimmed));
}

export function isTuiChromeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (CHROME_LINE_PATTERN.test(trimmed)) return true;
  if (BARE_PROMPT_LINE_RE.test(trimmed)) return true;
  return isTuiFooterChrome(trimmed);
}

/**
 * Strips ANSI codes, decorative borders/spinners, and interactive CLI status-bar chrome
 * (e.g. `bypass permissions on`, `? for shortcuts`, `← for agents`, `esc to cancel`,
 * workspace branch footers) from an incremental PTY diff so pure status-bar redraws
 * never pollute the Web timeline in PTY fallback mode.
 */
export function sanitizePtyPreviewDelta(rawDelta: string): string {
  if (!rawDelta) return '';
  const cleaned: string[] = [];
  for (const line of normalizeLines(rawDelta)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleaned.length && cleaned[cleaned.length - 1] !== '') cleaned.push('');
      continue;
    }
    if (isTuiChromeLine(trimmed)) continue;
    cleaned.push(line);
  }
  while (cleaned.length && cleaned[0] === '') cleaned.shift();
  while (cleaned.length && cleaned[cleaned.length - 1] === '') cleaned.pop();
  return cleaned.join('\n').trim();
}

function stripLeadingPromptEcho(lines: string[], submittedPrompt?: string): string[] {
  if (!submittedPrompt?.trim()) return lines;
  const promptLines = submittedPrompt
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!promptLines.length) return lines;

  const promptSet = new Set(promptLines);
  const firstPromptLine = promptLines[0]!;
  let idx = 0;

  // Skip leading blanks / chrome / pasted-text placeholders
  while (idx < lines.length) {
    const t = lines[idx]!.trim();
    if (!t || CHROME_LINE_PATTERN.test(t) || /^\[Pasted text #\d+/i.test(t)) {
      idx++;
      continue;
    }
    break;
  }

  if (idx >= lines.length) return lines;
  const firstTrimmed = lines[idx]!.trim();
  const strippedMarker = firstTrimmed.replace(/^(?:[❯>$%]\s+)/, '');
  const startsWithPrompt = strippedMarker === firstPromptLine
    || firstTrimmed === firstPromptLine
    || (promptLines.length > 1 && promptSet.has(strippedMarker));

  if (!startsWithPrompt) return lines;

  // Advance past all contiguous echoed lines belonging to the submitted prompt
  let cursor = idx;
  let matchedCount = 0;
  while (cursor < lines.length) {
    const t = lines[cursor]!.trim();
    if (!t) {
      cursor++;
      continue;
    }
    const candidate = t.replace(/^(?:[❯>$%]\s+)/, '');
    if (promptSet.has(candidate) || /^\[Pasted text #\d+/i.test(t)) {
      matchedCount++;
      cursor++;
      continue;
    }
    break;
  }

  return matchedCount > 0 ? lines.slice(cursor) : lines;
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '');
}

function normalizeLines(text: string): string[] {
  return stripAnsi(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''));
}

/**
 * Computes newly appended lines between `previousText` and `currentText` using suffix-prefix
 * line overlap (robust against scrolling ring buffers like Herdr `recent_unwrapped`).
 */
export function diffTerminalSnapshot(previousText: string, currentText: string): string {
  const prevLines = normalizeLines(previousText);
  const currLines = normalizeLines(currentText);
  if (!currLines.length) return '';
  if (!prevLines.length) return currLines.join('\n').trim();

  // Exact prefix match first (most common when scrollback simply grew)
  if (currLines.length >= prevLines.length) {
    let prefixMatches = true;
    for (let i = 0; i < prevLines.length; i++) {
      if (currLines[i] !== prevLines[i]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches) {
      return currLines.slice(prevLines.length).join('\n').trim();
    }
  }

  // Sliding overlap: find longest suffix of prevLines that matches a prefix of currLines
  const maxOverlap = Math.min(prevLines.length, currLines.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    let matched = true;
    for (let i = 0; i < overlap; i++) {
      if (prevLines[prevLines.length - overlap + i] !== currLines[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return currLines.slice(overlap).join('\n').trim();
    }
  }

  return currLines.join('\n').trim();
}

/**
 * Cleans extracted PTY output from a completed turn into a final assistant message:
 * - Removes ANSI codes and pure box-drawing/spinner chrome
 * - Strips echoed user prompt prefix if present
 * - Preserves XML interactive plugin tags (`<agentdock-...>`) untouched
 */
export function extractFinalPtyAnswer(
  baselineSnapshot: string,
  finalSnapshot: string,
  submittedPrompt?: string
): string {
  let diff = diffTerminalSnapshot(baselineSnapshot, finalSnapshot);
  if (!diff) {
    diff = stripAnsi(finalSnapshot).trim();
  }
  const rawLines = stripLeadingPromptEcho(diff.split('\n'), submittedPrompt);
  const cleaned: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleaned.length && cleaned[cleaned.length - 1] !== '') cleaned.push('');
      continue;
    }
    if (CHROME_LINE_PATTERN.test(trimmed)) continue;
    // Strip bare idle prompt markers
    if (BARE_PROMPT_LINE_RE.test(trimmed)) continue;
    cleaned.push(line);
  }

  // Strip trailing TUI footer chrome lines (status bars, update notices, shortcuts hints)
  while (cleaned.length) {
    const tail = cleaned[cleaned.length - 1]!.trim();
    if (!tail || isTuiFooterChrome(tail)) {
      cleaned.pop();
      continue;
    }
    break;
  }
  while (cleaned.length && cleaned[0] === '') cleaned.shift();
  return cleaned.join('\n').trim();
}
