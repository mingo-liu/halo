import { t } from '../../i18n/index.ts';
import { useEffect, useState } from 'react';
import { watchEventsPage } from '../../../../packages/contracts/index.ts';
import type { WatchEvent } from '../../../../packages/contracts/index.ts';
import { api, errorMessage } from '../../shared/api.ts';
import { Notice } from '../../shared/ui.tsx';
import { eventKindLabels, formatted } from './format.ts';

export function WatchHistory({ watchId, timezone }: { watchId: string; timezone: string }) {
  const [items, setItems] = useState<WatchEvent[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api(`/watches/${watchId}/events`, watchEventsPage, { signal: controller.signal })
      .then((page) => {
        setItems(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [watchId]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api(`/watches/${watchId}/events?cursor=${encodeURIComponent(nextCursor)}`, watchEventsPage);
      setItems((prev) => [...(prev ?? []), ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="plan-history">
      {items === null && !error && <small>{t('正在加载…')}</small>}
      <Notice error={error} />
      {items?.length === 0 && <small>{t('暂无变化记录')}</small>}
      {items?.map((ev) => (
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
      {nextCursor && (
        <button type="button" className="button subtle" disabled={loadingMore} onClick={() => void loadMore()}>
          {loadingMore ? t('正在加载…') : t('加载更早记录')}
        </button>
      )}
    </div>
  );
}
