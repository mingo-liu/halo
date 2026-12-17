import { t } from '../i18n/index.ts';
import { Check, ChevronRight, Copy } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { TimelineItem } from '../../../packages/contracts/index.ts';
import { toolNames } from '../shared/ui.tsx';

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;
const stateNames = { done: '完成', error: '未完成', waiting: '等待确认', running: '进行中' };

function commandPurpose(command: string): string {
  const first = command.trim().split(/\s+/)[0]?.split('/').at(-1);
  switch (first) {
    case 'mv': return '移动文件';
    case 'cp': return '复制文件';
    case 'mkdir': return '创建目录';
    case 'rm': return '删除文件';
    case 'ls': case 'stat': case 'test': return '检查文件';
    case 'cat': case 'head': case 'tail': return '查看文件内容';
    case 'python': case 'python3': return '运行 Python 程序';
    case 'node': return '运行 JavaScript 程序';
    case 'git': return '运行 Git 命令';
    default: return '执行命令';
  }
}

function scheduleDetails(key: string, value: unknown) {
  return key === 'timezone' ? undefined : value;
}

function scheduleOutput(text: string) {
  try { return JSON.stringify(JSON.parse(text), scheduleDetails, 2); }
  catch { return text; }
}

export function ToolCall({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(item.state === 'error');
  const [feedback, setFeedback] = useState('');
  const lastFeedback = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const commandId = useId();
  const commandBlock = useRef<HTMLPreElement>(null);
  const command = item.shell?.command ?? (typeof item.arguments?.command === 'string' ? item.arguments.command : undefined);
  const plan = ['list_schedules', 'create_schedule', 'update_schedule', 'cancel_schedule', 'snooze_reminder'].includes(item.name);
  const shell = item.name === 'bash';
  const purpose = t(command ? commandPurpose(command) : '执行命令');
  const copy = useCallback(async () => {
    if (command === undefined) return;
    let message;
    try { await navigator.clipboard.writeText(command); message = '命令已复制'; }
    catch { message = '复制失败，请选择命令文字手动复制'; }
    clearTimeout(timer.current);
    const next = lastFeedback.current === message ? `${message}\u00a0` : message;
    lastFeedback.current = next;
    setFeedback(next);
    timer.current = setTimeout(() => setFeedback(''), 3000);
  }, [command]);
  useEffect(() => {
    if (item.state === 'error') setOpen(true);
  }, [item.state]);
  useEffect(() => {
    const element = commandBlock.current;
    const onCommand = () => { void copy(); };
    element?.addEventListener('command', onCommand);
    return () => { element?.removeEventListener('command', onCommand); clearTimeout(timer.current); };
  }, [copy]);
  return <details className={`tool-call tool-${item.state}`} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>
      <ChevronRight className="tool-chevron" size={14} aria-hidden />
      <span className="tool-call-label">{shell ? t('运行命令 · {v0}', { v0: purpose }) : t(toolNames[item.name] ?? item.name)}</span>
      <span className="tool-call-state">{t(stateNames[item.state])}</span>
    </summary>
    <div className="tool-call-body">
      {shell ? <>
        <dl className="tool-call-meta">
          <div><dt>{t('工作目录')}</dt><dd>{item.shell?.cwd ?? t('未记录')}</dd></div>
          <div><dt>{t('退出码')}</dt><dd>{item.shell?.exitCode ?? (item.state === 'running' || item.state === 'waiting' ? t('尚未结束') : t('未记录'))}</dd></div>
        </dl>
        <div className="tool-command-heading"><span>{t('完整命令')}</span>
          {command !== undefined && <button type="button" className="button subtle" aria-label={t('复制命令：{v0}', { v0: purpose })} {...{ command: '--copy', commandfor: commandId }}
            onClick={() => { if (!('CommandEvent' in window)) void copy(); }}>
            {feedback.startsWith('命令已复制') ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}{t('复制命令')}
          </button>}
          <span className="tool-copy-feedback" role="status">{t(feedback)}</span>
        </div>
        <pre ref={commandBlock} id={commandId} tabIndex={0} aria-label={t('完整命令')}><code>{command ?? t('此历史记录未保存完整命令。')}</code></pre>
      </> : item.arguments && <>
        <p>{t('调用参数')}</p><pre tabIndex={0} aria-label={t('调用参数')}><code>{JSON.stringify(item.arguments, plan ? scheduleDetails : undefined, 2)}</code></pre>
      </>}
      <p>{shell ? t('命令输出') : t('执行输出')}</p>
      <pre className="tool-call-output" tabIndex={0} aria-label={shell ? t('命令输出') : t('执行输出')}><code>
        {(plan ? scheduleOutput(item.text) : item.text) || (item.state === 'running' || item.state === 'waiting' ? t('等待输出…') : t('无输出'))}
      </code></pre>
      {item.outputTruncated && <p className="muted">{t('输出较长，仅显示保留的部分。')}
        {item.shell?.fullOutputPath && <> {t('完整输出文件：')}<code>{item.shell.fullOutputPath}</code></>}
      </p>}
    </div>
  </details>;
}
