import { t } from '../i18n.ts';
import { useEffect, useState } from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { appearanceKey, applyAppearance, defaultAppearance, parseAppearance } from './appearance.ts';
import type { Appearance } from './appearance.ts';

export function AppearanceSettings() {
  const [value, setValue] = useState(() => {
    try { return parseAppearance(localStorage.getItem(appearanceKey)); }
    catch { return defaultAppearance; }
  });
  const [status, setStatus] = useState('');
  useEffect(() => {
    applyAppearance(value);
  }, [value]);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === appearanceKey || event.key === null) setValue(parseAppearance(event.newValue));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  function update(next: Appearance) {
    setValue(next);
    try {
      localStorage.setItem(appearanceKey, JSON.stringify(next));
      setStatus('已保存');
    } catch { setStatus('外观已应用，但浏览器禁止保存，刷新后会恢复默认。'); }
  }
  return <section className="settings-section" aria-labelledby="appearance-heading">
    <h3 id="appearance-heading">{t('外观')}</h3>
    <div className="settings-card">
      <div className="settings-row"><span>{t('显示模式')}</span>
        <fieldset className="settings-modes"><legend className="sr-only">{t('显示模式')}</legend>
          {([{ mode: 'light', label: t('浅色'), icon: Sun }, { mode: 'dark', label: t('深色'), icon: Moon }, { mode: 'system', label: t('跟随系统'), icon: Monitor }] satisfies { mode: Appearance['mode']; label: string; icon: typeof Sun }[])
            .map(({ mode, label, icon: Icon }) => <label key={mode} title={label}><input className="sr-only" type="radio" name="appearance-mode" checked={value.mode === mode} onChange={() => update({ ...value, mode })} />
              <span className="settings-mode-icon"><Icon size={21} strokeWidth={1.5} aria-hidden /><span className="sr-only">{label}</span></span></label>)}
        </fieldset>
      </div>
      <div className="settings-row"><span>{t('主题色')}</span>
        <fieldset className="settings-colors"><legend className="sr-only">{t('主题色')}</legend>
          {([{ color: 'green', label: t('松绿'), paint: '#3b5d4f' }, { color: 'blue', label: t('海蓝'), paint: '#2d5e9e' }, { color: 'purple', label: t('紫罗兰'), paint: '#6a4696' }, { color: 'orange', label: t('暖橙'), paint: '#99501f' }] satisfies { color: Appearance['color']; label: string; paint: string }[])
            .map(({ color, label, paint }) => <label key={color} title={label}><input className="sr-only" type="radio" name="appearance-color" checked={value.color === color} onChange={() => update({ ...value, color })} />
              <span className="settings-color" style={{ backgroundColor: paint }}><Check size={17} strokeWidth={2.5} aria-hidden /><span className="sr-only">{label}</span></span></label>)}
        </fieldset>
      </div>
    </div>
    <p className={status === '已保存' ? 'sr-only' : 'live-status'} role="status">{t(status)}</p>
  </section>;
}
