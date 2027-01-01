"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";

/*
 * Code Block (Clean) – a single self-contained file.
 * Code on a faint panel with a hairline: a header with the file name (or the language) and a copy button that turns
 * into a check for a moment. Optional line numbers that stay put while long lines scroll sideways, highlighted lines,
 * wrapping instead of scrolling, and a max height after which the code scrolls inside.
 * A tiny built-in colorizer for TypeScript / JavaScript, JSON, Bash and Python – no highlighter to install;
 * every other language is shown as plain text.
 * Adapted for WishRun: supports custom copySlot (CopyMark + Toast), preRef forwarding, six-step type scale, and i18n.
 */

export type CodeBlockLabels = {
  copy?: string;
  copied?: string;
  codeFallback?: string;
  codeRegion?: (label: string) => string;
};

export type CodeBlockProps = {
  /** The code – copied exactly as given */
  code: string;
  /** ts, tsx, js, jsx, json, bash, sh, python … – colors the code when known, otherwise plain text */
  language?: string;
  /** Shown in the header, e.g. "agent.config.ts" – without it the header names the language */
  filename?: string;
  /** Numbers in front of every line, they stay in place while the code scrolls sideways */
  showLineNumbers?: boolean;
  /** Lines to mark, counted from 1 – e.g. [3, 4, 5] */
  highlightLines?: number[];
  /** Long lines wrap instead of scrolling sideways */
  wrap?: boolean;
  /** After this height the code scrolls inside, e.g. 320 or "40vh" */
  maxHeight?: number | string;
  /** The copy button in the header */
  copyable?: boolean;
  /** Optional custom copy control rendered in the header instead of the built-in copy button */
  copySlot?: ReactNode;
  /** Called after the code was copied – e.g. for a toast */
  onCopy?: (code: string) => void;
  /** Localized accessible labels */
  labels?: CodeBlockLabels;
  /** Optional extra classes on header / pre elements */
  headClassName?: string;
  preClassName?: string;
  /** Optional ref forwarded to the scrolling <pre> element */
  preRef?: Ref<HTMLPreElement>;
  className?: string;
  style?: CSSProperties;
};

type Kind = "com" | "str" | "kw" | "num" | "lit" | "fn" | "key" | "var";
type Token = [Kind | null, string];

export function CodeBlock({
  code,
  language,
  filename,
  showLineNumbers = false,
  highlightLines,
  wrap = false,
  maxHeight,
  copyable = true,
  copySlot,
  onCopy,
  labels,
  headClassName,
  preClassName,
  preRef,
  className,
  style,
}: CodeBlockProps) {
  // One trailing newline is how files end – it shouldn't show as an empty last line
  const source = typeof code === "string" ? code : code == null ? "" : String(code);
  const shown = source.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  const lang = resolve(language);
  const lines = useMemo(() => toLines(tokenize(shown, lang)), [shown, lang]);
  const marked = useMemo(() => new Set(Array.isArray(highlightLines) ? highlightLines : []), [highlightLines]);
  const label = filename || languageName(language) || labels?.codeFallback || "code";

  const scroller = useRef<HTMLPreElement | null>(null);
  const [scrolls, setScrolls] = useState(false);
  const [copied, setCopied] = useState(false);

  const setPreNode = useCallback(
    (node: HTMLPreElement | null) => {
      scroller.current = node;
      if (!node) {
        if (preRef && typeof preRef === "object") {
          (preRef as { current: HTMLPreElement | null }).current = null;
        }
        return undefined;
      }
      let cleanup: (() => void) | undefined;
      let calledFn = false;
      if (typeof preRef === "function") {
        calledFn = true;
        const ret = preRef(node);
        if (typeof ret === "function") cleanup = ret;
      } else if (preRef && typeof preRef === "object") {
        (preRef as { current: HTMLPreElement | null }).current = node;
      }
      return () => {
        if (cleanup) cleanup();
        else if (calledFn && typeof preRef === "function") preRef(null);
        else if (preRef && typeof preRef === "object") {
          (preRef as { current: HTMLPreElement | null }).current = null;
        }
        scroller.current = null;
      };
    },
    [preRef],
  );

  // A scrolling block is reachable by Tab, so keyboard users can scroll it with the arrow keys
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const check = () => setScrolls(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver !== "function") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(check);
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [shown, wrap, maxHeight, showLineNumbers]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(t);
  }, [copied]);

  const copy = () =>
    copyTextFallback(source).then((ok) => {
      if (!ok) return;
      setCopied(true);
      onCopy?.(source);
    });

  const hasCustomCopy = copySlot !== undefined && copySlot !== null;
  const header = !!label || copyable || hasCustomCopy;
  const digits = String(lines.length).length;
  const copyLabel = labels?.copy ?? "Copy code";
  const copiedLabel = labels?.copied ?? "Copied";
  const regionLabel = labels?.codeRegion ? labels.codeRegion(label) : `${label}, code`;

  return (
    <div
      className={["ui-codec", className].filter(Boolean).join(" ")}
      data-wrap={wrap || undefined}
      data-numbers={showLineNumbers || undefined}
      data-digits={showLineNumbers ? Math.min(5, Math.max(1, digits)) : undefined}
      style={style}
    >
      {/* React 19 hoists this into <head> once, no matter how many blocks render */}
      <style href="ui-code-block-clean" precedence="default">
        {css}
      </style>
      {header && (
        <div className={["ui-codec__head", headClassName].filter(Boolean).join(" ")}>
          <span className="ui-codec__label ic-mono" title={label || undefined}>
            {label}
          </span>
          {hasCustomCopy
            ? copySlot
            : copyable && (
                <button
                  type="button"
                  className="ui-codec__copy"
                  data-copied={copied || undefined}
                  aria-label={copied ? copiedLabel : copyLabel}
                  title={copied ? copiedLabel : copyLabel}
                  onClick={copy}
                >
                  <svg className="ui-codec__copy-icon" viewBox="0 0 16 16" aria-hidden="true">
                    <rect x="5.5" y="5.5" width="8.5" height="8.5" rx="2" />
                    <path d="M10.5 3.75v-.25A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h.25" />
                  </svg>
                  <svg className="ui-codec__copy-done" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M3.5 8.4 6.6 11.3 12.5 4.9" />
                  </svg>
                </button>
              )}
        </div>
      )}
      {/* Built-in live announcement only when using built-in copy button (WishRun Toast handles custom copySlot) */}
      {!hasCustomCopy && copyable && (
        <span className="ui-codec__sr" role="status">
          {copied ? copiedLabel : ""}
        </span>
      )}
      <pre
        ref={setPreNode}
        className={["ui-codec__scroll", "ui-codec__pre", preClassName].filter(Boolean).join(" ")}
        style={maxHeight != null ? { maxHeight } : undefined}
        tabIndex={scrolls ? 0 : undefined}
        role={scrolls ? "region" : undefined}
        aria-label={scrolls ? regionLabel : undefined}
      >
        <code className="ui-codec__code">
          {lines.map((line, i) => (
            <span key={i} className="ui-codec__line" data-marked={marked.has(i + 1) || undefined}>
              {showLineNumbers && (
                <span className="ui-codec__ln" aria-hidden="true">
                  {i + 1}
                </span>
              )}
              <span className="ui-codec__text">
                {line.map(([kind, text], j) =>
                  kind ? (
                    <span key={j} className={`ui-codec__t-${kind}`}>
                      {text}
                    </span>
                  ) : (
                    text
                  ),
                )}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

/* ---------- The colorizer ---------- */

type Lang = "js" | "json" | "bash" | "python";

const ALIASES: Record<string, Lang> = {
  ts: "js", tsx: "js", typescript: "js", js: "js", jsx: "js", javascript: "js", mjs: "js", cjs: "js",
  json: "json", jsonc: "json",
  bash: "bash", sh: "bash", shell: "bash", zsh: "bash", console: "bash",
  python: "python", py: "python",
};

const NAMES: Record<string, string> = {
  ts: "TypeScript", typescript: "TypeScript", tsx: "TSX", js: "JavaScript", javascript: "JavaScript", jsx: "JSX",
  mjs: "JavaScript", cjs: "JavaScript", json: "JSON", jsonc: "JSON", bash: "Bash", sh: "Shell", shell: "Shell",
  zsh: "Zsh", console: "Terminal", python: "Python", py: "Python",
};

const own = <T,>(map: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

export const resolveCodeLanguage = (language?: string): Lang | null => {
  if (!language) return null;
  return own(ALIASES, language.toLowerCase()) ?? null;
};
const resolve = resolveCodeLanguage;
export const displayCodeLanguage = (language?: string): string => {
  if (!language) return "";
  return own(NAMES, language.toLowerCase()) ?? language;
};
const languageName = displayCodeLanguage;

const END = "(?![\\s\\S])";
const BLOCK_COMMENT = `\\/\\*[\\s\\S]*?(?:\\*\\/|${END})`;

/** Each language: [kind, pattern] in order – at one spot the first that matches wins */
const RULES: Record<Lang, [Kind, string][]> = {
  js: [
    ["com", `\\/\\/[^\\n]*|${BLOCK_COMMENT}`],
    ["str", `"(?:[^"\\\\\\n]|\\\\.)*"?|'(?:[^'\\\\\\n]|\\\\.)*'?|\`(?:[^\`\\\\]|\\\\[\\s\\S])*\`?`],
    ["num", `\\b0[xXbBoO][\\da-fA-F_]+n?\\b|\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?n?\\b`],
    ["lit", `\\b(?:true|false|null|undefined|NaN|Infinity)\\b`],
    [
      "kw",
      `\\b(?:abstract|as|async|await|break|case|catch|class|const|continue|debugger|declare|default|delete|do|else|enum|export|extends|finally|for|from|function|if|implements|import|in|instanceof|interface|keyof|let|new|of|private|protected|public|readonly|return|satisfies|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield)\\b`,
    ],
    ["fn", `(?<![\\w$])[A-Za-z_$][\\w$]*(?=\\s*\\()`],
  ],
  json: [
    ["com", `\\/\\/[^\\n]*|${BLOCK_COMMENT}`],
    ["key", `"(?:[^"\\\\\\n]|\\\\.)*"(?=\\s*:)`],
    ["str", `"(?:[^"\\\\\\n]|\\\\.)*"?`],
    ["num", `-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b`],
    ["lit", `\\b(?:true|false|null)\\b`],
  ],
  bash: [
    ["com", `(?<![^\\s;|&(])#[^\\n]*`],
    ["str", `"(?:[^"\\\\]|\\\\[\\s\\S])*"?|'[^']*'?`],
    ["var", `\\$\\{[^}\\n]*\\}?|\\$[A-Za-z_]\\w*|\\$[0-9@#?*$!-]`],
    ["kw", `\\b(?:if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|return|export|local|readonly|unset|exit)\\b`],
    // The command: the first word of a line or after a pipe, ;, && or $( – but not NAME=value
    ["fn", `(?<=^[ \\t]*|[|;&(][ \\t]*)[A-Za-z_.\\/~][\\w.\\/~+-]*(?![\\w=])`],
  ],
  python: [
    ["com", `#[^\\n]*`],
    [
      "str",
      `(?:\\b[rRbBuUfF]{1,2})?(?:"""[\\s\\S]*?(?:"""|${END})|'''[\\s\\S]*?(?:'''|${END})|"(?:[^"\\\\\\n]|\\\\.)*"?|'(?:[^'\\\\\\n]|\\\\.)*'?)`,
    ],
    ["fn", `@[A-Za-z_][\\w.]*`],
    ["num", `\\b0[xXoObB][\\da-fA-F_]+\\b|\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?j?\\b`],
    ["lit", `\\b(?:True|False|None|self|cls)\\b`],
    [
      "kw",
      `\\b(?:and|as|assert|async|await|break|case|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|match|nonlocal|not|or|pass|raise|return|try|while|with|yield)\\b`,
    ],
    ["fn", `\\b[A-Za-z_]\\w*(?=\\s*\\()`],
  ],
};

const compiled = new Map<Lang, { re: RegExp; kinds: Kind[] }>();
function grammar(lang: Lang) {
  if (!Object.hasOwn(RULES, lang)) return null;
  let g = compiled.get(lang);
  if (!g) {
    const rules = RULES[lang];
    g = { re: new RegExp(rules.map(([, p]) => `(${p})`).join("|"), "gm"), kinds: rules.map(([k]) => k) };
    compiled.set(lang, g);
  }
  return g;
}

export function tokenizeCode(text: string, lang: Lang | null): Token[] {
  if (!lang || !text) return [[null, text]];
  const g = grammar(lang);
  if (!g) return [[null, text]];
  const { re, kinds } = g;
  re.lastIndex = 0;
  const out: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) out.push([null, text.slice(last, m.index)]);
    const group = m.findIndex((g, i) => i > 0 && g !== undefined);
    out.push([kinds[group - 1] ?? null, m[0]]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push([null, text.slice(last)]);
  return out;
}
const tokenize = tokenizeCode;

/** Splits the tokens into lines – a comment or string that runs over several lines keeps its color on each */
function toLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (const [kind, text] of tokens) {
    text.split("\n").forEach((part, i) => {
      if (i) lines.push([]);
      if (part) lines[lines.length - 1].push([kind, part]);
    });
  }
  return lines;
}

async function copyTextFallback(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

/* ---------- Styles ---------- */

const css = /* css */ `
.ui-codec {
  --ui-codec-digits: 2;
  --ui-codec-bg: var(--surface-code);
  --ui-codec-head-bg: var(--surface-tray);
  --ui-codec-line: var(--border-default);
  --ui-codec-ink: var(--text-primary);
  --ui-codec-muted: var(--text-secondary);
  --ui-codec-faint: var(--text-muted);
  --ui-codec-icon: var(--text-secondary);
  --ui-codec-wash: var(--surface-control-hover);
  --ui-codec-mark: var(--accent-soft);
  --ui-codec-mark-edge: var(--text-accent);
  --ui-codec-focus: var(--text-accent);
  --ui-codec-ease: var(--ease-enter);
  --ui-codec-mono: var(--font-mono);
  /* Syntax tokens mapped strictly to WishRun tokens.css (all >= 5:1 across 5 palettes, light & dark) */
  --ui-codec-com: var(--text-secondary);
  --ui-codec-str: var(--diff-add-text);
  --ui-codec-kw: var(--text-accent);
  --ui-codec-num: var(--status-warn);
  --ui-codec-lit: var(--status-warn);
  --ui-codec-fn: var(--status-info);
  --ui-codec-key: var(--text-primary);
  --ui-codec-var: var(--status-info);

  box-sizing: border-box;
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--ui-codec-line);
  border-radius: var(--radius-md);
  background: var(--ui-codec-bg);
  color: var(--ui-codec-ink);
  font-family: var(--font-ui);
  font-size: var(--fs-sm);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.ui-codec *, .ui-codec *::before, .ui-codec *::after { box-sizing: border-box; }

.ui-codec__head {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: 34px;
  padding: 4px 8px 4px 12px;
  background: var(--ui-codec-head-bg);
  border-bottom: 1px solid var(--ui-codec-line);
}
.ui-codec__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: var(--fs-xs);
  line-height: 1.4;
  font-weight: 500;
  color: var(--ui-codec-muted);
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-codec__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.ui-codec__copy {
  all: unset;
  position: relative;
  display: grid;
  flex: none;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  color: var(--ui-codec-icon);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 140ms ease, color 140ms ease;
}
.ui-codec__copy svg {
  position: absolute;
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: opacity 200ms ease, transform 320ms var(--ui-codec-ease), filter 200ms ease;
}
.ui-codec__copy-icon rect { fill: currentColor; stroke: none; }
.ui-codec__copy .ui-codec__copy-done { opacity: 0; transform: scale(0.6); filter: blur(2px); stroke-width: 1.7; }
.ui-codec__copy[data-copied] { color: var(--ui-codec-ink); }
.ui-codec__copy[data-copied] .ui-codec__copy-icon { opacity: 0; transform: scale(0.6); filter: blur(2px); }
.ui-codec__copy[data-copied] .ui-codec__copy-done { opacity: 1; transform: none; filter: none; }
.ui-codec__copy:focus-visible { outline: 2px solid var(--ui-codec-focus); outline-offset: 2px; }
@media (hover: hover) {
  .ui-codec__copy:hover { background: var(--ui-codec-wash); color: var(--ui-codec-ink); }
}

.ui-codec__scroll {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.ui-codec__scroll:focus-visible { outline: 2px solid var(--ui-codec-focus); outline-offset: -2px; }
.ui-codec__pre {
  margin: 0;
  padding: 10px 0;
  background: transparent;
  font-family: var(--ui-codec-mono);
  font-size: var(--fs-xs);
  line-height: 1.65;
  color: var(--ui-codec-ink);
  tab-size: 2;
  direction: ltr;
  unicode-bidi: isolate;
  text-align: left;
}
.ui-codec[data-digits="1"] { --ui-codec-digits: 1; }
.ui-codec[data-digits="2"] { --ui-codec-digits: 2; }
.ui-codec[data-digits="3"] { --ui-codec-digits: 3; }
.ui-codec[data-digits="4"] { --ui-codec-digits: 4; }
.ui-codec[data-digits="5"] { --ui-codec-digits: 5; }
.ui-codec__code { display: block; width: max-content; min-width: 100%; font: inherit; }
.ui-codec[data-wrap] .ui-codec__code { width: auto; }

.ui-codec__line { display: flex; min-height: 1.65em; padding: 0 12px; }
.ui-codec__text { flex: 1 0 auto; white-space: pre; }
.ui-codec[data-wrap] .ui-codec__text { flex: 1 1 auto; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.ui-codec__line[data-marked] { background: var(--ui-codec-mark); box-shadow: inset 2px 0 0 var(--ui-codec-mark-edge); }

.ui-codec[data-numbers] .ui-codec__line { padding-left: 0; }
.ui-codec__ln {
  position: sticky;
  left: 0;
  z-index: 1;
  flex: none;
  min-width: calc(var(--ui-codec-digits, 2) * 1ch + 24px);
  padding: 0 12px 0 12px;
  background: var(--ui-codec-bg);
  color: var(--ui-codec-faint);
  opacity: 0.72;
  text-align: right;
  font-variant-numeric: tabular-nums;
  -webkit-user-select: none;
  user-select: none;
}
.ui-codec__line[data-marked] .ui-codec__ln {
  background: linear-gradient(var(--ui-codec-mark), var(--ui-codec-mark)), var(--ui-codec-bg);
  box-shadow: inset 2px 0 0 var(--ui-codec-mark-edge);
  color: var(--ui-codec-muted);
  opacity: 1;
}

.ui-codec__t-com { color: var(--ui-codec-com); font-style: italic; }
.ui-codec__t-str { color: var(--ui-codec-str); }
.ui-codec__t-kw { color: var(--ui-codec-kw); font-weight: 500; }
.ui-codec__t-num { color: var(--ui-codec-num); }
.ui-codec__t-lit { color: var(--ui-codec-lit); font-weight: 500; }
.ui-codec__t-fn { color: var(--ui-codec-fn); }
.ui-codec__t-key { color: var(--ui-codec-key); font-weight: 500; }
.ui-codec__t-var { color: var(--ui-codec-var); }

@media (pointer: coarse) {
  .ui-codec__copy::after { content: ""; position: absolute; inset: -6px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-codec__copy, .ui-codec__copy svg { transition: none; }
}
`;
