/**
 * Pure format helpers for workspace file browsing & rich preview (Desktop + Mobile 390px):
 * - RFC-4180 CSV/TSV parser (handles quoted commas, escaped quotes, CRLF, row cap)
 * - Safe JSON pretty-printer (with byte cap)
 * - Unified Git diff line classifier (+ / - / @@ / meta / context)
 * - Case-insensitive filename/path search filtering
 */

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  columnCount: number;
  truncated: boolean;
}

export const MAX_CSV_PREVIEW_ROWS = 400;
export const MAX_JSON_FORMAT_BYTES = 512 * 1024;

export function parseDelimitedTable(
  raw: string,
  delimiter: ',' | '\t' = ',',
  maxRows = MAX_CSV_PREVIEW_ROWS
): ParsedDelimitedTable {
  const input = raw.replace(/^\uFEFF/, '');
  if (!input.trim()) {
    return { headers: [], rows: [], totalRows: 0, columnCount: 0, truncated: false };
  }

  const allRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some(cell => cell.length > 0)) {
        allRows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some(cell => cell.length > 0)) {
      allRows.push(row);
    }
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, columnCount: 0, truncated: false };
  }

  const headers = allRows[0]!;
  const bodyRows = allRows.slice(1);
  const truncated = bodyRows.length > maxRows;
  const visibleRows = truncated ? bodyRows.slice(0, maxRows) : bodyRows;
  let columnCount = headers.length;
  for (const r of visibleRows) {
    if (r.length > columnCount) columnCount = r.length;
  }

  return {
    headers: Array.from({ length: columnCount }, (_, idx) => headers[idx] ?? ''),
    rows: visibleRows.map(r => Array.from({ length: columnCount }, (_, idx) => r[idx] ?? '')),
    totalRows: bodyRows.length,
    columnCount,
    truncated
  };
}

export function tryFormatJson(raw: string): { formatted: string; changed: boolean } | undefined {
  if (!raw || raw.length > MAX_JSON_FORMAT_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const formatted = JSON.stringify(parsed, null, 2);
    return { formatted, changed: formatted.trim() !== raw.trim() };
  } catch {
    return undefined;
  }
}

export type DiffLineKind = 'add' | 'remove' | 'hunk' | 'meta' | 'context';

export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (
    line.startsWith('diff --git ')
    || line.startsWith('index ')
    || line.startsWith('--- ')
    || line.startsWith('+++ ')
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ')
    || line.startsWith('rename from ')
    || line.startsWith('rename to ')
    || line.startsWith('Binary files ')
    || line.startsWith('\\ No newline')
  ) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'remove';
  return 'context';
}

export function filterNamedEntries<T extends { name: string }>(entries: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter(entry => entry.name.toLowerCase().includes(needle));
}

export function filterPathEntries<T extends { path: string }>(entries: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter(entry => entry.path.toLowerCase().includes(needle));
}
