import { t } from '../i18n/index.ts';
import { useState } from 'react';
import { isTerminal, run } from '../../../packages/contracts/index.ts';
import type { Subagent } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Link } from '../shared/navigation.tsx';
import { Notice, statusNames } from '../shared/ui.tsx';
import './subagents.css';

export function SubagentActivity({ items, refresh }: { items: Subagent[]; refresh: () => void }) {
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');
  async function stop(item: Subagent) {
    setWorking(item.id);
    setError('');
    try { await api(`/runs/${item.childRunId}/cancel`, run, { method: 'POST' }); refresh(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(''); }
  }
  const visible = items.filter((item) => !isTerminal(item.status) || (item.mode === 'background' && !item.delivered && item.status !== 'cancelled'));
  return <>
    {visible.length > 0 && <section className="subagent-activity" aria-label={t('子代理任务')}>
      <h2>{t('正在处理的任务')}</h2>
      <ul>{visible.map((item) => <li key={item.id}>
        <span><Link href={`/runs?run=${item.childRunId}`}>{item.title}</Link><small>{item.mode === 'background' ? t('后台') : t('前台')} · {isTerminal(item.status) ? t('结果就绪，等待当前回复结束') : t(statusNames[item.status])}</small></span>
        {!isTerminal(item.status) && <button type="button" className="button subtle" disabled={working === item.id} onClick={() => void stop(item)}>{t('停止')}<span className="sr-only">{item.title}</span></button>}
      </li>)}</ul>
      <p>{visible.some((item) => item.mode === 'background') ? t('后台任务独立执行，你可以继续聊天。') : t('前台任务完成后，Halo 将继续回答。')}</p>
    </section>}
    <Notice error={error} />
  </>;
}
