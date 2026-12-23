import { useState, useSyncExternalStore } from "react";
import { Dialog } from "../components/common";
import { Icon } from "../components/icons";
import { LockedField } from "../components/LockedField";
import { IconButton } from "../components/page";
import { currentPageTitle, subscribePageTitle } from "../components/page-title";
import { useToast } from "../components/Toast";
import { t } from "../i18n";
import { screens } from "../registry";
import { THEME_CHOICES, useTheme, type ThemePreference } from "../theme/ThemeProvider";
import { navItemOf } from "./areas";
import { useResultViewed } from "./viewed-results";
import { resolveScreen, routeOnly } from "./route";
import { PolicyBand } from "../screens/policy/PolicyBand";
import { useShell } from "./shell-context";
import { usePagePrimaryHref } from "./page-primary";

// The path: the workspace, the menu entry the screen belongs to, and the title of the page when it is not that entry
// itself. Both names are read from where the person already sees them (the menu item and the page's own title), so the
// path cannot call a screen by a third name.
function Breadcrumb({ path }: { path: string }) {
  const { info } = useShell();
  const mod = resolveScreen(path)?.mod;
  const item = navItemOf(mod?.screen.id, path);
  const title = useSyncExternalStore(subscribePageTitle, currentPageTitle);
  const entry = item ? t(item.label) : "";
  // A screen whose header is not there yet (still loading) or has no plain title shows its own short name meanwhile.
  // An address with no screen and no menu entry shows the title of the not-found page.
  const page = title ?? (mod?.screen.navLabel ? t(mod.screen.navLabel) : mod || item ? "" : t("not_found"));
  const both = entry !== "" && page !== "" && page !== entry;
  return (
    <nav className="breadcrumb" aria-label={t("crumb_label")}>
      <Icon name="folder" />
      <span>{info?.workspace.name ?? ""}</span>
      <span className="slash" aria-hidden="true">
        /
      </span>
      {both ? (
        <>
          <span data-testid="crumb-entry">{entry}</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
        </>
      ) : null}
      <span aria-current="page" data-testid="crumb-page">
        {page || entry}
      </span>
    </nav>
  );
}

function RunShortcut({ path }: { path: string }) {
  const { info, connection } = useShell();
  const result = info?.runs.latestResultId;
  const viewed = useResultViewed(info?.workspace.id, result);
  // A screen whose own primary action already goes to the same place keeps it the one primary: the shortcut is then
  // a secondary button. On every other screen the shortcut is the primary.
  const pagePrimary = usePagePrimaryHref();
  const kind = (href: string): string => (pagePrimary === href ? "btn" : "btn primary");
  if (!info || connection !== "ok" || info.policyMode) return null;
  const here = routeOnly(path);
  const activeId = info.runs.active?.id ?? info.runs.activeRunId;
  if (activeId) {
    const target = `/runs/${encodeURIComponent(activeId)}`;
    if (here === target || here === `/runs/${info.runs.activeRunId}`) return null;
    return <a className={kind(`#${target}`)} href={`#${target}`}>{t("topbar_follow_run")}</a>;
  }
  if (!result || viewed) return null;
  const target = `/validations/result/${encodeURIComponent(result)}`;
  if (here === target) return null;
  return <a className={kind(`#${target}`)} href={`#${target}`}>{t("topbar_view_result")}</a>;
}

function GitInfo() {
  const { info } = useShell();
  const git = info?.git;
  if (!info) return null;
  if (!git) return <span className="branch muted">{t("topbar_no_git")}</span>;
  const branch = git.branch ?? t("topbar_detached");
  const short = git.commit ? git.commit.slice(0, 7) : null;
  return (
    <span className="branch" data-testid="git-info">
      <Icon name="branch" label={t("topbar_branch_icon")} />
      <span data-testid="git-branch">{branch}</span>
      {short ? (
        <code data-testid="git-commit" title={git.commit ?? undefined}>
          {short}
        </code>
      ) : (
        <span className="muted small">{t("topbar_no_commit")}</span>
      )}
      {git.dirty === true ? (
        <span className="pill gold" data-testid="git-dirty" title={t("topbar_dirty_hint")}>
          {t("topbar_dirty")}
        </span>
      ) : null}
    </span>
  );
}

/** Claro, Escuro or Sistema; the choice is saved in the user's data folder, never in the project. */
function ThemeSwitch() {
  const { theme, setTheme } = useTheme();
  const toast = useToast();
  const label: Record<ThemePreference, string> = { light: t("theme_light"), dark: t("theme_dark"), system: t("theme_system") };
  // It looks like the other icon buttons of the bar (the icon says which theme is on, the tooltip names it); the
  // control itself is the native list, laid over the icon, so the keyboard and assistive tools use it as before.
  return (
    <label className="theme-switch icon-action" data-tip={`${t("theme_label")}: ${label[theme]}`} data-theme-choice={theme}>
      <Icon name={theme === "dark" ? "moon" : theme === "light" ? "sun" : "monitor"} />
      <span className="sr-only">{t("theme_label")}</span>
      <select
        aria-label={t("theme_label")}
        value={theme}
        onChange={(event) => {
          const next = event.target.value as ThemePreference;
          setTheme(next).then(
            () => toast(t("theme_saved", { theme: label[next] }), "ok"),
            () => toast(t("theme_failed"), "error"),
          );
        }}
      >
        {THEME_CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {label[choice]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The badge of the governed mode and the dialog that lists what it locks, with the reason. */
function GovernedBadge() {
  const { info } = useShell();
  const [open, setOpen] = useState(false);
  if (info?.mode !== "governed") return null;
  const policy = info.governed;
  return (
    <>
      <button type="button" className="pill blue badge-button" data-testid="governed-badge" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Icon name="lock" />
        {t("mode_governed")}
      </button>
      {open ? (
        <Dialog title={t("governed_title")} onClose={() => setOpen(false)}>
          <p>{t("governed_lead")}</p>
          <LockedField label={t("governed_policy_label")} value={policy?.policy ?? ""} reason={t("governed_policy_reason")} mono />
          <LockedField label={t("governed_sha_label")} value={policy?.shaPinned ? t("governed_sha_pinned") : t("governed_sha_missing")} reason={t("governed_sha_reason")} />
          <LockedField label={t("governed_waivers_label")} value={t("governed_waivers_value")} reason={t("governed_waivers_reason")} />
        </Dialog>
      ) : null}
    </>
  );
}

export function Topbar({ path, menuOpen, onMenu }: { path: string; menuOpen: boolean; onMenu: () => void }) {
  const about = screens.find((s) => s.screen.id === "about");
  return (
    <header className="topbar">
      <PolicyBand />
      <div className="row grow">
        <button type="button" className="icon-btn mobile-toggle" aria-label={t("drawer_open")} aria-expanded={menuOpen} aria-controls="sidebar" onClick={onMenu}>
          <Icon name="menu" />
        </button>
        <Breadcrumb path={path} />
      </div>
      <div className="top-actions">
        <GovernedBadge />
        <RunShortcut path={path} />
        <GitInfo />
        <ThemeSwitch />
        <IconButton icon="globe" label={t("topbar_language")} href="#/preferences" />
        {about ? <IconButton icon="info" label={t("topbar_about")} href={`#${about.screen.path}`} /> : null}
      </div>
    </header>
  );
}
