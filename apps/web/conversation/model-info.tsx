import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { modelInfo } from '../../../packages/contracts/model.ts';
import type { ModelInfo } from '../../../packages/contracts/model.ts';
import { availableModel, providerCatalog } from '../../../packages/contracts/providers.ts';
import type { ModelSelection } from '../../../packages/contracts/providers.ts';
import { api, errorMessage } from '../shared/api.ts';
import { t } from '../i18n/index.ts';

const nativePopover = 'popover' in HTMLElement.prototype;
const nativeInvoker = 'commandForElement' in HTMLButtonElement.prototype;
const reasoningNames: Record<ModelInfo['reasoning'], string> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', default: '默认', unavailable: '不适用',
};

type ModelGroup = { id: string; name: string; models: { id: string; name: string }[] };

export function ComposerModelInfo({ onSavingChange }: { onSavingChange: (saving: boolean) => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const [model, setModel] = useState<ModelInfo>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [groups, setGroups] = useState<ModelGroup[]>();
  const [catalogError, setCatalogError] = useState('');
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<number>();
  const levels = model?.levels ?? [];
  const hasSlider = levels.length > 1;
  const showSlider = hasSlider && !choosing;
  const index = preview ?? Math.max(0, levels.findIndex((level) => level === model?.reasoning));
  const displayedReasoning = (preview !== undefined ? levels[index] : undefined) ?? model?.reasoning;
  const modelName = model ? (model.id ? model.name : t(model.name)) : t(error ? '模型信息不可用' : '正在加载模型…');

  useEffect(() => {
    const controller = new AbortController();
    const update = () => { void api('/model', modelInfo, { signal: controller.signal }).then((next) => {
      setModel(next);
      setPreview(undefined);
      setError('');
    }).catch(() => {
      if (!controller.signal.aborted) setError('模型信息不可用');
    }); };
    update(); window.addEventListener('halo-model-changed', update);
    return () => { controller.abort(); window.removeEventListener('halo-model-changed', update); };
  }, []);

  useEffect(() => {
    if (!open || !choosing) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setGroups(undefined);
      setCatalogError('');
      try {
        const catalog = await api('/providers', providerCatalog, { signal });
        const providers = catalog.providers.filter((provider) => provider.status === 'configured' && provider.id !== 'typesafe');
        const results = await Promise.allSettled(providers.map(async ({ id, name }) => ({
          id, name, models: await api(`/providers/${id}/models`, availableModel.array(), { signal }),
        })));
        if (signal.aborted) return;
        setGroups(results.flatMap((result) => result.status === 'fulfilled' && result.value.models.length ? [result.value] : []));
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) setCatalogError(errorMessage(failed.reason));
      } catch (cause) {
        if (signal.aborted) return;
        setGroups([]);
        setCatalogError(errorMessage(cause));
      }
    }
    void load();
    return () => controller.abort();
  }, [open, choosing, catalogAttempt]);

  function resetPopover() {
    setOpen(false);
    setChoosing(false);
    setPreview(undefined);
  }

  function close() {
    if (nativePopover && panel.current?.matches(':popover-open')) panel.current.hidePopover();
    resetPopover();
  }

  function closeAndFocus() {
    close();
    trigger.current?.focus();
  }

  function showReasoning() {
    setChoosing(false);
    setError('');
  }

  async function selectModel(selection: ModelSelection) {
    if (saving) return;
    if (selection.providerId === model?.providerId && selection.modelId === model.id) {
      showReasoning();
      return;
    }
    setSaving(true);
    onSavingChange(true);
    setError('');
    try {
      const next = await api('/providers/defaults', modelInfo, { method: 'PATCH', body: selection });
      setModel(next);
      showReasoning();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
      onSavingChange(false);
    }
  }

  const saveLevel = useEffectEvent(async (index: number) => {
    const reasoning = model?.levels[index];
    if (!model || !reasoning || saving) return;
    if (model.reasoning === reasoning) {
      setPreview(undefined);
      return;
    }
    setSaving(true);
    onSavingChange(true);
    setPreview(index);
    setError('');
    try {
      setModel(await api('/model', modelInfo, { method: 'PUT', body: { id: model.id, providerId: model.providerId, reasoning } }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setPreview(undefined); setSaving(false); onSavingChange(false); }
  });

  useEffect(() => {
    const input = slider.current;
    if (!input) return;
    // Native change commits a drag on release. React's onChange previews each step.
    const commit = () => { void saveLevel(input.valueAsNumber); };
    input.addEventListener('change', commit);
    return () => input.removeEventListener('change', commit);
  }, [showSlider]);

  const escape = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (choosing) showReasoning();
    else closeAndFocus();
  });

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
    const onKeyDown = (event: globalThis.KeyboardEvent) => escape(event);
    position();
    const resize = new ResizeObserver(position);
    if (panel.current) resize.observe(panel.current);
    if (trigger.current) resize.observe(trigger.current);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      resize.disconnect();
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) (choosing ? listHeading.current : chooseButton.current)?.focus({ preventScroll: true });
  }, [open, choosing]);

  return <div className="composer-model">
    <button ref={trigger} type="button" className="model-info-trigger" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={id} aria-label={model ? t('模型设置：{model}，推理：{reasoning}', { model: model.name, reasoning: t(reasoningNames[model.reasoning]) }) : t('模型设置')}
      {...(nativeInvoker && nativePopover ? { commandfor: id, command: 'toggle-popover' } : nativePopover ? { popoverTarget: id } : {})}
      onClick={() => { if (!nativePopover) { if (open) resetPopover(); else setOpen(true); } }}>
      <span className="model-info-name">{modelName}</span>
      {model && <span className="model-info-effort">{t(reasoningNames[model.reasoning])}</span>}
    </button>
    <div ref={panel} id={id} className="model-info-panel" role="dialog" aria-modal="false" aria-labelledby={`${id}-heading`}
      tabIndex={-1} popover={nativePopover ? 'auto' : undefined} hidden={!nativePopover && !open}
      onToggle={(event) => {
        if (event.newState === 'open') setOpen(true);
        else resetPopover();
      }}>
      {choosing ? <>
        <div className="model-picker-heading">
          <button type="button" className="model-info-icon-button" aria-label={t('推理级别')} onClick={showReasoning}><ChevronLeft size={16} aria-hidden /></button>
          <h2 ref={listHeading} id={`${id}-heading`} tabIndex={-1}>{t('模型选择')}</h2>
          <button type="button" className="model-info-icon-button" aria-label={t('关闭模型设置')} onClick={closeAndFocus}><X size={16} aria-hidden /></button>
        </div>
        {groups?.length ? <div className="model-picker-list">
          {groups.map((group) => <div key={group.id}>
            {groups.length > 1 && <h3>{group.name}</h3>}
            <ul aria-label={group.name}>{group.models.map((option) => {
              const current = group.id === model?.providerId && option.id === model.id;
              return <li key={option.id}><button type="button" aria-current={current || undefined} aria-disabled={saving}
                onClick={() => void selectModel({ providerId: group.id, modelId: option.id })}>
                <span>{option.name}</span>{current && <Check size={16} aria-hidden />}
              </button></li>;
            })}</ul>
          </div>)}
        </div> : !catalogError && <p role="status">{t(groups ? '请先连接并刷新模型目录' : '正在加载模型…')}</p>}
        {catalogError && <div className="model-picker-error">
          <p role="alert">{t(catalogError)}</p>
          <button type="button" className="model-info-settings" onClick={() => {
            listHeading.current?.focus();
            setCatalogAttempt((attempt) => attempt + 1);
          }}>{t('重试')}</button>
        </div>}
      </> : <div className="model-info-heading">
        <h2 id={`${id}-heading`} aria-label={t('模型设置')}>{t(displayedReasoning ? reasoningNames[displayedReasoning] : '模型设置')}</h2>
        <button type="button" className="model-info-icon-button" aria-label={t('关闭模型设置')} onClick={closeAndFocus}><X size={16} aria-hidden /></button>
        <button ref={chooseButton} type="button" className="model-info-settings" title={t('模型选择')} aria-disabled={saving}
          onClick={() => {
            if (saving) return;
            setGroups(undefined);
            setCatalogError('');
            setError('');
            setChoosing(true);
          }}>
          <span>{modelName}</span><ChevronRight size={14} aria-hidden />
        </button>
      </div>}
      {showSlider && <div className="model-reasoning" style={{ '--reasoning-progress': index / (levels.length - 1) } as CSSProperties}>
        <div className="model-reasoning-ticks" aria-hidden="true">{levels.map((level, step) =>
          <span key={level} data-filled={step <= index} />)}</div>
        <input ref={slider} type="range" min={0} max={levels.length - 1} step={1} value={index}
          aria-label={t('推理级别')} aria-valuetext={t(reasoningNames[levels[index] ?? 'unavailable'])} aria-disabled={saving}
          onChange={(event) => { if (!saving) setPreview(event.currentTarget.valueAsNumber); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || (saving && event.key !== 'Tab' && event.key !== 'Escape')) event.preventDefault();
          }} />
      </div>}
      <span className="sr-only" role="status">{saving ? t('正在保存…') : ''}</span>
      {error && <p role="alert">{t(error)}</p>}
    </div>
  </div>;
}
