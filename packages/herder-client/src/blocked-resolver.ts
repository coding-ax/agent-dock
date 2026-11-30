import type { HerdrBlockedKind } from '@agent-dock/agent-dock-shared';

export interface SemanticBlockedKeyPlan {
  /** Navigation steps sent first (e.g. `['up']` or `['down']`), separated by a short TUI settle delay. */
  navigationKeys: string[];
  /** Final confirmation / decision key(s) sent via `sendKeys` (e.g. `['enter']`, `['y', 'enter']`, `['esc']`). */
  commitKeys: string[];
  strategy: 'menu_navigate' | 'menu_already_selected' | 'yn_prompt' | 'fallback';
}

interface ParsedMenuItem {
  index: number;
  selected: boolean;
  label: string;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /(?:\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_])/g;
const BOX_RULE_RE = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼│┃\-_=•·*]+$/;
const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸▶●→*])\s*)?(?:\[(x|X|\s)\]\s*)?(\d+)[.)]\s+(.+?)\s*$/;
const CURSOR_OPTION_RE = /^\s*([❯›▸▶●→])\s+(.+?)\s*$/;
const FOOTER_HINT_RE = /^(?:enter\s+to\s+(?:confirm|select|continue)|press\s+enter|esc\s+to\s+(?:cancel|exit|skip)|use\s+(?:arrow|↑|↓)|ctrl\+|tab\s+to)/i;
const YN_PROMPT_RE = /\[(?:y\/n|Y\/n|y\/N|yes\/no)\]|\((?:y\/n|Y\/n|y\/N|yes\/no)\)/i;

function normalizeScreenLines(screen?: string | null): string[] {
  if (!screen) return [];
  return screen
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => {
      const expanded = line.replace(/\t/g, '  ').trimEnd();
      const boxed = expanded.match(/^\s*[│┃](.*)[│┃]\s*$/);
      return (boxed ? boxed[1]! : expanded).trimEnd();
    })
    .filter(line => {
      const trimmed = line.trim();
      // 保留空行作为「菜单块与非菜单说明文字」的分隔。若在这里压掉空行，
      // Claude 这类「先一大段说明、再两行选项」的 TUI 会把整段 prose 误认成菜单项，
      // 进而算出 up×5 这种反向导航（BUG：点「信任并继续」后原地弹回）。
      return trimmed.length === 0 || !BOX_RULE_RE.test(trimmed);
    })
    .slice(-28);
}

/**
 * Parses a vertical interactive TUI menu (numbered menus like Claude Code / Codex / Gemini / Agy
 * or unnumbered arrow-cursor menus like Ink SelectInput) from the visible tail of a pane screen.
 */
function parseInteractiveMenu(lines: string[]): ParsedMenuItem[] {
  // Strategy 1: Numbered menu (`  1. Yes, proceed` / `❯ 2. No, exit`) — take the latest contiguous group >= 2 items
  const groups: Array<Array<{ num: number; selected: boolean; label: string; lineIdx: number }>> = [];
  let current: Array<{ num: number; selected: boolean; label: string; lineIdx: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(NUMBERED_OPTION_RE);
    if (match) {
      const cursor = match[1];
      const check = match[2];
      const num = Number(match[3]);
      const label = match[4]!.trim();
      const prev = current.at(-1);
      // Allow up to 1 intervening description/subtext line between options in the same menu
      const contiguous = !prev || (num > prev.num && num <= prev.num + 2 && i - prev.lineIdx <= 2);
      if (!contiguous && current.length) {
        groups.push(current);
        current = [];
      }
      current.push({
        num,
        selected: Boolean(cursor) || check === 'x' || check === 'X',
        label,
        lineIdx: i
      });
    } else if (current.length && i - current.at(-1)!.lineIdx > 2) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) groups.push(current);

  const numbered = [...groups].reverse().find(group => group.length >= 2);
  if (numbered) {
    return numbered.map((item, idx) => ({
      index: idx,
      selected: item.selected,
      label: item.label
    }));
  }

  // Strategy 2: Unnumbered cursor menu (`❯ No, exit` / `  Yes, I trust this folder`)
  let cursorLineIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (CURSOR_OPTION_RE.test(lines[i]!)) {
      cursorLineIdx = i;
      break;
    }
  }
  if (cursorLineIdx < 0) return [];

  const cursorMatch = lines[cursorLineIdx]!.match(CURSOR_OPTION_RE)!;
  const cursorIndent = lines[cursorLineIdx]!.match(/^\s*/)?.[0].length ?? 0;

  const isSiblingOption = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed || FOOTER_HINT_RE.test(trimmed)) return false;
    if (/\?$/.test(trimmed)) return false;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    return indent >= cursorIndent;
  };

  let start = cursorLineIdx;
  while (start > 0 && isSiblingOption(lines[start - 1]!)) {
    start -= 1;
  }
  let end = cursorLineIdx;
  while (end + 1 < lines.length && isSiblingOption(lines[end + 1]!)) {
    end += 1;
  }
  if (end - start + 1 < 2) return [];

  const items: ParsedMenuItem[] = [];
  for (let i = start; i <= end; i += 1) {
    const raw = lines[i]!;
    const isSelected = i === cursorLineIdx;
    const label = isSelected ? cursorMatch[2]!.trim() : raw.trim();
    items.push({ index: i - start, selected: isSelected, label });
  }
  return items;
}

const POSITIVE_TRUST_RE = /\b(?:yes|trust|proceed|continue|allow|accept)\b|信任|允许|继续|同意/i;
const NEGATIVE_OPTION_RE = /\b(?:no|exit|quit|decline|deny|reject|cancel|abort|don'?t|refuse)\b|拒绝|取消|退出|不信任|不允许/i;
const SKIP_UPDATE_RE = /\b(?:skip|later|not now|continue without|ignore|no)\b|跳过|稍后|暂不|继续/i;
const INSTALL_UPDATE_RE = /\b(?:update now|install|upgrade now)\b|立即更新|马上升级/i;
const POSITIVE_CONFIRM_RE = /\b(?:yes|allow|approve|proceed|continue|confirm|accept|ok|run)\b|允许|同意|确认|继续|执行/i;
const ALLOW_ONCE_RE = /\b(?:allow once|yes,\s*allow|yes,\s*proceed|yes$)\b|仅本次允许|允许本次/i;

function pickTargetMenuIndex(items: ParsedMenuItem[], kind: HerdrBlockedKind, approved: boolean): number {
  if (kind === 'trust_folder') {
    if (approved) {
      return items.findIndex(item => POSITIVE_TRUST_RE.test(item.label) && !NEGATIVE_OPTION_RE.test(item.label));
    }
    return items.findIndex(item => NEGATIVE_OPTION_RE.test(item.label));
  }

  if (kind === 'cli_update') {
    if (approved) {
      // Semantic primary action for `cli_update` is "Skip & Continue"
      // Prefer plain "Skip" before "Skip until next version" when multiple skip options exist.
      const exactSkip = items.findIndex(item =>
        /^\s*(?:skip|skip update(?:\s+and\s+continue)?|not now|later|跳过)\s*$/i.test(item.label)
      );
      if (exactSkip >= 0) return exactSkip;
      return items.findIndex(item => SKIP_UPDATE_RE.test(item.label) && !INSTALL_UPDATE_RE.test(item.label));
    }
    return items.findIndex(item => NEGATIVE_OPTION_RE.test(item.label) || SKIP_UPDATE_RE.test(item.label));
  }

  if (approved) {
    const onceIdx = items.findIndex(item => ALLOW_ONCE_RE.test(item.label) && !NEGATIVE_OPTION_RE.test(item.label));
    if (onceIdx >= 0) return onceIdx;
    return items.findIndex(item => POSITIVE_CONFIRM_RE.test(item.label) && !NEGATIVE_OPTION_RE.test(item.label));
  }
  return items.findIndex(item => NEGATIVE_OPTION_RE.test(item.label));
}

/**
 * Computes the exact sequence of terminal keystrokes needed to semantically resolve a Tier A
 * Herdr blocked prompt based on the live pane screen contents.
 *
 * Crucially handles CLIs whose default cursor lands on a negative option (such as Claude Code's
 * folder trust dialog defaulting to `❯ 2. No, exit` — BUG-22) or Codex's update menu defaulting
 * to `› 1. Update now` when the user asks to "Skip & Continue".
 */
export function planSemanticBlockedKeys(input: {
  kind: HerdrBlockedKind;
  screen?: string | null;
  approved: boolean;
}): SemanticBlockedKeyPlan {
  const lines = normalizeScreenLines(input.screen);
  const menu = parseInteractiveMenu(lines);

  if (menu.length >= 2) {
    const currentIndex = Math.max(0, menu.findIndex(item => item.selected));
    const targetIndex = pickTargetMenuIndex(menu, input.kind, input.approved);
    if (targetIndex >= 0) {
      const delta = targetIndex - currentIndex;
      if (delta === 0) {
        return { navigationKeys: [], commitKeys: ['enter'], strategy: 'menu_already_selected' };
      }
      const key = delta < 0 ? 'up' : 'down';
      return {
        navigationKeys: Array.from({ length: Math.abs(delta) }, () => key),
        commitKeys: ['enter'],
        strategy: 'menu_navigate'
      };
    }
    if (!input.approved) {
      return { navigationKeys: [], commitKeys: ['esc'], strategy: 'fallback' };
    }
  }

  const tailText = lines.slice(-6).join('\n');
  if (YN_PROMPT_RE.test(tailText)) {
    if (input.kind === 'cli_update') {
      const asksSkipOrContinueWithout = /\b(?:continue without updating|skip\s+(?:this\s+)?update|skip\s+and\s+continue)\b|跳过更新/i.test(tailText);
      const sendYes = asksSkipOrContinueWithout ? input.approved : !input.approved;
      return {
        navigationKeys: [],
        commitKeys: [sendYes ? 'y' : 'n', 'enter'],
        strategy: 'yn_prompt'
      };
    }
    return {
      navigationKeys: [],
      commitKeys: [input.approved ? 'y' : 'n', 'enter'],
      strategy: 'yn_prompt'
    };
  }

  return {
    navigationKeys: [],
    commitKeys: input.approved ? ['enter'] : ['esc'],
    strategy: 'fallback'
  };
}
