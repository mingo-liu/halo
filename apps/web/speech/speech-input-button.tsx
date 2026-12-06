import { t } from '../i18n/index.ts';
import { ArrowUp, Mic, Square, X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import type { useSpeechInput } from './use-speech-input.ts';
import { SpeechWaveform } from './speech-waveform.tsx';

export function SpeechInputButton({ speech, disabled, start }: {
  speech: ReturnType<typeof useSpeechInput>; disabled: boolean; start: () => void;
}) {
  const hint = useId();
  return <div className="speech-controls">
    <button type="button" className="icon-button speech-button" aria-label={t('开始语音输入')} aria-describedby={hint}
      title={speech.unavailable || t('语音输入（中文）')} disabled={disabled || Boolean(speech.unavailable)} onClick={start}>
      <Mic size={20} aria-hidden />
    </button>
    <span id={hint} className="sr-only">{speech.unavailable || speech.notice || t('使用浏览器语音识别，音频可能发送至浏览器的识别服务。识别后由你手动发送。')}</span>
  </div>;
}

export function SpeechInputSession({ speech }: { speech: ReturnType<typeof useSpeechInput> }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus({ preventScroll: true }); }, []);
  return <div className="speech-session">
    <button ref={cancel} type="button" className="icon-button speech-cancel" aria-label={t('取消语音输入')} onClick={speech.cancel}><X size={23} aria-hidden /></button>
    <SpeechWaveform listening={speech.state === 'listening'} />
    <div className="speech-session-actions">
      <button type="button" className="icon-button speech-stop" aria-label={t('停止语音输入')} disabled={speech.state !== 'listening'} onClick={speech.stop}>
        <Square size={14} fill="currentColor" aria-hidden />
      </button>
      <button type="submit" className="icon-button speech-send" aria-label={t('发送消息')} disabled><ArrowUp size={23} aria-hidden /></button>
    </div>
  </div>;
}
