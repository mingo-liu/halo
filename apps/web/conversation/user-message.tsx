import { t, useLocale } from '../i18n/index.ts';
import { memo, useId, useRef } from 'react';
import { MessageActions } from './message-actions.tsx';
import { MessageFiles } from './file-picker.tsx';
import type { Attachment } from '../../../packages/contracts/attachments.ts';

export const UserMessage = memo(function UserMessage({ text, attachments, expanded, messageKey, onToggle, onEdit }: {
  text: string; attachments?: Attachment[]; expanded: boolean; messageKey: string; onToggle: (key: string) => void; onEdit?: (text: string, attachments?: Attachment[]) => void;
}) {
  useLocale();
  const toggle = () => onToggle(messageKey);
  const id = useId();
  const bubble = useRef<HTMLButtonElement>(null);
  return <article className="user-message" onKeyDown={(event) => {
    if (event.key === 'Escape' && expanded) { event.stopPropagation(); bubble.current?.focus(); toggle(); }
  }}>
    <h2 className="sr-only">{t('你')}</h2>
    {attachments?.length ? <MessageFiles files={attachments} /> : null}
    <button ref={bubble} id={id} type="button" className="message user message-toggle" aria-expanded={expanded} aria-controls={`${id}-actions`} onClick={toggle}>
      <span className="preserve">{text}</span>
    </button>
    <MessageActions text={text} targetId={id} hidden={!expanded} onEdit={onEdit && ((value) => { onEdit(value, attachments); toggle(); })} />
  </article>;
});
