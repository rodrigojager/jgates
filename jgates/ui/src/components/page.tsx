// The page kit: the pieces every screen is built from, so that a person who has read one screen can read them all.
// Each piece has one job and one look (components/page.css); a screen composes them instead of drawing its own.
//
//   PageHeader   the top of every screen: an icon, a title that says what the screen is, one sentence of purpose, and
//                the actions of the screen on the right (at most one `btn primary`).
//   FlowSteps    where the person is in a task that spans several screens (a validation, an AI review): the steps, the
//                ones done with a check, the current one marked, the others reachable when they can be opened.
//   ActionBar    the end of a step: secondary actions on the left, the one action that moves the task on, on the right.
//   IconButton   a rare or repeated action as an icon with a tooltip and an accessible name (never for the primary one).
//   Fold         what is useful but rarely needed, one click away on the same screen (never a second screen).
//   HubGrid      a set of destinations as cards with an icon, a name and one sentence; HubCard is one of them.
//
// Rules the kit relies on (see components/README.md):
//   - one `btn primary` per view; the action that follows the happy path is it, and it sits in the header or at the
//     right of the ActionBar;
//   - every action has an icon; an action without its name in text has a tooltip and an aria-label (IconButton);
//   - every text comes from the catalog (t), in every language the interface supports.
import { useEffect, useId, type MouseEvent, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { publishPageTitle } from "./page-title";
import "./page.css";

export function PageHeader({ icon, title, purpose, actions, children, testId }: { icon: IconName; title: ReactNode; purpose?: ReactNode; actions?: ReactNode; children?: ReactNode; testId?: string }) {
  // The path in the top bar ends with this very title (see page-title.ts).
  const text = typeof title === "string" ? title : null;
  useEffect(() => {
    publishPageTitle(text);
    return () => publishPageTitle(null);
  }, [text]);
  return (
    <div className="page-head" {...(testId ? { "data-testid": testId } : {})}>
      <div className="page-head-title">
        <span className="page-head-icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
        <div className="page-head-text">
          <h1>{title}</h1>
          {purpose ? <p className="page-head-purpose">{purpose}</p> : null}
          {children}
        </div>
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </div>
  );
}

export interface FlowStep {
  id: string;
  label: string;
  /** Where the step can be opened; absent: the step is shown but cannot be opened from here. */
  href?: string;
  /**
   * Runs instead of following `href` when the step is opened (the link keeps its `href` for the address it shows and
   * for opening in a new tab). A screen whose choices live in its own state uses it so that the step goes through the
   * same validation and storage as its own "Continue" button, instead of opening the next screen without them.
   */
  onSelect?: () => void;
}

/**
 * The steps of a task that spans screens. `current` is the step this screen is; the steps before it are done. A step
 * with an `href` is a link (going back to an earlier step keeps what was chosen there).
 */
export function FlowSteps({ steps, current, label, testId }: { steps: FlowStep[]; current: string; label: string; testId?: string }) {
  const at = steps.findIndex((s) => s.id === current);
  return (
    <nav className="flow-steps" aria-label={label} {...(testId ? { "data-testid": testId } : {})}>
      <ol>
        {steps.map((step, i) => {
          const state = i < at ? "done" : i === at ? "current" : "todo";
          const inner = (
            <>
              <span className="flow-step-mark" aria-hidden="true">
                {state === "done" ? <Icon name="check" /> : i + 1}
              </span>
              <span className="flow-step-label">{step.label}</span>
            </>
          );
          return (
            <li key={step.id} className="flow-step" data-step={step.id} data-state={state}>
              {step.href && state !== "current" ? (
                <a
                  href={step.href}
                  {...(step.onSelect
                    ? {
                        onClick: (event: MouseEvent<HTMLAnchorElement>) => {
                          // A modified click (new tab, new window) keeps the browser's own behaviour.
                          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                          event.preventDefault();
                          step.onSelect?.();
                        },
                      }
                    : {})}
                >
                  {inner}
                </a>
              ) : (
                <span {...(state === "current" ? { "aria-current": "step" as const } : {})}>{inner}</span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function ActionBar({ secondary, primary, testId }: { secondary?: ReactNode; primary?: ReactNode; testId?: string }) {
  return (
    <div className="action-bar" {...(testId ? { "data-testid": testId } : {})}>
      <div className="action-bar-side">{secondary}</div>
      <div className="action-bar-main">{primary}</div>
    </div>
  );
}

type IconButtonProps = { icon: IconName; label: string; tone?: "danger"; disabled?: boolean; /** Why it is disabled: shown as its tooltip in place of the label. */ reason?: string | null; testId?: string; /** A toggle that is on (a run marked as baseline): filled, and announced as pressed. */ pressed?: boolean; /** It shows or hides a panel: whether it is open, and the panel's id. */ expanded?: boolean; controls?: string; /** Its action is in flight: the turning ring in place of the icon, announced as busy. */ busy?: boolean } & ({ href: string; onClick?: never } | { onClick?: () => void; href?: never });

/** An action shown as an icon: the label is its tooltip and its accessible name. */
export function IconButton({ icon, label, tone, disabled, reason, testId, pressed, expanded, controls, busy, href, onClick }: IconButtonProps) {
  const className = `icon-action${tone === "danger" ? " danger" : ""}`;
  const common = { className, "aria-label": label, ...(disabled && reason ? { title: reason } : { "data-tip": label }), ...(testId ? { "data-testid": testId } : {}) };
  if (href !== undefined && !disabled) {
    return (
      <a href={href} {...common}>
        <Icon name={icon} />
      </a>
    );
  }
  return (
    <button type="button" {...common} onClick={onClick} disabled={disabled} {...(pressed !== undefined ? { "aria-pressed": pressed } : {})} {...(expanded !== undefined ? { "aria-expanded": expanded } : {})} {...(controls ? { "aria-controls": controls } : {})} {...(busy ? { "aria-busy": true } : {})}>
      {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name={icon} />}
    </button>
  );
}

/** What is useful but rarely needed: one line that opens in place. `open` starts it open (when it needs attention). */
export function Fold({ summary, icon, children, open, testId }: { summary: ReactNode; icon?: IconName; children: ReactNode; open?: boolean; testId?: string }) {
  return (
    <details className="fold" open={open} {...(testId ? { "data-testid": testId } : {})}>
      <summary>
        <Icon name={icon ?? "down"} />
        <span className="grow">{summary}</span>
        <span className="fold-chevron" aria-hidden="true">
          <Icon name="chevron" />
        </span>
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

export function HubGrid({ title, children, testId }: { title?: ReactNode; children: ReactNode; testId?: string }) {
  const id = useId();
  return (
    <section className="hub" {...(title ? { "aria-labelledby": id } : {})} {...(testId ? { "data-testid": testId } : {})}>
      {title ? (
        <h2 className="eyebrow hub-title" id={id}>
          {title}
        </h2>
      ) : null}
      <div className="hub-grid">{children}</div>
    </section>
  );
}

/** A destination: an icon, a name and what is there. A card that is a choice (selected) says so with aria-pressed. */
export function HubCard({ icon, title, text, href, onClick, selected, badge, testId }: { icon: IconName; title: ReactNode; text?: ReactNode; href?: string; onClick?: () => void; selected?: boolean; badge?: ReactNode; testId?: string }) {
  const inner = (
    <>
      <span className="hub-card-icon" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="hub-card-title">
        {title}
        {badge}
      </span>
      {text ? <span className="hub-card-text">{text}</span> : null}
    </>
  );
  const common = { className: "hub-card", ...(testId ? { "data-testid": testId } : {}) };
  if (href !== undefined) {
    return (
      <a href={href} {...common}>
        {inner}
      </a>
    );
  }
  return (
    <button type="button" {...common} onClick={onClick} {...(selected !== undefined ? { "aria-pressed": selected } : {})}>
      {inner}
    </button>
  );
}
