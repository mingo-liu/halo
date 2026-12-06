import { Check, ChevronDown, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { modelInfo } from '../../../packages/contracts/model.ts';
import type { ModelInfo, ReasoningLevel } from '../../../packages/contracts/model.ts';
import { api, errorMessage } from '../shared/api.ts';
import { t } from '../i18n/index.ts';

const nativePopover = 'popover' in HTMLElement.prototype;
const nativeInvoker = 'commandForElement' in HTMLButtonElement.prototype;
const reasoningNames: Record<ModelInfo['reasoning'], string> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', default: '默认', unavailable: '不适用',
};

export function ComposerModelInfo({ onSavingChange }: { onSavingChange: (saving: boolean) => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [model, setModel] = useState<ModelInfo>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const update = () => { void api('/model', modelInfo, { signal: controller.signal }).then(setModel).catch(() => {
      if (!controller.signal.aborted) setError('模型信息不可用');
    }); };
    update(); window.addEventListener('halo-model-changed', update);
    return () => { controller.abort(); window.removeEventListener('halo-model-changed', update); };
  }, []);

  function close() {
    if (nativePopover) panel.current?.hidePopover();
    setOpen(false);
  }

  async function selectLevel(reasoning: ReasoningLevel) {
    if (!model || saving) return;
    setSaving(true);
    onSavingChange(true);
    setError('');
    try {
      setModel(await api('/model', modelInfo, { method: 'PUT', body: { id: model.id, providerId: model.providerId, reasoning } }));
      close();
      trigger.current?.focus();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); onSavingChange(false); }
  }

  useLayoutEffect(() => {
    if (!open) return;
    function position() {
      if (!trigger.current || !panel.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const box = panel.current;
      box.style.left = `${Math.max(8, Math.min(rect.right - box.offsetWidth, innerWidth - box.offsetWidth - 8))}px`;
      box.style.top = `${Math.max(8, Math.min(rect.top - box.offsetHeight - 8, innerHeight - box.offsetHeight - 8))}px`;
    }
    function dismiss(event: Event) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) close();
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); close(); trigger.current?.focus(); }
    }
    position();
    panel.current?.focus();
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open, model, error]);

  return <div className="composer-model">
    <button ref={trigger} type="button" className="model-info-trigger" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={id} aria-label={model ? t('模型设置：{model}，推理：{reasoning}', { model: model.name, reasoning: t(reasoningNames[model.reasoning]) }) : t('模型设置')}
      {...(nativeInvoker && nativePopover ? { commandfor: id, command: 'toggle-popover' } : nativePopover ? { popoverTarget: id } : {})}
      onClick={() => { if (!nativePopover) setOpen(!open); }}>
      <span className="model-info-name">{model?.name ?? t(error ? '模型信息不可用' : '正在加载模型…')}</span>
      {model && <span className="model-info-effort">{t(reasoningNames[model.reasoning])}</span>}
      <ChevronDown size={14} aria-hidden />
    </button>
    <div ref={panel} id={id} className="model-info-panel" role="dialog" aria-modal="false" aria-labelledby={`${id}-heading`}
      tabIndex={-1} popover={nativePopover ? 'auto' : undefined} hidden={!nativePopover && !open}
      onToggle={(event) => setOpen(event.newState === 'open')}>
      <div className="model-info-heading"><h2 id={`${id}-heading`}>{model?.name ?? t('模型设置')}</h2>
        <button type="button" className="model-info-close" aria-label={t('关闭模型设置')} onClick={() => { close(); trigger.current?.focus(); }}><X size={16} aria-hidden /></button>
      </div>
      {model && <fieldset className="model-reasoning" disabled={saving} aria-busy={saving}>
        <legend>{t('推理级别')}</legend>
        {model.levels.length ? model.levels.map((level) => <label key={level}>
          <input className="sr-only" type="radio" name={`${id}-reasoning`} value={level} checked={model.reasoning === level}
            onChange={() => void selectLevel(level)} />
          <span>{t(reasoningNames[level])}<Check size={16} aria-hidden /></span>
        </label>) : <span className="model-reasoning-unavailable">{t(reasoningNames[model.reasoning])}</span>}
      </fieldset>}
      <span className="sr-only" role="status">{saving ? t('正在保存…') : ''}</span>
      {error && <p role="alert">{t(error)}</p>}
    </div>
  </div>;
}
