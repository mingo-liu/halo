import { Bell, CalendarClock, CircleUserRound, ListTodo, MessageSquare, Plus, Settings as SettingsIcon } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { inboxItem, preferences } from '../../packages/contracts/index.ts';
import type { InboxItem, Note, Preferences, Run, Schedule, Thread } from '../../packages/contracts/index.ts';
import { api, ApiError, errorMessage, session, success } from './api.ts';
import { Link, navigate, useLocation } from './navigation.tsx';
import { Chat, Inbox, Schedules, Settings, Tasks, schemas } from './pages.tsx';
import { Mark, Notice } from './ui.tsx';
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

  return <div className="workspace">
    <a className="skip-link" href="#main">跳到主要内容</a>
    <aside className="sidebar">
      <Link href="/" className="brand"><Mark /><span><strong>Halo</strong><small>个人工作台</small></span></Link>
      <Link href="/" className="new-chat"><Plus size={18} aria-hidden />新对话</Link>
      <nav aria-label="工作台导航">
        {nav.map(({ href, title, icon: Icon }) => <Link key={href} href={href} aria-current={url.pathname === href ? 'page' : undefined}>
          <Icon size={18} aria-hidden /><span>{title}</span>{href === '/inbox' && unread > 0 && <span className="nav-count">{unread}</span>}
        </Link>)}
      </nav>
      <div className="sidebar-history">
        <h2>最近对话</h2>
        {data.threads.length === 0 ? <p>发送第一条任务来开始。</p> : <ul>{data.threads.slice(0, 30).map((item) => <li key={item.id}>
          <Link title={item.title} href={`/?thread=${item.id}`} aria-current={threadId === item.id && url.pathname === '/' ? 'page' : undefined}>{item.title}</Link>
        </li>)}</ul>}
      </div>
      <Link className="account" href="/settings"><CircleUserRound size={20} aria-hidden /><span>我的工作台</span></Link>
    </aside>
    <main id="main" tabIndex={-1} className="main">
      <header className="topbar"><span>{page?.title ?? '对话'}</span>{demo && <span className="demo-label">演示模式</span>}</header>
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
