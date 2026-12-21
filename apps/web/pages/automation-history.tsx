import { useEffect, useState } from 'react';
import { automationHistory, isTerminal } from '../../../packages/contracts/index.ts';
import type { AutomationHistoryPage } from '../../../packages/contracts/index.ts';
import { t } from '../i18n/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Link } from '../shared/navigation.tsx';
import { startVisibilityPolling } from '../shared/polling.ts';
import { Notice, statusNames } from '../shared/ui.tsx';
import { eventKindLabels, formatted } from './watches/format.ts';

const followLabels = {
  create: '新建跟进', enable: '启用', pause: '暂停', cancel: '取消跟进', complete: '确认完成',
  continue: '继续跟进', review: '待确认进展', blocked: '已阻塞', degraded: '检查暂时异常',
};

export function AutomationHistory({ kind, id, timezone }: {
  kind: AutomationHistoryPage['kind'];
  id: string;
  timezone: string;
}) {
  const path = `/automations/${kind}/${id}/history`;
  const [page, setPage] = useState<AutomationHistoryPage>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // A run can finish without changing the schedule version.
    const stop = startVisibilityPolling({
      intervalMs: 3500,
      poll: async () => {
        try {
          const result = await api(path, automationHistory, { signal });
          if (signal.aborted) return;
          setPage(result);
          setError('');
          if (result.kind !== 'schedule' || !result.items.some(row => row.runStatus && !isTerminal(row.runStatus))) stop();
        } catch (cause) {
          if (!signal.aborted) setError(errorMessage(cause));
        }
      },
    });
    return () => { stop(); controller.abort(); };
  }, [path]);

  async function loadMore() {
    if (!page?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError('');
    try {
      const next = await api(path + '?cursor=' + encodeURIComponent(page.nextCursor), automationHistory);
      if (page.kind === 'follow_up' && next.kind === 'follow_up') {
        setPage({ ...next, items: [...page.items, ...next.items] });
      } else if (page.kind === 'watch' && next.kind === 'watch') {
        setPage({ ...next, items: [...page.items, ...next.items] });
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="plan-history">
      {!page && !error && <small>{t('正在加载…')}</small>}
      <Notice error={error} />
      {page?.items.length === 0 && <small>{kind === 'watch' ? t('暂无变化记录') : t('暂无记录')}</small>}
      {page?.kind === 'follow_up' && page.items.map(ev => (
        <p key={ev.id} className="preserve">
          <strong>{t(followLabels[ev.kind])}</strong> · {formatted(ev.time, timezone)} {ev.round > 0 && <> · {t('第 {n} 轮', { n: ev.round })}</>}
          {ev.dueAt && <> · {t('原定时间')} {formatted(ev.dueAt, timezone)}</>}
          {ev.summary && <><br />{ev.summary}</>}{ev.note && <><br />{ev.note}</>}
        </p>
      ))}
      {page?.kind === 'schedule' && page.items.map(row => (
        <p key={row.dueAt}>
          {formatted(row.dueAt, timezone)} ·{' '}
          {row.status === 'skipped' ? t('已跳过') : row.status === 'delivered' ? t('已送达') : t('已派发')}
          {row.runStatus && row.runId && (
            <> · <strong>{t(statusNames[row.runStatus])}</strong> · <Link href={'/runs?run=' + row.runId}>{t('查看任务')}</Link></>
          )}
        </p>
      ))}
      {page?.kind === 'schedule' && page.items.length === 100 && <small>{t('仅显示最近 100 条记录')}</small>}
      {page?.kind === 'watch' && page.items.map(ev => (
        <p key={ev.id}>
          <strong>{t(eventKindLabels[ev.kind])}</strong> · {formatted(ev.observedAt, timezone)}
          {ev.sourceAt !== null && <> · {t('来源时间')} {formatted(ev.sourceAt, timezone)}</>}
          <br />
          <span>{ev.delta.summary}</span>
          {ev.delta.gap && (
            <>
              <br />
              <small>{t('检查中断区间')}：{formatted(ev.delta.gap.from, timezone)} – {formatted(ev.delta.gap.to, timezone)}</small>
            </>
          )}
        </p>
      ))}
      {page?.nextCursor && (
        <button type="button" className="button subtle" disabled={loadingMore} onClick={() => void loadMore()}>
          {loadingMore ? t('正在加载…') : t('加载更早记录')}
        </button>
      )}
    </div>
  );
}
