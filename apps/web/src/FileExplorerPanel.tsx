import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  FileAudio,
  FileCode2,
  FileDiff,
  FileImage,
  FileText,
  FileVideo,
  Folder as FolderIcon,
  GitBranch,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Table2,
  X
} from 'lucide-react';
import { Highlight, Prism, themes } from 'prism-react-renderer';
import { Spinner } from './Loaders';
import { HoverTooltip } from './HoverTooltip';
import {
  api,
  clearFsEtagCache,
  type FsDirectoryEntry,
  type FsGitFileStatus,
  type FsGitStatusEntry,
  type FsListEntry,
  type FsReadDirectoryResult
} from './api';
import {
  doesMutationAffectTarget,
  shouldAutoApplyFileRefresh,
  subscribeSessionFileMutation
} from './file-preview-refresh';
import {
  buildDirectoryBreadcrumbs,
  filePreviewPath,
  formatLineRange,
  isAudioFilePath,
  isCsvFilePath,
  isDiffFilePath,
  isHtmlFilePath,
  isImageFilePath,
  isJsonFilePath,
  isMarkdownFilePath,
  isSvgFilePath,
  isTsvFilePath,
  isVideoFilePath,
  workspacePreviewPath
} from './file-preview-link';
import {
  classifyDiffLine,
  filterNamedEntries,
  filterPathEntries,
  parseDelimitedTable,
  tryFormatJson
} from './file-preview-formats';
import { HtmlFilePreview } from './HtmlFilePreview';
import { MarkdownContent } from './MarkdownContent';
import { useResolvedTheme } from './theme';
import { useDockStore } from './store';
import { usePaperReadingAllowed } from './paper-reading/paper-access';
import { useBi, useLocale } from './i18n';
import {
  buildFilePathMenuEntries,
  registerImageLightboxTrigger,
  useContextMenu,
  type ContextMenuPoint
} from './context-menu';
import { SYSTEM_OPENERS_QUERY_KEY, usePreferredOpenerId, useSystemOpeners } from './system-openers';

const ImageLightbox = lazy(() => import('./ImageLightbox'));
import { SectionErrorBoundary } from './error-boundary';

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 面包屑分段纯函数：'' → []；'src/a' → ['src','a']。 */
export function splitPath(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function joinPath(parts: string[]): string {
  return parts.join('/');
}

const extensionLanguageMap: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json', '.jsonl': 'json',
  '.md': 'markdown', '.markdown': 'markdown',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.html': 'markup', '.htm': 'markup', '.xml': 'markup', '.svg': 'markup', '.vue': 'markup', '.svelte': 'markup',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.java': 'java',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.c': 'c', '.h': 'c',
  '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
  '.yaml': 'yaml', '.yml': 'yaml',
  '.sql': 'sql',
  '.graphql': 'graphql', '.gql': 'graphql',
  '.diff': 'diff', '.patch': 'diff'
};

export function languageForFilename(name: string | undefined): string {
  if (!name) return 'plain';
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  const mapped = extensionLanguageMap[ext];
  return mapped && Prism.languages[mapped] ? mapped : 'plain';
}

const DEFAULT_AUTO_REFRESH_POLL_MS = 2_500;
const TOOL_REFRESH_THROTTLE_MS = 180;

function isMediaPreviewPath(targetPath: string | undefined): boolean {
  if (!targetPath) return false;
  return isImageFilePath(targetPath)
    || isVideoFilePath(targetPath)
    || isAudioFilePath(targetPath)
    || /\.pdf$/i.test(targetPath);
}

function needsTextFetch(targetPath: string | undefined, mode: 'preview' | 'source', disabledReason?: string): boolean {
  if (!targetPath || disabledReason) return false;
  const isPdf = /\.pdf$/i.test(targetPath);
  const isVideo = isVideoFilePath(targetPath);
  const isAudio = isAudioFilePath(targetPath);
  const isImg = isImageFilePath(targetPath);
  const isSvg = isSvgFilePath(targetPath);
  return !isPdf && !isVideo && !isAudio && (!isImg || (isSvg && mode === 'source'));
}

function CodeFileViewer({
  content,
  filename,
  targetLine,
  targetEndLine,
  scrollNonce
}: {
  content: string;
  filename?: string;
  targetLine?: number;
  targetEndLine?: number;
  scrollNonce?: number;
}) {
  const dark = useResolvedTheme() === 'dark';
  const language = languageForFilename(filename);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastScrolledKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!targetLine || !containerRef.current) {
      lastScrolledKeyRef.current = undefined;
      return;
    }
    const scrollKey = `${filename ?? ''}:${targetLine}:${targetEndLine ?? ''}:${scrollNonce ?? 0}`;
    // 自动刷新仅更新正文时保留用户当前滚动位置；首次定位或重复点击链接（scrollNonce 递增）才滚动到目标行。
    if (lastScrolledKeyRef.current === scrollKey) return;
    const row = containerRef.current.querySelector<HTMLElement>(`[data-line="${targetLine}"]`);
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      lastScrolledKeyRef.current = scrollKey;
    }
  }, [content, filename, targetLine, targetEndLine, scrollNonce]);

  const highlightStart = targetLine && targetLine >= 1 ? targetLine : undefined;
  const highlightEnd = highlightStart ? Math.max(highlightStart, targetEndLine ?? highlightStart) : undefined;
  const isDiffFile = isDiffFilePath(filename);

  return (
    <div ref={containerRef} className="min-h-full bg-[rgb(var(--code-bg))]" data-testid="code-file-viewer">
      <Highlight theme={dark ? themes.vsDark : themes.vsLight} code={content} language={language}>
        {({ className, style, tokens, getLineProps, getTokenProps }) => (
          <pre
            className={`${className} m-0 min-w-full overflow-x-auto py-2.5 text-[12.5px] leading-[1.6]`}
            style={{ ...style, backgroundColor: 'transparent' }}
          >
            <code className="block min-w-max">
              {tokens.map((line, index) => {
                const lineNum = index + 1;
                const isTarget = Boolean(highlightStart && highlightEnd && lineNum >= highlightStart && lineNum <= highlightEnd);
                const lineProps = getLineProps({ line });
                const rawLineText = isDiffFile ? line.map(t => t.content).join('') : '';
                const diffKind = isDiffFile ? classifyDiffLine(rawLineText) : 'context';
                const rowTone = isTarget
                  ? 'border-l-2 border-amber-400 bg-amber-100/80 dark:bg-amber-500/20'
                  : diffKind === 'add'
                    ? 'border-l-2 border-emerald-500/70 bg-emerald-500/12'
                    : diffKind === 'remove'
                      ? 'border-l-2 border-red-500/70 bg-red-500/12'
                      : diffKind === 'hunk'
                        ? 'border-l-2 border-sky-500/70 bg-sky-500/10'
                        : 'border-l-2 border-transparent hover:bg-zinc-900/[0.03] dark:hover:bg-white/[0.03]';
                return (
                  <div
                    key={lineNum}
                    data-line={lineNum}
                    data-highlighted={isTarget ? 'true' : undefined}
                    data-diff-kind={isDiffFile ? diffKind : undefined}
                    {...lineProps}
                    className={`flex min-h-[20px] pr-4 ${rowTone}`}
                  >
                    <span className={`w-11 shrink-0 select-none pr-3 text-right font-mono text-[11px] tabular-nums ${isTarget ? 'font-semibold text-amber-700 dark:text-amber-300' : 'text-zinc-400'}`}>
                      {lineNum}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre">
                      {line.map((token, tokenIndex) => (
                        <span key={tokenIndex} {...getTokenProps({ token })} />
                      ))}
                    </span>
                  </div>
                );
              })}
            </code>
          </pre>
        )}
      </Highlight>
    </div>
  );
}

function CsvTablePreview({ content, filePath, isTsv }: { content: string; filePath: string; isTsv: boolean }) {
  const L = useBi();
  const table = useMemo(() => parseDelimitedTable(content, isTsv ? '\t' : ','), [content, isTsv]);
  if (table.columnCount === 0) {
    return (
      <div data-testid="csv-table-preview" className="grid flex-1 place-items-center p-6 text-[12.5px] text-zinc-400">
        {L('空表格文件', 'Empty table file')}
      </div>
    );
  }
  return (
    <div data-testid="csv-table-preview" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-100 bg-zinc-50/70 px-3 py-1.5 text-[11px] text-zinc-500">
        <span className="min-w-0 truncate font-mono" title={filePath}>{filePath}</span>
        <span className="shrink-0 tabular-nums">
          {table.truncated
            ? L(`前 ${table.rows.length} / ${table.totalRows} 行 · ${table.columnCount} 列`, `${table.rows.length} / ${table.totalRows} rows · ${table.columnCount} cols`)
            : L(`${table.totalRows} 行 · ${table.columnCount} 列`, `${table.totalRows} rows · ${table.columnCount} cols`)}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
        <table className="w-max min-w-full border-collapse text-left text-[12px] leading-5">
          <thead className="sticky top-0 z-10 bg-zinc-50 text-zinc-700">
            <tr>
              <th className="w-10 border-b border-r border-zinc-200 px-2 py-1.5 text-right font-mono text-[10.5px] font-medium text-zinc-400">#</th>
              {table.headers.map((header, idx) => (
                <th key={idx} className="max-w-[260px] truncate border-b border-r border-zinc-200 px-2.5 py-1.5 font-semibold last:border-r-0">
                  {header || `Col ${idx + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {table.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-zinc-50/80">
                <td className="border-r border-zinc-100 bg-zinc-50/40 px-2 py-1 text-right font-mono text-[10.5px] tabular-nums text-zinc-400">
                  {rowIdx + 1}
                </td>
                {row.map((cell, cellIdx) => (
                  <td key={cellIdx} className="max-w-[300px] whitespace-pre-wrap break-words border-r border-zinc-100 px-2.5 py-1 text-zinc-800 last:border-r-0">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function GitDiffViewer({
  sessionId,
  filePath,
  onOpenFullFile
}: {
  sessionId: string;
  filePath: string;
  onOpenFullFile?: () => void;
}) {
  const L = useBi();
  const diffQuery = useQuery({
    queryKey: ['fs-git-diff', sessionId, filePath],
    queryFn: () => api.fsGitDiff(sessionId, filePath),
    refetchOnWindowFocus: false,
    retry: false
  });

  if (diffQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 p-4 text-[12px] text-zinc-400">
        <Spinner size={12} />
        {L('读取变更对比…', 'Loading diff…')}
      </div>
    );
  }
  if (diffQuery.error) {
    return (
      <div className="m-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700">
        {diffQuery.error.message}
      </div>
    );
  }
  const data = diffQuery.data;
  if (!data) return null;

  const lines = data.diff ? data.diff.replace(/\n$/, '').split('\n') : [];

  return (
    <div data-testid="git-diff-viewer" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200/80 bg-zinc-50/70 px-3 py-1.5 text-[11.5px]">
        <span className="min-w-0 truncate font-mono text-zinc-600" title={filePath}>{filePath}</span>
        <div className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
          <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">+{data.additions}</span>
          <span className="rounded bg-red-500/12 px-1.5 py-0.5 text-red-700 dark:text-red-300">-{data.deletions}</span>
        </div>
      </div>

      {data.binary ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[12.5px] text-zinc-500">
          <span>{L('二进制文件不支持文本 Diff 对比', 'Binary file diff is not available in text view')}</span>
          {onOpenFullFile && data.status !== 'deleted' && (
            <button
              type="button"
              onClick={onOpenFullFile}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-800 hover:bg-zinc-50"
            >
              <Eye size={13} />
              <span>{L('预览原文件', 'Preview file')}</span>
            </button>
          )}
        </div>
      ) : lines.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[12.5px] text-zinc-400">
          <span>{data.truncated ? L('文件过大，已跳过文本 Diff 渲染', 'File too large for inline diff') : L('当前文件与 HEAD 无文本差异', 'No text diff against HEAD')}</span>
          {onOpenFullFile && data.status !== 'deleted' && (
            <button
              type="button"
              onClick={onOpenFullFile}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-800 hover:bg-zinc-50"
            >
              <Eye size={13} />
              <span>{L('查看完整文件', 'View full file')}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto bg-[rgb(var(--code-bg))]">
          {data.truncated && (
            <div className="border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">
              {L('Diff 内容较长，已截断展示前 512 KB', 'Diff truncated to first 512 KB')}
            </div>
          )}
          <pre className="m-0 min-w-full overflow-x-auto py-2 font-mono text-[12px] leading-[1.6]">
            <code className="block min-w-max">
              {lines.map((line, idx) => {
                const kind = classifyDiffLine(line);
                const tone = kind === 'add'
                  ? 'border-l-2 border-emerald-500/70 bg-emerald-500/12 text-emerald-800 dark:text-emerald-300'
                  : kind === 'remove'
                    ? 'border-l-2 border-red-500/70 bg-red-500/12 text-red-700 dark:text-red-300'
                    : kind === 'hunk'
                      ? 'border-l-2 border-sky-500/70 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                      : kind === 'meta'
                        ? 'border-l-2 border-transparent text-zinc-400'
                        : 'border-l-2 border-transparent text-zinc-700';
                return (
                  <div key={idx} data-diff-kind={kind} className={`flex min-h-[20px] px-3 whitespace-pre ${tone}`}>
                    {line || ' '}
                  </div>
                );
              })}
            </code>
          </pre>
        </div>
      )}
    </div>
  );
}

async function copyPathText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall back */ }
  }
  if (typeof document === 'undefined') return false;
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function gitStatusBadge(status: FsGitFileStatus): { label: string; cls: string } {
  switch (status) {
    case 'added':
      return { label: 'A', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
    case 'untracked':
      return { label: 'U', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
    case 'deleted':
      return { label: 'D', cls: 'bg-red-500/15 text-red-700 dark:text-red-300' };
    case 'renamed':
      return { label: 'R', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' };
    case 'conflicted':
      return { label: '!', cls: 'bg-red-500/20 text-red-700 dark:text-red-300' };
    default:
      return { label: 'M', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' };
  }
}

export function FileExplorerPanel({
  sessionId,
  cwd,
  initialPath,
  targetLine,
  targetEndLine,
  previewNonce,
  active = true,
  hasUnsavedChanges = false,
  onExternalChangeDetected,
  onReloadFromDisk,
  disabledReason,
  onClose,
  mobileMode = false,
  mobileOrigin = 'browser',
  pollIntervalMs = DEFAULT_AUTO_REFRESH_POLL_MS
}: {
  sessionId: string;
  cwd: string;
  initialPath?: string;
  targetLine?: number;
  targetEndLine?: number;
  previewNonce?: number;
  /** 副屏当前是否处于可见激活态；隐藏或切到其他标签时暂停后台探测，重新激活时立即校验最新内容。 */
  active?: boolean;
  /** 编辑态保护：当预览存在未保存改动（dirty）时暂停自动覆写并展示温和重载提示条。 */
  hasUnsavedChanges?: boolean;
  /** 检测到外部/工具文件变更且当前处于 dirty 编辑态时通知宿主。 */
  onExternalChangeDetected?: (info: { path: string; reason: 'tool_result' | 'external' | 'reopen' }) => void;
  /** 用户在 dirty 提示条主动确认「加载最新内容」时触发，便于调用方放弃草稿并同步最新内容。 */
  onReloadFromDisk?: (path: string) => void;
  /** 远端会话暂时没有远端文件 API；给出原因而不是列本机同名路径。 */
  disabledReason?: string;
  /** 移动端返回会话回调（通常绑定隐藏副屏或退出 Push 页）。 */
  onClose?: () => void;
  /** 移动端全屏触控模式：单层统一顶栏、44px 触控行高、树与预览全屏流畅切换并保持滚动位置。 */
  mobileMode?: boolean;
  /** 移动端打开来源：从对话链接直达时「返回」直接回对话，同时提供展开文件树入口。 */
  mobileOrigin?: 'browser' | 'direct-link';
  /** 前台轻量 /fs/stat 轮询周期（ms，默认 2500；0 表示仅依赖工具事件与聚焦校验）。 */
  pollIntervalMs?: number;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { openMenu, shouldBypassEvent } = useContextMenu();
  const preferredOpenerId = usePreferredOpenerId();
  const systemOpeners = useSystemOpeners(!disabledReason);
  const paperReadingAllowed = usePaperReadingAllowed();
  const previewPath = initialPath ? filePreviewPath(initialPath, cwd) : undefined;
  const workspacePath = initialPath ? workspacePreviewPath(initialPath, cwd) : undefined;
  const [path, setPath] = useState(workspacePath ? splitPath(workspacePath).slice(0, -1).join('/') : '');
  const [selected, setSelected] = useState<string | undefined>(previewPath);
  const [activeLine, setActiveLine] = useState<number | undefined>(targetLine);
  const [activeEndLine, setActiveEndLine] = useState<number | undefined>(targetEndLine);
  // 默认折叠文件树（带文件目标时）；无目标时展开以便直接挑文件。
  const [treeOpen, setTreeOpen] = useState<boolean>(!previewPath);
  const [treeTab, setTreeTab] = useState<'files' | 'git'>('files');
  const [treeSearch, setTreeSearch] = useState('');
  const [browsedTreeInMobile, setBrowsedTreeInMobile] = useState<boolean>(mobileOrigin !== 'direct-link');
  const [previewKind, setPreviewKind] = useState<'file' | 'git-diff'>('file');
  const [pathCopied, setPathCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treePaneRef = useRef<HTMLDivElement | null>(null);
  const treeScrollTopRef = useRef(0);
  // Markdown、SVG、HTML、CSV/TSV 与 JSON 共用的视图模式：默认渲染预览；若带行号跳转则切源码以便定位行。
  const [viewMode, setViewMode] = useState<'preview' | 'source'>(
    previewPath && (isMarkdownFilePath(previewPath) || isHtmlFilePath(previewPath) || isCsvFilePath(previewPath)) && targetLine ? 'source' : 'preview'
  );
  const [htmlReloadNonce, setHtmlReloadNonce] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  // 从目录预览点进文件时记住来源目录，便于一键返回所在目录。
  const [returnDir, setReturnDir] = useState<string | undefined>(undefined);
  // 图片/SVG/PDF/音视频缓存击穿版本号：仅在显式重点击、手动刷新或检测到文件变更时递增。
  const [mediaVersion, setMediaVersion] = useState(0);
  // 编辑态存在未保存改动时，收到外部/工具修改信号仅挂起提示，绝不静默覆盖草稿。
  const [externalUpdatePending, setExternalUpdatePending] = useState(false);

  const selectedIsSvg = isSvgFilePath(selected);
  const selectedIsImage = isImageFilePath(selected);
  const selectedIsVideo = isVideoFilePath(selected);
  const selectedIsAudio = isAudioFilePath(selected);
  const selectedIsPdf = /\.pdf$/i.test(selected ?? '');
  const selectedIsMarkdown = isMarkdownFilePath(selected);
  const selectedIsHtml = isHtmlFilePath(selected);
  const selectedIsCsv = isCsvFilePath(selected);
  const selectedIsTsv = isTsvFilePath(selected);
  const selectedIsJson = isJsonFilePath(selected);
  const selectedName = selected ? (splitPath(selected).at(-1) ?? (selected === '/' ? '/' : selected)) : undefined;
  const lineBadge = formatLineRange(activeLine, activeEndLine);

  const shouldFetchText = previewKind === 'file' && needsTextFetch(selected, viewMode, disabledReason);

  const segments = useMemo(() => splitPath(path), [path]);
  const listing = useQuery({
    queryKey: ['fs-list', sessionId, path],
    queryFn: () => api.fsList(sessionId, path),
    enabled: !disabledReason && treeOpen,
    refetchOnWindowFocus: false,
    staleTime: 10_000
  });
  const gitStatus = useQuery({
    queryKey: ['fs-git-status', sessionId],
    queryFn: () => api.fsGitStatus(sessionId),
    enabled: !disabledReason && treeOpen,
    refetchOnWindowFocus: false,
    staleTime: 8_000,
    retry: false
  });
  const file = useQuery({
    queryKey: ['fs-read', sessionId, selected, selectedIsSvg ? 'text' : 'default', showHidden ? 'hidden' : 'visible'],
    queryFn: () => api.fsReadText(sessionId, selected!, {
      ...(selectedIsSvg ? { format: 'text' as const } : {}),
      ...(showHidden ? { hidden: true } : {})
    }),
    enabled: shouldFetchText,
    refetchOnWindowFocus: false,
    retry: false
  });

  const dirData = file.data && file.data.kind === 'directory' ? file.data : undefined;
  const textData = file.data && file.data.kind !== 'directory' ? file.data : undefined;
  const isDirectory = Boolean(dirData);

  const formattedJson = useMemo(
    () => (textData && selectedIsJson ? tryFormatJson(textData.content) : undefined),
    [textData, selectedIsJson]
  );
  const canFormatJson = Boolean(formattedJson?.changed);
  const canToggleMode = Boolean(
    selected
    && !isDirectory
    && previewKind === 'file'
    && (selectedIsMarkdown || selectedIsSvg || selectedIsHtml || selectedIsCsv || canFormatJson)
  );
  const gitEntryMap = useMemo(() => {
    const map = new Map<string, FsGitStatusEntry>();
    for (const entry of gitStatus.data?.entries ?? []) {
      map.set(entry.path, entry);
    }
    return map;
  }, [gitStatus.data?.entries]);
  const selectedGitEntry = selected ? gitEntryMap.get(selected) : undefined;
  const canToggleGitDiff = Boolean(selected && !isDirectory && (previewKind === 'git-diff' || selectedGitEntry));

  const filteredListEntries = useMemo(
    () => filterNamedEntries(listing.data?.entries ?? [], treeSearch),
    [listing.data?.entries, treeSearch]
  );
  const filteredGitEntries = useMemo(
    () => filterPathEntries(gitStatus.data?.entries ?? [], treeSearch),
    [gitStatus.data?.entries, treeSearch]
  );

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  // Restore exact file tree scroll position when returning from full-screen preview on mobile
  useEffect(() => {
    if (!treeOpen) return;
    const savedTop = treeScrollTopRef.current;
    if (savedTop <= 0) return;
    if (typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => {
      if (treePaneRef.current) treePaneRef.current.scrollTop = savedTop;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [treeOpen]);

  const handleCopySelectedPath = useCallback(async () => {
    if (!selected) return;
    const ok = await copyPathText(selected);
    if (!ok) return;
    setPathCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setPathCopied(false), 1600);
  }, [selected]);
  const rawUrl = selected ? api.fsReadUrl(sessionId, selected, mediaVersion) : undefined;
  const downloadUrl = selected && !isDirectory ? api.fsDownloadUrl(sessionId, selected) : undefined;
  const htmlPreviewUrl = selected && selectedIsHtml && !isDirectory ? api.fsHtmlPreviewUrl(sessionId, selected) : undefined;
  const htmlStaticPreviewUrl = selected && selectedIsHtml && !isDirectory ? api.fsHtmlPreviewUrl(sessionId, selected, { allowScripts: false }) : undefined;

  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const pathRef = useRef(path);
  pathRef.current = path;
  const treeOpenRef = useRef(treeOpen);
  treeOpenRef.current = treeOpen;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const previewKindRef = useRef(previewKind);
  previewKindRef.current = previewKind;
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const shouldFetchTextRef = useRef(shouldFetchText);
  shouldFetchTextRef.current = shouldFetchText;
  const isDirectoryRef = useRef(isDirectory);
  isDirectoryRef.current = isDirectory;
  const activeRef = useRef(active);
  activeRef.current = active;
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const textDataRef = useRef(textData);
  textDataRef.current = textData;
  const fileIsFetchingRef = useRef(file.isFetching);
  fileIsFetchingRef.current = file.isFetching;
  const onExternalChangeDetectedRef = useRef(onExternalChangeDetected);
  onExternalChangeDetectedRef.current = onExternalChangeDetected;
  const fileRefetchRef = useRef(file.refetch);
  fileRefetchRef.current = file.refetch;
  const listingRefetchRef = useRef(listing.refetch);
  listingRefetchRef.current = listing.refetch;

  const lastStatVersionRef = useRef<string | undefined>(undefined);
  const statUnsupportedRef = useRef(false);
  const statInFlightRef = useRef(false);
  const pendingAutoRefreshRef = useRef<{ file: boolean; listing: boolean; reason: 'tool_result' | 'external' }>({
    file: false,
    listing: false,
    reason: 'external'
  });

  const reloadCurrentPreview = useCallback((opts?: { force?: boolean; refreshTree?: boolean }) => {
    const target = selectedRef.current;
    if (disabledReason) return;
    if (opts?.force) {
      if (target) clearFsEtagCache(sessionId, target);
      if (opts.refreshTree) clearFsEtagCache(sessionId, pathRef.current);
      lastStatVersionRef.current = undefined;
    }
    if (opts?.refreshTree && treeOpenRef.current) {
      void listingRefetchRef.current();
      void qc.invalidateQueries({ queryKey: ['fs-git-status', sessionId] });
    }
    if (!target) return;
    if (previewKindRef.current === 'git-diff') {
      void qc.invalidateQueries({ queryKey: ['fs-git-diff', sessionId, target] });
      return;
    }
    if (shouldFetchTextRef.current) {
      void fileRefetchRef.current();
    }
    if (isMediaPreviewPath(target)) {
      setMediaVersion(v => v + 1);
      if (isSvgFilePath(target) && !shouldFetchTextRef.current) {
        void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, target], refetchType: 'none' });
      }
    }
    if (isHtmlFilePath(target)) {
      setHtmlReloadNonce(n => n + 1);
    }
  }, [disabledReason, qc, sessionId]);

  const applyDetectedChange = useCallback((
    reason: 'tool_result' | 'external',
    opts: { refreshSelected: boolean; refreshListing: boolean; forceClearEtag?: boolean }
  ) => {
    if (disabledReason) return;
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (opts.refreshListing && treeOpenRef.current) {
      if (activeRef.current && !hidden) {
        if (opts.forceClearEtag) clearFsEtagCache(sessionId, pathRef.current);
        void listingRefetchRef.current();
      } else {
        pendingAutoRefreshRef.current.listing = true;
      }
    }

    const target = selectedRef.current;
    if (!opts.refreshSelected || !target) return;
    const decision = shouldAutoApplyFileRefresh({
      isDirty: hasUnsavedChangesRef.current,
      active: activeRef.current,
      hidden
    });
    if (decision === 'defer_dirty') {
      setExternalUpdatePending(true);
      onExternalChangeDetectedRef.current?.({ path: target, reason });
      return;
    }
    if (decision === 'defer_inactive') {
      pendingAutoRefreshRef.current.file = true;
      pendingAutoRefreshRef.current.reason = reason;
      return;
    }

    if (opts.forceClearEtag) {
      clearFsEtagCache(sessionId, target);
      lastStatVersionRef.current = undefined;
    }
    if (shouldFetchTextRef.current) {
      void fileRefetchRef.current();
    }
    if (isMediaPreviewPath(target)) {
      setMediaVersion(v => v + 1);
      if (isSvgFilePath(target) && !shouldFetchTextRef.current) {
        void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, target], refetchType: 'none' });
      }
    }
    if (isHtmlFilePath(target)) {
      setHtmlReloadNonce(n => n + 1);
    }
  }, [disabledReason, qc, sessionId]);

  const probeStatForChanges = useCallback(async (trigger: 'poll' | 'focus' | 'init') => {
    const target = selectedRef.current;
    if (!target || disabledReason || statInFlightRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!activeRef.current) return;

    if (statUnsupportedRef.current) {
      if (trigger === 'focus') {
        applyDetectedChange('external', {
          refreshSelected: shouldFetchTextRef.current,
          refreshListing: treeOpenRef.current
        });
      }
      return;
    }

    statInFlightRef.current = true;
    try {
      const info = await api.fsStat(sessionId, target);
      if (selectedRef.current !== target) return;
      const prevVersion = lastStatVersionRef.current;
      if (prevVersion === undefined) {
        lastStatVersionRef.current = info.version;
        const loaded = textDataRef.current;
        if (!fileIsFetchingRef.current && loaded && info.kind === 'file' && (
          (loaded.mtime && loaded.mtime !== info.mtime)
          || loaded.size !== info.size
        )) {
          applyDetectedChange('external', { refreshSelected: true, refreshListing: false });
        }
        return;
      }
      if (info.version !== prevVersion) {
        lastStatVersionRef.current = info.version;
        applyDetectedChange('external', { refreshSelected: true, refreshListing: treeOpenRef.current });
      } else if (trigger === 'focus' && treeOpenRef.current) {
        void listingRefetchRef.current();
      }
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 404) {
        const code = (error as { code?: string })?.code;
        if (code !== 'PATH_NOT_FOUND') {
          statUnsupportedRef.current = true;
        } else if (lastStatVersionRef.current !== undefined && shouldFetchTextRef.current && !hasUnsavedChangesRef.current) {
          lastStatVersionRef.current = undefined;
          void fileRefetchRef.current();
        }
      }
    } finally {
      statInFlightRef.current = false;
    }
  }, [applyDetectedChange, disabledReason, sessionId]);

  // 切换目标文件或会话时重置外部变更基线与待刷新状态。
  useEffect(() => {
    lastStatVersionRef.current = undefined;
    setExternalUpdatePending(false);
    pendingAutoRefreshRef.current.file = false;
  }, [sessionId, selected]);

  useEffect(() => {
    statUnsupportedRef.current = false;
  }, [sessionId]);

  // 复用右栏单个文件预览 Tab：每次点击新文件/行号或重复点击同一文件链接（previewNonce 递增）时，
  // 不仅同步路径与行号跳转定位，还立即重新拉取最新文件内容与媒体缓存击穿版本。
  const prevPreviewSigRef = useRef(
    `${initialPath ?? ''}\0${targetLine ?? ''}\0${targetEndLine ?? ''}\0${previewNonce ?? ''}\0${cwd}`
  );
  useEffect(() => {
    const sig = `${initialPath ?? ''}\0${targetLine ?? ''}\0${targetEndLine ?? ''}\0${previewNonce ?? ''}\0${cwd}`;
    if (sig === prevPreviewSigRef.current) return;
    prevPreviewSigRef.current = sig;
    if (!initialPath) return;

    const nextPreview = filePreviewPath(initialPath, cwd);
    const nextWorkspace = workspacePreviewPath(initialPath, cwd);
    const nextViewMode: 'preview' | 'source' =
      nextPreview && (isMarkdownFilePath(nextPreview) || isHtmlFilePath(nextPreview) || isCsvFilePath(nextPreview)) && targetLine ? 'source' : 'preview';
    const sameTarget = Boolean(nextPreview && nextPreview === selectedRef.current);

    if (sameTarget && hasUnsavedChangesRef.current) {
      setActiveLine(targetLine);
      setActiveEndLine(targetEndLine);
      setTreeOpen(false);
      setExternalUpdatePending(true);
      onExternalChangeDetectedRef.current?.({ path: nextPreview!, reason: 'reopen' });
      return;
    }

    const currentWillFetchText = shouldFetchTextRef.current;
    const nextWillFetchText = needsTextFetch(nextPreview, nextViewMode, disabledReason);
    const sameQueryEnabled = sameTarget && currentWillFetchText && nextWillFetchText && !showHiddenRef.current;

    setSelected(nextPreview);
    setPreviewKind('file');
    setBrowsedTreeInMobile(mobileOrigin !== 'direct-link');
    if (nextWorkspace) {
      setPath(splitPath(nextWorkspace).slice(0, -1).join('/'));
    }
    setActiveLine(targetLine);
    setActiveEndLine(targetEndLine);
    setViewMode(nextViewMode);
    setTreeOpen(false);
    setLightboxOpen(false);
    setShowHidden(false);
    setReturnDir(undefined);
    setExternalUpdatePending(false);

    if (!nextPreview || disabledReason) return;
    clearFsEtagCache(sessionId, nextPreview);
    lastStatVersionRef.current = undefined;
    if (sameQueryEnabled) {
      void fileRefetchRef.current();
    } else if (nextWillFetchText) {
      void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, nextPreview] });
    }
    if (isMediaPreviewPath(nextPreview)) {
      setMediaVersion(v => v + 1);
      if (isSvgFilePath(nextPreview) && !nextWillFetchText) {
        void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, nextPreview], refetchType: 'none' });
      }
    }
    if (isHtmlFilePath(nextPreview)) {
      setHtmlReloadNonce(n => n + 1);
    }
  }, [initialPath, targetLine, targetEndLine, previewNonce, cwd, sessionId, disabledReason, mobileOrigin, qc]);

  // 订阅会话 SSE 文件修改类 tool_result 通知：合并短时高频写入，立即平滑刷新受影响的预览与文件树。
  useEffect(() => {
    if (disabledReason) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingSelected = false;
    let pendingListing = false;

    const unsubscribe = subscribeSessionFileMutation(mutation => {
      const impact = doesMutationAffectTarget(mutation, {
        sessionId,
        cwd,
        selectedPath: selectedRef.current,
        selectedIsDirectory: isDirectoryRef.current,
        listingDir: pathRef.current,
        treeOpen: treeOpenRef.current
      });
      if (!impact.refreshSelected && !impact.refreshListing) return;
      if (impact.refreshSelected) pendingSelected = true;
      if (impact.refreshListing) pendingListing = true;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        const refreshSelected = pendingSelected;
        const refreshListing = pendingListing;
        pendingSelected = false;
        pendingListing = false;
        applyDetectedChange('tool_result', {
          refreshSelected,
          refreshListing,
          forceClearEtag: true
        });
      }, TOOL_REFRESH_THROTTLE_MS);
    });

    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [applyDetectedChange, cwd, disabledReason, sessionId]);

  // 前台可见时进行轻量 /fs/stat 探测与窗口聚焦/可见性校验，覆盖外部编辑器与终端修改。
  useEffect(() => {
    if (!active || disabledReason || !selected) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    if (!pendingAutoRefreshRef.current.file) {
      void probeStatForChanges('init');
    }

    const onFocus = () => {
      void probeStatForChanges('focus');
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (pendingAutoRefreshRef.current.file || pendingAutoRefreshRef.current.listing) {
        const pending = pendingAutoRefreshRef.current;
        pendingAutoRefreshRef.current = { file: false, listing: false, reason: 'external' };
        applyDetectedChange(pending.reason, {
          refreshSelected: pending.file,
          refreshListing: pending.listing,
          forceClearEtag: pending.reason === 'tool_result'
        });
        return;
      }
      void probeStatForChanges('focus');
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const interval = pollIntervalMs > 0
      ? window.setInterval(() => {
          void probeStatForChanges('poll');
        }, pollIntervalMs)
      : undefined;

    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [active, applyDetectedChange, disabledReason, pollIntervalMs, probeStatForChanges, selected]);

  // 副屏由隐藏切回激活态，或编辑态草稿保存后恢复 clean 时，补放被暂存的刷新。
  const prevActiveRef = useRef(active);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active || disabledReason) return;
    if (pendingAutoRefreshRef.current.file || pendingAutoRefreshRef.current.listing) {
      const pending = pendingAutoRefreshRef.current;
      pendingAutoRefreshRef.current = { file: false, listing: false, reason: 'external' };
      applyDetectedChange(pending.reason, {
        refreshSelected: pending.file,
        refreshListing: pending.listing,
        forceClearEtag: pending.reason === 'tool_result'
      });
      return;
    }
    if (!wasActive && selectedRef.current) {
      void probeStatForChanges('focus');
    }
  }, [active, applyDetectedChange, disabledReason, probeStatForChanges]);

  useEffect(() => {
    if (!hasUnsavedChanges && externalUpdatePending) {
      setExternalUpdatePending(false);
      reloadCurrentPreview({ force: true, refreshTree: false });
    }
  }, [externalUpdatePending, hasUnsavedChanges, reloadCurrentPreview]);

  const openDirectory = useCallback((dirPath: string) => {
    const sameTarget = dirPath === selectedRef.current;
    setSelected(dirPath);
    setReturnDir(undefined);
    setActiveLine(undefined);
    setActiveEndLine(undefined);
    setViewMode('preview');
    setLightboxOpen(false);
    setExternalUpdatePending(false);
    if (disabledReason) return;
    clearFsEtagCache(sessionId, dirPath);
    lastStatVersionRef.current = undefined;
    if (sameTarget && shouldFetchTextRef.current) {
      void fileRefetchRef.current();
    } else {
      void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, dirPath] });
    }
  }, [disabledReason, qc, sessionId]);

  const handleSelectFileEntry = useCallback((
    entryPath: string,
    opts?: { fromDir?: string; keepViewModeOnSame?: boolean; collapseTreeOnMobile?: boolean; initialPreviewKind?: 'file' | 'git-diff' }
  ) => {
    const sameTarget = entryPath === selectedRef.current;
    if (sameTarget && hasUnsavedChangesRef.current) {
      setExternalUpdatePending(true);
      onExternalChangeDetectedRef.current?.({ path: entryPath, reason: 'reopen' });
      return;
    }

    const nextPreviewKind = opts?.initialPreviewKind ?? 'file';
    const nextViewMode: 'preview' | 'source' = sameTarget && opts?.keepViewModeOnSame
      ? viewModeRef.current
      : 'preview';
    const currentWillFetchText = shouldFetchTextRef.current;
    const nextWillFetchText = nextPreviewKind === 'file' && needsTextFetch(entryPath, nextViewMode, disabledReason);
    const sameQueryEnabled = sameTarget && currentWillFetchText && nextWillFetchText;

    if (treePaneRef.current) {
      treeScrollTopRef.current = treePaneRef.current.scrollTop;
    }

    setSelected(entryPath);
    setPreviewKind(nextPreviewKind);
    setReturnDir(opts?.fromDir);
    setActiveLine(undefined);
    setActiveEndLine(undefined);
    if (!sameTarget || !opts?.keepViewModeOnSame) {
      setViewMode('preview');
    }
    setLightboxOpen(false);
    setExternalUpdatePending(false);
    if (opts?.collapseTreeOnMobile && (mobileMode || (typeof window !== 'undefined' && window.innerWidth < 768))) {
      setTreeOpen(false);
    }

    if (disabledReason) return;
    clearFsEtagCache(sessionId, entryPath);
    lastStatVersionRef.current = undefined;
    if (nextPreviewKind === 'git-diff') {
      void qc.invalidateQueries({ queryKey: ['fs-git-diff', sessionId, entryPath] });
    } else if (sameQueryEnabled) {
      void fileRefetchRef.current();
    } else if (nextWillFetchText) {
      void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, entryPath] });
    }
    if (nextPreviewKind === 'file' && isMediaPreviewPath(entryPath)) {
      setMediaVersion(v => v + 1);
      if (isSvgFilePath(entryPath) && !nextWillFetchText) {
        void qc.invalidateQueries({ queryKey: ['fs-read', sessionId, entryPath], refetchType: 'none' });
      }
    }
    if (nextPreviewKind === 'file' && isHtmlFilePath(entryPath)) {
      setHtmlReloadNonce(n => n + 1);
    }
  }, [disabledReason, mobileMode, qc, sessionId]);

  const openFileFromDirectory = useCallback((filePath: string, fromDir: string) => {
    handleSelectFileEntry(filePath, { fromDir });
  }, [handleSelectFileEntry]);

  const openFileEntryContextMenu = useCallback((
    entryPath: string,
    isDir: boolean,
    name: string,
    point: ContextMenuPoint,
    event: React.MouseEvent
  ) => {
    if (disabledReason) return;
    if (shouldBypassEvent({ shiftKey: event.shiftKey, target: event.target })) return;
    event.preventDefault();
    const isPdf = !isDir && /\.pdf$/i.test(name);
    const entries = buildFilePathMenuEntries({
      target: { path: entryPath, isDirectory: isDir, source: 'explicit' },
      cwd,
      locale,
      canOpenLocally: true,
      openers: systemOpeners.data,
      preferredOpenerId,
      onRefreshOpeners: () => { void qc.invalidateQueries({ queryKey: SYSTEM_OPENERS_QUERY_KEY }); },
      onOpenPaperReader:
        isPdf && paperReadingAllowed
          ? () => useDockStore.getState().openPaperReader({
              sessionId,
              filePath: entryPath,
              title: name.replace(/\.pdf$/i, '')
            })
          : undefined,
      onPreviewInPanel: !isPdf
        ? () => {
            if (isDir) {
              openDirectory(entryPath);
            } else {
              handleSelectFileEntry(entryPath);
            }
          }
        : undefined,
      downloadUrl: !isDir ? api.fsDownloadUrl(sessionId, entryPath) : undefined,
      downloadFilename: !isDir ? name : undefined
    });
    openMenu({
      id: `file-tree-${entryPath}`,
      ariaLabel: L(`${name} 的文件操作`, `File actions for ${name}`),
      testId: 'file-explorer-context-menu',
      point,
      entries
    });
  }, [disabledReason, shouldBypassEvent, cwd, locale, systemOpeners.data, preferredOpenerId, qc, paperReadingAllowed, sessionId, openMenu, L, openDirectory, handleSelectFileEntry]);

  const previewModeLabel = selectedIsMarkdown
    ? L('渲染', 'Rendered')
    : selectedIsCsv
      ? L('表格', 'Table')
      : canFormatJson
        ? L('格式化', 'Pretty')
        : L('预览', 'Preview');
  const gitChangeCount = gitStatus.data?.entries.length ?? 0;
  const mobileHeaderTitle = treeOpen
    ? (segments.at(-1) ?? L('工作区文件', 'Workspace files'))
    : (selectedName ?? L('文件预览', 'File Preview'));

  return <div
    data-testid="file-explorer-panel"
    data-mobile-mode={mobileMode ? 'true' : undefined}
    className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-white"
  >
    {mobileMode ? (
      <>
        <header
          data-testid="mobile-files-topbar"
          className="ui-phone-topbar flex shrink-0 items-center gap-1 border-b border-zinc-200 bg-white px-2"
        >
          {treeOpen ? (
            <>
              {onClose ? (
                <button
                  type="button"
                  data-testid="mobile-push-back"
                  onClick={onClose}
                  className="inline-flex h-11 shrink-0 items-center gap-0.5 rounded-lg px-2 text-[14px] font-medium text-zinc-700 transition-colors active:bg-zinc-100"
                >
                  <ChevronLeft size={18} />
                  <span>{L('对话', 'Chat')}</span>
                </button>
              ) : <span className="w-11 shrink-0" />}
              <div className="min-w-0 flex-1 truncate px-1 text-center text-[15px] font-semibold text-zinc-900">
                {mobileHeaderTitle}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {selected && !disabledReason && (
                  <button
                    type="button"
                    data-testid="mobile-tree-return-preview"
                    onClick={() => setTreeOpen(false)}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 text-[12px] font-medium text-zinc-800 transition-colors active:bg-zinc-100"
                  >
                    <Eye size={13} />
                    <span>{L('预览', 'Preview')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={Boolean(disabledReason)}
                  onClick={() => reloadCurrentPreview({ force: true, refreshTree: true })}
                  aria-label={L('刷新文件', 'Refresh files')}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors active:bg-zinc-100 active:text-zinc-900 disabled:opacity-40"
                >
                  <RefreshCw size={16} className={listing.isFetching || gitStatus.isFetching ? 'animate-spin' : undefined} />
                </button>
              </div>
            </>
          ) : (
            <>
              {mobileOrigin === 'direct-link' && !browsedTreeInMobile && onClose ? (
                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    data-testid="mobile-push-back"
                    onClick={onClose}
                    className="inline-flex h-11 shrink-0 items-center gap-0.5 rounded-lg px-2 text-[14px] font-medium text-zinc-700 transition-colors active:bg-zinc-100"
                  >
                    <ChevronLeft size={18} />
                    <span>{L('对话', 'Chat')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="mobile-preview-open-tree"
                    disabled={Boolean(disabledReason)}
                    onClick={() => {
                      setBrowsedTreeInMobile(true);
                      setTreeOpen(true);
                    }}
                    aria-label={L('浏览工作区文件', 'Browse workspace files')}
                    className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors active:bg-zinc-100 active:text-zinc-900 disabled:opacity-40"
                  >
                    <PanelLeftOpen size={17} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="mobile-preview-back-to-tree"
                  onClick={() => setTreeOpen(true)}
                  className="inline-flex h-11 shrink-0 items-center gap-0.5 rounded-lg px-2 text-[14px] font-medium text-zinc-700 transition-colors active:bg-zinc-100"
                >
                  <ChevronLeft size={18} />
                  <span>{L('文件', 'Files')}</span>
                </button>
              )}
              <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 px-1">
                {isDirectory && <FolderIcon size={14} className="shrink-0 text-amber-500" />}
                <span className="truncate font-mono text-[13.5px] font-semibold text-zinc-900" title={selected ?? L('文件预览', 'File Preview')}>
                  {mobileHeaderTitle}
                </span>
                {lineBadge && (
                  <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-amber-800">
                    {lineBadge}
                  </span>
                )}
              </div>
              {onClose ? (
                <button
                  type="button"
                  data-testid="mobile-preview-close"
                  onClick={onClose}
                  aria-label={L('关闭预览', 'Close preview')}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors active:bg-zinc-100 active:text-zinc-900"
                >
                  <X size={18} />
                </button>
              ) : <span className="w-11 shrink-0" />}
            </>
          )}
        </header>

        {!treeOpen && selected && !isDirectory && !disabledReason && (
          <div
            data-testid="mobile-preview-actionbar"
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-100 bg-zinc-50/70 px-3 py-1.5 text-[12px]"
          >
            {canToggleMode && (
              <div className="flex shrink-0 rounded-lg border border-zinc-200 bg-white p-0.5" role="group" aria-label={L('视图模式', 'View mode')}>
                <button
                  type="button"
                  onClick={() => setViewMode('preview')}
                  aria-pressed={viewMode === 'preview'}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium transition-colors ${viewMode === 'preview' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                >
                  {selectedIsCsv ? <Table2 size={12} /> : <Eye size={12} />}
                  <span>{previewModeLabel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('source')}
                  aria-pressed={viewMode === 'source'}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium transition-colors ${viewMode === 'source' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                >
                  <Code2 size={12} />
                  <span>{L('源码', 'Source')}</span>
                </button>
              </div>
            )}
            {canToggleGitDiff && (
              <div className="flex shrink-0 rounded-lg border border-zinc-200 bg-white p-0.5" role="group" aria-label={L('变更对比', 'Diff view')}>
                <button
                  type="button"
                  data-testid="file-git-diff-btn"
                  onClick={() => setPreviewKind('git-diff')}
                  aria-pressed={previewKind === 'git-diff'}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium transition-colors ${previewKind === 'git-diff' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                >
                  <FileDiff size={12} />
                  <span>{L('变更', 'Diff')}</span>
                </button>
                <button
                  type="button"
                  data-testid="file-full-view-btn"
                  onClick={() => setPreviewKind('file')}
                  aria-pressed={previewKind === 'file'}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium transition-colors ${previewKind === 'file' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                >
                  <FileText size={12} />
                  <span>{L('原文件', 'Full')}</span>
                </button>
              </div>
            )}
            {selectedIsPdf && paperReadingAllowed && (
              <button
                type="button"
                data-testid="files-open-paper-reader"
                onClick={() => useDockStore.getState().openPaperReader({
                  sessionId,
                  filePath: selected,
                  title: selectedName?.replace(/\.pdf$/i, '')
                })}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-blue-600 px-2.5 text-[11.5px] font-medium text-white transition-colors active:bg-blue-700"
              >
                <BookOpen size={12} />
                <span>{L('阅读模式', 'Reading Mode')}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="file-copy-path-btn"
              onClick={() => void handleCopySelectedPath()}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 transition-colors active:bg-zinc-100"
            >
              {pathCopied ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
              <span>{pathCopied ? L('已复制', 'Copied') : L('复制路径', 'Copy path')}</span>
            </button>
            {downloadUrl && (
              <a
                href={downloadUrl}
                download={selectedName ?? 'file'}
                aria-label={L('下载文件', 'Download file')}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 transition-colors active:bg-zinc-100"
              >
                <Download size={12} />
                <span>{L('下载', 'Download')}</span>
              </a>
            )}
            <button
              type="button"
              onClick={() => {
                if (hasUnsavedChanges && selected) {
                  setExternalUpdatePending(true);
                  onExternalChangeDetected?.({ path: selected, reason: 'reopen' });
                  return;
                }
                reloadCurrentPreview({ force: true, refreshTree: false });
              }}
              aria-label={L('刷新文件', 'Refresh files')}
              className="ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-white text-zinc-500 transition-colors active:bg-zinc-100"
            >
              <RefreshCw size={12.5} className={file.isFetching ? 'animate-spin' : undefined} />
            </button>
          </div>
        )}
      </>
    ) : (
      <div className="flex h-10 shrink-0 items-center gap-1.5 overflow-hidden border-b border-zinc-200 px-2.5 text-[12px]">
        {/* 移动端单栏返回栏（非 mobileMode 窄屏兜底） */}
        {onClose && (
          <button
            type="button"
            onClick={() => {
              if (treeOpen && selected) setTreeOpen(false);
              else onClose();
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 lg:hidden"
          >
            <ArrowLeft size={14} />
            <span>{treeOpen && selected ? L('返回预览', 'Back to preview') : L('返回', 'Back')}</span>
          </button>
        )}
        <HoverTooltip content={treeOpen ? L('收起文件树', 'Collapse file tree') : L('展开文件树', 'Expand file tree')}>
          <button
            type="button"
            disabled={Boolean(disabledReason)}
            onClick={() => setTreeOpen(open => !open)}
            aria-label={treeOpen ? L('收起文件树', 'Collapse file tree') : L('展开文件树', 'Expand file tree')}
            aria-pressed={treeOpen}
            className={`grid h-7 w-7 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-40 ${treeOpen ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
          >
            {treeOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
          </button>
        </HoverTooltip>

        {/* 文件名或面包屑 */}
        {treeOpen ? (
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[12px] text-zinc-500">
            <button type="button" onClick={() => setPath('')} className="shrink-0 rounded px-1 py-0.5 font-mono hover:bg-zinc-100">~</button>
            {segments.map((segment, index) => (
              <span key={index} className="flex min-w-0 shrink-0 items-center gap-0.5">
                <ChevronRight size={10} className="shrink-0 text-zinc-300" />
                <button
                  type="button"
                  onClick={() => setPath(joinPath(segments.slice(0, index + 1)))}
                  title={segment}
                  className="max-w-28 truncate rounded px-1 py-0.5 font-mono hover:bg-zinc-100"
                >
                  {segment}
                </button>
              </span>
            ))}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {returnDir && !isDirectory && (
              <button
                type="button"
                onClick={() => openDirectory(returnDir)}
                data-testid="back-to-directory-btn"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-1.5 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
              >
                <ArrowLeft size={11} />
                <span>{L('目录', 'Files')}</span>
              </button>
            )}
            {isDirectory && <FolderIcon size={13} className="shrink-0 text-amber-500" />}
            <span className="truncate font-mono text-[12px] font-medium text-zinc-700" title={selected ?? L('文件预览', 'File Preview')}>
              {selectedName ?? L('文件预览', 'File Preview')}
            </span>
            {lineBadge && (
              <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800">
                {lineBadge}
              </span>
            )}
          </div>
        )}

        {/* 右侧操作：PDF 伴读入口、Diff/原文件、渲染与源码切换、复制路径、下载、刷新 */}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {selectedIsPdf && selected && !disabledReason && paperReadingAllowed && (
            <button
              type="button"
              data-testid="files-open-paper-reader"
              onClick={() => useDockStore.getState().openPaperReader({
                sessionId,
                filePath: selected,
                title: selectedName?.replace(/\.pdf$/i, '')
              })}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-blue-600 px-2 text-[11.5px] font-medium text-white transition-colors hover:bg-blue-700"
            >
              <BookOpen size={12} />
              <span>{L('阅读模式', 'Reading Mode')}</span>
            </button>
          )}
          {canToggleGitDiff && (
            <div className="flex rounded-md border border-zinc-200 bg-zinc-50 p-0.5" role="group" aria-label={L('变更对比', 'Diff view')}>
              <button
                type="button"
                data-testid="file-git-diff-btn"
                onClick={() => setPreviewKind('git-diff')}
                aria-pressed={previewKind === 'git-diff'}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors ${previewKind === 'git-diff' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
              >
                <FileDiff size={11} />
                <span>{L('变更', 'Diff')}</span>
              </button>
              <button
                type="button"
                data-testid="file-full-view-btn"
                onClick={() => setPreviewKind('file')}
                aria-pressed={previewKind === 'file'}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors ${previewKind === 'file' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
              >
                <FileText size={11} />
                <span>{L('文件', 'File')}</span>
              </button>
            </div>
          )}
          {canToggleMode && (
            <div className="flex rounded-md border border-zinc-200 bg-zinc-50 p-0.5" role="group" aria-label={L('视图模式', 'View mode')}>
              <button
                type="button"
                onClick={() => setViewMode('preview')}
                aria-pressed={viewMode === 'preview'}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors ${viewMode === 'preview' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
              >
                {selectedIsCsv ? <Table2 size={11} /> : <Eye size={11} />}
                <span>{previewModeLabel}</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('source')}
                aria-pressed={viewMode === 'source'}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors ${viewMode === 'source' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
              >
                <Code2 size={11} />
                <span>{L('源码', 'Source')}</span>
              </button>
            </div>
          )}
          {selected && !isDirectory && !disabledReason && (
            <HoverTooltip content={pathCopied ? L('已复制路径', 'Path copied') : L('复制文件路径', 'Copy file path')}>
              <button
                type="button"
                data-testid="file-copy-path-btn"
                onClick={() => void handleCopySelectedPath()}
                aria-label={pathCopied ? L('已复制路径', 'Path copied') : L('复制文件路径', 'Copy file path')}
                className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
              >
                {pathCopied ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} />}
              </button>
            </HoverTooltip>
          )}
          {downloadUrl && !disabledReason && (
            <HoverTooltip content={L('下载文件', 'Download file')}>
              <a
                href={downloadUrl}
                download={selectedName ?? 'file'}
                aria-label={L('下载文件', 'Download file')}
                className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
              >
                <Download size={13} />
              </a>
            </HoverTooltip>
          )}
          <HoverTooltip content={L('刷新', 'Refresh')}>
            <button
              type="button"
              disabled={Boolean(disabledReason)}
              onClick={() => {
                if (hasUnsavedChanges && selected) {
                  setExternalUpdatePending(true);
                  onExternalChangeDetected?.({ path: selected, reason: 'reopen' });
                  return;
                }
                reloadCurrentPreview({ force: true, refreshTree: treeOpen });
              }}
              aria-label={L('刷新文件', 'Refresh files')}
              className="grid h-7 w-7 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40"
            >
              <RefreshCw size={13} className={file.isFetching || listing.isFetching ? 'animate-spin' : undefined} />
            </button>
          </HoverTooltip>
        </div>
      </div>
    )}

    {disabledReason ? (
      <div className="m-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-5 text-amber-800">
        {disabledReason}
      </div>
    ) : (
      <div className={`grid min-h-0 min-w-0 flex-1 ${treeOpen && !mobileMode ? 'grid-cols-1 md:grid-cols-[minmax(180px,230px)_1fr]' : 'grid-cols-1'}`}>
        {/* 文件树与 Git 变更列表：桌面端在左侧并排；移动端单栏全屏，选文件后切入预览并记住滚动位置 */}
        {treeOpen && (
          <div
            ref={treePaneRef}
            className={`flex min-h-0 min-w-0 flex-col overflow-y-auto bg-zinc-50/50 ${mobileMode ? '' : 'border-r border-zinc-200'}`}
            data-testid="file-tree-pane"
          >
            {/* 顶部搜索框 + 文件 / Git 变更切换 */}
            <div className={`sticky top-0 z-10 flex shrink-0 flex-col gap-2 border-b border-zinc-200/80 bg-zinc-50/95 ${mobileMode ? 'px-3 py-2.5' : 'px-2 py-2'}`}>
              <div className="relative flex items-center">
                <Search size={mobileMode ? 14 : 12.5} className="pointer-events-none absolute left-2.5 text-zinc-400" />
                <input
                  type="text"
                  value={treeSearch}
                  onChange={e => setTreeSearch(e.target.value)}
                  data-testid="file-tree-search"
                  placeholder={treeTab === 'git' ? L('筛选变更文件…', 'Filter changed files…') : L('筛选当前目录…', 'Filter files…')}
                  aria-label={L('搜索工作区文件', 'Search workspace files')}
                  className={`w-full rounded-lg border border-zinc-200 bg-white pr-7 text-zinc-800 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none ${mobileMode ? 'h-9 pl-8 text-[13.5px]' : 'h-7 pl-7 text-[11.5px]'}`}
                />
                {treeSearch && (
                  <button
                    type="button"
                    onClick={() => setTreeSearch('')}
                    aria-label={L('清空搜索', 'Clear search')}
                    className="absolute right-1.5 grid h-6 w-6 place-items-center rounded text-zinc-400 hover:text-zinc-700"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {gitStatus.data?.isGitRepo && (
                <div
                  role="tablist"
                  aria-label={L('文件视图切换', 'File tree tabs')}
                  className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-200 bg-zinc-100/80 p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    data-testid="file-tree-tab-files"
                    aria-selected={treeTab === 'files'}
                    onClick={() => setTreeTab('files')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md font-medium transition-colors ${mobileMode ? 'h-8 text-[13px]' : 'h-6 text-[11px]'} ${treeTab === 'files' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
                  >
                    <FolderIcon size={mobileMode ? 13 : 11} />
                    <span>{L('文件', 'Files')}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="file-tree-tab-git"
                    aria-selected={treeTab === 'git'}
                    onClick={() => setTreeTab('git')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md font-medium transition-colors ${mobileMode ? 'h-8 text-[13px]' : 'h-6 text-[11px]'} ${treeTab === 'git' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}
                  >
                    <GitBranch size={mobileMode ? 13 : 11} />
                    <span>{L('变更', 'Changes')}</span>
                    {gitChangeCount > 0 && (
                      <span className="rounded-full bg-amber-500/15 px-1.5 py-0.2 font-mono text-[10.5px] tabular-nums text-amber-700 dark:text-amber-300">
                        {gitChangeCount}
                      </span>
                    )}
                  </button>
                </div>
              )}

              {mobileMode && treeTab === 'files' && (
                <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto text-[12px] text-zinc-500" data-testid="mobile-file-breadcrumbs">
                  <button
                    type="button"
                    onClick={() => setPath('')}
                    className="shrink-0 rounded-md px-1.5 py-1 font-mono text-zinc-700 active:bg-zinc-200/70"
                  >
                    ~
                  </button>
                  {segments.map((segment, index) => (
                    <span key={index} className="flex shrink-0 items-center gap-0.5">
                      <ChevronRight size={11} className="shrink-0 text-zinc-300" />
                      <button
                        type="button"
                        onClick={() => setPath(joinPath(segments.slice(0, index + 1)))}
                        className="max-w-36 truncate rounded-md px-1.5 py-1 font-mono text-zinc-700 active:bg-zinc-200/70"
                      >
                        {segment}
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {treeTab === 'git' && gitStatus.data?.isGitRepo ? (
              <div className="flex-1 py-1" data-testid="file-tree-git-list">
                {gitStatus.data.branch && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 font-mono text-[11px] text-zinc-500">
                    <GitBranch size={11} className="shrink-0 text-zinc-400" />
                    <span className="truncate">{gitStatus.data.branch}</span>
                  </div>
                )}
                {gitStatus.isLoading && <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-zinc-400"><Spinner size={12} />{L('读取变更…', 'Loading changes…')}</div>}
                {!gitStatus.isLoading && gitStatus.data.entries.length === 0 && (
                  <div className="px-3 py-6 text-center text-[12.5px] text-zinc-400">
                    {L('工作区干净，暂无未提交变更', 'Working tree clean')}
                  </div>
                )}
                {!gitStatus.isLoading && gitStatus.data.entries.length > 0 && filteredGitEntries.length === 0 && (
                  <div className="px-3 py-6 text-center text-[12.5px] text-zinc-400">
                    {L('未找到匹配的变更文件', 'No matching changed files')}
                  </div>
                )}
                {filteredGitEntries.map(entry => {
                  const badge = gitStatusBadge(entry.status);
                  const parts = splitPath(entry.path);
                  const fileName = parts.at(-1) ?? entry.path;
                  const dirPrefix = parts.slice(0, -1).join('/');
                  const activeRow = selected === entry.path && previewKind === 'git-diff';
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      data-testid="git-changed-file-row"
                      onClick={() => handleSelectFileEntry(entry.path, { collapseTreeOnMobile: true, initialPreviewKind: 'git-diff' })}
                      className={`flex w-full items-center gap-2.5 text-left transition-colors ${mobileMode ? 'min-h-[46px] px-3.5 py-2 text-[14px]' : 'px-3 py-1.5 text-[12px]'} ${activeRow ? 'bg-zinc-200/70 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100'}`}
                    >
                      <span className={`grid h-5 w-5 shrink-0 place-items-center rounded font-mono text-[10.5px] font-semibold ${badge.cls}`}>
                        {badge.label}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono font-medium text-zinc-800">{fileName}</div>
                        {dirPrefix && <div className="truncate font-mono text-[11px] text-zinc-400">{dirPrefix}</div>}
                      </div>
                      <ChevronRight size={13} className="shrink-0 text-zinc-300" />
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex-1 py-1">
                {segments.length > 0 && (
                  <button
                    type="button"
                    data-testid="file-tree-parent-btn"
                    onClick={() => setPath(joinPath(segments.slice(0, -1)))}
                    className={`flex w-full items-center gap-2 text-left text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 ${mobileMode ? 'min-h-[44px] px-3.5 py-2 text-[13.5px]' : 'px-3 py-1.5 text-[12px]'}`}
                  >
                    <ArrowUp size={mobileMode ? 15 : 13} className="shrink-0" />
                    <span className="font-mono">..</span>
                    <span className="text-[11.5px] text-zinc-400">{L('返回上级', 'Parent folder')}</span>
                  </button>
                )}
                {listing.isLoading && <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-zinc-400"><Spinner size={12} />{L('读取中…', 'Loading…')}</div>}
                {listing.error && <div className="px-3 py-2 text-[12px] leading-4 text-red-600">{listing.error.message}</div>}
                {listing.data && !listing.data.entries.length && <div className="px-3 py-4 text-center text-[12px] text-zinc-400">{L('空目录', 'Empty directory')}</div>}
                {listing.data && listing.data.entries.length > 0 && filteredListEntries.length === 0 && (
                  <div className="px-3 py-4 text-center text-[12px] text-zinc-400">{L('未找到匹配文件', 'No matching files')}</div>
                )}
                {filteredListEntries.map(entry => {
                  const entryPath = joinPath([...segments, entry.name]);
                  const entryGit = gitEntryMap.get(entryPath);
                  return (
                    <FileRow
                      key={entry.name}
                      entry={entry}
                      active={selected === entryPath}
                      mobileMode={mobileMode}
                      gitStatus={entryGit?.status}
                      onContextMenu={event =>
                        openFileEntryContextMenu(
                          entryPath,
                          entry.type === 'dir',
                          entry.name,
                          { x: event.clientX, y: event.clientY },
                          event
                        )
                      }
                      onOpen={() => {
                        if (entry.type === 'dir') {
                          setTreeSearch('');
                          if (entryPath === path) {
                            clearFsEtagCache(sessionId, entryPath);
                            void listing.refetch();
                          } else {
                            setPath(entryPath);
                          }
                        } else {
                          handleSelectFileEntry(entryPath, { keepViewModeOnSame: true, collapseTreeOnMobile: true });
                        }
                      }}
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 预览区：移动端当 treeOpen=true 时隐藏，避免被挤压 */}
        <div
          className={`min-h-0 min-w-0 flex-col overflow-auto bg-white ${treeOpen ? (mobileMode ? 'hidden' : 'hidden md:flex') : 'flex'}`}
          data-testid="file-preview-pane"
        >
          {externalUpdatePending && hasUnsavedChanges && selected && (
            <div
              data-testid="file-preview-dirty-banner"
              role="status"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-800"
            >
              <span className="min-w-0 flex-1 leading-4">
                {L('文件已在外部更新；当前有未保存改动，已暂停自动刷新', 'File changed on disk; auto-refresh paused to protect unsaved edits')}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid="file-preview-dirty-reload"
                  onClick={() => {
                    setExternalUpdatePending(false);
                    onReloadFromDisk?.(selected);
                    reloadCurrentPreview({ force: true, refreshTree: treeOpen });
                  }}
                  className="rounded border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100"
                >
                  {L('加载最新内容', 'Reload latest')}
                </button>
                <button
                  type="button"
                  data-testid="file-preview-dirty-dismiss"
                  onClick={() => setExternalUpdatePending(false)}
                  className="rounded px-1.5 py-0.5 text-[11px] text-amber-700 transition-colors hover:bg-amber-100/70"
                >
                  {L('忽略', 'Dismiss')}
                </button>
              </div>
            </div>
          )}
          {initialPath && !previewPath ? (
            <div className="p-4 text-[12px] leading-5 text-red-600">{L('文件不在当前会话可预览范围内：', "File is outside this session's previewable scope:")}{initialPath}</div>
          ) : !selected ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-[12px] text-zinc-400">
              <span>{L('选择文件预览（文本、HTML、CSV、Diff / 图片、SVG、PDF / 音视频）', 'Select a file to preview (Text, HTML, CSV, Diff / Image, SVG, PDF / Audio & Video)')}</span>
              {!treeOpen && (
                <button
                  type="button"
                  onClick={() => setTreeOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  <PanelLeftOpen size={13} />
                  <span>{L('展开文件树', 'Expand file tree')}</span>
                </button>
              )}
            </div>
          ) : previewKind === 'git-diff' ? (
            <GitDiffViewer
              sessionId={sessionId}
              filePath={selected}
              onOpenFullFile={() => setPreviewKind('file')}
            />
          ) : selectedIsImage && (!selectedIsSvg || viewMode === 'preview') ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto p-4">
              <div className="flex max-h-[calc(100%-32px)] max-w-full items-center justify-center rounded-lg border border-zinc-200 bg-[repeating-conic-gradient(#f4f4f5_0%_25%,#ffffff_0%_50%)] bg-[length:16px_16px] p-3">
                <img
                  ref={el => {
                    if (el) registerImageLightboxTrigger(el, () => setLightboxOpen(true));
                  }}
                  src={rawUrl}
                  alt={selectedName ?? ''}
                  onClick={() => setLightboxOpen(true)}
                  className="max-h-[70vh] max-w-full cursor-zoom-in object-contain"
                />
              </div>
              <div className="max-w-full truncate font-mono text-[12px] text-zinc-500">{selected}</div>
              {lightboxOpen && rawUrl && (
                <SectionErrorBoundary modal scope="image-lightbox" resetKey={rawUrl} onClose={() => setLightboxOpen(false)}>
                  <Suspense fallback={null}>
                    <ImageLightbox src={rawUrl} alt={selectedName} open={lightboxOpen} onClose={() => setLightboxOpen(false)} />
                  </Suspense>
                </SectionErrorBoundary>
              )}
            </div>
          ) : selectedIsPdf ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {mobileMode && paperReadingAllowed && (
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-blue-200/80 bg-blue-50/70 px-3 py-2 text-[12px] text-blue-900 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-200">
                  <span className="min-w-0 truncate">{L('使用 PDF.js 高清阅读模式获得最佳缩放体验', 'Open PDF.js Reading Mode for smooth mobile zoom')}</span>
                  <button
                    type="button"
                    data-testid="mobile-pdf-open-reader-banner"
                    onClick={() => useDockStore.getState().openPaperReader({
                      sessionId,
                      filePath: selected,
                      title: selectedName?.replace(/\.pdf$/i, '')
                    })}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-2.5 text-[11.5px] font-medium text-white"
                  >
                    <BookOpen size={12} />
                    <span>{L('打开阅读器', 'Open reader')}</span>
                  </button>
                </div>
              )}
              <iframe src={rawUrl} title={selectedName ?? L('PDF 预览', 'PDF Preview')} className="min-h-0 w-full flex-1 border-0" />
            </div>
          ) : selectedIsVideo ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto p-4">
              <video
                key={rawUrl}
                src={rawUrl}
                controls
                playsInline
                preload="metadata"
                className="max-h-[75vh] max-w-full rounded-lg bg-black shadow-sm"
              />
              <div className="max-w-full truncate font-mono text-[12px] text-zinc-500">{selected}</div>
            </div>
          ) : selectedIsAudio ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto p-6">
              <audio key={rawUrl} src={rawUrl} controls preload="metadata" className="w-full max-w-md" />
              <div className="max-w-full truncate font-mono text-[12px] text-zinc-500">{selected}</div>
            </div>
          ) : file.isLoading ? (
            <div className="flex items-center gap-2 p-4 text-[12px] text-zinc-400"><Spinner size={12} />{L('读取中…', 'Loading…')}</div>
          ) : file.error ? (
            <div className="m-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700">
              {file.error.message}
            </div>
          ) : dirData ? (
            <DirectoryPreviewView
              dir={dirData}
              cwd={cwd}
              showHidden={showHidden}
              onToggleHidden={() => setShowHidden(value => !value)}
              onOpenDirectory={openDirectory}
              onOpenFile={filePath => openFileFromDirectory(filePath, dirData.path)}
              onContextMenuEntry={(entry, event) =>
                openFileEntryContextMenu(
                  entry.path,
                  entry.kind === 'directory',
                  entry.name,
                  { x: event.clientX, y: event.clientY },
                  event
                )
              }
            />
          ) : textData && selectedIsMarkdown && viewMode === 'preview' ? (
            <div className="min-h-0 min-w-0 flex-1 overflow-auto">
              <div className="truncate border-b border-zinc-100 px-4 py-2 font-mono text-[11px] text-zinc-400" title={selected}>{selected}</div>
              <article className="markdown max-w-[78ch] p-4 text-[13px] leading-6 text-zinc-800">
                <MarkdownContent sessionId={sessionId} showLinkedImageThumbnails={false}>{textData.content}</MarkdownContent>
              </article>
            </div>
          ) : textData && selectedIsHtml && viewMode === 'preview' ? (
            <HtmlFilePreview
              content={textData.content}
              byteSize={textData.size}
              filename={selectedName}
              filePath={selected}
              isolatedTabUrl={htmlPreviewUrl}
              isolatedStaticTabUrl={htmlStaticPreviewUrl}
              reloadNonce={htmlReloadNonce}
              onSwitchToSource={() => setViewMode('source')}
            />
          ) : textData && selectedIsCsv && viewMode === 'preview' ? (
            <CsvTablePreview
              content={textData.content}
              filePath={selected}
              isTsv={selectedIsTsv}
            />
          ) : textData ? (
            <div className="min-h-0 min-w-0 flex-1 overflow-auto">
              <div className="flex items-center justify-between gap-2 border-b border-zinc-100 px-3 py-1.5 font-mono text-[11px] text-zinc-400">
                <span className="truncate" title={selected}>{selected}</span>
                <span className="shrink-0 tabular-nums">{formatSize(textData.size)}</span>
              </div>
              <CodeFileViewer
                content={canFormatJson && viewMode === 'preview' && formattedJson ? formattedJson.formatted : textData.content}
                filename={selectedName}
                targetLine={activeLine}
                targetEndLine={activeEndLine}
                scrollNonce={previewNonce}
              />
            </div>
          ) : null}
        </div>
      </div>
    )}
  </div>;
}

function EntryIcon({ entry }: { entry: FsDirectoryEntry }) {
  if (entry.kind === 'directory') {
    return <FolderIcon size={15} className="shrink-0 text-amber-500" />;
  }
  if (isImageFilePath(entry.name)) {
    return <FileImage size={15} className="shrink-0 text-sky-500" />;
  }
  if (isVideoFilePath(entry.name)) {
    return <FileVideo size={15} className="shrink-0 text-blue-500" />;
  }
  if (isAudioFilePath(entry.name)) {
    return <FileAudio size={15} className="shrink-0 text-emerald-500" />;
  }
  if (isMarkdownFilePath(entry.name)) {
    return <FileText size={15} className="shrink-0 text-blue-500" />;
  }
  if (languageForFilename(entry.name) !== 'plain') {
    return <FileCode2 size={15} className="shrink-0 text-zinc-500" />;
  }
  return <FileIcon size={15} className="shrink-0 text-zinc-400" />;
}

function DirectoryPreviewView({
  dir,
  cwd,
  showHidden,
  onToggleHidden,
  onOpenDirectory,
  onOpenFile,
  onContextMenuEntry
}: {
  dir: FsReadDirectoryResult;
  cwd: string;
  showHidden: boolean;
  onToggleHidden(): void;
  onOpenDirectory(path: string): void;
  onOpenFile(path: string): void;
  onContextMenuEntry(entry: FsDirectoryEntry, event: React.MouseEvent): void;
}) {
  const L = useBi();
  const crumbs = useMemo(() => buildDirectoryBreadcrumbs(dir.path, cwd), [dir.path, cwd]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="directory-preview-view">
      {/* 路径面包屑 + 返回上级 */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-zinc-200 bg-zinc-50/70 px-3 py-2">
        {dir.parentPath && (
          <HoverTooltip content={L("返回上级目录", "Parent directory")}>
            <button
              type="button"
              onClick={() => onOpenDirectory(dir.parentPath!)}
              aria-label={L("返回上级目录", "Parent directory")}
              data-testid="directory-parent-btn"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            >
              <ArrowUp size={13} />
            </button>
          </HoverTooltip>
        )}
        <nav
          aria-label={L("目录路径", "Directory path")}
          data-testid="directory-breadcrumbs"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap text-[12px] text-zinc-500"
        >
          {crumbs.map((crumb, index) => {
            const isLast = index === crumbs.length - 1;
            return (
              <span key={`${crumb.path}:${index}`} className="flex shrink-0 items-center gap-0.5">
                {index > 0 && <ChevronRight size={11} className="shrink-0 text-zinc-300" />}
                {isLast ? (
                  <span className="rounded px-1 py-0.5 font-mono font-medium text-zinc-800" title={dir.absolutePath}>
                    {crumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onOpenDirectory(crumb.path)}
                    title={crumb.path}
                    className="rounded px-1 py-0.5 font-mono transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
                  >
                    {crumb.label}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
      </div>

      {/* 统计栏 + 隐藏文件开关 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-3 py-1.5 text-[11px] text-zinc-500">
        <span className="tabular-nums">
          {dir.truncated ? L(`已展示 ${dir.entries.length} / ${dir.totalCount} 项`, `Showing ${dir.entries.length} / ${dir.totalCount} items`) : L(`共 ${dir.totalCount} 项`, `${dir.totalCount} items`)}
        </span>
        {dir.hiddenCount > 0 && (
          <button
            type="button"
            onClick={onToggleHidden}
            data-testid="toggle-hidden-btn"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
          >
            {showHidden ? <EyeOff size={11} /> : <Eye size={11} />}
            <span>{showHidden ? L("隐藏点文件", "Hide dotfiles") : L(`显示隐藏文件 (${dir.hiddenCount})`, `Show hidden files (${dir.hiddenCount})`)}</span>
          </button>
        )}
      </div>

      {dir.truncated && (
        <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">
          {L(`目录条目较多，仅展示前 ${dir.entries.length} 项（共 ${dir.totalCount} 项）`, `Large directory: showing first ${dir.entries.length} of ${dir.totalCount} items`)}
        </div>
      )}

      {/* 目录项列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {dir.entries.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-[12px] text-zinc-400">
            <span>{L("空目录", "Empty directory")}</span>
            {dir.hiddenCount > 0 && !showHidden && (
              <button
                type="button"
                onClick={onToggleHidden}
                className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
              >
                
                {L("显示", "Show ")} {dir.hiddenCount}  {L("个隐藏项", " hidden item(s)")}
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 py-0.5" data-testid="directory-entry-list">
            {dir.entries.map(entry => (
              <button
                key={entry.path}
                type="button"
                onClick={() => (entry.kind === 'directory' ? onOpenDirectory(entry.path) : onOpenFile(entry.path))}
                onContextMenu={event => onContextMenuEntry(entry, event)}
                title={entry.name}
                data-testid={`directory-entry-${entry.kind}`}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] transition-colors hover:bg-zinc-100/80"
              >
                <EntryIcon entry={entry} />
                <span className="min-w-0 flex-1 truncate font-mono text-zinc-800">{entry.name}</span>
                {entry.kind === 'file' ? (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400">
                    {formatSize(entry.size)}
                  </span>
                ) : (
                  <ChevronRight size={13} className="shrink-0 text-zinc-400" />
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function FileRow({
  entry,
  active,
  mobileMode,
  gitStatus,
  onOpen,
  onContextMenu
}: {
  entry: FsListEntry;
  active: boolean;
  mobileMode?: boolean;
  gitStatus?: FsGitFileStatus;
  onOpen(): void;
  onContextMenu(event: React.MouseEvent): void;
}) {
  const iconSize = mobileMode ? 16 : 13;
  const icon = entry.type === 'dir'
    ? <FolderIcon size={iconSize} className="shrink-0 text-amber-500" />
    : isImageFilePath(entry.name)
      ? <FileImage size={iconSize} className="shrink-0 text-sky-500" />
      : isVideoFilePath(entry.name)
        ? <FileVideo size={iconSize} className="shrink-0 text-blue-500" />
        : isAudioFilePath(entry.name)
          ? <FileAudio size={iconSize} className="shrink-0 text-emerald-500" />
          : isCsvFilePath(entry.name)
            ? <Table2 size={iconSize} className="shrink-0 text-emerald-600" />
            : isMarkdownFilePath(entry.name)
              ? <FileText size={iconSize} className="shrink-0 text-blue-500" />
              : isDiffFilePath(entry.name)
                ? <FileDiff size={iconSize} className="shrink-0 text-amber-600" />
                : languageForFilename(entry.name) !== 'plain'
                  ? <FileCode2 size={iconSize} className="shrink-0 text-zinc-500" />
                  : <FileIcon size={iconSize} className="shrink-0 text-zinc-400" />;
  const badge = gitStatus ? gitStatusBadge(gitStatus) : undefined;
  return (
    <button
      type="button"
      onClick={onOpen}
      onContextMenu={onContextMenu}
      title={entry.name}
      data-testid={entry.type === 'dir' ? 'file-tree-dir-row' : 'file-tree-file-row'}
      className={`flex w-full items-center gap-2.5 text-left transition-colors ${mobileMode ? 'min-h-[44px] px-3.5 py-2 text-[14px]' : 'px-3 py-1.5 text-[12px]'} ${active ? 'bg-zinc-200/70 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100'}`}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate font-mono">{entry.name}</span>
      {badge && (
        <span className={`grid h-4 w-4 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold ${badge.cls}`}>
          {badge.label}
        </span>
      )}
      {entry.type === 'file' ? (
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400">{formatSize(entry.size)}</span>
      ) : (
        <ChevronRight size={mobileMode ? 15 : 12} className="shrink-0 text-zinc-300" />
      )}
    </button>
  );
}
