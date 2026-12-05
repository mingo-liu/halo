import { t, useLocale } from './i18n.ts';
import { Archive, Bell, CalendarClock, CheckCheck, CheckCircle2, ListTodo, Menu, MessageSquare, PanelRight, Plus, Search, Settings as SettingsIcon, ShieldCheck, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { accessRequest, inboxItem, isTerminal, preferences } from '../../packages/contracts/index.ts';
import type { AccessRequest, InboxItem, Note, Preferences, Run, Schedule, Thread } from '../../packages/contracts/index.ts';
import { api, appConfig, errorMessage } from './api.ts';
import { Link, navigate, useLocation } from './navigation.tsx';
import { Chat, Inbox, Schedules, Tasks, schemas } from './pages.tsx';
import { GoogleAuthorizationResult } from './settings/google-authorization-result.tsx';
import { SettingsDialog } from './settings/settings-dialog.tsx';
import type { SettingsSection } from './settings/settings-dialog.tsx';
import { ThreadItem } from './conversation/thread-item.tsx';
import { AccessRequestCard } from './conversation/access-request-card.tsx';
import { dateText, Mark, Notice, statusNames } from './ui.tsx';
import './styles.css';
import { appearanceKey, applyAppearance, parseAppearance } from './settings/appearance.ts';

const nav = [
  { href: '/', title: '对话', icon: MessageSquare },
  { href: '/runs', title: '任务', icon: ListTodo },
  { href: '/inbox', title: '收件箱', icon: Bell },
  { href: '/schedules', title: '定时任务', icon: CalendarClock },
  { href: '/settings', title: '设置', icon: SettingsIcon },
];
const defaultPreferences: Preferences = { language: '简体中文', format: '', topics: '' };
type WorkspaceData = { threads: Thread[]; runs: Run[]; inbox: InboxItem[]; schedules: Schedule[]; notes: Note[]; prefs: Preferences; requests: AccessRequest[] };
const initialData: WorkspaceData = { threads: [], runs: [], inbox: [], schedules: [], notes: [], prefs: defaultPreferences, requests: [] };

function Workspace({ demo }: { demo: boolean }) {
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === appearanceKey || event.key === null) applyAppearance(parseAppearance(event.newValue));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const url = useLocation();
  const [data, setData] = useState(initialData);
  const [error, setError] = useState('');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [mobileThreads, setMobileThreads] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState<'activity' | 'approvals' | 'notes'>('activity');
  const [keyboardFocus, setKeyboardFocus] = useState(true);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>();
  useEffect(() => { setSettingsSection(undefined); }, [url.pathname, url.search]);
  function openSettings(section: SettingsSection = 'general') {
    setMobileThreads(false);
    setContextOpen(false);
    setSettingsSection(section);
  }
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const [threads, runs, inbox, schedules, notes, prefs, requests] = await Promise.all([
        api('/threads', schemas.threads, { signal }), api('/runs', schemas.runs, { signal }),
        api('/inbox', inboxItem.array(), { signal }), api('/schedules', schemas.schedules, { signal }),
        api('/notes', schemas.notes, { signal }), api('/preferences', preferences, { signal }),
        api('/access-requests', accessRequest.array(), { signal }),
      ]);
      setData({ threads, runs, inbox, schedules, notes, prefs, requests });
      setPrefsLoaded(true);
      setError('');
    } catch (cause) {
      if (signal?.aborted) return;
      setError(errorMessage(cause));
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const update = () => { void refresh(controller.signal); };
    update();
    const timer = setInterval(update, 3200);
    return () => { clearInterval(timer); controller.abort(); };
  }, [refresh]);
  const reload = () => { void refresh(); };
  const pendingApprovals = data.requests.filter((item) => item.status === 'pending').length;
  const unread = data.inbox.filter((item) => !item.read).length + pendingApprovals;
  const mainThread = data.threads.find((item) => item.kind === 'main');
  const newChat = url.searchParams.get('new') === '1' && !url.searchParams.has('thread');
  const threadId = url.searchParams.get('thread') ?? (newChat ? undefined : mainThread?.id);
  const thread = data.threads.find((item) => item.id === threadId);
  const itemFrom = data.runs.find((item) => item.id === url.searchParams.get('from'));
  const page = nav.find((item) => item.href === url.pathname);

  const threads = data.threads.filter((item) => item.kind !== 'main' && item.archived === showArchived && item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const recent = (thread ? data.runs.filter((item) => item.threadId === thread.id) : data.runs).slice(0, 8);
  const goTo = (path: string) => { setMobileThreads(false); setContextOpen(false); navigate(path); };
  const showApprovals = () => { setContextTab('approvals'); setContextOpen(true); setMobileThreads(false); reload(); };
  const approvalRequests = [...data.requests].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'));

  return <div className={`workspace${mobileThreads ? ' threads-open' : ''}${contextOpen ? ' context-open' : ''}${keyboardFocus ? ' keyboard-focus' : ''}`}
    onPointerDownCapture={() => setKeyboardFocus(false)}
    onKeyDownCapture={(event) => { if (event.key === 'Tab') setKeyboardFocus(true); }}>
    <a className="skip-link" href="#main">{t('跳到主要内容')}</a>
    <aside className="nav-rail">
      <Link href="/" className="rail-brand" aria-label={t('Halo 首页')}><Mark /><span className="rail-brand-name">Halo</span></Link>
      <nav aria-label={t('工作台导航')}>
        {nav.map(({ href, title, icon: Icon }) => href === '/settings'
          ? <button key={href} type="button" title={t(title)} aria-label={t(title)} aria-haspopup="dialog" onClick={() => openSettings()}><Icon size={21} strokeWidth={1.7} aria-hidden /></button>
          : <Link key={href} href={href} title={t(title)} aria-label={t(title)}
          aria-current={url.pathname === href ? 'page' : undefined} onClick={() => { setMobileThreads(false); setContextOpen(false); }}>
          <Icon size={21} strokeWidth={1.7} aria-hidden />{href === '/inbox' && unread > 0 && <span className="rail-count">{unread}</span>}
        </Link>)}
      </nav>
      <Link className="rail-new" href="/?new=1" title={t('新对话')} aria-label={t('新对话')} onClick={() => setMobileThreads(false)}><Plus size={22} aria-hidden /></Link>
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
          {url.pathname !== '/' && url.pathname !== '/settings' && <span>{t('个人空间')}</span>}
        </div>
        {demo && <span className="demo-label">{t('演示模式')}</span>}
        <div className="topbar-actions">
          <button className="icon-button context-toggle" aria-label={t('打开助理面板')} aria-expanded={contextOpen} onClick={() => { setContextOpen(!contextOpen); setMobileThreads(false); }}><PanelRight size={20} />{pendingApprovals > 0 && <span className="rail-count">{pendingApprovals}</span>}</button></div>
      </header>
      <div className="main-content">
        <Notice error={error} />
        {url.pathname === '/runs' ? <Tasks runs={data.runs} selected={url.searchParams.get('run') ?? undefined} refresh={reload} showApprovals={showApprovals} />
          : url.pathname === '/inbox' ? <Inbox items={data.inbox} runs={data.runs} requests={data.requests} refresh={reload} />
          : url.pathname === '/schedules' ? <Schedules items={data.schedules} origin={itemFrom} refresh={reload} />
          : !newChat && !thread ? <p className="loading" role="status">{!prefsLoaded ? t('正在加载对话…') : t('找不到这个会话，请从侧栏选择其他对话。')}</p>
          : <Chat key={threadId ?? 'new'} selected={thread} runs={data.runs} refresh={reload} showApprovals={showApprovals} />}
      </div>
    </main>
    <aside className="context-panel" aria-label={t('助理面板')}>
      <button className="icon-button close-context" aria-label={t('关闭助理面板')} onClick={() => setContextOpen(false)}><X size={19} /></button>
      <div className="assistant-profile"><Mark size={58} /><h2>Halo</h2></div>
      <div className="context-tabs" role="tablist" aria-label={t('助理面板')} onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const tabs = ['activity', 'approvals', 'notes'] as const;
        const index = tabs.indexOf(contextTab);
        const next = tabs[event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
        if (!next) return;
        setContextTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`#context-tab-${next}`)?.focus();
      }}>
        <button type="button" role="tab" id="context-tab-activity" aria-selected={contextTab === 'activity'} tabIndex={contextTab === 'activity' ? 0 : -1} onClick={() => setContextTab('activity')}>
          <ListTodo size={18} aria-hidden /><span>{t('动态')}</span>
        </button>
        <button type="button" role="tab" id="context-tab-approvals" aria-selected={contextTab === 'approvals'} tabIndex={contextTab === 'approvals' ? 0 : -1} onClick={() => setContextTab('approvals')}>
          <ShieldCheck size={18} aria-hidden /><span>{t('审批')}</span>{pendingApprovals > 0 && <span className="context-count">{pendingApprovals}</span>}
        </button>
        <button type="button" role="tab" id="context-tab-notes" aria-selected={contextTab === 'notes'} tabIndex={contextTab === 'notes' ? 0 : -1} onClick={() => setContextTab('notes')}>
          <CheckCheck size={18} aria-hidden /><span>{t('笔记')}</span>
        </button>
      </div>
      <div className="context-tab-content context-scroll" role="tabpanel" aria-labelledby={`context-tab-${contextTab}`} tabIndex={0}>
      {contextTab === 'activity' ? <>
      <section className="context-section"><div className="context-heading"><h3>{t('执行计划')}</h3><Link href="/schedules" title={t('管理执行计划')}><Plus size={17} aria-hidden /><span className="sr-only">{t('管理执行计划')}</span></Link></div>
        {data.schedules.filter((item) => item.enabled).length === 0 ? <div className="context-empty"><CalendarClock size={20} aria-hidden /><p>{t('让 Halo 定期为你做事。')}</p><Link href="/schedules" onClick={() => setContextOpen(false)}>{t('创建执行计划')}</Link></div>
          : data.schedules.filter((item) => item.enabled).slice(0, 3).map((item) => <button className="context-item" key={item.id} onClick={() => goTo('/schedules')}>
            <span className="context-icon"><CalendarClock size={18} aria-hidden /></span><span><strong>{item.title}</strong><small>{item.nextRunAt ? dateText(item.nextRunAt) : item.time}</small></span></button>)}
      </section>
      <section className="context-section"><div className="context-heading"><h3>{thread ? t('会话动态') : t('最近动态')}</h3><Link href="/runs" onClick={() => setContextOpen(false)}>{t('查看全部')}</Link></div>
        {recent.length === 0 ? <p className="context-empty-text">{t('任务的进展和结果会显示在这里。')}</p> : recent.map((item) => <button key={item.id} className="context-item" onClick={() => goTo(`/runs?run=${item.id}`)}>
          <span className="context-icon"><CheckCircle2 size={18} strokeWidth={1.5} aria-hidden /></span>
          <span><strong>{item.prompt}</strong><small>{t(statusNames[item.status])} · {dateText(item.updatedAt)}</small></span>
        </button>)}
      </section>
      </> : contextTab === 'notes' ? <section className="context-section"><div className="context-heading"><h3>{t('个人笔记')}</h3><Link href="/settings" onClick={(event) => { event.preventDefault(); openSettings('notes'); }}>{t('查看全部')}</Link></div>
        {data.notes.length === 0 ? <p className="context-empty-text">{t('将任务报告存为笔记，方便下次使用。')}</p> : data.notes.slice(0, 8).map((item) => <button className="context-item" key={item.id} onClick={() => openSettings('notes')}>
          <span className="context-icon"><CheckCheck size={18} aria-hidden /></span><span><strong>{item.title}</strong><small>{dateText(item.updatedAt)}</small></span>
        </button>)}
      </section> : approvalRequests.length === 0 ? <div className="approvals-empty">
        <ShieldCheck size={36} strokeWidth={1.5} aria-hidden /><h2>{t('任务审批')}</h2><p>{t('暂无审批')}</p>
      </div> : <section className="context-approvals">
        <h2>{t('任务审批')}</h2>
        {approvalRequests.map((item) => <div className="context-approval" key={item.id}>
          <Link className="approval-origin" href={`/runs?run=${item.runId}`} onClick={() => setContextOpen(false)}>{data.runs.find((run) => run.id === item.runId)?.prompt ?? t('查看任务')}</Link>
          <AccessRequestCard item={item} refresh={reload} />
        </div>)}
      </section>}
      </div>
    </aside>
    {(mobileThreads || contextOpen) && <button className="panel-scrim" aria-label={t('关闭侧栏')} onClick={() => { setMobileThreads(false); setContextOpen(false); }} />}
    {(settingsSection !== undefined || url.pathname === '/settings') && <SettingsDialog initialSection={settingsSection ?? (url.searchParams.get('section') === 'connectors' ? 'connectors' : 'general')}
      value={data.prefs} notes={data.notes} requests={data.requests} loaded={prefsLoaded} loadError={error} refresh={reload}
      onClose={() => { setSettingsSection(undefined); if (url.pathname === '/settings') navigate('/'); }} />}
  </div>;
}

function App() {
  useLocale();
  const [config, setConfig] = useState<{ demo: boolean }>();
  const [error, setError] = useState('');
  const connect = useCallback(async () => {
    setError('');
    try { setConfig(await api('/config', appConfig)); }
    catch (cause) { setError(errorMessage(cause)); }
  }, []);
  useEffect(() => { void connect(); }, [connect]);
  if (!config) return <main className="connection-page"><div className="connection-card">
    <Mark size={58} />
    <h1>Halo</h1>
    <Notice error={error} />
    {error ? <button className="button primary" onClick={() => void connect()}>{t('重试连接')}</button>
      : <p role="status">{t('正在连接工作台…')}</p>}
  </div></main>;
  return <Workspace demo={config.demo} />;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(location.pathname === '/settings' && new URLSearchParams(location.hash.slice(1)).has('googleOAuth')
  ? <GoogleAuthorizationResult /> : <App />);
