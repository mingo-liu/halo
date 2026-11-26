import { useEffect, useState } from 'react';
import { appearance, appearanceKey, applyAppearance, defaultAppearance, parseAppearance } from './appearance.ts';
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
      setStatus('外观已保存到当前浏览器。');
    } catch { setStatus('外观已应用，但浏览器禁止保存，刷新后会恢复默认。'); }
  }
  return <section className="panel-form" aria-labelledby="appearance-heading">
    <h2 id="appearance-heading">外观</h2>
    <fieldset className="appearance-options"><legend>显示模式</legend>
      {([{ mode: 'system', label: '跟随系统' }, { mode: 'light', label: '浅色' }, { mode: 'dark', label: '深色' }] satisfies { mode: Appearance['mode']; label: string }[])
        .map(({ mode, label }) => <label key={mode}><input type="radio" name="appearance-mode" checked={value.mode === mode} onChange={() => update({ ...value, mode })} />{label}</label>)}
    </fieldset>
    <label>主题色<select value={value.color} onChange={(event) => update({ ...value, color: appearance.shape.color.parse(event.target.value) })}>
      <option value="green">松绿</option><option value="blue">海蓝</option><option value="purple">紫罗兰</option><option value="orange">暖橙</option>
    </select></label>
    <p className="live-status" role="status">{status || '立即生效，仅影响当前浏览器。'}</p>
  </section>;
}
