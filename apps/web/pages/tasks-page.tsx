import { t } from '../i18n/index.ts';
import { ListTodo, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { isTerminal } from '../../../packages/contracts/index.ts';
import type { Run } from '../../../packages/contracts/index.ts';
import { Link } from '../shared/navigation.tsx';
import { Blank, dateText, Notice, PageTitle, Status } from '../shared/ui.tsx';
import { RunSummary, Timeline, useRunView } from '../conversation/run-view.tsx';

const triggerNames: Record<Run['trigger'], string> = { manual: '对话', schedule: '定时', trial: '试跑' };


export function Tasks({ runs, selected, refresh, showApprovals, mail }: {
  runs: Run[]; selected?: string; refresh: () => void; showApprovals: () => void; mail: ReactNode[];
}) {
  const { view, connection, error } = useRunView(selected);
  return <div className="page">
    <PageTitle title={t('任务')} description={t('查看后台执行、结果与遇到的问题。')} action={<Link className="button primary" href="/?new=1"><Plus size={16} aria-hidden />{t('新建任务')}</Link>} />
    <Notice error={error} />
    {selected && view && <section className="selected-run">
      <div className="row between"><h2>{view.run.prompt}</h2><Link href={`/?thread=${(view.delegation?.parentThreadId ?? view.run.threadId)}`}>{t('打开对话')}</Link></div>
      <Timeline items={view.items} partial={view.partial} />
      <RunSummary view={view} refresh={refresh} />
      {mail}
      {view.accessRequests.length > 0 && <button type="button" className="button subtle" onClick={showApprovals}>{t('查看审批')}</button>}
      <p className="live-status" role="status">{connection === 'reconnecting' && !isTerminal(view.run.status) ? t('正在重新连接任务进度…') : ''}</p>
    </section>}
    {runs.length === 0 ? <Blank title={t('暂无任务')} text={t('从对话发起一项任务后，它会出现在这里。')} /> : (
      <ul className="entry-list">{runs.map((item) => <li key={item.id}>
        <Link className="entry" href={`/runs?run=${item.id}`} aria-current={selected === item.id ? 'true' : undefined}>
          <span className="entry-icon"><ListTodo size={18} aria-hidden /></span>
          <span className="entry-text"><strong>{item.prompt}</strong><small>{t(triggerNames[item.trigger])} · {dateText(item.createdAt)}</small></span>
          <Status run={item} />
        </Link>
      </li>)}</ul>
    )}
  </div>;
}
