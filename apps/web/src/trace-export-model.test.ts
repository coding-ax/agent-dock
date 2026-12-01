import { describe, expect, it } from 'vitest';
import {
  buildTraceExportUrl,
  buildTraceTaskOptions,
  fallbackTraceFilename,
  isTraceExportInProgress,
  localeToTraceLang,
  parseContentDispositionFilename
} from './trace-export-model';

describe('trace-export-model', () => {
  it('builds consistent trace export URLs for session and single-task scopes', () => {
    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      scope: 'session',
      format: 'md',
      lang: 'zh'
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=md&lang=zh');

    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      scope: 'task',
      taskId: 'task_42',
      format: 'json',
      lang: 'en'
    })).toBe('/api/sessions/ses_1/trace/export?scope=task&format=json&lang=en&taskId=task_42');
  });

  it('parses Content-Disposition filenames (RFC 5987, quoted, bare, and fallback)', () => {
    expect(parseContentDispositionFilename('attachment; filename="agent-dock-trace-ses_1.md"', 'fb.md')).toBe('agent-dock-trace-ses_1.md');
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8''trace%20file.json", 'fb.json')).toBe('trace file.json');
    expect(parseContentDispositionFilename('attachment; filename=bare-trace.md', 'fb.md')).toBe('bare-trace.md');
    expect(parseContentDispositionFilename(null, 'fb.md')).toBe('fb.md');
  });

  it('orders tasks chronologically with 1-based turn index and localized status labels', () => {
    const tasks = [
      { id: 't2', sessionId: 'ses_1', prompt: 'Second failed task', status: 'failed', createdAt: '2026-12-01T08:02:00.000Z', updatedAt: '2026-12-01T08:02:30.000Z' },
      { id: 't1', sessionId: 'ses_1', prompt: 'First task', status: 'completed', createdAt: '2026-12-01T08:01:00.000Z', updatedAt: '2026-12-01T08:01:20.000Z' },
      { id: 't3', sessionId: 'ses_1', prompt: 'Third running task', status: 'running', createdAt: '2026-12-01T08:03:00.000Z', updatedAt: '2026-12-01T08:03:05.000Z' }
    ];
    const zh = buildTraceTaskOptions(tasks, 'zh-CN');
    expect(zh.map(t => [t.index, t.id, t.statusLabel, t.inProgress])).toEqual([
      [1, 't1', '已完成', false],
      [2, 't2', '失败', false],
      [3, 't3', '执行中', true]
    ]);
    const en = buildTraceTaskOptions(tasks, 'en-US');
    expect(en.map(t => t.statusLabel)).toEqual(['Completed', 'Failed', 'Running']);
    expect(localeToTraceLang('zh-CN')).toBe('zh');
    expect(localeToTraceLang('en-US')).toBe('en');
  });

  it('computes in-progress status accurately per scope', () => {
    const options = buildTraceTaskOptions([
      { id: 't1', sessionId: 'ses_1', prompt: 'Done', status: 'completed', createdAt: '2026-12-01T08:01:00.000Z', updatedAt: '2026-12-01T08:01:10.000Z' },
      { id: 't2', sessionId: 'ses_1', prompt: 'Running', status: 'running', createdAt: '2026-12-01T08:02:00.000Z', updatedAt: '2026-12-01T08:02:10.000Z' }
    ], 'zh-CN');
    expect(isTraceExportInProgress({ session: { state: 'thinking' }, scope: 'session', tasks: options })).toBe(true);
    expect(isTraceExportInProgress({ session: { state: 'thinking' }, scope: 'task', tasks: options, selectedTaskId: 't1' })).toBe(false);
    expect(isTraceExportInProgress({ session: { state: 'thinking' }, scope: 'task', tasks: options, selectedTaskId: 't2' })).toBe(true);
    expect(fallbackTraceFilename({ sessionId: 'ses_1', scope: 'task', taskId: 't2', format: 'json' })).toBe('agent-dock-trace-ses_1-t2.json');
  });
});
