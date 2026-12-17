import { t } from '../i18n/index.ts';
import { Bell } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { schedule } from '../../../packages/contracts/index.ts';
import type { AccessRequest, InboxItem, Run } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate } from '../shared/navigation.tsx';
import { Blank, dateText, Notice, PageTitle } from '../shared/ui.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';

export function Inbox({
  items,
  runs,
  requests,
  refresh,
  mail,
}: {
  items: InboxItem[];
  runs: Run[];
  requests: AccessRequest[];
  refresh: () => void;
  mail: ReactNode[];
}) {
  const [error, setError] = useState('');
  const labels: Record<InboxItem['kind'], string> = {
    reminder: '提醒',
    approval: '等待你确认',
    result: '任务已完成',
    failure: '任务未完成',
    skipped: '已跳过',
  };
  async function read(item: InboxItem) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      if (item.kind !== 'reminder') navigate(`/runs?run=${item.runId}`);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <div className="page">
      <PageTitle title={t('收件箱')} description={t('处理确认事项，查看后台与定时任务交付。')} />
      <Notice error={error} />
      {requests
        .filter((item) => item.status === 'pending')
        .map((item) => (
          <AccessRequestCard key={item.id} item={item} refresh={refresh} />
        ))}
      {mail}
      {items.length === 0 && mail.length === 0 && !requests.some((item) => item.status === 'pending') ? (
        <Blank title={t('收件箱已清空')} text={t('需要你确认的操作和后台任务结果会汇集在这里。')} />
      ) : (
        <ul className="entry-list inbox-list">
          {items.map((item) => (
            <li key={item.id}>
              {item.kind === 'reminder' ? (
                <article className="schedule-card">
                  <h2>
                    {item.title} {!item.read && <span className="unread" aria-label={t('未读')} />}
                  </h2>
                  {item.body !== item.title && <p className="preserve">{item.body}</p>}
                  <small>
                    {dateText(item.dueAt)}{' '}
                    {item.time - item.dueAt >= 60000
                      ? t('已延迟 {n} 分钟', { n: Math.floor((item.time - item.dueAt) / 60000) })
                      : ''}
                  </small>
                  <div className="actions">
                    {!item.read && (
                      <button className="button primary" onClick={() => void read(item)}>
                        {t('知道了')}
                      </button>
                    )}
                    {item.snoozed ? (
                      <span>{t('已推迟')}</span>
                    ) : (
                      [10, 30, 60, 0].map((n) => (
                        <button
                          className="button subtle"
                          key={n}
                          onClick={async () => {
                            const minutes = n || Number(prompt(t('多少分钟后再次提醒？')));
                            if (!minutes) return;
                            try {
                              await api('/inbox/' + item.id + '/snooze', schedule, {
                                method: 'POST',
                                body: { minutes },
                              });
                              refresh();
                            } catch (e) {
                              setError(errorMessage(e));
                            }
                          }}
                        >
                          {n ? t('{n} 分钟后', { n }) : t('自定义')}
                        </button>
                      ))
                    )}
                  </div>
                </article>
              ) : (
                <button className="entry" onClick={() => void read(item)}>
                  <span className="entry-icon">
                    <Bell size={18} aria-hidden />
                  </span>
                  <span className="entry-text">
                    <strong>
                      {t(labels[item.kind])}
                      {!item.read && <span className="unread" aria-label={t('未读')} />}
                    </strong>
                    <small>{runs.find((run) => run.id === item.runId)?.prompt ?? dateText(item.time)}</small>
                  </span>
                  <time dateTime={new Date(item.time).toISOString()}>{dateText(item.time)}</time>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
