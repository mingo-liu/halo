import { getLocale, t } from '../i18n/index.ts';
import { ArrowDownToLine, Check, CircleAlert, Copy, Orbit } from 'lucide-react';
import { isValidElement, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import MarkdownRenderer from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import type { Run, RunStatus } from '../../../packages/contracts/index.ts';

export const statusNames: Record<RunStatus, string> = {
  queued: '排队中', running: '运行中', retry_wait: '等待重试', waiting_approval: '待确认',
  succeeded: '已完成', failed: '失败', cancelled: '已停止',
};
export const toolNames: Record<string, string> = {
  subagent: '安排子代理任务',
  github__list_repositories: '读取 GitHub 仓库列表',
  github__list_issues: '读取 GitHub Issues',
  gmail__search_messages: '搜索 Gmail 邮件',
  gmail__get_message: '读取 Gmail 邮件正文',
  gmail__get_thread: '读取 Gmail 邮件会话',
  propose_email: '提交邮件草稿',
  calendar__list_calendars: '读取 Google 日历列表',
  calendar__list_events: '读取 Google Calendar 日程',
  feishu__search_documents: '搜索飞书云文档',
  feishu__get_document: '读取飞书云文档正文',
  feishu__list_wiki_spaces: '列出飞书知识库',
  feishu__list_wiki_nodes: '列出飞书知识库节点',
  feishu__list_chats: '列出飞书会话',
  feishu__list_messages: '读取飞书会话消息',
  feishu__send_message: '发送飞书消息',
  read_attachment: '读取上传的文件',
  analyze_pdf: '分析 PDF 页面与图表',
  reuse_operation: '读取已完成操作的结果',
  search_web: '搜索公开资料', read_source: '阅读来源', create_report: '生成 Markdown 报告',
  search_memory: '检索长期记忆', read_memory: '读取主题记忆',
  remember: '保存长期记忆', update_memory: '更新长期记忆', forget_memory: '移除长期记忆',
};
export function Mark({ size = 38 }: { size?: number }) {
  return <span className={size > 38 ? "brand-mark large" : "brand-mark"}><Orbit aria-hidden size={size * 0.62} /></span>;
}
export function Notice({ error }: { error: string }) {
  return <p className={error ? 'notice error' : 'sr-only'} role="alert">
    {error && <><CircleAlert aria-hidden size={16} />{t(error)}</>}
  </p>;
}
export function Status({ run }: { run: Run }) {
  const stopping = run.cancelRequested && !['succeeded', 'failed', 'cancelled'].includes(run.status);
  return <span className={`status status-${run.status}`}><span aria-hidden />{stopping ? t('正在停止') : t(statusNames[run.status])}</span>;
}
export function PageTitle({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return <div className="page-title"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{action}</div>;
}
export function Blank({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return <section className="blank"><h2>{title}</h2><p>{text}</p>{children}</section>;
}
function CodeBlock({ children }: ComponentPropsWithoutRef<'pre'>) {
  const code = useRef<HTMLPreElement>(null);
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [feedback, setFeedback] = useState('');
  const language = isValidElement<{ className?: string }>(children)
    ? /\blanguage-([\w+-]+)/.exec(children.props.className ?? '')?.[1] : undefined;
  const copy = useCallback(async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(code.current?.textContent ?? '');
      setFeedback((previous) => previous === '已复制' ? '已复制\u00a0' : '已复制');
    } catch { setFeedback('复制失败，请手动选择代码'); }
    timer.current = setTimeout(() => setFeedback(''), 2500);
  }, []);
  useEffect(() => {
    const element = code.current;
    const onCommand = () => { void copy(); };
    element?.addEventListener('command', onCommand);
    return () => { element?.removeEventListener('command', onCommand); clearTimeout(timer.current); };
  }, [copy]);
  function download() {
    const url = URL.createObjectURL(new Blob([code.current?.textContent ?? ''], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `code.${language ?? 'txt'}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="code-block">
    <div className="code-header">
      <span className="code-language">{language ?? 'text'}</span>
      <span className="code-feedback" role="status">{t(feedback)}</span>
      <div className="code-actions">
        <button type="button" aria-label={t('复制 {v0} 代码', { v0: language ?? '' })} title={t('复制代码')} {...{ command: '--copy', commandfor: id }}
          onClick={() => { if (!('CommandEvent' in window)) void copy(); }}>
          {feedback.startsWith('已复制') ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
        </button>
        <button type="button" aria-label={t('下载 {v0} 代码', { v0: language ?? '' })} title={t('下载代码')} onClick={download}><ArrowDownToLine size={17} aria-hidden /></button>
      </div>
    </div>
    <pre ref={code} id={id} tabIndex={0} aria-label={t('{v0} 代码', { v0: language ?? '' })}>{children}</pre>
  </div>;
}

export function Markdown({ children }: { children: string }) {
  return <div className="markdown"><MarkdownRenderer skipHtml remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]} components={{
    img: () => null,
    pre: CodeBlock,
    table: ({ children: cells }: ComponentPropsWithoutRef<'table'>) => <div className="table-wrapper" role="region" aria-label={t('表格（可横向滚动）')} tabIndex={0}><table>{cells}</table></div>,
    a: ({ href, children: label }: ComponentPropsWithoutRef<'a'>) => <a href={href} target="_blank" rel="noreferrer noopener">{label}</a>,
  }}>{children}</MarkdownRenderer></div>;
}
const dates = {
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
  en: new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
};
export function dateText(time: number): string {
  return dates[getLocale()].format(time);
}
