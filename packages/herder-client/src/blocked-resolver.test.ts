import { describe, expect, it } from 'vitest';
import { planSemanticBlockedKeys } from './blocked-resolver.js';

describe('planSemanticBlockedKeys (screen-aware Tier A semantic resolution)', () => {
  it('navigates up before Enter when Claude folder trust defaults cursor to "2. No, exit" (BUG-22)', () => {
    const claudeScreen = [
      'Do you trust the files in this folder?',
      '/Users/codeax/workspace/agent-dock',
      '',
      '  1. Yes, proceed',
      '❯ 2. No, exit',
      '',
      'Enter to confirm · Esc to cancel'
    ].join('\n');

    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: claudeScreen, approved: true })).toEqual({
      navigationKeys: ['up'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });

    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: claudeScreen, approved: false })).toEqual({
      navigationKeys: [],
      commitKeys: ['enter'],
      strategy: 'menu_already_selected'
    });
  });

  it('navigates down on decline when Codex trust defaults cursor to "1. Yes, continue"', () => {
    const codexTrustScreen = [
      'Do you trust the contents of this directory?',
      '› 1. Yes, continue',
      '  2. No, quit'
    ].join('\n');

    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: codexTrustScreen, approved: true })).toEqual({
      navigationKeys: [],
      commitKeys: ['enter'],
      strategy: 'menu_already_selected'
    });

    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: codexTrustScreen, approved: false })).toEqual({
      navigationKeys: ['down'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });
  });

  it('selects "2. Skip" accurately on Codex CLI update menu when cursor starts on "1. Update now"', () => {
    const codexUpdateScreen = [
      '✨ Update available! 0.117.0 -> 0.118.0',
      'Release notes: https://github.com/openai/codex/releases',
      '› 1. Update now (runs `npm install -g @openai/codex`)',
      '  2. Skip',
      '  3. Skip until next version'
    ].join('\n');

    expect(planSemanticBlockedKeys({ kind: 'cli_update', screen: codexUpdateScreen, approved: true })).toEqual({
      navigationKeys: ['down'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });
  });

  it('handles inline [Y/n] and [y/N] prompts accurately for both cli_update and confirm', () => {
    expect(planSemanticBlockedKeys({
      kind: 'cli_update',
      screen: 'Update available (0.117.0 -> 0.118.0). Continue without updating? [Y/n]',
      approved: true
    })).toEqual({
      navigationKeys: [],
      commitKeys: ['y', 'enter'],
      strategy: 'yn_prompt'
    });

    expect(planSemanticBlockedKeys({
      kind: 'cli_update',
      screen: 'Update available (0.117.0 -> 0.118.0). Update now? [y/N]',
      approved: true
    })).toEqual({
      navigationKeys: [],
      commitKeys: ['n', 'enter'],
      strategy: 'yn_prompt'
    });

    expect(planSemanticBlockedKeys({
      kind: 'confirm',
      screen: 'Allow running `npm test`? [y/N]',
      approved: true
    })).toEqual({
      navigationKeys: [],
      commitKeys: ['y', 'enter'],
      strategy: 'yn_prompt'
    });

    expect(planSemanticBlockedKeys({
      kind: 'confirm',
      screen: 'Allow running `npm test`? [y/N]',
      approved: false
    })).toEqual({
      navigationKeys: [],
      commitKeys: ['n', 'enter'],
      strategy: 'yn_prompt'
    });
  });

  it('handles unnumbered arrow menus and 3-option confirm menus accurately', () => {
    const unnumberedScreen = [
      'Do you trust this folder?',
      '❯ No, exit',
      '  Yes, I trust this folder'
    ].join('\n');

    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: unnumberedScreen, approved: true })).toEqual({
      navigationKeys: ['down'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });

    // Claude's real trust screen puts a multi-line safety explanation directly above the
    // unnumbered options. Blank-line separators must stop the cursor block from swallowing prose.
    const claudePreambleScreen = [
      ' Accessing workspace:',
      '',
      ' /Users/codeax',
      '',
      ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source',
      " project, or work from your team). If not, take a moment to review what's in this folder first.",
      '',
      " Claude Code'll be able to read, edit, and execute files here.",
      '',
      ' Trusting this folder loads .claude/settings.json (sets environment variables).',
      ' Security guide',
      '',
      ' ❯ No, exit',
      '   Yes, I trust this folder',
      '',
      ' Enter to confirm · Esc to cancel'
    ].join('\n');
    expect(planSemanticBlockedKeys({ kind: 'trust_folder', screen: claudePreambleScreen, approved: true })).toEqual({
      navigationKeys: ['down'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });

    const confirmMenu = [
      'Allow running `git push`?',
      '❯ 1. Yes, allow once',
      '  2. Yes, always allow',
      '  3. No, reject'
    ].join('\n');

    expect(planSemanticBlockedKeys({ kind: 'confirm', screen: confirmMenu, approved: true })).toEqual({
      navigationKeys: [],
      commitKeys: ['enter'],
      strategy: 'menu_already_selected'
    });

    expect(planSemanticBlockedKeys({ kind: 'confirm', screen: confirmMenu, approved: false })).toEqual({
      navigationKeys: ['down', 'down'],
      commitKeys: ['enter'],
      strategy: 'menu_navigate'
    });
  });
});
