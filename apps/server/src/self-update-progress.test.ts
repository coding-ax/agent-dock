import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearUpdateProgressFile,
  readSanitizedUpdateLogTail,
  readUpdateProgressFile,
  resolveConfinedUpdateFile,
  sanitizeUpdateLogLine,
  sanitizeUpdateLogText,
  UPDATE_LOG_FILENAME,
  UPDATE_LOG_MAX_LINE_CHARS,
  UPDATE_PROGRESS_FILENAME,
  writeUpdateProgressFile
} from './self-update-progress.js';

describe('self-update-progress confinement & redaction (#224)', () => {
  it('strictly allows only update.log and update-progress.json and blocks traversal & symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-confine-'));
    const daemonDir = join(dir, '.agentdock', 'daemon');
    mkdirSync(daemonDir, { recursive: true });
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'top-secret-token=should-never-be-read\n');

    expect(resolveConfinedUpdateFile(daemonDir, UPDATE_LOG_FILENAME)).toBe(join(daemonDir, UPDATE_LOG_FILENAME));
    expect(resolveConfinedUpdateFile(daemonDir, UPDATE_PROGRESS_FILENAME)).toBe(join(daemonDir, UPDATE_PROGRESS_FILENAME));

    // 路径穿越 / 任意文件读取拦截
    expect(resolveConfinedUpdateFile(daemonDir, '../secret.txt')).toBeUndefined();
    expect(resolveConfinedUpdateFile(daemonDir, '../../etc/passwd')).toBeUndefined();
    expect(resolveConfinedUpdateFile(daemonDir, 'agentdock.state.json')).toBeUndefined();
    expect(resolveConfinedUpdateFile(daemonDir, 'sub/update.log')).toBeUndefined();
    expect(resolveConfinedUpdateFile(daemonDir, `${UPDATE_LOG_FILENAME}\0.txt`)).toBeUndefined();

    // 拒绝符号链接指向目录外文件
    symlinkSync(secretFile, join(daemonDir, UPDATE_LOG_FILENAME));
    expect(resolveConfinedUpdateFile(daemonDir, UPDATE_LOG_FILENAME)).toBeUndefined();
    expect(readSanitizedUpdateLogTail(daemonDir)).toEqual({ lines: [], truncated: false });

    // 拒绝向符号链接位置写入进度文件
    symlinkSync(secretFile, join(daemonDir, UPDATE_PROGRESS_FILENAME));
    expect(writeUpdateProgressFile(daemonDir, {
      phase: 'installing',
      startedAt: 1000,
      updatedAt: 2000
    })).toBe(false);
    expect(readUpdateProgressFile(daemonDir)).toBeUndefined();
  });

  it('strips ANSI escapes and redacts Bearer, npm tokens, passwords, URL userinfo, and ?t= query params', () => {
    const raw = [
      '\u001b[32mnpm http fetch GET 200 https://alice:superpass123@registry.example.com/@agent-dock/cli?t=v1.abcdefghijkl1234567890&token=my_secret_tok\u001b[0m',
      'Authorization: Bearer sk-live-secret9876543210abcdef',
      '//registry.npmjs.org/:_authToken=npm_1234567890abcdefghijklmnop',
      'npm_config__auth=dXNlcjpwYXNzMTIzNDU2Nzg=',
      'password=my-db-password-999 --token=cli-secret-token-888',
      'normal line: added 42 packages in 18s'
    ].join('\n');

    const cleaned = sanitizeUpdateLogText(raw);
    expect(cleaned).not.toContain('\u001b');
    expect(cleaned).not.toContain('superpass123');
    expect(cleaned).not.toContain('v1.abcdefghijkl1234567890');
    expect(cleaned).not.toContain('my_secret_tok');
    expect(cleaned).not.toContain('sk-live-secret9876543210abcdef');
    expect(cleaned).not.toContain('npm_1234567890abcdefghijklmnop');
    expect(cleaned).not.toContain('dXNlcjpwYXNzMTIzNDU2Nzg=');
    expect(cleaned).not.toContain('my-db-password-999');
    expect(cleaned).not.toContain('cli-secret-token-888');
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).toContain('normal line: added 42 packages in 18s');

    const longLine = `prefix-${'x'.repeat(UPDATE_LOG_MAX_LINE_CHARS + 200)}`;
    const truncated = sanitizeUpdateLogLine(longLine);
    expect(truncated.length).toBe(UPDATE_LOG_MAX_LINE_CHARS);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('reads bounded sanitized tail lines and marks truncation when file exceeds maxBytes or maxLines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-tail-'));
    const daemonDir = join(dir, '.agentdock', 'daemon');
    mkdirSync(daemonDir, { recursive: true });

    const lines: string[] = [];
    for (let i = 1; i <= 120; i++) {
      lines.push(`step-${i}: fetching tarball https://registry.example.com/pkg.tgz?t=secret_${i} Bearer tok_${i}`);
    }
    writeFileSync(join(daemonDir, UPDATE_LOG_FILENAME), `${lines.join('\n')}\n`, 'utf8');

    const tailByLines = readSanitizedUpdateLogTail(daemonDir, { maxLines: 10 });
    expect(tailByLines.truncated).toBe(true);
    expect(tailByLines.lines).toHaveLength(10);
    expect(tailByLines.lines[0]).toContain('step-111:');
    expect(tailByLines.lines[9]).toContain('step-120:');
    expect(tailByLines.lines.join('\n')).not.toContain('secret_120');
    expect(tailByLines.lines.join('\n')).not.toContain('tok_120');

    const tailByBytes = readSanitizedUpdateLogTail(daemonDir, { maxLines: 50, maxBytes: 400 });
    expect(tailByBytes.truncated).toBe(true);
    expect(tailByBytes.lines.length).toBeGreaterThan(0);
    expect(tailByBytes.lines.length).toBeLessThan(10);
    expect(tailByBytes.lines.at(-1)).toContain('step-120:');
    // 丢弃偏移截断后的不完整首行残片：首行应以完整 step- 开头
    expect(tailByBytes.lines[0]).toMatch(/^step-\d+:/);
  });

  it('writes, validates, reads, and clears structured update-progress.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-prog-'));
    const daemonDir = join(dir, '.agentdock', 'daemon');
    mkdirSync(daemonDir, { recursive: true });

    expect(writeUpdateProgressFile(daemonDir, {
      phase: 'installing',
      fromVersion: '0.4.60',
      targetVersion: '0.4.61',
      pid: 4242,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_012_000
    })).toBe(true);

    expect(readUpdateProgressFile(daemonDir)).toEqual({
      phase: 'installing',
      fromVersion: '0.4.60',
      targetVersion: '0.4.61',
      pid: 4242,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_012_000
    });

    // 非法阶段被拒绝
    writeFileSync(join(daemonDir, UPDATE_PROGRESS_FILENAME), JSON.stringify({ phase: 'bogus', startedAt: 10, updatedAt: 20 }));
    expect(readUpdateProgressFile(daemonDir)).toBeUndefined();

    clearUpdateProgressFile(daemonDir);
    expect(readUpdateProgressFile(daemonDir)).toBeUndefined();
  });
});
