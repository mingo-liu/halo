import { Bell, CalendarClock, CheckCheck, CheckCircle2, CircleUserRound, ListTodo, Menu, MessageSquare, PanelRight, Plus, Search, Settings as SettingsIcon, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { inboxItem, preferences } from '../../packages/contracts/index.ts';
import type { InboxItem, Note, Preferences, Run, Schedule, Thread } from '../../packages/contracts/index.ts';
import { api, ApiError, errorMessage, session, success } from './api.ts';
import { Link, navigate, useLocation } from './navigation.tsx';
import { Chat, Inbox, Schedules, Settings, Tasks, schemas } from './pages.tsx';
import { dateText, Mark, Notice, statusNames } from './ui.tsx';
import './styles.css';

const nav = [
  { href: '/', title: '对话', icon: MessageSquare },
  { href: '/runs', title: '任务', icon: ListTodo },
  { href: '/inbox', title: '收件箱', icon: Bell },
  { href: '/schedules', title: '定时任务', icon: CalendarClock },
  { href: '/settings', title: '设置', icon: SettingsIcon },
];
const defaultPreferences: Preferences = { language: '简体中文', format: '', topics: '' };
type WorkspaceData = { threads: Thread[]; runs: Run[]; inbox: InboxItem[]; schedules: Schedule[]; notes: Note[]; prefs: Preferences };
const initialData: WorkspaceData = { threads: [], runs: [], inbox: [], schedules: [], notes: [], prefs: defaultPreferences };

function Login({ onLogin, demo }: { onLogin: () => void; demo: boolean }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credentials = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      await api('/login', success, { method: 'POST', body: credentials });
      onLogin();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <main className="login-page">
    <div className="login-card">
      <Mark size={58} />
      <h1>登录 Halo</h1>
      <p>进入你的个人 Agent 工作台。</p>
      {demo && <p className="tag">演示模式</p>}
      <form onSubmit={(event) => void login(event)}>
        <label htmlFor="password">工作台密码</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
        <button className="button primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
      </form>
      <Notice error={error} />
    </div>
  </main>;
}

function Workspace({ demo, onLogout }: { demo: boolean; onLogout: () => void }) {
  const url = useLocation();
  const [data, setData] = useState(initialData);
  const [error, setError] = useState('');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [mobileThreads, setMobileThreads] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState<'activity' | 'notes'>('activity');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const [threads, runs, inbox, schedules, notes, prefs] = await Promise.all([
        api('/threads', schemas.threads, { signal }), api('/runs', schemas.runs, { signal }),
        api('/inbox', inboxItem.array(), { signal }), api('/schedules', schemas.schedules, { signal }),
        api('/notes', schemas.notes, { signal }), api('/preferences', preferences, { signal }),
      ]);
      setData({ threads, runs, inbox, schedules, notes, prefs });
      setPrefsLoaded(true);
      setError('');
    } catch (cause) {
      if (signal?.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onLogout();
      else setError(errorMessage(cause));
    }
  }, [onLogout]);
  useEffect(() => {
    const controller = new AbortController();
    const update = () => { void refresh(controller.signal); };
    update();
    const timer = setInterval(update, 3200);
    return () => { clearInterval(timer); controller.abort(); };
  }, [refresh]);
  const reload = () => { void refresh(); };
  const unread = data.inbox.filter((item) => !item.read).length;
  const threadId = url.searchParams.get('thread');
  const thread = data.threads.find((item) => item.id === threadId);
  const itemFrom = data.runs.find((item) => item.id === url.searchParams.get('from'));
  const page = nav.find((item) => item.href === url.pathname);
  async function logout() { await api('/logout', success, { method: 'POST' }); onLogout(); }

  const threads = data.threads.filter((item) => item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const recent = (thread ? data.runs.filter((item) => item.threadId === thread.id) : data.runs).slice(0, 8);
  const goTo = (path: string) => { setMobileThreads(false); setContextOpen(false); navigate(path); };

  return <div className={`workspace${mobileThreads ? ' threads-open' : ''}${contextOpen ? ' context-open' : ''}`}>
    <a className="skip-link" href="#main">跳到主要内容</a>
    <aside className="nav-rail">
      <Link href="/" className="rail-brand" aria-label="Halo 首页"><Mark /></Link>
      <nav aria-label="工作台导航">
        {nav.map(({ href, title, icon: Icon }) => <Link key={href} href={href} title={title} aria-label={title}
          aria-current={url.pathname === href ? 'page' : undefined} onClick={() => { setMobileThreads(false); setContextOpen(false); }}>
          <Icon size={21} strokeWidth={1.7} aria-hidden />{href === '/inbox' && unread > 0 && <span className="rail-count">{unread}</span>}
        </Link>)}
      </nav>
      <Link className="rail-new" href="/" title="新对话" aria-label="新对话"><Plus size={22} aria-hidden /></Link>
      <Link className="rail-account" href="/settings" aria-label="个人设置" title="个人设置"><CircleUserRound size={23} strokeWidth={1.5} aria-hidden /></Link>
    </aside>
    <aside className="sidebar" aria-label="会话列表">
      <div className="thread-heading"><span>Halo</span><span className="muted">个人空间</span>
        <button className="icon-button mobile-close" aria-label="关闭会话列表" onClick={() => setMobileThreads(false)}><X size={18} /></button>
      </div>
      <label className="thread-search"><Search size={17} aria-hidden /><span className="sr-only">搜索对话</span>
        <input placeholder="搜索对话" type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <Link href="/" className={`main-chat${!threadId && url.pathname === '/' ? ' selected' : ''}`} onClick={() => setMobileThreads(false)}>
        <MessageSquare size={17} strokeWidth={1.6} aria-hidden />新对话<Plus size={17} aria-hidden />
      </Link>
      <div className="sidebar-history">
        <div className="history-heading"><h2>最近对话</h2><Link href="/" aria-label="创建对话"><Plus size={17} /></Link></div>
        {threads.length === 0 ? <p>{query ? '没有匹配的对话' : '从一条消息开始。'}</p> : <ul>{threads.map((item) => <li key={item.id}>
          <Link title={item.title} href={`/?thread=${item.id}`} onClick={() => setMobileThreads(false)}
            aria-current={threadId === item.id && url.pathname === '/' ? 'page' : undefined}>
            <span>{item.title}</span><small>{dateText(item.updatedAt)}</small>
          </Link>
        </li>)}</ul>}
      </div>
      <Link className="sidebar-footer" href="/schedules"><CalendarClock size={17} aria-hidden />定时任务<span>{data.schedules.filter((item) => item.enabled).length}</span></Link>
    </aside>
    <main id="main" tabIndex={-1} className="main">
      <header className="topbar">
        <button className="icon-button threads-toggle" aria-label="打开会话列表" aria-expanded={mobileThreads} onClick={() => { setMobileThreads(!mobileThreads); setContextOpen(false); }}><Menu size={20} /></button>
        <div className="topbar-title"><strong>{url.pathname === '/' ? thread?.title ?? 'Halo' : page?.title}</strong>
          <span>{url.pathname === '/' ? '你的个人助理' : '个人空间'}</span></div>
        {demo && <span className="demo-label">演示模式</span>}
        <div className="topbar-actions"><Link href="/" className="button secondary"><Plus size={16} aria-hidden />新对话</Link>
          <button className="icon-button context-toggle" aria-label="打开助理面板" aria-expanded={contextOpen} onClick={() => { setContextOpen(!contextOpen); setMobileThreads(false); }}><PanelRight size={20} /></button></div>
      </header>
      <div className="main-content">
        <Notice error={error} />
        {url.pathname === '/runs' ? <Tasks runs={data.runs} selected={url.searchParams.get('run') ?? undefined} refresh={reload} />
          : url.pathname === '/inbox' ? <Inbox items={data.inbox} runs={data.runs} refresh={reload} />
          : url.pathname === '/schedules' ? <Schedules items={data.schedules} origin={itemFrom} refresh={reload} />
          : url.pathname === '/settings' ? (prefsLoaded
            ? <Settings value={data.prefs} notes={data.notes} refresh={reload} logout={logout} />
            : <p className="loading" role="status">正在加载设置…</p>)
          : threadId && !thread && !prefsLoaded ? <p className="loading" role="status">正在加载对话…</p>
          : <Chat key={threadId ?? 'new'} selected={thread} runs={data.runs} refresh={reload} />}
      </div>
    </main>
    <aside className="context-panel" aria-label="助理面板">
      <button className="icon-button close-context" aria-label="关闭助理面板" onClick={() => setContextOpen(false)}><X size={19} /></button>
      <div className="assistant-profile"><Mark size={58} /><h2>Halo</h2><p>和你一起，把事情做好。</p><Link href="/settings" className="profile-settings"><SettingsIcon size={14} aria-hidden />助理偏好</Link></div>
      <div className="context-tabs" role="group" aria-label="助理信息">
        <button aria-pressed={contextTab === 'activity'} onClick={() => setContextTab('activity')}><ListTodo size={16} aria-hidden />动态</button>
        <button aria-pressed={contextTab === 'notes'} onClick={() => setContextTab('notes')}><CheckCheck size={16} aria-hidden />笔记</button>
      </div>
      {contextTab === 'activity' ? <>
        <section className="context-section"><div className="context-heading"><h3>执行计划</h3><Link href="/schedules" title="管理执行计划"><Plus size={17} aria-hidden /><span className="sr-only">管理执行计划</span></Link></div>
          {data.schedules.filter((item) => item.enabled).length === 0 ? <div className="context-empty"><CalendarClock size={20} aria-hidden /><p>让 Halo 定期为你做事。</p><Link href="/schedules" onClick={() => setContextOpen(false)}>创建执行计划</Link></div>
            : data.schedules.filter((item) => item.enabled).slice(0, 3).map((item) => <button className="context-item" key={item.id} onClick={() => goTo('/schedules')}>
              <span className="context-icon"><CalendarClock size={18} aria-hidden /></span><span><strong>{item.title}</strong><small>{item.nextRunAt ? dateText(item.nextRunAt) : item.time}</small></span></button>)}
        </section>
        <section className="context-section"><div className="context-heading"><h3>{thread ? '会话动态' : '最近动态'}</h3><Link href="/runs" onClick={() => setContextOpen(false)}>查看全部</Link></div>
          {recent.length === 0 ? <p className="context-empty-text">任务的进展和结果会显示在这里。</p> : recent.map((item) => <button key={item.id} className="context-item" onClick={() => goTo(`/runs?run=${item.id}`)}>
            <span className="context-icon"><CheckCircle2 size={18} strokeWidth={1.5} aria-hidden /></span>
            <span><strong>{item.prompt}</strong><small>{statusNames[item.status]} · {dateText(item.updatedAt)}</small></span>
          </button>)}
        </section>
      </> : <section className="context-section"><div className="context-heading"><h3>个人笔记</h3><Link href="/settings" onClick={() => setContextOpen(false)}>查看全部</Link></div>
        {data.notes.length === 0 ? <p className="context-empty-text">将任务报告存为笔记，方便下次使用。</p> : data.notes.slice(0, 8).map((item) => <button className="context-item" key={item.id} onClick={() => goTo('/settings')}>
          <span className="context-icon"><CheckCheck size={18} aria-hidden /></span><span><strong>{item.title}</strong><small>{dateText(item.updatedAt)}</small></span>
        </button>)}
      </section>}
    </aside>
    {(mobileThreads || contextOpen) && <button className="panel-scrim" aria-label="关闭侧栏" onClick={() => { setMobileThreads(false); setContextOpen(false); }} />}
  </div>;
}

function App() {
  const [sessionInfo, setSessionInfo] = useState<{ authenticated: boolean; demo: boolean }>();
  const [error, setError] = useState('');
  const getSession = useCallback(async () => {
    setError('');
    try { setSessionInfo(await api('/session', session)); }
    catch (cause) { setError(errorMessage(cause)); }
  }, []);
  useEffect(() => { void getSession(); }, [getSession]);
  const login = useCallback(() => {
    setSessionInfo((info) => ({ authenticated: true, demo: info?.demo ?? false }));
  }, []);
  const logout = useCallback(() => {
    setSessionInfo((info) => ({ authenticated: false, demo: info?.demo ?? false }));
    navigate('/');
  }, []);
  if (!sessionInfo) return <main className="login-page"><div className="login-card">
    <Mark size={58} />
    <h1>Halo</h1>
    <Notice error={error} />
    {error ? <button className="button primary" onClick={() => void getSession()}>重试连接</button>
      : <p role="status">正在连接工作台…</p>}
  </div></main>;
  return sessionInfo.authenticated ? <Workspace onLogout={logout} demo={sessionInfo.demo} />
    : <Login onLogin={login} demo={sessionInfo.demo} />;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
