import { CircleAlert, Orbit } from 'lucide-react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import MarkdownRenderer from 'react-markdown';
import type { Run, RunStatus } from '../../packages/contracts/index.ts';

export const statusNames: Record<RunStatus, string> = {
  queued: '排队中', running: '运行中', waiting_approval: '待确认',
  succeeded: '已完成', failed: '失败', cancelled: '已停止',
};
export const toolNames: Record<string, string> = {
  search_web: '搜索公开资料', read_source: '阅读来源', create_report: '生成 Markdown 报告', replace_note: '修改笔记',
};
export function Mark({ size = 38 }: { size?: number }) {
  return <span className={size > 38 ? "brand-mark large" : "brand-mark"}><Orbit aria-hidden size={size * 0.62} /></span>;
}
export function Notice({ error }: { error: string }) {
  return <p className={error ? 'notice error' : 'sr-only'} role="alert">
    {error && <><CircleAlert aria-hidden size={16} />{error}</>}
  </p>;
}
export function Status({ run }: { run: Run }) {
  const stopping = run.cancelRequested && (run.status === 'queued' || run.status === 'running' || run.status === 'waiting_approval');
  return <span className={`status status-${run.status}`}><span aria-hidden />{stopping ? '正在停止' : statusNames[run.status]}</span>;
}
export function PageTitle({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="page-title"><div><h1>{title}</h1><p>{description}</p></div>{action}</div>;
}
export function Blank({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return <section className="blank"><h2>{title}</h2><p>{text}</p>{children}</section>;
}
export function Markdown({ children }: { children: string }) {
  return <div className="markdown"><MarkdownRenderer skipHtml components={{
    img: () => null,
    a: ({ href, children: label }: ComponentPropsWithoutRef<'a'>) => <a href={href} target="_blank" rel="noreferrer noopener">{label}</a>,
  }}>{children}</MarkdownRenderer></div>;
}
const dates = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function dateText(time: number): string {
  return dates.format(time);
}
