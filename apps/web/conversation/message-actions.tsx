import { t } from '../i18n/index.ts';
import { Check, Copy, Pencil, Share } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

export function MessageActions({ text, targetId, hidden = false, onEdit }: {
  text: string; targetId: string; hidden?: boolean; onEdit?: (text: string) => void;
}) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [feedback, setFeedback] = useState('');
  const report = useCallback((message: string) => {
    clearTimeout(timer.current);
    setFeedback((previous) => previous === message ? `${message}\u00a0` : message);
    timer.current = setTimeout(() => setFeedback(''), 3000);
  }, []);
  const copy = useCallback(async () => {
    try { await navigator.clipboard.writeText(text); report('已复制'); }
    catch { report('复制失败，请选择消息文字手动复制'); }
  }, [text, report]);
  useEffect(() => {
    const element = document.getElementById(targetId);
    const onCommand = () => { void copy(); };
    element?.addEventListener('command', onCommand);
    return () => { element?.removeEventListener('command', onCommand); clearTimeout(timer.current); };
  }, [copy, targetId]);
  async function share() {
    setFeedback('');
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ text }); return; }
      catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
      }
    }
    try { await navigator.clipboard.writeText(text); report('分享内容已复制，可粘贴分享'); }
    catch { report('无法打开分享或复制，请选择消息文字手动分享'); }
  }
  return <>
    <div id={`${targetId}-actions`} className="message-actions" role="group" aria-label={t('消息操作')} hidden={hidden}>
      <button type="button" className="icon-button" aria-label={t('复制消息')} title={t('复制')} {...{ command: '--copy', commandfor: targetId }}
        onClick={() => { if (!('CommandEvent' in window)) void copy(); }}>
        {feedback.trim() === '已复制' ? <Check size={19} aria-hidden /> : <Copy size={19} aria-hidden />}
      </button>
      <button type="button" className="icon-button" aria-label={t('分享消息')} title={t('分享')} onClick={() => void share()}><Share size={19} aria-hidden /></button>
      {onEdit && <button type="button" className="icon-button" aria-label={t('编辑消息')} title={t('编辑')} onClick={() => onEdit(text)}><Pencil size={19} aria-hidden /></button>}
    </div>
    <p className="message-feedback" role="status">{hidden ? '' : t(feedback)}</p>
  </>;
}
