import { t } from '../i18n/index.ts';
import { Archive, ArchiveRestore, Ellipsis, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { thread } from '../../../packages/contracts/index.ts';
import type { Thread, ThreadUpdate } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { Link } from '../shared/navigation.tsx';
import { dateText, Notice } from '../shared/ui.tsx';

const nativePopover = 'popover' in HTMLElement.prototype;
const nativeInvoker = 'commandForElement' in HTMLButtonElement.prototype;
const nativeFocusgroup = 'focusGroup' in HTMLElement.prototype;
const explicitAnchor = !('ToggleEvent' in window && 'source' in ToggleEvent.prototype);

export function ThreadItem({ item, selected, running, onSelect, onChanged }: {
  item: Thread; selected: boolean; running: boolean; onSelect: () => void; onChanged: (hidden: boolean) => Promise<void>;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const enterOnOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const [draft, setDraft] = useState(item.title);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const anchor = `--thread-${item.id}`;

  function closeMenu() {
    if (nativePopover) menu.current?.hidePopover();
    else setOpen(false);
  }

  useLayoutEffect(() => {
    if (!open) return;
    function position() {
      if ((nativePopover && CSS.supports('position-area: block-end')) || !trigger.current || !menu.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const panel = menu.current;
      const left = rect.right + panel.offsetWidth + 8 <= innerWidth ? rect.right + 8 : rect.left - panel.offsetWidth - 8;
      panel.style.left = `${Math.max(8, Math.min(left, innerWidth - panel.offsetWidth - 8))}px`;
      panel.style.top = `${Math.max(8, Math.min(rect.top, innerHeight - panel.offsetHeight - 8))}px`;
    }
    function dismiss(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) closeMenu();
    }
    position();
    if (enterOnOpen.current) group.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (dialog && modal.current && !modal.current.open) {
      modal.current.showModal();
      if (dialog === 'rename') modal.current.querySelector<HTMLInputElement>('input')?.select();
    }
  }, [dialog]);

  function menuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
      trigger.current?.focus();
      closeMenu();
      return;
    }
    if (!['Home', 'End', ...(!nativeFocusgroup ? ['ArrowUp', 'ArrowDown'] : [])].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const current = buttons.findIndex((button) => button === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
    event.preventDefault();
    buttons[next]?.focus();
  }

  async function update(input: ThreadUpdate) {
    closeMenu();
    setWorking(true);
    setError('');
    try {
      await api(`/threads/${item.id}`, thread, { method: 'PATCH', body: input });
      await onChanged(input.archived === true);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(false); }
  }

  function openDialog(kind: 'rename' | 'delete') {
    closeMenu();
    setError('');
    setDraft(item.title);
    setDialog(kind);
  }

  async function submitDialog(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working) return;
    setWorking(true);
    setError('');
    try {
      if (dialog === 'rename') await api(`/threads/${item.id}`, thread, { method: 'PATCH', body: { title: draft } });
      else await api(`/threads/${item.id}`, success, { method: 'DELETE' });
      modal.current?.close();
      await onChanged(dialog === 'delete');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(false); }
  }

  const itemProps = { role: 'menuitem', tabIndex: nativeFocusgroup ? undefined : -1 };
  return <li className={`thread-row${open ? ' menu-open' : ''}`}>
    <Link title={item.title} href={`/?thread=${item.id}`} onClick={onSelect} aria-current={selected ? 'page' : undefined}>
      <span className="thread-title">{item.pinned && <Pin size={12} aria-label={t('已置顶')} />}<span>{item.title}</span></span>
      <small>{dateText(item.updatedAt)}</small>
    </Link>
    <button ref={trigger} id={`${id}-trigger`} type="button" className="thread-more" aria-label={t('更多操作：{v0}', { v0: item.title })}
      aria-haspopup="menu" aria-expanded={open} disabled={working} style={explicitAnchor ? { anchorName: anchor } : undefined}
      {...(nativeInvoker && nativePopover ? { commandfor: `${id}-menu`, command: 'toggle-popover' } : nativePopover ? { popoverTarget: `${id}-menu` } : {})}
      onClick={(event) => { enterOnOpen.current = event.detail === 0; if (!nativePopover) setOpen(!open); }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        if (open) group.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
        else trigger.current?.click();
      }}><Ellipsis size={18} aria-hidden /></button>
    <div ref={menu} id={`${id}-menu`} className="thread-menu" popover={nativePopover ? 'auto' : undefined}
      hidden={!nativePopover && !open} style={explicitAnchor ? { positionAnchor: anchor } : undefined}
      onToggle={(event) => setOpen(event.newState === 'open')}>
      <div ref={group} {...{ focusgroup: 'menu nomemory' }} role="menu" aria-labelledby={`${id}-trigger`}
        onKeyDown={menuKeys} onPointerMove={(event) => { if (event.target instanceof Element) event.target.closest<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true }); }}>
        <button type="button" {...itemProps} onClick={() => void update({ pinned: !item.pinned })}>{item.pinned ? <PinOff size={18} aria-hidden /> : <Pin size={18} aria-hidden />}{item.pinned ? t('取消置顶') : t('置顶')}</button>
        <button type="button" {...itemProps} onClick={() => openDialog('rename')}><Pencil size={18} aria-hidden />{t('重命名')}</button>
        <button type="button" {...itemProps} onClick={() => void update({ archived: !item.archived })}>{item.archived ? <ArchiveRestore size={18} aria-hidden /> : <Archive size={18} aria-hidden />}{item.archived ? t('取消归档') : t('归档')}</button>
        <button type="button" {...itemProps} className="thread-delete" disabled={running} title={running ? t('请先停止正在执行的任务') : undefined} onClick={() => openDialog('delete')}><Trash2 size={18} aria-hidden />{t('删除')}</button>
      </div>
    </div>
    <dialog ref={modal} className="thread-dialog" aria-labelledby={`${id}-heading`} onClose={() => setDialog(null)} onCancel={(event) => { if (working) event.preventDefault(); }}>
      {dialog && <form onSubmit={(event) => void submitDialog(event)}>
        <h1 id={`${id}-heading`}>{dialog === 'rename' ? t('重命名对话') : t('删除对话？')}</h1>
        {dialog === 'rename' ? <label>{t('对话名称')}<input value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={120} required autoFocus /></label>
          : <p>{t('确定删除「{title}」及相关任务和报告吗？删除后无法从工作台恢复，已保存的笔记会保留。', { title: item.title })}</p>}
        <Notice error={error} />
        <div className="actions">
          <button type="button" className="button secondary" autoFocus={dialog === 'delete'} disabled={working} onClick={() => modal.current?.close()}>{t('取消')}</button>
          <button type="submit" className={`button ${dialog === 'delete' ? 'danger' : 'primary'}`} disabled={working}>{working ? (dialog === 'delete' ? t('正在删除…') : t('正在保存…')) : dialog === 'rename' ? t('保存') : t('删除')}</button>
        </div>
      </form>}
    </dialog>
    {!dialog && <Notice error={error} />}
  </li>;
}
