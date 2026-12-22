// @ts-check
/** Chart container: title, unit/subtitle, actions (e.g. range), and loading/error/empty states. */
import { h } from '../core/dom.js';
import { Panel, Skeleton, ErrorState, EmptyState } from '../ui/components.js';

/**
 * @param {{ title: string, sub?: string, actions?: any[], res: { status: string, data: any, error: Error | null },
 *   render: (data: any) => Node, isEmpty?: (data: any) => boolean, empty?: { title: string, message?: string }, retry?: () => any, height?: number, id?: string }} o
 */
export function ChartCard(o) {
  const { status, data, error } = o.res;
  let body;
  if (status === 'error' && !data) body = ErrorState(error, o.retry);
  else if ((status === 'loading' || status === 'idle') && !data) body = Skeleton({ height: o.height || 170 });
  else if (o.isEmpty?.(data)) body = EmptyState({ compact: true, icon: 'activity', title: o.empty?.title || 'No data yet', message: o.empty?.message });
  else body = o.render(data);
  return Panel({ id: o.id, title: o.title, sub: o.sub, actions: o.actions, body: h('div', { class: 'chart-body', 'aria-busy': status === 'loading' ? 'true' : null }, body) });
}
