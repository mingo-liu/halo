import { FollowUpActions } from './follow-ups.tsx';
import { t } from '../i18n/index.ts';
import { Bell, ExternalLink } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { schedule } from '../../../packages/contracts/index.ts';
import type { AccessRequest, InboxItem, InboxPage, Run, WatchEventKind, WatchInboxItem, FollowUpInbox } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { Link, navigate } from '../shared/navigation.tsx';
import { Blank, dateText, Notice, PageTitle } from '../shared/ui.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';

const watchEventLabels: Record<WatchEventKind, string> = {
  reply: '新来信',
  late_reply: '截止后新来信',
  timeout: '截止未回复',
  issue_state: 'Issue 状态变更',
  rescheduled: '日程改期',
  cancelled: '日程已取消',
  blocked: '关注已阻塞',
  degraded: '检查暂时异常',
};

export function Inbox({
  page: { items, nextCursor },
  older,
  runs,
  requests,
  refresh,
  mail,
  onContinueWatch,
}: {
  page: InboxPage;
  older: boolean;
  runs: Run[];
  requests: AccessRequest[];
  refresh: () => void;
  mail: ReactNode[];
  onContinueWatch: (item: WatchInboxItem | FollowUpInbox) => void;
}) {
  const top = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { top.current?.scrollIntoView(); }, []);
  const [error, setError] = useState('');
  const snoozeDialog = useRef<HTMLDialogElement>(null);
  const [reminderId, setReminderId] = useState('');
  const [snoozing, setSnoozing] = useState(false);
  async function snooze(id: string, minutes: number) {
    if (snoozing) return;
    setSnoozing(true);
    setError('');
    try {
      await api(`/inbox/${id}/snooze`, schedule, { method: 'POST', body: { minutes } });
      snoozeDialog.current?.close();
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSnoozing(false); }
  }
  const labels: Record<InboxItem['kind'], string> = {
    follow_up: '主动跟进',
    reminder: '提醒',
    watch: '持续关注',
    approval: '等待你确认',
    result: '任务已完成',
    failure: '任务未完成',
    skipped: '已跳过',
  };
  async function read(item: InboxItem, open = false) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      if (open && item.kind === 'follow_up') navigate('/schedules?tab=follow_up&follow=' + item.followUpId);
      else if (item.runId) navigate(`/runs?run=${item.runId}`);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  async function openWatch(item: WatchInboxItem) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      navigate(`/schedules?tab=watches&watch=${item.watchId}`);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  async function continueWatch(item: WatchInboxItem | FollowUpInbox) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      onContinueWatch(item);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <div ref={top} className="page">
      <PageTitle title={t('收件箱')} description={t('处理确认事项，查看后台与定时任务交付。')} />
      {older && <Link className="button subtle" href="/inbox">{t('返回最近')}</Link>}
      {!reminderId && <Notice error={error} />}
      <dialog ref={snoozeDialog} className="thread-dialog" aria-labelledby="snooze-heading"
        onCancel={(event) => { if (snoozing) event.preventDefault(); }}
        onClose={() => { setReminderId(''); setError(''); }}>
        <form onSubmit={(event) => {
          event.preventDefault();
          void snooze(reminderId, Number(new FormData(event.currentTarget).get('minutes')));
        }}>
          <h1 id="snooze-heading">{t('多少分钟后再次提醒？')}</h1>
          <input aria-labelledby="snooze-heading" name="minutes" type="number" autoFocus required min={1} max={525600} step={1} />
          <Notice error={error} />
          <div className="actions">
            <button type="button" disabled={snoozing} className="button secondary" onClick={() => snoozeDialog.current?.close()}>{t('取消')}</button>
            <button type="submit" disabled={snoozing} className="button primary">{t('再次提醒')}</button>
          </div>
        </form>
      </dialog>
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
              {item.kind === 'follow_up' ? (
                <article className="schedule-card">
                  <h2>{item.title} {!item.read && <span className="unread" aria-label={t('未读')} />}</h2>
                  <p className="preserve">{item.body}</p>
                  <small>{t('主动跟进')} · {t('第 {n} 轮', { n: item.round })} · {dateText(item.time)}
                    {item.dueAt && <> · {t('原定时间')} {dateText(item.dueAt)}
                      {item.time - item.dueAt >= 60000 && <> · {t('已延迟 {n} 分钟', { n: Math.floor((item.time - item.dueAt) / 60000) })}</>}</>}
                  </small>
                  {item.current && <FollowUpActions key={item.current.version} item={item.current} refresh={refresh} />}
                  <div className="actions">
                    <button className="button subtle" onClick={() => void read(item, true)}>{t('查看跟进')}</button>
                    <button className="button subtle" onClick={() => void continueWatch(item)}>{t('继续处理')}</button>
                    {!item.read && <button className="button subtle" onClick={() => void read(item)}>{t('标为已读')}</button>}
                  </div>
                </article>
              ) : item.kind === 'reminder' ? (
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
                      <button type="button" className="button primary" onClick={() => void read(item)}>
                        {t('知道了')}
                      </button>
                    )}
                    {item.snoozed ? (
                      <span>{t('已推迟')}</span>
                    ) : (
                      [10, 30, 60, 0].map((n) => (
                        <button
                          type="button"
                          className="button subtle"
                          key={n}
                          disabled={snoozing}
                          onClick={() => {
                            if (n) { void snooze(item.id, n); return; }
                            setError('');
                            setReminderId(item.id);
                            snoozeDialog.current?.querySelector('form')?.reset();
                            snoozeDialog.current?.showModal();
                          }}
                        >
                          {n ? t('{n} 分钟后', { n }) : t('自定义')}
                        </button>
                      ))
                    )}
                  </div>
                </article>
              ) : item.kind === 'watch' ? (
                <article className="schedule-card">
                  <h2>
                    {item.title} {!item.read && <span className="unread" aria-label={t('未读')} />}
                  </h2>
                  <p className="preserve">{item.body}</p>
                  <small>
                    {t(watchEventLabels[item.eventKind])} · {t('观测时间')} {dateText(item.time)}
                    {item.sourceAt !== null && <> · {t('来源时间')} {dateText(item.sourceAt)}</>}
                    {item.sourceUrl && (
                      <>
                        {' · '}
                        <a href={item.sourceUrl} target="_blank" rel="noreferrer noopener" className="watch-source-link">
                          <ExternalLink size={12} aria-hidden /> {t('来源')}
                        </a>
                      </>
                    )}
                  </small>
                  <div className="actions">
                    <button type="button" className="button primary" onClick={() => void continueWatch(item)}>
                      {t('继续处理')}
                    </button>
                    <button type="button" className="button secondary" onClick={() => void openWatch(item)}>
                      {t('查看关注')}
                    </button>
                    {!item.read && (
                      <button type="button" className="button subtle" onClick={() => void read(item)}>
                        {t('标为已读')}
                      </button>
                    )}
                  </div>
                </article>
              ) : (
                <button type="button" className="entry" onClick={() => void read(item)}>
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
      {nextCursor && <Link className="button subtle" href={'/inbox?cursor=' + encodeURIComponent(nextCursor)}>
        {t('加载更早记录')}
      </Link>}
    </div>
  );
}
