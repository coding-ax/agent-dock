import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isInsideRoot, resolveDeployTarget } from './runtime-paths.mjs';

describe('desktop prepare-runtime path helpers', () => {
  it('resolves Windows deploy target relative to repoRoot so pnpm deploy stays inside the workspace', () => {
    const repoRoot = resolve('D:', 'code', 'agent-dock');
    const staging = join(repoRoot, 'apps', 'desktop', 'runtime', '.deploy');
    const target = resolveDeployTarget('win32', repoRoot, staging);

    expect(target).toBe(join('apps', 'desktop', 'runtime', '.deploy'));
    expect(resolve(repoRoot, target)).toBe(staging);
  });

  it('keeps absolute staging path on non-Windows platforms', () => {
    const repoRoot = '/repo/agent-dock';
    const staging = '/repo/agent-dock/apps/desktop/runtime/.deploy';
    expect(resolveDeployTarget('darwin', repoRoot, staging)).toBe(staging);
    expect(resolveDeployTarget('linux', repoRoot, staging)).toBe(staging);
  });

  it('identifies paths inside vs outside the deployed root using native separators', () => {
    const root = resolve('runtime', 'agentdock');
    expect(isInsideRoot(root, root)).toBe(true);
    expect(isInsideRoot(root, join(root, 'node_modules', 'acpx'))).toBe(true);
    expect(isInsideRoot(root, resolve('runtime', 'agentdock-other', 'file.js'))).toBe(false);
    expect(isInsideRoot(root, resolve('apps', 'server'))).toBe(false);
  });
});
