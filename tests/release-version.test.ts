import { describe, expect, it } from 'vitest';
import { computeNextVersion, parseReleaseVersion, validatePublishTag } from '../scripts/release-version.mjs';

describe('release-version helper', () => {
  const fixedDate = new Date(2026, 8, 11); // 2026-09-11 local

  it('bumps stable version to first beta of the next patch', () => {
    expect(computeNextVersion('0.2.3', 'beta', fixedDate)).toBe('0.2.4-beta.20260911.1');
  });

  it('increments same-day beta sequence without double-bumping patch', () => {
    expect(computeNextVersion('0.2.4-beta.20260911.1', 'beta', fixedDate)).toBe('0.2.4-beta.20260911.2');
    expect(computeNextVersion('0.2.4-beta.20260911.2', 'beta', fixedDate)).toBe('0.2.4-beta.20260911.3');
  });

  it('resets beta sequence to .1 on a new day while preserving patch', () => {
    expect(computeNextVersion('0.2.4-beta.20260910.3', 'beta', fixedDate)).toBe('0.2.4-beta.20260911.1');
  });

  it('promotes a beta version to the matching stable patch without skipping a patch', () => {
    expect(computeNextVersion('0.4.54-beta.20260911.2', 'patch', fixedDate)).toBe('0.4.54');
    expect(computeNextVersion('0.4.53', 'patch', fixedDate)).toBe('0.4.54');
    expect(computeNextVersion('0.4.54-beta.20260911.2', 'minor', fixedDate)).toBe('0.5.0');
  });

  it('enforces dist-tag alignment between beta prereleases and latest releases', () => {
    expect(validatePublishTag('0.2.4-beta.20260911.1', 'beta')).toMatchObject({ tag: 'beta', isBeta: true });
    expect(validatePublishTag('0.2.4', 'latest')).toMatchObject({ tag: 'latest', isBeta: false });
    expect(() => validatePublishTag('0.2.4-beta.20260911.1', 'latest')).toThrow(/--tag beta/);
    expect(() => validatePublishTag('0.2.4', 'beta')).toThrow(/--tag latest/);
    expect(() => parseReleaseVersion('not-a-version')).toThrow(/Invalid @agent-dock\/cli version/);
  });
});
