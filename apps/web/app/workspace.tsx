import { t } from '../i18n/index.ts';
import { Archive, Bell, CalendarClock, CheckCircle2, ListTodo, Menu, MessageSquare, PanelRight, Plus, Search, Settings as SettingsIcon, ShieldCheck, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { automationSummary, accessRequest, inboxPage, inboxUnread, isTerminal, preferences, run as runSchema, schedule as scheduleSchema, thread as threadSchema } from '../../../packages/contracts/index.ts';
import type { AutomationSummary, AccessRequest, InboxPage, Preferences, Run, Schedule, Thread, WatchInboxItem, FollowUpInbox } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { startVisibilityPolling } from '../shared/polling.ts';
import { Link, navigate, useLocation } from '../shared/navigation.tsx';
import { CurrentSchedules } from '../conversation/run-view.tsx';
import { Chat } from '../conversation/chat-page.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { ThreadItem } from '../conversation/thread-item.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';
import { dateText, Mark, Notice, statusNames } from '../shared/ui.tsx';
import { appearanceKey, applyAppearance, parseAppearance } from '../settings/appearance.ts';
import { mailDraftList } from '../../../packages/contracts/mail.ts';
import type { MailDraft } from '../../../packages/contracts/mail.ts';
import { MailDraftCard } from '../conversation/mail-draft-card.tsx';
import { z } from 'zod';

const Inbox = lazy(() => import('../pages/inbox-page.tsx').then((module) => ({ default: module.Inbox })));
const Schedules = lazy(() => import('../pages/schedules-page.tsx').then((module) => ({ default: module.Schedules })));
const Tasks = lazy(() => import('../pages/tasks-page.tsx').then((module) => ({ default: module.Tasks })));
const SettingsDialog = lazy(() => import('../settings/settings-dialog.tsx').then((module) => ({ default: module.SettingsDialog })));

const nav = [
  { href: '/', title: '对话', icon: MessageSquare },
  { href: '/runs', title: '任务', icon: ListTodo },
  { href: '/inbox', title: '收件箱', icon: Bell },
  { href: '/schedules', title: '自动化', icon: CalendarClock },
  { href: '/settings', title: '设置', icon: SettingsIcon },
];
const defaultPreferences: Preferences = { language: '简体中文', format: '', topics: '' };
type WorkspaceData = { automations?: AutomationSummary[]; threads: Thread[]; runs: Run[]; inbox?: InboxPage & { cursor: string }; unread: number; schedules: Schedule[]; prefs: Preferences; requests: AccessRequest[];
  mail: { drafts: MailDraft[]; reviewEnabled: boolean } };
const initialData: WorkspaceData = { threads: [], runs: [], unread: 0, schedules: [], prefs: defaultPreferences, requests: [],
  mail: { drafts: [], reviewEnabled: false } };

function reuse<T>(previous: T, next: T): T {
  return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

export function Workspace({ demo }: { demo: boolean }) {
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === appearanceKey || event.key === null) applyAppearance(parseAppearance(event.newValue));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useEffect(() => {
    function onNotification(event: MessageEvent<unknown>) {
      if (event.data === 'halo.openInbox') navigate('/inbox');
    }
    navigator.serviceWorker?.addEventListener('message', onNotification);
    return () => navigator.serviceWorker?.removeEventListener('message', onNotification);
  }, []);
  const url = useLocation();
  const [data, setData] = useState(initialData);
  const [error, setError] = useState('');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const prefsLoadedRef = useRef(false);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [mobileThreads, setMobileThreads] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState<'activity' | 'approvals'>('activity');
  const [keyboardFocus, setKeyboardFocus] = useState(true);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>();
  const [pendingDraft, setPendingDraft] = useState<{ id: string; text: string } | null>(null);
  const previousThreadRef = useRef<string | undefined>(undefined);
  useEffect(() => { setSettingsSection(undefined); }, [url.pathname, url.search]);
  function openSettings(section: SettingsSection = 'general') {
    setMobileThreads(false);
    setContextOpen(false);
    setSettingsSection(section);
  }
  function continueWatchInMainChat(item: WatchInboxItem | FollowUpInbox) {
    const lines = [
      `${t(item.kind === 'follow_up' ? '主动跟进' : '持续关注通知')}：${item.title}`,
      item.body,
      `${t('观测时间')}：${dateText(item.time)}`,
      ...(item.kind === 'watch' && item.sourceUrl ? [`${t('来源')}：${item.sourceUrl}`] : []),
      '',
      t('请帮我处理这项变化：'),
    ];
    setPendingDraft({ id: item.id, text: lines.join('\n') });
    setMobileThreads(false);
    setContextOpen(false);
    navigate('/');
  }
  const onAutomations = url.pathname === '/schedules';
  const inboxCursor = url.pathname === '/inbox' ? url.searchParams.get('cursor') ?? '' : undefined;
  const [automationError, setAutomationError] = useState('');
  const automationRequest = useRef(0);
  const refreshAutomations = useCallback(async (signal?: AbortSignal) => {
    const request = ++automationRequest.current;
    try {
      const automations = await api('/automations', automationSummary.array(), { signal });
      if (signal?.aborted || request !== automationRequest.current) return;
      const schedules = automations.flatMap(row => row.kind === 'schedule' ? [row.item] : [])
        .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
      setData(previous => {
        if (reuse(previous.automations, automations) === previous.automations) return previous;
        return { ...previous, automations, schedules: reuse(previous.schedules, schedules) };
      });
      setAutomationError('');
    } catch (cause) {
      if (!signal?.aborted && request === automationRequest.current) setAutomationError(errorMessage(cause));
    }
  }, []);
  useEffect(() => {
    if (!onAutomations) {
      automationRequest.current++;
      return;
    }
    const controller = new AbortController();
    const stop = startVisibilityPolling({ intervalMs: 3500, poll: () => refreshAutomations(controller.signal) });
    return () => { stop(); controller.abort(); };
  }, [onAutomations, refreshAutomations]);

  const workspaceRequest = useRef(0);
  const refresh = useCallback(async ({ signal, includePreferences = true }: { signal?: AbortSignal; includePreferences?: boolean } = {}) => {
    const request = ++workspaceRequest.current;
    try {
      const fetchPreferences = includePreferences || !prefsLoadedRef.current;
      const [threads, runs, inbox, schedules, requests, mail, prefs] = await Promise.all([
        api('/threads', threadSchema.array(), { signal }), api('/runs', runSchema.array(), { signal }),
        inboxCursor === undefined
          ? api('/inbox/unread', inboxUnread, { signal }).then(({ unread }) => ({ unread, page: undefined }))
          : api('/inbox/page' + (inboxCursor ? '?cursor=' + encodeURIComponent(inboxCursor) : ''), inboxPage, { signal })
            .then(page => ({ unread: page.unread, page: { ...page, cursor: inboxCursor } })),
        onAutomations ? undefined : api('/schedules', scheduleSchema.array(), { signal }),
        api('/access-requests', accessRequest.array(), { signal }),
        api('/mail-drafts', mailDraftList, { signal }),
        fetchPreferences ? api('/preferences', preferences, { signal }) : Promise.resolve(undefined),
      ]);
      if (signal?.aborted || request !== workspaceRequest.current) return;
      setData((previous) => {
        const next = {
          threads: reuse(previous.threads, threads), runs: reuse(previous.runs, runs),
          inbox: reuse(previous.inbox, inbox.page), unread: inbox.unread,
          schedules: schedules ? reuse(previous.schedules, schedules) : previous.schedules,
          automations: onAutomations ? previous.automations : undefined,
          requests: reuse(previous.requests, requests), mail: reuse(previous.mail, mail),
          prefs: prefs ? reuse(previous.prefs, prefs) : previous.prefs,
        };
        return next.threads === previous.threads && next.runs === previous.runs && next.inbox === previous.inbox
          && next.unread === previous.unread && next.automations === previous.automations && next.schedules === previous.schedules && next.requests === previous.requests && next.mail === previous.mail
          && next.prefs === previous.prefs ? previous : next;
      });
      if (fetchPreferences) {
        prefsLoadedRef.current = true;
        setPrefsLoaded(true);
      }
      setError('');
    } catch (cause) {
      if (signal?.aborted || request !== workspaceRequest.current) return;
      setError(errorMessage(cause));
    }
  }, [onAutomations, inboxCursor]);
  const previousRefresh = useRef(refresh);
  const pollingInterval = !onAutomations && data.runs.some((item) => !isTerminal(item.status)) ? 3200 : 15000;
  useEffect(() => {
    const controller = new AbortController();
    // Refresh when the page changes, but don't re-fetch just because a run became active.
    const changedPage = previousRefresh.current !== refresh;
    previousRefresh.current = refresh;
    if (changedPage) workspaceRequest.current++;
    const stop = startVisibilityPolling({
      intervalMs: pollingInterval,
      immediate: changedPage || !prefsLoadedRef.current,
      poll: () => refresh({ signal: controller.signal, includePreferences: false }),
    });
    return () => { stop(); controller.abort(); };
  }, [refresh, pollingInterval]);
  const reload = () => {
    void refresh();
    if (onAutomations) void refreshAutomations();
  };
  const pendingMail = data.mail.drafts.filter((item) => item.state === 'pending');
  const pendingApprovals = data.requests.filter((item) => item.status === 'pending').length + pendingMail.length;
  const unread = data.unread + pendingApprovals;
  const mainThread = data.threads.find((item) => item.kind === 'main');
  const newChat = url.searchParams.get('new') === '1' && !url.searchParams.has('thread');
  const threadId = url.searchParams.get('thread') ?? (newChat ? undefined : mainThread?.id);
  useEffect(() => {
    const previous = previousThreadRef.current;
    previousThreadRef.current = threadId;
    if (previous && previous !== threadId) {
      void api(`/memory/threads/${previous}/accelerate`, z.object({ ok: z.boolean() }), { method: 'POST' }).catch(() => undefined);
    }
  }, [threadId]);
  const thread = data.threads.find((item) => item.id === threadId);
  const page = nav.find((item) => item.href === url.pathname);

  const threads = data.threads.filter((item) => item.kind !== 'main' && item.archived === showArchived && item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const recent = (thread ? data.runs.filter((item) => item.threadId === thread.id) : data.runs).slice(0, 8);
  const goTo = (path: string) => { setMobileThreads(false); setContextOpen(false); navigate(path); };
  const showApprovals = () => { setContextTab('approvals'); setContextOpen(true); setMobileThreads(false); reload(); };
  const approvalRequests = [...data.requests].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'));
  const selectedRun = url.searchParams.get('run') ?? undefined;
  const mailCards = (drafts: MailDraft[]) => drafts.map((draft) => <MailDraftCard key={`${draft.id}:${draft.version}`}
    draft={draft} reviewEnabled={data.mail.reviewEnabled} refresh={reload} />);

  return <CurrentSchedules value={data.schedules}><div className={`workspace${mobileThreads ? ' threads-open' : ''}${contextOpen ? ' context-open' : ''}${keyboardFocus ? ' keyboard-focus' : ''}`}
    onPointerDownCapture={() => setKeyboardFocus(false)}
    onKeyDownCapture={(event) => { if (event.key === 'Tab') setKeyboardFocus(true); }}>
    <a className="skip-link" href="#main">{t('跳到主要内容')}</a>
    <aside className="nav-rail">
      <nav aria-label={t('工作台导航')}>
        {nav.map(({ href, title, icon: Icon }) => href === '/settings'
          ? <button key={href} type="button" title={t(title)} aria-label={t(title)} aria-haspopup="dialog" onClick={() => openSettings()}><Icon size={21} strokeWidth={1.7} aria-hidden /></button>
          : <Link key={href} href={href} title={t(title)} aria-label={t(title)}
          aria-current={url.pathname === href ? 'page' : undefined} onClick={() => { setMobileThreads(false); setContextOpen(false); }}>
          <Icon size={21} strokeWidth={1.7} aria-hidden />{href === '/inbox' && unread > 0 && <span className="rail-count">{unread}</span>}
        </Link>)}
      </nav>
    </aside>
    <aside className="sidebar" aria-label={t('会话列表')}>
      <div className="thread-heading">
        <button className="icon-button mobile-close" aria-label={t('关闭会话列表')} onClick={() => setMobileThreads(false)}><X size={18} /></button>
      </div>
      <label className="thread-search"><Search size={17} aria-hidden /><span className="sr-only">{t('搜索对话')}</span>
        <input placeholder={t('搜索对话')} type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <Link href="/" className="main-chat" aria-current={thread?.kind === 'main' && url.pathname === '/' ? 'page' : undefined} onClick={() => setMobileThreads(false)}>
        <MessageSquare size={17} strokeWidth={1.6} aria-hidden />{t('主会话')}
      </Link>
      <Link href="/?new=1" className="main-chat" aria-current={newChat && url.pathname === '/' ? 'page' : undefined} onClick={() => setMobileThreads(false)}>
        <Plus size={17} strokeWidth={1.6} aria-hidden />{t('新对话')}
      </Link>
      <div className="sidebar-history">
        <div className="history-heading"><h2>{showArchived ? t('已归档对话') : t('最近对话')}</h2>
          <button type="button" className="history-toggle" aria-pressed={showArchived} onClick={() => setShowArchived(!showArchived)}><Archive size={13} aria-hidden />{showArchived ? t('返回最近') : t('已归档')}</button>
        </div>
        {threads.length === 0 ? <p>{query ? t('没有匹配的对话') : showArchived ? t('没有已归档的对话。') : t('从一条消息开始。')}</p> : <ul>{threads.map((item) => <ThreadItem key={item.id}
          item={item} selected={threadId === item.id && url.pathname === '/'} running={data.runs.some((run) => run.threadId === item.id && !isTerminal(run.status))}
          onSelect={() => setMobileThreads(false)} onChanged={async (hidden) => {
            if (hidden && threadId === item.id) navigate('/');
            await refresh();
          }} />)}</ul>}
      </div>
    </aside>
    <main id="main" tabIndex={-1} className="main">
      <header className="topbar">
        <button className="icon-button threads-toggle" aria-label={t('打开会话列表')} aria-expanded={mobileThreads} onClick={() => { setMobileThreads(!mobileThreads); setContextOpen(false); }}><Menu size={20} /></button>
        <div className="topbar-title">
          {url.pathname !== '/settings' && (thread || url.pathname !== '/') && <strong>{url.pathname === '/' ? thread?.kind === 'main' ? t('主会话') : thread?.title : page && t(page.title)}</strong>}
        </div>
        {demo && <span className="demo-label">{t('演示模式')}</span>}
        <div className="topbar-actions">
          <button className="icon-button context-toggle" aria-label={t('打开助理面板')} aria-expanded={contextOpen} onClick={() => { setContextOpen(!contextOpen); setMobileThreads(false); }}><PanelRight size={20} />{pendingApprovals > 0 && <span className="rail-count">{pendingApprovals}</span>}</button></div>
      </header>
      <div className="main-content">
        <Notice error={error || (onAutomations ? automationError : '')} />
        <Suspense fallback={<p role="status">{t('正在加载…')}</p>}>
        {url.pathname === '/runs' ? <Tasks runs={data.runs} selected={selectedRun} refresh={reload} showApprovals={showApprovals}
          mail={mailCards(data.mail.drafts.filter((draft) => draft.runId === selectedRun))} />
          : url.pathname === '/inbox' ? (data.inbox && data.inbox.cursor === inboxCursor
            ? <Inbox key={inboxCursor} page={data.inbox} older={!!inboxCursor} runs={data.runs} requests={data.requests} refresh={reload}
                mail={mailCards(data.mail.drafts)} onContinueWatch={continueWatchInMainChat} />
            : !error && <p role="status">{t('正在加载…')}</p>)
          : url.pathname === '/schedules' ? <Schedules key={url.search} items={data.automations} refresh={reload} demo={demo} openSettings={openSettings} />
          : !newChat && !thread ? <p className="loading" role="status">{!prefsLoaded ? t('正在加载对话…') : t('找不到这个会话，请从侧栏选择其他对话。')}</p>
          : <Chat key={threadId ?? 'new'} selected={thread} runs={data.runs} refresh={reload} showApprovals={showApprovals}
            mail={{ drafts: data.mail.drafts.filter((draft) => draft.threadId === threadId), reviewEnabled: data.mail.reviewEnabled }}
            incomingDraft={thread?.kind === 'main' ? pendingDraft : null}
            onConsumeDraft={() => setPendingDraft(null)} />}
        </Suspense>
      </div>
    </main>
    <aside className="context-panel" aria-label={t('助理面板')}>
      <button className="icon-button close-context" aria-label={t('关闭助理面板')} onClick={() => setContextOpen(false)}><X size={19} /></button>
      <div className="assistant-profile"><Mark size={58} /><h2>Halo</h2></div>
      <div className="context-tabs" role="tablist" aria-label={t('助理面板')} onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'activity' : event.key === 'End' ? 'approvals' : contextTab === 'activity' ? 'approvals' : 'activity';
        setContextTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`#context-tab-${next}`)?.focus();
      }}>
        <button type="button" role="tab" id="context-tab-activity" aria-selected={contextTab === 'activity'} tabIndex={contextTab === 'activity' ? 0 : -1} onClick={() => setContextTab('activity')}>
          <ListTodo size={18} aria-hidden /><span>{t('动态')}</span>
        </button>
        <button type="button" role="tab" id="context-tab-approvals" aria-selected={contextTab === 'approvals'} tabIndex={contextTab === 'approvals' ? 0 : -1} onClick={() => setContextTab('approvals')}>
          <ShieldCheck size={18} aria-hidden /><span>{t('审批')}</span>{pendingApprovals > 0 && <span className="context-count">{pendingApprovals}</span>}
        </button>
      </div>
      <div className="context-tab-content context-scroll" role="tabpanel" aria-labelledby={`context-tab-${contextTab}`} tabIndex={0}>
      {contextTab === 'activity' ? <>
      <section className="context-section"><div className="context-heading"><h3>{t('执行计划')}</h3><Link href="/schedules" title={t('管理执行计划')}><CalendarClock size={17} aria-hidden /><span className="sr-only">{t('管理执行计划')}</span></Link></div>
        {data.schedules.filter((item) => item.enabled).length === 0 ? <div className="context-empty"><CalendarClock size={20} aria-hidden /><p>{t('在对话中告诉 Halo 你希望它定期做什么。')}</p><Link href="/schedules" onClick={() => setContextOpen(false)}>{t('管理执行计划')}</Link></div>
          : data.schedules.filter((item) => item.enabled).slice(0, 3).map((item) => <button className="context-item" key={item.id} onClick={() => goTo('/schedules')}>
            <span className="context-icon"><CalendarClock size={18} aria-hidden /></span><span><strong>{item.title}</strong><small>{item.nextRunAt ? dateText(item.nextRunAt) : item.time}</small></span></button>)}
      </section>
      <section className="context-section"><div className="context-heading"><h3>{thread ? t('会话动态') : t('最近动态')}</h3><Link href="/runs" onClick={() => setContextOpen(false)}>{t('查看全部')}</Link></div>
        {recent.length === 0 ? <p className="context-empty-text">{t('任务的进展和结果会显示在这里。')}</p> : recent.map((item) => <button key={item.id} className="context-item" onClick={() => goTo(`/runs?run=${item.id}`)}>
          <span className="context-icon"><CheckCircle2 size={18} strokeWidth={1.5} aria-hidden /></span>
          <span><strong>{item.prompt}</strong><small>{t(statusNames[item.status])} · {dateText(item.updatedAt)}</small></span>
        </button>)}
      </section>
      </> : approvalRequests.length === 0 && pendingMail.length === 0 ? <div className="approvals-empty">
        <ShieldCheck size={36} strokeWidth={1.5} aria-hidden /><h2>{t('任务审批')}</h2><p>{t('暂无审批')}</p>
      </div> : <section className="context-approvals">
        <h2>{t('任务审批')}</h2>
        {mailCards(pendingMail)}
        {approvalRequests.map((item) => <div className="context-approval" key={item.id}>
          <Link className="approval-origin" href={`/runs?run=${item.runId}`} onClick={() => setContextOpen(false)}>{data.runs.find((run) => run.id === item.runId)?.prompt ?? t('查看任务')}</Link>
          <AccessRequestCard item={item} refresh={reload} />
        </div>)}
      </section>}
      </div>
    </aside>
    {(mobileThreads || contextOpen) && <button className="panel-scrim" aria-label={t('关闭侧栏')} onClick={() => { setMobileThreads(false); setContextOpen(false); }} />}
    <Suspense fallback={null}>
    {(settingsSection !== undefined || url.pathname === '/settings') && <SettingsDialog initialSection={settingsSection ?? (url.searchParams.get('section') === 'connectors' ? 'connectors' : url.searchParams.get('section') === 'models' ? 'models' : 'general')}
      value={data.prefs} requests={data.requests} loaded={prefsLoaded} loadError={error} refresh={reload}
      onClose={() => { setSettingsSection(undefined); if (url.pathname === '/settings') navigate('/'); }} />}
    </Suspense>
  </div></CurrentSchedules>;
}
