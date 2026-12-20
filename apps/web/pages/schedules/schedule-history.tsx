import { t } from '../../i18n/index.ts';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { occurrence } from '../../../../packages/contracts/index.ts';
import { api, errorMessage } from '../../shared/api.ts';
import { Link } from '../../shared/navigation.tsx';
import { Notice, dateText } from '../../shared/ui.tsx';

export function ScheduleHistory({ id }: { id: string }) {
  const [rows, setRows] = useState<z.infer<typeof occurrence>[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/schedules/' + id + '/occurrences', occurrence.array(), { signal: controller.signal })
      .then(setRows)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [id]);
  return (
    <div className="plan-history">
      {rows === null && !error && <small>{t('正在加载…')}</small>}
      <Notice error={error} />
      {rows?.length === 0 && <small>{t('暂无记录')}</small>}
      {rows?.map((r) => (
        <p key={r.dueAt}>
          {dateText(r.dueAt)} ·{' '}
          {r.runId ? (
            <Link href={'/runs?run=' + r.runId}>{t('查看任务')}</Link>
          ) : r.status === 'skipped' ? (
            t('已跳过')
          ) : (
            t('已送达')
          )}
        </p>
      ))}
    </div>
  );
}
