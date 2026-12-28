import { describe, expect, it } from 'vitest';
import {
  classifyDiffLine,
  filterNamedEntries,
  filterPathEntries,
  parseDelimitedTable,
  tryFormatJson
} from './file-preview-formats';

describe('file-preview-formats', () => {
  it('parses RFC-4180 CSV with quoted commas, escaped quotes, BOM, and CRLF', () => {
    const csv = '\uFEFFName,Role,Note\r\n"Alice, A.",Engineer,"Says ""hi"""\r\nBob,Designer,Simple\r\n';
    const table = parseDelimitedTable(csv, ',');
    expect(table.headers).toEqual(['Name', 'Role', 'Note']);
    expect(table.rows).toEqual([
      ['Alice, A.', 'Engineer', 'Says "hi"'],
      ['Bob', 'Designer', 'Simple']
    ]);
    expect(table.totalRows).toBe(2);
    expect(table.columnCount).toBe(3);
    expect(table.truncated).toBe(false);
  });

  it('parses TSV and truncates beyond maxRows cleanly', () => {
    const tsv = 'k\tv\n1\ta\n2\tb\n3\tc\n';
    const table = parseDelimitedTable(tsv, '\t', 2);
    expect(table.headers).toEqual(['k', 'v']);
    expect(table.rows).toEqual([['1', 'a'], ['2', 'b']]);
    expect(table.totalRows).toBe(3);
    expect(table.truncated).toBe(true);
  });

  it('returns empty shape for blank CSV', () => {
    expect(parseDelimitedTable('   \n  ')).toEqual({
      headers: [],
      rows: [],
      totalRows: 0,
      columnCount: 0,
      truncated: false
    });
  });

  it('pretty-prints minified JSON, marks already formatted JSON unchanged, and rejects invalid JSON', () => {
    const minified = tryFormatJson('{"a":1,"b":[2,3]}');
    expect(minified?.changed).toBe(true);
    expect(minified?.formatted).toContain('\n  "a": 1,');

    const pretty = tryFormatJson('{\n  "a": 1\n}');
    expect(pretty?.changed).toBe(false);

    expect(tryFormatJson('{invalid')).toBeUndefined();
  });

  it('classifies unified diff lines accurately', () => {
    expect(classifyDiffLine('diff --git a/a.ts b/a.ts')).toBe('meta');
    expect(classifyDiffLine('--- a/a.ts')).toBe('meta');
    expect(classifyDiffLine('+++ b/a.ts')).toBe('meta');
    expect(classifyDiffLine('@@ -1,3 +1,4 @@')).toBe('hunk');
    expect(classifyDiffLine('+added line')).toBe('add');
    expect(classifyDiffLine('-removed line')).toBe('remove');
    expect(classifyDiffLine(' context line')).toBe('context');
  });

  it('filters directory names and git paths case-insensitively', () => {
    const named = [{ name: 'README.md' }, { name: 'src' }, { name: 'metrics.csv' }];
    expect(filterNamedEntries(named, 'MD').map(e => e.name)).toEqual(['README.md']);
    expect(filterNamedEntries(named, '  ').length).toBe(3);

    const paths = [{ path: 'apps/web/src/PhoneShell.tsx' }, { path: 'docs/guide.md' }];
    expect(filterPathEntries(paths, 'phoneshell').map(e => e.path)).toEqual(['apps/web/src/PhoneShell.tsx']);
  });
});
