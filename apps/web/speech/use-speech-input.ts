import { getLocale, t } from '../i18n/index.ts';
import { useEffect, useRef, useState } from 'react';

type SpeechResults = ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: { results: SpeechResults }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export const MESSAGE_LIMIT = 12_000;

export function speechDraft(base: string, results: SpeechResults) {
  let confirmed = '';
  let interim = '';
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    if (!result) continue;
    if (result.isFinal) confirmed += result[0].transcript;
    else interim += result[0].transcript;
  }
  const prefix = base && !/\s$/.test(base) && (confirmed || interim) ? `${base}\n` : base;
  const final = confirmed ? prefix + confirmed : base;
  const preview = prefix + confirmed + interim;
  return { final: final.slice(0, MESSAGE_LIMIT), preview: preview.slice(0, MESSAGE_LIMIT), full: preview.length >= MESSAGE_LIMIT };
}

function recognitionType() {
  const browser: Window & {
    SpeechRecognition?: new () => Recognition;
    webkitSpeechRecognition?: new () => Recognition;
  } = window;
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

function failureMessage(error: string) {
  switch (error) {
    case 'not-allowed': case 'service-not-allowed': return '无法使用麦克风，请检查浏览器的网站权限及语音识别设置。';
    case 'audio-capture': return '未找到可用的麦克风，请检查设备连接。';
    case 'no-speech': return '没有检测到语音，请重新开始。';
    case 'network': return '语音识别服务连接失败，请检查网络后重试。';
    case 'language-not-supported': return '当前浏览器的语音识别服务不支持所选语言。';
    default: return '语音识别未能完成，已保留草稿和确认的文字，请重试。';
  }
}

export function useSpeechInput({ onChange, onFinish }: { onChange: (text: string) => void; onFinish: () => void }) {
  const [state, setState] = useState<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const [notice, setNotice] = useState('');
  const unavailable = !window.isSecureContext ? '语音输入需要 HTTPS 或本机 localhost，请使用安全地址访问。'
    : !recognitionType() ? '当前浏览器不支持语音输入，请使用键盘或系统听写。' : '';
  const session = useRef<{
    base: string; final: string; stop: () => void; dispose: () => void;
  }>(undefined);

  useEffect(() => {
    const leave = () => {
      const current = session.current;
      if (!current) return;
      current.dispose();
      onChange(current.final);
      setState('idle');
      setNotice('语音输入已结束，已保留确认的文字。');
    };
    const hide = () => { if (document.hidden) leave(); };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hide);
      session.current?.dispose();
    };
  }, [onChange]);

  function start(base: string) {
    if (session.current) return;
    if (unavailable) { setNotice(unavailable); return; }
    if (base.length >= MESSAGE_LIMIT) { setNotice('输入已达到 12,000 字符上限，请先缩短草稿。'); return; }
    const Constructor = recognitionType();
    if (!Constructor) return;
    let recognition: Recognition;
    try { recognition = new Constructor(); }
    catch { setNotice('无法启动语音输入，请检查浏览器的语音识别设置。'); return; }
    let timer: ReturnType<typeof setTimeout>;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    let completionNotice = '';
    const current = {
      base, final: base,
      dispose() {
        if (session.current !== current) return;
        session.current = undefined;
        clearTimeout(timer);
        clearTimeout(stopTimer);
        recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
        try { recognition.abort(); } catch { /* Some browsers throw after recognition has already ended. */ }
      },
      stop() {
        if (session.current !== current || stopping) return;
        stopping = true;
        clearTimeout(timer);
        setState('stopping');
        // A missing end event must not leave the draft locked indefinitely.
        stopTimer = setTimeout(() => finish(completionNotice || '语音输入已结束，已保留确认的文字。'), 3000);
        try { recognition.stop(); }
        catch { finish(completionNotice || '语音输入已结束，已保留确认的文字。'); }
      },
    };
    function finish(message: string) {
      if (session.current !== current) return;
      current.dispose();
      onChange(current.final);
      setState('idle');
      setNotice(message);
      onFinish();
    }
    recognition.lang = getLocale() === 'en' ? 'en-US' : 'zh-CN';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      if (session.current === current && !stopping) setState('listening');
    };
    recognition.onresult = ({ results }) => {
      if (session.current !== current) return;
      const draft = speechDraft(base, results);
      current.final = draft.final;
      onChange(draft.preview);
      if (draft.full) {
        completionNotice = '输入已达到 12,000 字符上限，已停止语音输入并保留确认的文字。';
        current.stop();
      }
    };
    recognition.onerror = ({ error }) => finish(failureMessage(error));
    recognition.onend = () => finish(completionNotice || (current.final === base ? '没有检测到可确认的文字，请重新开始。' : '语音已转为文字，可编辑后发送。'));
    session.current = current;
    setNotice('');
    setState('starting');
    timer = setTimeout(() => {
      completionNotice = '本次语音输入已达 60 秒，已保留确认的文字。';
      current.stop();
    }, 60_000);
    try { recognition.start(); }
    catch { finish('无法启动语音输入，请检查麦克风权限后重试。'); }
  }

  function cancel() {
    const current = session.current;
    if (!current) return;
    current.dispose();
    onChange(current.base);
    setState('idle');
    setNotice('');
    onFinish();
  }

  return { state, active: state !== 'idle', notice: t(notice), unavailable: t(unavailable), start, stop: () => session.current?.stop(), cancel };
}
