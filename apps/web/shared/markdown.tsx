import { t, useLocale } from '../i18n/index.ts';
import { ArrowDownToLine, Check, Copy } from 'lucide-react';
import { isValidElement, memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import MarkdownRenderer from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createLowlight } from 'lowlight';
import { visit } from 'unist-util-visit';
import type { Root } from 'hast';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const highlighter = createLowlight({ bash, css, diff, go, javascript, json, python, sql, typescript, xml, yaml });

function highlightCode() {
  return (tree: Root) => {
    visit(tree, 'element', (node, _, parent) => {
      if (node.tagName !== 'code' || parent?.type !== 'element' || parent.tagName !== 'pre') return;
      const classes = node.properties.className;
      const text = node.children[0];
      if (!Array.isArray(classes) || text?.type !== 'text') return;
      const language = classes.map(String).find((name) => name.startsWith('language-'))?.slice(9);
      if (!language || !highlighter.registered(language)) return;
      node.properties.className = ['hljs', ...classes];
      node.children = highlighter.highlight(language, text.value).children.filter((child) => child.type !== 'doctype');
    });
  };
}

function CodeBlock({ children }: ComponentPropsWithoutRef<'pre'>) {
  const code = useRef<HTMLPreElement>(null);
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [feedback, setFeedback] = useState('');
  const language = isValidElement<{ className?: string }>(children)
    ? /\blanguage-([\w+-]+)/.exec(children.props.className ?? '')?.[1] : undefined;
  const copy = useCallback(async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(code.current?.textContent ?? '');
      setFeedback((previous) => previous === '已复制' ? '已复制\u00a0' : '已复制');
    } catch { setFeedback('复制失败，请手动选择代码'); }
    timer.current = setTimeout(() => setFeedback(''), 2500);
  }, []);
  useEffect(() => {
    const element = code.current;
    const onCommand = () => { void copy(); };
    element?.addEventListener('command', onCommand);
    return () => { element?.removeEventListener('command', onCommand); clearTimeout(timer.current); };
  }, [copy]);
  function download() {
    const url = URL.createObjectURL(new Blob([code.current?.textContent ?? ''], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `code.${language ?? 'txt'}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="code-block">
    <div className="code-header">
      <span className="code-language">{language ?? 'text'}</span>
      <span className="code-feedback" role="status">{t(feedback)}</span>
      <div className="code-actions">
        <button type="button" aria-label={t('复制 {v0} 代码', { v0: language ?? '' })} title={t('复制代码')} {...{ command: '--copy', commandfor: id }}
          onClick={() => { if (!('CommandEvent' in window)) void copy(); }}>
          {feedback.startsWith('已复制') ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
        </button>
        <button type="button" aria-label={t('下载 {v0} 代码', { v0: language ?? '' })} title={t('下载代码')} onClick={download}><ArrowDownToLine size={17} aria-hidden /></button>
      </div>
    </div>
    <pre ref={code} id={id} tabIndex={0} aria-label={t('{v0} 代码', { v0: language ?? '' })}>{children}</pre>
  </div>;
}

const remarkPlugins = [remarkGfm];
const rehypePlugins = [highlightCode];
const components = {
  img: () => null,
  pre: CodeBlock,
  table: ({ children }: ComponentPropsWithoutRef<'table'>) => <div className="table-wrapper" role="region" aria-label={t('表格（可横向滚动）')} tabIndex={0}><table>{children}</table></div>,
  a: ({ href, children }: ComponentPropsWithoutRef<'a'>) => href?.trim()
    ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
    : <span>{children}</span>,
};

export default memo(function Markdown({ children }: { children: string }) {
  useLocale();
  return <div className="markdown"><MarkdownRenderer skipHtml remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>{children}</MarkdownRenderer></div>;
});
