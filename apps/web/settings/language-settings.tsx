import { useState } from 'react';
import { getLocale, parseLocale, setLocale, t } from '../i18n/index.ts';

export function LanguageSettings() {
  const [status, setStatus] = useState('');
  return <section className="settings-section" aria-labelledby="language-heading">
    <h3 id="language-heading">{t('界面语言')}</h3>
    <div className="settings-card">
      <label className="settings-row">{t('界面语言')}
        <select value={getLocale()} onChange={(event) => {
          setStatus(setLocale(parseLocale(event.target.value)) ? '' : '语言已切换，但浏览器禁止保存，刷新后会恢复默认。');
        }}>
          <option value="zh-CN" lang="zh-CN">简体中文</option>
          <option value="en" lang="en">English</option>
        </select>
      </label>
    </div>
    <p className="live-status" role="status">{t(status)}</p>
  </section>;
}
