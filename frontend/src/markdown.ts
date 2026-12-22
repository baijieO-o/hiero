import { marked, type Tokens, type TokenizerAndRendererExtension } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';
import katex from 'katex';

marked.setOptions({ gfm: true, breaks: true });

const DIAGRAM_LANGUAGES = new Set(['mermaid', 'markmap']);
/** Blocks longer than this start collapsed. */
const CODE_COLLAPSE_LINES = 24;

/**
 * Splits highlighted HTML into per-line spans so each line can fade in and get a line number.
 * highlight.js spans can run across newlines, so open spans are closed at each line end and reopened on the next.
 */
function splitHighlightedLines(html: string): string {
  const open: string[] = [];
  return html.split('\n').map((line, index) => {
    const prefix = open.join('');
    const tags = line.match(/<span[^>]*>|<\/span>/g) ?? [];
    for (const tag of tags) {
      if (tag === '</span>') open.pop();
      else open.push(tag);
    }
    const closers = '</span>'.repeat(open.length);
    return `<span class="code-line" data-line="${index + 1}" style="--line-index:${index}">${prefix}${line}${closers}</span>`;
  }).join('\n');
}

/** Wraps fenced code in a header with the language and a copy button. Diagram blocks are left for diagram-render. */
const renderer = {
  code({ text, lang }: { text: string; lang?: string }): string {
    const language = (lang ?? '').trim().split(/\s+/)[0].toLowerCase();
    if (DIAGRAM_LANGUAGES.has(language)) {
      return `<pre><code class="language-${language}">${escapeHtml(text)}</code></pre>\n`;
    }
    const label = language || 'text';
    const highlighted = highlightCode(text, language);
    const langClass = language ? ` class="language-${escapeHtml(language)} hljs"` : '';
    const lineCount = text.split('\n').length;
    const collapsible = lineCount > CODE_COLLAPSE_LINES;
    const collapseAttr = collapsible ? ' data-collapsible data-collapsed="true"' : '';
    const collapseButton = collapsible
      ? `<button type="button" class="code-action" data-code-toggle aria-expanded="false" aria-label="展开代码（共 ${lineCount} 行）">展开 · ${lineCount} 行</button>`
      : '';
    return `<div class="code-block" role="group" aria-label="${escapeHtml(label)} 代码"${collapseAttr}><div class="code-block-head"><span class="code-block-lang">${escapeHtml(label)}</span><div class="code-block-actions">${collapseButton}<button type="button" class="code-action" data-code-fullscreen aria-label="全屏查看代码">全屏</button><button type="button" class="code-action" data-copy-code aria-label="复制代码">复制</button></div></div><pre tabindex="0"><code${langClass}>${splitHighlightedLines(highlighted)}</code></pre></div>\n`;
  },
  image({ href, title, text }: { href: string; title?: string | null; text: string }): string {
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<span class="chat-image"><img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy" /></span>`;
  },
  link({ href, title, text }: { href: string; title?: string | null; text: string }): string {
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
  },
};
/**
 * CommonMark refuses to close **bold** when the closing ** follows CJK punctuation (。 ，) and is followed by a letter.
 * This extension accepts that closer so such bold renders correctly.
 */
const cjkBold: TokenizerAndRendererExtension = {
  name: 'strong',
  level: 'inline',
  start(src: string) { return src.indexOf('**'); },
  tokenizer(src: string) {
    const match = /^\*\*(?=[^\s*])((?:[^*]|\*(?!\*))+?[^\s*])\*\*(?![\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/.exec(src);
    if (!match) return undefined;
    return { type: 'strong', raw: match[0], text: match[1], tokens: this.lexer.inlineTokens(match[1]) };
  },
  renderer(token) {
    return `<strong>${this.parser.parseInline((token as Tokens.Generic).tokens ?? [])}</strong>`;
  },
};
marked.use({ renderer, extensions: [cjkBold] });

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function highlightCode(text: string, language: string): string {
  return language && hljs.getLanguage(language) ? hljs.highlight(text, { language }).value : escapeHtml(text);
}

function renderTex(tex: string, displayMode: boolean): string {
  try {
    const html = katex.renderToString(tex, { displayMode, throwOnError: true, output: 'html' });
    return displayMode ? `<span class="chat-math chat-math-block">${html}</span>` : `<span class="chat-math">${html}</span>`;
  } catch {
    return escapeHtml(displayMode ? `$$${tex}$$` : `$${tex}$`);
  }
}

/**
 * Pulls $$...$$ and $...$ math out of the markdown source before marked runs, so TeX keeps its raw text
 * (no <br> from newlines, no escaped operators). Each formula is swapped for a placeholder and restored after rendering.
 * Code fences and inline code are skipped so a literal "$" in code is never treated as math.
 */
function extractMath(source: string): { text: string; formulas: string[] } {
  const formulas: string[] = [];
  const stash = (html: string): string => {
    formulas.push(html);
    return `HIEROMATH${formulas.length - 1}X`;
  };
  const parts = source.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/);
  const text = parts.map((part, index) => {
    if (index % 2 === 1) return part;
    return part
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex: string) => stash(renderTex(tex.trim(), true)))
      .replace(/(^|[^\\$\w])\$(?=\S)([^\n$]*?\S)\$(?!\d)/g, (_, prefix: string, tex: string) => `${prefix}${stash(renderTex(tex, false))}`);
  }).join('');
  return { text, formulas };
}

/** Shows a standalone link (a paragraph that is only the link) as a preview card with its domain. */
function linkCard(href: string, text: string): string | undefined {
  let domain: string;
  try {
    domain = new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
  const initial = escapeHtml((domain.charAt(0) || '?').toUpperCase());
  return `<span class="chat-link-wrap"><a class="chat-link-card" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"><span class="chat-link-icon" aria-hidden="true">${initial}</span><span class="chat-link-title">${escapeHtml(text)}</span><span class="chat-link-domain">${escapeHtml(domain)}</span></a><span class="chat-link-tooltip" role="tooltip"><span class="chat-link-tooltip-title">${escapeHtml(text)}</span><span class="chat-link-tooltip-url">${escapeHtml(href)}</span></span></span>`;
}

export function renderMarkdown(source: string): string {
  const { text, formulas } = extractMath(source);
  const rendered = (marked.parse(text, { async: false }) as string).replace(
    /<p><a href="([^"]+)"[^>]*>([^<]+)<\/a><\/p>/g,
    (match, href: string, linkText: string) => linkCard(href.replace(/&amp;/g, '&'), linkText) ?? match,
  );
  const html = rendered.replace(/HIEROMATH(\d+)X/g, (match, index: string) => formulas[Number(index)] ?? match);
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'loading'],
  });
}

/**
 * Splits streaming text into finished blocks and an unfinished tail.
 * A block ends at a blank line outside a code fence. The tail is whatever follows the last such boundary.
 */
export function splitStreamingBlocks(source: string): { done: string[]; tail: string } {
  const done: string[] = [];
  let current = '';
  let inFence = false;
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const isLast = index === lines.length - 1;
    if (!inFence && line.trim() === '' && !isLast) {
      if (current.trim()) done.push(current);
      current = '';
      continue;
    }
    current += (current ? '\n' : '') + line;
  }
  return { done, tail: current };
}

/** Renders an unfinished block tolerantly: an open code fence is closed so the code still shows as code. */
export function renderPartialMarkdown(source: string): string {
  const fences = source.match(/^\s*(```|~~~)/gm)?.length ?? 0;
  const closed = fences % 2 === 1 ? `${source}\n\`\`\`` : source;
  return renderMarkdown(closed);
}

/** Copies the code of a clicked copy button. Returns true when the click was handled. */
export function handleCodeCopy(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const toggle = target.closest<HTMLButtonElement>('button[data-code-toggle]');
  if (toggle) {
    toggleCodeCollapse(toggle);
    return true;
  }
  const fullscreen = target.closest<HTMLButtonElement>('button[data-code-fullscreen]');
  if (fullscreen) {
    openCodeFullscreen(fullscreen.closest('.code-block'));
    return true;
  }
  const button = target.closest<HTMLButtonElement>('button[data-copy-code]');
  if (!button) return false;
  const code = button.closest('.code-block')?.querySelector('code')?.textContent ?? '';
  void navigator.clipboard?.writeText(code).then(() => {
    button.textContent = '已复制';
    window.setTimeout(() => { button.textContent = '复制'; }, 1500);
  });
  return true;
}

function toggleCodeCollapse(button: HTMLButtonElement): void {
  const block = button.closest<HTMLElement>('.code-block');
  if (!block) return;
  const collapsed = block.dataset.collapsed !== 'true';
  block.dataset.collapsed = String(collapsed);
  button.setAttribute('aria-expanded', String(!collapsed));
  const lines = block.querySelectorAll('.code-line').length;
  button.textContent = collapsed ? `展开 · ${lines} 行` : '收起';
  button.setAttribute('aria-label', collapsed ? `展开代码（共 ${lines} 行）` : '收起代码');
}

/** Opens a block in a native modal dialog, which gives focus trapping and Esc handling. */
function openCodeFullscreen(block: HTMLElement | null | undefined): void {
  if (!block) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'code-fullscreen';
  dialog.setAttribute('aria-label', block.querySelector('.code-block-lang')?.textContent ?? '代码');
  const clone = block.cloneNode(true) as HTMLElement;
  clone.removeAttribute('data-collapsed');
  clone.querySelector('.code-block-actions [data-code-fullscreen]')?.remove();
  clone.querySelector('.code-block-actions [data-code-toggle]')?.remove();
  dialog.appendChild(clone);
  dialog.addEventListener('click', (event) => handleCodeCopy(event.target));
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'code-action code-fullscreen-close';
  close.textContent = '关闭';
  close.setAttribute('aria-label', '关闭全屏代码');
  close.addEventListener('click', () => dialog.close());
  clone.querySelector('.code-block-actions')?.prepend(close);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.appendChild(dialog);
  dialog.showModal();
  close.focus();
}
