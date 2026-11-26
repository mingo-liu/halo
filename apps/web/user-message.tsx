import { useId, useRef } from 'react';
import { MessageActions } from './message-actions.tsx';

export function UserMessage({ text, expanded, toggle, onEdit }: {
  text: string; expanded: boolean; toggle: () => void; onEdit?: (text: string) => void;
}) {
  const id = useId();
  const bubble = useRef<HTMLButtonElement>(null);
  return <article className="user-message" onKeyDown={(event) => {
    if (event.key === 'Escape' && expanded) { event.stopPropagation(); bubble.current?.focus(); toggle(); }
  }}>
    <h2 className="sr-only">你</h2>
    <button ref={bubble} id={id} type="button" className="message user message-toggle" aria-expanded={expanded} aria-controls={`${id}-actions`} onClick={toggle}>
      <span className="preserve">{text}</span>
    </button>
    <MessageActions text={text} targetId={id} hidden={!expanded} onEdit={onEdit} />
  </article>;
}
