import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  readUpdateLogTail,
  readUpdateProgress,
  UPDATE_LOG_TAIL_MAX_BYTES,
  writeUpdateProgress
} from './update-progress.js';

describe('update-progress file helpers', () => {
  it('writes, reads and preserves startedAt across phase updates', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ad-progress-')), 'update-progress.json');
    const first = writeUpdateProgress(file, { phase: 'resolving', now: 1000 });
    expect(first.startedAt).toBe(1000);
    const second = writeUpdateProgress(file, { phase: 'installing', targetVersion: '0.4.61', now: 2000 });
    expect(second.startedAt).toBe(1000);
    expect(second.updatedAt).toBe(2000);
    expect(second.targetVersion).toBe('0.4.61');
    expect(readUpdateProgress(file)).toMatchObject({ phase: 'installing', startedAt: 1000, targetVersion: '0.4.61' });
  });

  it('ignores missing or malformed progress files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-progress-'));
    expect(readUpdateProgress(join(dir, 'missing.json'))).toBeUndefined();
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    expect(readUpdateProgress(bad)).toBeUndefined();
    const wrongPhase = join(dir, 'phase.json');
    writeFileSync(wrongPhase, JSON.stringify({ phase: 'downloading', startedAt: 1, updatedAt: 2 }));
    expect(readUpdateProgress(wrongPhase)).toBeUndefined();
  });

  it('returns the last log lines and caps output size', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ad-log-')), 'update.log');
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}`);
    writeFileSync(file, lines.join('\n'));
    const tail = readUpdateLogTail(file);
    expect(tail.split('\n').length).toBeLessThanOrEqual(30);
    expect(tail).toContain('line-99');

    const big = join(mkdtempSync(join(tmpdir(), 'ad-log-big-')), 'update.log');
    writeFileSync(big, 'x'.repeat(UPDATE_LOG_TAIL_MAX_BYTES + 50_000));
    expect(Buffer.byteLength(readUpdateLogTail(big), 'utf8')).toBeLessThanOrEqual(UPDATE_LOG_TAIL_MAX_BYTES + 1);
  });

  it('returns empty string for missing or empty logs', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ad-log-empty-')), 'update.log');
    expect(readUpdateLogTail(file)).toBe('');
    writeFileSync(file, '   \n');
    expect(readUpdateLogTail(file)).toBe('');
  });
});
