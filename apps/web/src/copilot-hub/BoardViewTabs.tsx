import { useBi } from '../i18n';
import { SlidingSegmented } from '../ui-controls';
import { useHubStore, type BoardView } from './hub-store';

/** 工作台顶级视图切换：「事项总览（管家跨会话汇总）| 实时看板（全部便签与会话的实时列，0 Token）」。 */
export function BoardViewTabs({ className = '' }: { className?: string }) {
  const L = useBi();
  const view = useHubStore(state => state.boardView);
  const setView = useHubStore(state => state.setBoardView);
  return (
    <SlidingSegmented<BoardView>
      ariaLabel={L('工作台视图', 'Workspace view')}
      role="tablist"
      size="sm"
      value={view}
      onChange={setView}
      className={`shrink-0 ${className}`}
      itemClassName="px-3"
      options={[
        { value: 'workstreams', label: L('事项总览', 'Workstreams'), tooltip: L('事项总览：管家跨会话与分支的阶段汇总', 'Workstreams: steward summary across sessions and branches') },
        { value: 'lanes', label: L('实时看板', 'Live Board'), tooltip: L('实时看板：全部便签与会话的实时状态列（0 Token）', 'Live Board: real-time lanes for all notes and sessions (0 tokens)') }
      ]}
    />
  );
}
