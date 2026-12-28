import { memo, useCallback, useRef, useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowRightLeft,
  Check,
  Eye,
  FileText,
  Hourglass,
  MoreHorizontal,
  PawPrint,
  Pin,
  PinOff,
  RotateCcw,
  Trash2
} from 'lucide-react';
import type { Agent, BoardDensity, HydratedBoardColumn, HydratedBoardItem } from '../api';
import { AgentIcon } from '../AgentIcon';
import { HoverTooltip } from '../HoverTooltip';
import { useContextMenuTrigger } from '../context-menu';
import { formatWaitingAge } from '../companion/companion-model';
import { useBi, useLocale } from '../i18n';
import { BoardPopoverMenu } from './BoardPopoverMenu';
import { buildBoardCardContextMenuSpec } from './board-card-menu';
import {
  COLUMN_COLOR_STYLES,
  formatBoardElapsed,
  formatRelativeBrief,
  getVisualStateMeta,
  localizeBoardColumnName
} from './board-utils';

export interface BoardCardActionHandlers {
  onOpenDrawer(item: HydratedBoardItem): void;
  onAskKitten(item: HydratedBoardItem): void;
  onTogglePin(item: HydratedBoardItem): void;
  onToggleSelect(item: HydratedBoardItem): void;
  onMoveToColumn(item: HydratedBoardItem, columnId: string): void;
  onRemove(item: HydratedBoardItem): void;
  onResetOverride?(item: HydratedBoardItem): void;
}

interface BoardCardSurfaceProps {
  item: HydratedBoardItem;
  density: BoardDensity;
  agent?: Agent;
  mainSessionId?: string;
  columns: HydratedBoardColumn[];
  selected?: boolean;
  activeDrawer?: boolean;
  dragging?: boolean;
  landed?: boolean;
  isOverlay?: boolean;
  columnBadge?: { name: string; color: HydratedBoardColumn['color'] };
  /** 多节点聚合视图下展示远端卡片归属节点标签（单机/本机卡不传，保持零噪音）。 */
  nodeBadge?: { name: string; isLocal?: boolean };
  /** 目标节点未认领小猫时隐藏投喂入口，避免 409 报错。 */
  kittenEnabled?: boolean;
  handlers?: BoardCardActionHandlers;
}

export const BoardCardSurface = memo(function BoardCardSurface({
  item,
  density,
  agent,
  mainSessionId,
  columns,
  selected = false,
  activeDrawer = false,
  dragging = false,
  landed = false,
  isOverlay = false,
  columnBadge,
  nodeBadge,
  kittenEnabled = true,
  handlers
}: BoardCardSurfaceProps) {
  const L = useBi();
  const locale = useLocale();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const stateMeta = getVisualStateMeta(item.live.visualState, locale);
  const compact = density === 'compact';
  const elapsedLabel = formatBoardElapsed(item.live.activeMs);
  const updatedBrief = formatRelativeBrief(item.live.updatedAt ?? item.updatedAt);
  const reworkRounds = item.live.round && item.live.round > 1 ? item.live.round - 1 : 0;
  const hasRework = reworkRounds > 0;
  const waitingBadge = item.live.waitingForMs !== undefined
    ? formatWaitingAge(item.live.waitingForMs, locale)
    : '';
  const visibleTags = item.tags.slice(0, 2);
  const extraTagCount = Math.max(0, item.tags.length - 2);
  const metaTiming = waitingBadge || elapsedLabel || updatedBrief;
  void mainSessionId;
  void columnBadge;

  const handleCardContextMenu = useContextMenuTrigger(
    useCallback(
      point => {
        if (isOverlay || !handlers) return null;
        setMenuOpen(false);
        return buildBoardCardContextMenuSpec({
          item,
          columns,
          selected,
          handlers,
          point,
          locale,
          kittenEnabled
        });
      },
      [isOverlay, handlers, item, columns, selected, locale, kittenEnabled]
    ),
    { disabled: isOverlay || !handlers }
  );

  return (
    <article
      data-board-card-id={item.id}
      data-selected={selected || undefined}
      data-active-drawer={activeDrawer || undefined}
      data-dragging={dragging || undefined}
      data-landed={landed || undefined}
      onContextMenu={handleCardContextMenu}
      onClick={event => {
        if (isOverlay || menuOpen) return;
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          handlers?.onToggleSelect(item);
          return;
        }
        handlers?.onOpenDrawer(item);
      }}
      className={`group/card relative overflow-visible rounded-xl text-left select-none ${
        isOverlay ? 'ui-board-card-overlay w-[296px]' : 'ui-board-card cursor-pointer'
      }`}
    >
      <div className={compact ? 'p-2.5' : 'p-3'}>
        {/* 第 1 行：图标/复选 + 标题（13px/600 最多 2 行）+ 右上角置顶 Pin */}
        <div className="flex items-start gap-2">
          <div className="relative mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
            <span className={!isOverlay && handlers && selected ? 'opacity-0' : !isOverlay && handlers ? 'transition-opacity group-hover/card:opacity-0' : ''}>
              {item.entityKind === 'note' ? (
                <span title={L("备忘卡", "Memo")} className="grid h-4 w-4 place-items-center rounded bg-zinc-100 text-zinc-500">
                  <FileText size={11}/>
                </span>
              ) : (
                <AgentIcon agentId={item.live.agentId ?? 'claude'} agentName={agent?.name ?? item.live.agentName} size={15}/>
              )}
            </span>
            {!isOverlay && handlers && (
              <button
                type="button"
                aria-label={selected ? L("取消选中卡片", "Deselect card") : L("选中卡片（批量 @小猫）", "Select card (batch @companion)")}
                aria-pressed={selected}
                onPointerDown={e => e.stopPropagation()}
                onClick={e => {
                  e.stopPropagation();
                  handlers.onToggleSelect(item);
                }}
                className={`ui-press absolute inset-0 grid place-items-center rounded border transition-all ${
                  selected
                    ? 'border-accent bg-accent text-accent-fg opacity-100'
                    : 'border-zinc-300 bg-white text-transparent opacity-0 hover:border-zinc-400 group-hover/card:opacity-100 focus:opacity-100'
                }`}
              >
                <Check key={selected ? 'on' : 'off'} size={10} strokeWidth={2.5} className={selected ? 'ui-icon-pop' : ''}/>
              </button>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h4
              className={`text-body font-semibold text-zinc-900 ${
                compact ? 'truncate' : 'line-clamp-2'
              }`}
              title={item.live.originalTitle ? L(`${item.live.title}（原标题：${item.live.originalTitle}）`, `${item.live.title} (Original: ${item.live.originalTitle})`) : item.live.title}
            >
              {item.live.title}
            </h4>
          </div>

          {nodeBadge && !nodeBadge.isLocal && (
            <span
              data-testid="board-card-node-badge"
              title={nodeBadge.name}
              className="mt-0.5 max-w-[88px] shrink-0 truncate rounded-md bg-zinc-100 px-1.5 py-0.5 text-micro font-medium text-zinc-600"
            >
              @{nodeBadge.name}
            </span>
          )}

          {item.pinned && (
            <HoverTooltip content={L("已置顶", "Pinned")}>
              <span className="mt-0.5 shrink-0 text-zinc-400"><Pin size={12} className="ui-icon-pop"/></span>
            </HoverTooltip>
          )}
        </div>

        {/* 第 2 行：单条元信息行 — [6px 状态点] 谁的回合/状态 · 等待时长 · 返工 N */}
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-caption text-zinc-500">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateMeta.dotClass}`}/>
            <span className="min-w-0 truncate" title={item.live.activity || stateMeta.label}>
              {item.live.activity || stateMeta.label}
            </span>
            {metaTiming && (
              <>
                <span aria-hidden="true" className="shrink-0 text-zinc-300">·</span>
                <span
                  {...(waitingBadge ? { 'data-waiting-age': '', 'data-stale': item.live.stale ? 'true' : undefined } : {})}
                  title={item.live.waitingSince ? L(`等待起点：${item.live.waitingSince}`, `Waiting since ${item.live.waitingSince}`) : undefined}
                  className={`inline-flex shrink-0 items-center gap-0.5 tabular-nums ${item.live.stale ? 'text-warning' : 'text-zinc-500'}`}
                >
                  {waitingBadge && <Hourglass size={11} className="shrink-0"/>}
                  <span>{metaTiming}</span>
                </span>
              </>
            )}
            {hasRework && (
              <>
                <span aria-hidden="true" className="shrink-0 text-zinc-300">·</span>
                <HoverTooltip content={L(`已返工 ${reworkRounds} 轮`, `Reworked ${reworkRounds} round(s)`)}>
                  <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums text-warning">
                    <RotateCcw size={10} strokeWidth={2}/>
                    <span>{reworkRounds}</span>
                  </span>
                </HoverTooltip>
              </>
            )}
          </div>

          {!isOverlay && handlers && (
            <div
              className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                menuOpen
                  ? 'opacity-100'
                  : 'opacity-100 md:opacity-0 md:group-hover/card:opacity-100 md:group-focus-within/card:opacity-100'
              }`}
              onPointerDown={e => e.stopPropagation()}
              onClick={e => e.stopPropagation()}
            >
              <HoverTooltip content={L("打开详情抽屉", "Open details")}>
                <button
                  type="button"
                  aria-label={L("打开详情抽屉", "Open details")}
                  onClick={() => handlers.onOpenDrawer(item)}
                  className="ui-press grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  <Eye size={13}/>
                </button>
              </HoverTooltip>
              {kittenEnabled && (
                <HoverTooltip content={L("投喂给小猫处理", "Send to companion")}>
                  <button
                    type="button"
                    aria-label={L("投喂给小猫处理", "Send to companion")}
                    onClick={() => handlers.onAskKitten(item)}
                    className="ui-press grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <PawPrint size={13}/>
                  </button>
                </HoverTooltip>
              )}
              <HoverTooltip content={item.pinned ? L("取消置顶", "Unpin") : L("置顶到列首", "Pin to top")}>
                <button
                  type="button"
                  aria-label={item.pinned ? L("取消置顶", "Unpin") : L("置顶到列首", "Pin to top")}
                  onClick={() => handlers.onTogglePin(item)}
                  className={`ui-press grid h-6 w-6 place-items-center rounded-md transition-colors hover:bg-zinc-100 ${item.pinned ? 'text-zinc-800' : 'text-zinc-500 hover:text-zinc-900'}`}
                >
                  {item.pinned ? <PinOff size={12}/> : <Pin size={12}/>}
                </button>
              </HoverTooltip>
              <div ref={menuRef} className="relative">
                <HoverTooltip content={menuOpen ? undefined : L("移动与更多操作", "Move & more actions")} hoverOnly>
                  <button
                    type="button"
                    aria-label={L("移动与更多操作", "Move & more actions")}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen(open => !open)}
                    className={`ui-press grid h-6 w-6 place-items-center rounded-md transition-colors ${
                      menuOpen ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                    }`}
                  >
                    <MoreHorizontal size={13}/>
                  </button>
                </HoverTooltip>
                <BoardPopoverMenu
                  open={menuOpen}
                  anchorRef={menuRef}
                  width={192}
                  ariaLabel={L("移动与更多操作", "Move & more actions")}
                  onClose={() => setMenuOpen(false)}
                >
                  <div className="px-2 py-1 text-micro font-medium text-zinc-400">{L("移动到列", "Move to column")}</div>
                  <div className="max-h-40 overflow-y-auto">
                    {columns.map(col => {
                      const isCurrent = col.id === item.columnId;
                      const style = COLUMN_COLOR_STYLES[col.color] ?? COLUMN_COLOR_STYLES.zinc;
                      return (
                        <button
                          key={col.id}
                          type="button"
                          role="menuitem"
                          disabled={isCurrent}
                          onClick={() => {
                            setMenuOpen(false);
                            handlers.onMoveToColumn(item, col.id);
                          }}
                          className="ui-press flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-caption text-zinc-700 hover:bg-zinc-100 disabled:opacity-45"
                        >
                          <span className={`h-2 w-2 shrink-0 rounded-full ${style.dot}`}/>
                          <span className="min-w-0 flex-1 truncate">{localizeBoardColumnName(col.name, locale)}</span>
                          {isCurrent && <ArrowRightLeft size={11} className="text-zinc-400"/>}
                        </button>
                      );
                    })}
                  </div>
                  <div className="my-1 border-t border-zinc-100"/>
                  {item.manualOverride && !item.virtual && handlers.onResetOverride && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        handlers.onResetOverride?.(item);
                      }}
                      className="ui-press flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-caption text-zinc-700 hover:bg-zinc-100"
                    >
                      <RotateCcw size={12} className="text-zinc-400"/>
                      <span>{L("恢复规则自动归位", "Reset to smart rule")}</span>
                    </button>
                  )}
                  {!item.virtual && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        handlers.onRemove(item);
                      }}
                      className="ui-press flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-caption text-danger hover:bg-red-50"
                    >
                      <Trash2 size={12}/>
                      <span>{L("从看板移出", "Remove from board")}</span>
                    </button>
                  )}
                </BoardPopoverMenu>
              </div>
            </div>
          )}
        </div>

        {/* 第 3 行（可选）：最多 2 个中性标签 + 超出 +N */}
        {visibleTags.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {visibleTags.map(tag => (
              <span key={tag} className="max-w-[96px] truncate rounded-md bg-zinc-100 px-1.5 py-0.5 text-micro font-medium text-zinc-600">
                #{tag}
              </span>
            ))}
            {extraTagCount > 0 && (
              <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-micro tabular-nums text-zinc-500">+{extraTagCount}</span>
            )}
          </div>
        )}
      </div>
    </article>
  );
});

export interface SortableBoardCardProps {
  item: HydratedBoardItem;
  density: BoardDensity;
  agent?: Agent;
  mainSessionId?: string;
  columns: HydratedBoardColumn[];
  selected: boolean;
  activeDrawer: boolean;
  landed: boolean;
  columnBadge?: { name: string; color: HydratedBoardColumn['color'] };
  nodeBadge?: { name: string; isLocal?: boolean };
  kittenEnabled?: boolean;
  handlers: BoardCardActionHandlers;
}

export const SortableBoardCard = memo(function SortableBoardCard(props: SortableBoardCardProps) {
  const { item } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.id,
    data: { type: 'card', item, columnId: item.columnId }
  });

  const style = {
    transform: CSS.Translate.toString(transform),
    transition
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-board-flip-id={item.id}
      {...attributes}
      {...listeners}
      className="touch-manipulation outline-none"
    >
      <BoardCardSurface
        item={props.item}
        density={props.density}
        agent={props.agent}
        mainSessionId={props.mainSessionId}
        columns={props.columns}
        selected={props.selected}
        activeDrawer={props.activeDrawer}
        dragging={isDragging}
        landed={props.landed}
        columnBadge={props.columnBadge}
        nodeBadge={props.nodeBadge}
        kittenEnabled={props.kittenEnabled}
        handlers={props.handlers}
      />
    </div>
  );
});
