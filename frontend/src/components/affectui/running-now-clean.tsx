// affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";

/*
 * Running Now (Clean) – a live status of background agent tasks, in a single self-contained file.
 * Collapsed it is one quiet pill for a header or mobile bar. Open, a popover lists the tasks:
 * a ring that fills as the steps move on, the title, the live step, step count or phase tag, and direct Open.
 * Adapted for WishRun: WishRun design tokens, six-step type scale (>=12px), locale-aware formatting, and real-only actions.
 * Icons: Hugeicons Free (MIT, © Hugeicons, hugeicons.com).
 */

export type RunningTaskState = "running" | "paused" | "needs-you" | "done";

export type RunningTask = {
  id: string;
  title: string;
  /** The step it is on right now – or what it waits for */
  step: string;
  /** Steps finished */
  done: number;
  /** Steps in all (0 when the task has no explicit plan checklist yet) */
  total: number;
  state: RunningTaskState;
  /** Optional short phase label shown when total === 0 (e.g. "构建中" / "审查中") */
  tag?: string;
  /** Optional category ("build" | "review") used to tint the active ring when total === 0 */
  kind?: "build" | "review";
};

export type RunningNowLabels = {
  title: string;
  running: string;
  needsYou: string;
  needsYouOne: string;
  needsYouBadge: string;
  paused: string;
  pausedCount: string;
  done: string;
  pause: string;
  resume: string;
  open: string;
  openAll: string;
  empty: string;
  idle: string;
  rowSteps?: (done: string, total: string) => string;
};

export type RunningNowProps = {
  tasks: RunningTask[];
  onPause?: (id: string) => void;
  onResume?: (id: string) => void;
  /** Open a task – the row itself, or the Open button of a task that needs you */
  onOpen?: (id: string) => void;
  /** Open the full list – shows the footer link when set */
  onOpenAll?: () => void;
  defaultOpen?: boolean;
  /** Control the popover from outside */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Which edge of the trigger the popover lines up with */
  align?: "start" | "end";
  /** Locale tag for number formatting, e.g. "zh-CN" or "en-US" */
  locale?: string;
  /** Optional compact custom trigger summary (e.g. "构建中 2 · 审查中 1") */
  triggerSummary?: ReactNode;
  triggerAriaLabel?: string;
  triggerTitle?: string;
  triggerTestId?: string;
  panelTestId?: string;
  labels?: Partial<RunningNowLabels>;
  className?: string;
};

const defaults: RunningNowLabels = {
  title: "Background tasks",
  running: "running",
  needsYou: "need you",
  needsYouOne: "needs you",
  needsYouBadge: "Needs you",
  paused: "Paused",
  pausedCount: "paused",
  done: "Done",
  pause: "Pause",
  resume: "Resume",
  open: "Open",
  openAll: "Open Tasks",
  empty: "Nothing running right now",
  idle: "No tasks running",
};

const finite = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);

const progressOf = (t: RunningTask) => {
  if (t.state === "done") return 1;
  const total = Math.max(0, finite(t.total));
  if (total > 0) return Math.min(1, Math.max(0, finite(t.done) / total));
  return 0;
};

const progressColor = (t: RunningTask, value: number) =>
  t.state === "done"
    ? "var(--ui-rnc-done)"
    : t.state === "paused"
      ? "var(--ui-rnc-muted)"
      : t.state === "needs-you"
        ? "var(--ui-rnc-amber)"
        : t.kind === "review"
          ? "var(--ui-rnc-info)"
          : value > 0.5
            ? "var(--ui-rnc-teal)"
            : "var(--ui-rnc-accent)";

export function RunningNow({
  tasks,
  onPause,
  onResume,
  onOpen,
  onOpenAll,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  align = "end",
  locale = "zh-CN",
  triggerSummary,
  triggerAriaLabel,
  triggerTitle,
  triggerTestId,
  panelTestId,
  labels: labelsProp,
  className,
}: RunningNowProps) {
  const num = new Intl.NumberFormat(locale);
  const labels: RunningNowLabels = {
    ...defaults,
    ...(labelsProp?.needsYou && !labelsProp.needsYouOne ? { needsYouOne: labelsProp.needsYou } : null),
    ...labelsProp,
  };
  const list = (Array.isArray(tasks) ? tasks : []).filter((t): t is RunningTask => !!t && typeof t === "object" && !!t.id);
  const [openState, setOpenState] = useState(defaultOpen);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const panelId = useId();

  const running = list.filter((t) => t.state === "running").length;
  const waiting = list.filter((t) => t.state === "needs-you").length;
  const waitingWord = waiting === 1 ? labels.needsYouOne : labels.needsYou;
  const paused = list.filter((t) => t.state === "paused").length;

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const panelRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const el = panelRef.current;
      const root = rootRef.current;
      if (!el || !root) return;
      const box = root.getBoundingClientRect();
      const w = el.offsetWidth;
      const rtl = getComputedStyle(root).direction === "rtl";
      const left = (align === "start") !== rtl ? box.left : box.right - w;
      const vw = document.documentElement.clientWidth;
      const next = left < 16 ? 16 - left : left + w > vw - 16 ? Math.max(16 - left, vw - 16 - left - w) : 0;
      setShift(Math.round(next));
    };
    fit();
    let raf = 0;
    const scheduleFit = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    };
    window.addEventListener("resize", scheduleFit);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleFit);
    if (rootRef.current) ro?.observe(rootRef.current);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", scheduleFit);
      ro?.disconnect();
    };
  }, [open, align]);

  const [announce, setAnnounce] = useState("");
  const seen = useRef<Map<string, RunningTaskState> | null>(null);
  useEffect(() => {
    const before = seen.current;
    const now = new Map(list.map((t) => [t.id, t.state]));
    seen.current = now;
    if (!before) return;
    const said: string[] = [];
    for (const t of list) {
      const was = before.get(t.id);
      if (was === t.state || was === undefined) continue;
      if (t.state === "needs-you") said.push(`${t.title} · ${labels.needsYouBadge}`);
      if (t.state === "done") said.push(`${t.title} · ${labels.done}`);
    }
    if (said.length) setAnnounce(said.join(" · "));
  }, [list, labels.needsYouBadge, labels.done]);

  const rows = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".ui-rnc__main") ?? [])];
  const focusIn = (last = false) =>
    requestAnimationFrame(() => {
      const all = rows();
      (all[last ? all.length - 1 : 0] ?? panelRef.current?.querySelector<HTMLButtonElement>("button") ?? panelRef.current)?.focus();
    });
  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (!open) setOpen(true);
    focusIn(e.key === "ArrowUp");
  };
  const onPanelKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    const all = rows();
    const li = (e.target as HTMLElement).closest?.(".ui-rnc__row");
    const i = all.findIndex((b) => b.parentElement === li);
    if (i < 0) return;
    const next = e.key === "ArrowDown" ? Math.min(all.length - 1, i + 1) : e.key === "ArrowUp" ? Math.max(0, i - 1) : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    all[next]?.focus();
  };

  const lastFocus = useRef<{ el: HTMLElement; id?: string; index: number } | null>(null);
  const onPanelFocus = (e: FocusEvent<HTMLDivElement>) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>(".ui-rnc__row");
    lastFocus.current = { el: e.target as HTMLElement, id: li?.dataset.id, index: li ? rows().findIndex((b) => b.parentElement === li) : -1 };
  };
  useLayoutEffect(() => {
    const f = lastFocus.current;
    if (!open || !f || f.el.isConnected) return;
    lastFocus.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== f.el) return;
    const all = rows();
    const same = all.find((b) => b.parentElement?.dataset.id === f.id);
    (same ?? all[Math.min(f.index, all.length - 1)] ?? panelRef.current?.querySelector<HTMLButtonElement>("button") ?? panelRef.current)?.focus();
  });

  const summary =
    running || waiting
      ? [running ? `${num.format(running)} ${labels.running}` : "", waiting ? `${num.format(waiting)} ${waitingWord}` : ""].filter(Boolean).join(", ")
      : paused
        ? `${num.format(paused)} ${labels.pausedCount}`
        : labels.idle;

  return (
    <>
      <style href="ui-running-now-clean" precedence="default">
        {css}
      </style>
      <div
        ref={rootRef}
        className={["ui-rnc", className].filter(Boolean).join(" ")}
        data-open={open || undefined}
        data-align={align}
        data-both={(running > 0 && waiting > 0) || undefined}
        data-long={num.format(running).length + num.format(waiting).length > 4 || undefined}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open && e.target === triggerRef.current) setOpen(false);
        }}
        onBlur={(e) => {
          if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          className="ui-rnc__trigger"
          data-testid={triggerTestId}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={triggerAriaLabel || `${labels.title}: ${summary}`}
          title={triggerTitle || triggerAriaLabel || `${labels.title}: ${summary}`}
          onClick={(e) => {
            setOpen(!open);
            if (!open && e.detail === 0) focusIn();
          }}
          onKeyDown={onTriggerKey}
        >
          {triggerSummary ? (
            <span className="ui-rnc__part">
              <span className="ui-rnc__ring" data-idle={!running && !waiting ? "" : undefined} aria-hidden="true" />
              {triggerSummary}
            </span>
          ) : running || waiting ? (
            <>
              {running > 0 && (
                <span className="ui-rnc__part">
                  <span className="ui-rnc__ring" aria-hidden="true" />
                  <Swap className="ui-rnc__n" value={num.format(running)} />
                  <span className="ui-rnc__word">{labels.running}</span>
                </span>
              )}
              {running > 0 && waiting > 0 && (
                <span className="ui-rnc__sep" aria-hidden="true">
                  ·
                </span>
              )}
              {waiting > 0 && (
                <span className="ui-rnc__part">
                  <span className="ui-rnc__dot" aria-hidden="true" />
                  <Swap className="ui-rnc__n" value={num.format(waiting)} />
                  <span className="ui-rnc__word">{waitingWord}</span>
                </span>
              )}
            </>
          ) : paused > 0 ? (
            <span className="ui-rnc__part">
              <span className="ui-rnc__ring" data-idle="" aria-hidden="true" />
              <Swap className="ui-rnc__n" value={num.format(paused)} />
              <span className="ui-rnc__word">{labels.pausedCount}</span>
            </span>
          ) : (
            <span className="ui-rnc__part">
              <span className="ui-rnc__ring" data-idle="" aria-hidden="true" />
              <span className="ui-rnc__word">{labels.idle}</span>
            </span>
          )}
          <ChevronDown />
        </button>

        {open && (
          <div
            ref={panelRef}
            id={panelId}
            data-testid={panelTestId}
            className="ui-rnc__panel"
            style={shift ? { translate: `${shift}px 0` } : undefined}
            role="dialog"
            aria-label={labels.title}
            tabIndex={-1}
            onKeyDown={onPanelKey}
            onFocus={onPanelFocus}
          >
          <div className="ui-rnc__head">
            <span className="ui-rnc__label">{labels.title}</span>
            <span className="ui-rnc__count">{num.format(list.length)}</span>
          </div>
          <div className="ui-rnc__body">
            {list.length ? (
              <ul ref={listRef} className="ui-rnc__list">
                {list.map((t) => (
                  <Row
                    key={t.id}
                    task={t}
                    num={num}
                    labels={labels}
                    onPause={onPause}
                    onResume={onResume}
                    onOpen={(id) => {
                      setOpen(false);
                      onOpen?.(id);
                    }}
                  />
                ))}
              </ul>
            ) : (
              <p className="ui-rnc__empty">{labels.empty}</p>
            )}
          </div>
          {onOpenAll && (
            <div className="ui-rnc__foot">
              <button
                type="button"
                className="ui-rnc__all"
                onClick={() => {
                  setOpen(false);
                  onOpenAll();
                }}
              >
                <TasksIcon />
                <span>{labels.openAll}</span>
                <ChevronRight />
              </button>
            </div>
          )}
          </div>
        )}

        <span className="ui-rnc__sr" role="status" aria-live="polite">
          {announce}
        </span>
      </div>
    </>
  );
}

function Row({
  task: t,
  num,
  labels,
  onPause,
  onResume,
  onOpen,
}: {
  task: RunningTask;
  num: Intl.NumberFormat;
  labels: RunningNowLabels;
  onPause?: (id: string) => void;
  onResume?: (id: string) => void;
  onOpen?: (id: string) => void;
}) {
  const value = progressOf(t);
  const total = Math.max(0, finite(t.total));
  const done = t.state === "done" ? total : Math.min(total, Math.max(0, finite(t.done)));
  const step = t.state === "done" ? labels.done : t.state === "paused" ? `${labels.paused} · ${t.step}` : t.step;
  const state = t.state === "needs-you" ? labels.needsYouBadge : t.state === "paused" ? labels.paused : t.state === "done" ? labels.done : (t.tag || labels.running);
  const stepsSpoken = total > 0 ? (labels.rowSteps ? labels.rowSteps(num.format(done), num.format(total)) : `${num.format(done)}/${num.format(total)}`) : "";
  const rowAria = [t.title, state, t.state !== "done" && t.step && t.step !== state ? t.step : "", stepsSpoken].filter(Boolean).join(" · ");
  const hasAct =
    t.state === "needs-you"
    || (t.state === "running" && Boolean(onPause))
    || (t.state === "paused" && Boolean(onResume))
    || t.state === "done";

  return (
    <li className="ui-rnc__row" data-state={t.state} data-kind={t.kind || undefined} data-id={t.id}>
      <button
        type="button"
        className="ui-rnc__main"
        aria-label={rowAria}
        onClick={() => onOpen?.(t.id)}
      >
        <Ring value={value} color={progressColor(t, value)} />
        <span className="ui-rnc__text">
          <span className="ui-rnc__title" dir="auto" title={t.title}>
            {t.title}
          </span>
          <Swap className="ui-rnc__step" value={step} />
        </span>
        {t.state === "needs-you" ? (
          <span className="ui-rnc__badge">{labels.needsYouBadge}</span>
        ) : total > 0 ? (
          <span className="ui-rnc__steps">
            {num.format(done)}/{num.format(total)}
          </span>
        ) : t.tag ? (
          <span className="ui-rnc__tag" data-kind={t.kind || undefined}>
            {t.tag}
          </span>
        ) : null}
        {!hasAct && <ChevronRight />}
      </button>
      {hasAct && (
        <span className="ui-rnc__act">
          {t.state === "needs-you" ? (
            <button
              type="button"
              className="ui-rnc__btn ui-rnc__btn--text"
              aria-label={`${labels.open} ${t.title}`}
              onClick={() => onOpen?.(t.id)}
            >
              {labels.open}
            </button>
          ) : t.state === "running" && onPause ? (
            <button type="button" className="ui-rnc__btn" aria-label={`${labels.pause} ${t.title}`} title={labels.pause} onClick={() => onPause(t.id)}>
              <PauseIcon />
            </button>
          ) : t.state === "paused" && onResume ? (
            <button type="button" className="ui-rnc__btn" aria-label={`${labels.resume} ${t.title}`} title={labels.resume} onClick={() => onResume(t.id)}>
              <PlayIcon />
            </button>
          ) : (
            <span className="ui-rnc__btn" aria-hidden="true">
              <CheckIcon />
            </span>
          )}
        </span>
      )}
    </li>
  );
}

/** Linear's "In progress" circle: a ring with a pie inside that fills as the steps go by */
function Ring({ value, color }: { value: number; color: string }) {
  const r = 2;
  const c = 2 * Math.PI * r;
  return (
    <svg className="ui-rnc__mark" data-progress={value} viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" style={{ color }}>
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle className="ui-rnc__pie" cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth={r * 2} style={{ strokeDasharray: `${c * value} ${c}` } as CSSProperties} transform="rotate(-90 7 7)" />
    </svg>
  );
}

function Swap({ value, className }: { value: string; className?: string }) {
  const [items, setItems] = useState<{ k: number; v: string; out?: boolean; fresh?: boolean }[]>([{ k: 0, v: value }]);
  const last = useRef(value);
  const n = useRef(0);
  useEffect(() => {
    if (value === last.current) return;
    last.current = value;
    const k = ++n.current;
    setItems((list) => [{ k, v: value, fresh: true }, ...list.filter((i) => !i.out).slice(0, 1).map((i) => ({ ...i, out: true, fresh: false }))]);
    const timer = setTimeout(() => setItems((list) => list.filter((i) => !i.out)), 360);
    return () => clearTimeout(timer);
  }, [value]);
  return (
    <span className={["ui-rnc__swap", className].filter(Boolean).join(" ")}>
      {items.map((i) => (
        <span key={i.k} data-out={i.out || undefined} data-fresh={i.fresh || undefined} aria-hidden={i.out || undefined} dir="auto" title={i.out ? undefined : i.v}>
          {i.v}
        </span>
      ))}
    </span>
  );
}

const Svg = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const PauseIcon = () => (
  <Svg>
    <path d="M4 7C4 5.59 4 4.88 4.44 4.44C4.88 4 5.59 4 7 4C8.41 4 9.12 4 9.56 4.44C10 4.88 10 5.59 10 7V17C10 18.41 10 19.12 9.56 19.56C9.12 20 8.41 20 7 20C5.59 20 4.88 20 4.44 19.56C4 19.12 4 18.41 4 17V7Z" />
    <path d="M14 7C14 5.59 14 4.88 14.44 4.44C14.88 4 15.59 4 17 4C18.41 4 19.12 4 19.56 4.44C20 4.88 20 5.59 20 7V17C20 18.41 20 19.12 19.56 19.56C19.12 20 18.41 20 17 20C15.59 20 14.88 20 14.44 19.56C14 19.12 14 18.41 14 17V7Z" />
  </Svg>
);
const PlayIcon = () => (
  <Svg>
    <path d="M18.89 12.85C18.54 14.19 16.87 15.14 13.53 17.04C10.3 18.87 8.68 19.79 7.38 19.42C6.84 19.27 6.35 18.98 5.96 18.58C5 17.61 5 15.74 5 12C5 8.26 5 6.39 5.96 5.42C6.35 5.02 6.84 4.73 7.38 4.58C8.68 4.21 10.3 5.13 13.53 6.96C16.87 8.86 18.54 9.81 18.89 11.15C19.04 11.71 19.04 12.29 18.89 12.85Z" />
  </Svg>
);
const CheckIcon = () => (
  <Svg>
    <path d="M5 14L8.5 17.5L19 6.5" />
  </Svg>
);
const TasksIcon = () => (
  <Svg>
    <path d="M13.5 2H8.5C7.67 2 7 2.67 7 3.5C7 4.33 7.67 5 8.5 5H13.5C14.33 5 15 4.33 15 3.5C15 2.67 14.33 2 13.5 2Z" />
    <path d="M7 15H10.43M7 11H15" />
    <path d="M19 13.5V9.48C19 6.65 19 5.24 18.12 4.36C17.48 3.72 16.55 3.55 15 3.5M12 22L9 22C6.17 22 4.76 22 3.88 21.12C3 20.24 3 18.83 3 16L3 9.48C3 6.65 3 5.24 3.88 4.36C4.52 3.72 5.44 3.55 7 3.5" />
    <path d="M14 20C14 20 15 20 16 22C16 22 18.17 17 21 16" />
  </Svg>
);
const ChevronDown = () => (
  <svg className="ui-rnc__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 9C18 9 13.58 15 12 15C10.42 15 6 9 6 9" />
  </svg>
);
const ChevronRight = () => (
  <svg className="ui-rnc__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 6C9 6 15 10.42 15 12C15 13.58 9 18 9 18" />
  </svg>
);

const css = /* css */ `
.ui-rnc {
  --ui-rnc-card: var(--surface-raised);
  --ui-rnc-strong: var(--text-heading);
  --ui-rnc-ink: var(--text-primary);
  --ui-rnc-text: var(--text-secondary);
  --ui-rnc-muted: var(--text-secondary);
  --ui-rnc-faint: var(--text-muted);
  --ui-rnc-icon: var(--text-secondary);
  --ui-rnc-line: var(--border-default);
  --ui-rnc-hover: var(--surface-record-hover);
  --ui-rnc-press: var(--surface-control-hover);
  --ui-rnc-focus: var(--text-accent);
  --ui-rnc-accent: var(--text-accent);
  --ui-rnc-teal: var(--diff-add-text);
  --ui-rnc-info: var(--status-info);
  --ui-rnc-amber: var(--status-warn);
  --ui-rnc-done: var(--diff-add-text);
  --ui-rnc-badge: var(--status-warn);
  --ui-rnc-badge-wash: var(--status-warn-bg);
  --ui-rnc-tag-build-bg: var(--status-current-bg);
  --ui-rnc-tag-build: var(--status-current);
  --ui-rnc-tag-review-bg: var(--status-info-bg);
  --ui-rnc-tag-review: var(--status-info);
  --ui-rnc-shadow: 0 0 0 1px var(--border-default), var(--shadow-control);
  --ui-rnc-pop: 0 0 0 1px var(--border-default), var(--shadow-floating);
  --ui-rnc-ease: var(--ease-enter);
  --ui-rnc-w: 340px;
  --ui-rnc-row: 54px;
  position: relative;
  display: inline-block;
  flex: none;
  box-sizing: border-box;
  max-width: 100%;
  font-family: var(--font-ui);
  font-size: var(--fs-sm);
  line-height: 1.5;
  font-weight: 400;
  color: var(--ui-rnc-ink);
  text-align: start;
  -webkit-font-smoothing: antialiased;
}
.ui-rnc *, .ui-rnc *::before, .ui-rnc *::after { box-sizing: border-box; }
:where(.ui-rnc) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-rnc button:focus-visible { outline: 2px solid var(--ui-rnc-focus); outline-offset: 2px; }
.ui-rnc :is(p, ul) { margin: 0; padding: 0; list-style: none; }
.ui-rnc svg { display: block; flex: none; }
.ui-rnc__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.ui-rnc__trigger {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  min-height: 30px;
  padding: 4px 8px 4px 10px;
  border-radius: var(--radius-md);
  background: var(--ui-rnc-card);
  box-shadow: var(--ui-rnc-shadow);
  font-size: var(--fs-xs);
  line-height: 1.35;
  color: var(--ui-rnc-ink);
  white-space: nowrap;
  transition: background-color 140ms ease, box-shadow 140ms ease;
}
.ui-rnc__trigger:hover,
.ui-rnc[data-open] .ui-rnc__trigger {
  background: var(--ui-rnc-hover);
  box-shadow: 0 0 0 1px var(--accent-border), var(--shadow-control);
}
.ui-rnc__part { display: inline-flex; flex: none; align-items: center; gap: 5px; }
.ui-rnc__n { flex: none; font-weight: 600; color: var(--ui-rnc-ink); font-variant-numeric: tabular-nums; }
.ui-rnc__sep { flex: none; color: var(--ui-rnc-faint); }
.ui-rnc__ring {
  position: relative;
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: var(--radius-full);
  box-shadow: inset 0 0 0 2px var(--ui-rnc-accent);
}
.ui-rnc__ring::after {
  content: "";
  position: absolute;
  inset: -3px;
  border-radius: var(--radius-full);
  border: 1.5px solid var(--ui-rnc-accent);
  opacity: 0;
  animation: ui-rnc-pulse 2.2s ease-out infinite;
}
.ui-rnc__ring[data-idle] { box-shadow: inset 0 0 0 1.5px var(--ui-rnc-faint); }
.ui-rnc__ring[data-idle]::after { display: none; }
.ui-rnc__dot { flex: none; width: 6px; height: 6px; margin: 0 2px 0 1px; border-radius: var(--radius-full); background: var(--ui-rnc-amber); }
.ui-rnc__trigger > .ui-rnc__chev { width: 12px; height: 12px; margin-left: -1px; color: var(--ui-rnc-icon); transition: rotate 200ms var(--ui-rnc-ease); }
.ui-rnc[data-open] .ui-rnc__trigger > .ui-rnc__chev { rotate: 180deg; }

.ui-rnc__panel {
  position: absolute;
  top: calc(100% + 6px);
  inset-inline-end: 0;
  z-index: 60;
  width: min(var(--ui-rnc-w), calc(100vw - 32px));
  padding: 6px;
  border-radius: var(--radius-lg);
  background: var(--ui-rnc-card);
  box-shadow: var(--ui-rnc-pop);
  transform-origin: top right;
  animation: ui-rnc-pop 180ms var(--ui-rnc-ease) both;
}
.ui-rnc[data-align="start"] .ui-rnc__panel { inset-inline: 0 auto; transform-origin: top left; }
.ui-rnc__panel[hidden] { display: none; }
.ui-rnc__panel:focus { outline: none; }
.ui-rnc__head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 28px; padding: 2px 8px 4px; }
.ui-rnc__label { font-size: var(--fs-xs); font-weight: 600; line-height: 1.4; color: var(--ui-rnc-muted); }
.ui-rnc__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  min-height: 20px;
  padding: 2px 6px;
  border-radius: var(--radius-full);
  background: var(--surface-control);
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 1;
  color: var(--ui-rnc-muted);
  font-variant-numeric: tabular-nums;
}
.ui-rnc__body { display: grid; grid-template-columns: minmax(0, 1fr); }
.ui-rnc__list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; padding: 2px; max-height: min(calc(var(--ui-rnc-row) * 5.5), max(calc(var(--ui-rnc-row) * 2.5), calc(100dvh - 200px))); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.ui-rnc__empty { padding: 14px 8px 16px; font-size: var(--fs-xs); line-height: 1.4; color: var(--ui-rnc-muted); }

.ui-rnc__row { position: relative; display: flex; align-items: center; flex: none; min-height: var(--ui-rnc-row); border-radius: var(--radius-sm); transition: background-color 140ms ease; }
.ui-rnc__row:hover { background: var(--ui-rnc-hover); }
.ui-rnc__main { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; min-height: var(--ui-rnc-row); padding: 6px 8px; border-radius: var(--radius-sm); }
.ui-rnc .ui-rnc__main:focus-visible { background: var(--ui-rnc-hover); outline: 2px solid var(--ui-rnc-focus); outline-offset: -2px; }
.ui-rnc__mark { flex: none; transition: color 400ms ease; }
.ui-rnc__pie { transition: stroke-dasharray 700ms var(--ui-rnc-ease); }
.ui-rnc__text { display: grid; flex: 1; min-width: 0; gap: 1px; }
.ui-rnc__title { overflow: hidden; font-size: var(--fs-sm); font-weight: 500; line-height: 1.35; color: var(--ui-rnc-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-rnc__step { font-size: var(--fs-xs); line-height: 1.35; color: var(--ui-rnc-muted); }
.ui-rnc__row[data-state="done"] .ui-rnc__title { color: var(--ui-rnc-text); }
.ui-rnc__steps { flex: none; font-size: var(--fs-xs); line-height: 1.35; color: var(--ui-rnc-muted); font-variant-numeric: tabular-nums; }
.ui-rnc__tag {
  flex: none;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: var(--ui-rnc-tag-build-bg);
  color: var(--ui-rnc-tag-build);
  font-size: var(--fs-xs);
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
}
.ui-rnc__tag[data-kind="review"] {
  background: var(--ui-rnc-tag-review-bg);
  color: var(--ui-rnc-tag-review);
}
.ui-rnc__badge { flex: none; padding: 2px 7px; border-radius: var(--radius-xs); background: var(--ui-rnc-badge-wash); font-size: var(--fs-xs); font-weight: 500; line-height: 1.35; color: var(--ui-rnc-badge); white-space: nowrap; animation: ui-rnc-in 260ms var(--ui-rnc-ease) both; }
.ui-rnc__main > .ui-rnc__chev { width: 13px; height: 13px; color: var(--ui-rnc-icon); opacity: 0.7; }
.ui-rnc__act { display: flex; flex: none; justify-content: flex-end; min-width: 40px; padding-right: 6px; }
.ui-rnc__btn { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--radius-xs); color: var(--ui-rnc-icon); transition: background-color 140ms ease, color 140ms ease; }
.ui-rnc__btn svg { width: 14px; height: 14px; }
button.ui-rnc__btn:hover { background: var(--ui-rnc-press); color: var(--ui-rnc-ink); }
span.ui-rnc__btn { color: var(--ui-rnc-done); }
.ui-rnc__btn--text { width: auto; padding: 0 8px; background: var(--ui-rnc-card); box-shadow: var(--ui-rnc-shadow); font-size: var(--fs-xs); font-weight: 500; line-height: 1.35; color: var(--ui-rnc-ink); animation: ui-rnc-in 260ms var(--ui-rnc-ease) both; }
button.ui-rnc__btn--text:hover { background: var(--ui-rnc-hover); }

.ui-rnc__swap { display: inline-grid; min-width: 0; overflow: hidden; }
.ui-rnc__swap > * { grid-area: 1 / 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-rnc__swap > [data-fresh] { animation: ui-rnc-swap-in 340ms var(--ui-rnc-ease) both; }
.ui-rnc__swap > [data-out] { animation: ui-rnc-swap-out 340ms var(--ui-rnc-ease) both; }

.ui-rnc__foot { margin: 6px -6px -6px; padding: 5px 6px; border-top: 1px solid var(--border-subtle); }
.ui-rnc__all { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 0 8px; border-radius: var(--radius-sm); font-size: var(--fs-sm); color: var(--ui-rnc-ink); transition: background-color 140ms ease; }
.ui-rnc__all:hover { background: var(--ui-rnc-hover); }
.ui-rnc__all > svg:first-child { width: 14px; height: 14px; color: var(--ui-rnc-icon); }
.ui-rnc__all > span { flex: 1; }
.ui-rnc__all > .ui-rnc__chev { width: 12px; height: 12px; color: var(--ui-rnc-icon); transition: translate 200ms var(--ui-rnc-ease); }
.ui-rnc__all:hover > .ui-rnc__chev { translate: 2px 0; }

@keyframes ui-rnc-pop { from { opacity: 0; transform: translateY(-4px) scale(0.98); } }
@keyframes ui-rnc-in { from { opacity: 0; transform: scale(0.92); } }
@keyframes ui-rnc-swap-in { from { opacity: 0; transform: translateY(60%); } }
@keyframes ui-rnc-swap-out { to { opacity: 0; transform: translateY(-60%); } }
@keyframes ui-rnc-pulse {
  0% { opacity: 0.55; transform: scale(0.9); }
  75%, 100% { opacity: 0; transform: scale(1.7); }
}

@media (hover: none) and (pointer: coarse) {
  .ui-rnc__trigger { min-height: 40px; }
  .ui-rnc { --ui-rnc-row: 56px; }
  .ui-rnc__btn { width: 36px; height: 36px; }
  .ui-rnc__btn--text { width: auto; }
  .ui-rnc__all { min-height: 42px; }
}
@media (prefers-reduced-motion: reduce) {
  .ui-rnc *, .ui-rnc *::before, .ui-rnc *::after { animation: none !important; transition: none !important; }
  .ui-rnc__ring::after { display: none; }
  .ui-rnc__swap > [data-out] { visibility: hidden; }
}
`;
