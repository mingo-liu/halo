import { useEffect, useId, useState } from 'react';
import { executionMode, executionSecurity } from '../../../packages/contracts/permissions.ts';
import type { ExecutionMode, ExecutionSecurity } from '../../../packages/contracts/permissions.ts';
import { t } from '../i18n/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';
import './execution-security-settings.css';

export function ExecutionSecuritySettings() {
  const modeHelpId = useId();
  const [value, setValue] = useState<ExecutionSecurity>();
  const [pendingMode, setPendingMode] = useState<ExecutionMode>();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/execution-security', executionSecurity, { signal: controller.signal }).then(setValue)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);

  if (!value) return error ? <Notice error={error} /> : <p className="muted" role="status">{t('正在加载…')}</p>;
  const selected = pendingMode ?? value.mode;
  const saving = pendingMode !== undefined;

  async function saveMode(mode: ExecutionMode) {
    if (saving || mode === value?.mode) return;
    setPendingMode(mode); setSaved(false); setError('');
    try {
      setValue(await api('/execution-security', executionSecurity, { method: 'PUT', body: { mode } }));
      setSaved(true);
    } catch (cause) {
      setError(errorMessage(cause));
      try { setValue(await api('/execution-security', executionSecurity)); } catch {}
    } finally { setPendingMode(undefined); }
  }

  return <>
    <div className="settings-card">
      <label className="settings-row">
        {t('审批模式')}
        <select name="mode" value={selected} disabled={saving} aria-describedby={modeHelpId}
          onChange={(event) => { void saveMode(executionMode.parse(event.currentTarget.value)); }}>
          <option value="manual">Manual</option>
          <option value="full">Full</option>
        </select>
      </label>
      <div className="execution-mode-help">
        <p id={modeHelpId} className="muted">{selected === 'manual'
          ? t('Manual 下，工作区内的离线操作直接执行，清单允许的额外文件写入和联网按次审批。')
          : t('Full 下，本地工具直接按部署配置的 SRT 范围执行。')}</p>
        <p className="muted">{t('模式变更仅影响新任务。文件和联网范围由部署配置决定。')}</p>
        <p className={saved || saving ? 'muted' : 'sr-only'} role="status">{saving ? t('正在保存…') : saved ? t('审批模式已更新。') : ''}</p>
        <Notice error={error} />
      </div>
    </div>
    <dl className="settings-card execution-security-details">
      <div className="settings-row">
        <dt>{t('当前审批模式')}</dt>
        <dd>{value.mode === 'manual' ? 'Manual' : 'Full'}</dd>
      </div>
      <div className="settings-row">
        <dt>{t('SRT 状态')}</dt>
        <dd>{value.srtAvailable ? t('已就绪') : t('自检未通过，本地工具已停用')}</dd>
      </div>
      <div className="settings-row">
        <dt>{t('工作目录')}</dt>
        <dd><code>{value.workspace}</code></dd>
      </div>
      <div className="settings-row">
        <dt>{t('SRT 联网范围')}</dt>
        <dd>{value.networkDomains.length === 0 ? t('禁止联网') : <>
          <span>{value.mode === 'manual' ? t('以下地址可逐次申请') : t('部署固定允许以下地址')}</span>
          <ul>{value.networkDomains.map((domain, index) => <li key={`${domain}-${index}`}><code>{domain}</code></li>)}</ul>
        </>}</dd>
      </div>
    </dl>
  </>;
}
