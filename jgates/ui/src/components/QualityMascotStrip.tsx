import { useEffect, useId, useRef, useState } from "react";
import type { MascotDomain, MascotSnapshot } from "../../../src/core/mascots/index";
import type { MascotGallery } from "../mascots/actors/renderer";
import { Icon, type IconName } from "./icons";
import { MascotStatus, type MascotTone } from "./MascotStatus";
import { t } from "../i18n";
import "./mascot-strip.css";
import "./quality-mascots.css";

// A remounted historical view must not replay an already observed celebration.
const observed = new Map<string, string>();

// One gallery (one WebGL context, the six mascots already built) for the whole app: going from one screen to the next
// moves its canvas into the new strip and points each mascot at the new viewport, so the mascots are not rebuilt and
// redrawn from scratch at every step. While no strip shows it, it waits RELEASE_MS for the next screen (which may
// still be loading its data) and is then disposed, so no graphics context outlives the screens that use it. A second
// strip shown at the same time gets a gallery of its own, as before.
interface SharedGallery {
  gallery: MascotGallery;
  owner: symbol | null;
  release: ReturnType<typeof setTimeout> | null;
  onError: (() => void) | null;
}
let shared: SharedGallery | null = null;
const RELEASE_MS = 10_000;
const healthy = (g: MascotGallery) => !g.disposed && !g.contextLost;

// Echoes: a list that shows the category of each of its rows asks for a small copy of that category's mascot per row
// (<MascotEcho>). The strip with `echoes` paints them from its own gallery: the same animated model, in miniature, with
// no second graphics context and no still picture. `echoPainter` redraws them when rows appear (a tab, a filter).
let echoPainter: (() => void) | null = null;
let echoQueued = false;
function requestEchoPaint(): void {
  if (echoQueued) return;
  echoQueued = true;
  requestAnimationFrame(() => {
    echoQueued = false;
    echoPainter?.();
  });
}
const ECHO_DOMAINS = new Set(["quality", "security", "dependencies", "tests", "architecture", "infrastructure"]);

/** The mascot of a category in miniature, beside a row of that category; drawn by the strip of the screen (`echoes`). */
export function MascotEcho({ domain }: { domain: string | null | undefined }) {
  useEffect(() => {
    requestEchoPaint();
  }, [domain]);
  return domain && ECHO_DOMAINS.has(domain) ? <canvas className="mascot-echo" data-mascot-echo={domain} aria-hidden="true" /> : null;
}

function newCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.className = "quality-mascots-canvas";
  canvas.setAttribute("aria-hidden", "true");
  return canvas;
}
const statusIcons: Record<string, IconName> = { waiting: "info", processing: "refresh", passed: "check", failed: "alert", incomplete: "info", blocked: "lock", error: "x", timeout: "alert", cancelled: "stop", finished: "check", disabled: "power", not_applicable: "info", invalid: "settings" };
const statusTones: Record<string, MascotTone> = { passed: "passed", failed: "failed", error: "failed", processing: "busy", disabled: "dim", not_applicable: "dim" };
// A check still waiting its turn in a run reads as a warning; in a configuration "waiting" means enabled.
const toneOf = (context: string, status: string): MascotTone => (context === "run" && status === "waiting" ? "alert" : statusTones[status] ?? "neutral");

/**
 * How the six mascots are laid out (one gallery, one WebGL context, the same animated models in every layout):
 *   full     the strip as it tells a run or a plan: big mascots, status, coverage lines and a link to their checks;
 *   compact  a row of small cards (configuration screens): the mascot, its name and status; the card opens its checks;
 *   cards    the categories of a result: a bigger mascot in a card tinted by the outcome (red with a warning when it
 *            found something or failed, green with a check when it passed) and the count of findings; it filters;
 *   mini     six small mascots, each with the mark of its outcome, as a summary on a card that links elsewhere.
 */
export type MascotStripVariant = "full" | "compact" | "cards" | "mini";

/** The tint of a category card of a result. */
const cardTone = (status: string): "bad" | "ok" | "neutral" => (status === "failed" || status === "error" || status === "timeout" || status === "invalid" ? "bad" : status === "passed" || status === "finished" ? "ok" : "neutral");

/**
 * The strip of the six categories. While its data is on the way (`loading`) it holds the room it will take, so what is
 * below it does not jump when it arrives; with no data and nothing loading it is simply not there.
 * `counts`: findings by category (the `cards` layout shows them); `selected`: the category a screen filters by, which is
 * then the one whose checks are open (clearing the filter closes them).
 */
export function QualityMascotStrip({ snapshot, onSelect, loading = false, variant = "full", counts, selected, echoes = false }: { snapshot: MascotSnapshot | null | undefined; onSelect?: (domain: MascotDomain, ids: string[]) => void; loading?: boolean; variant?: MascotStripVariant; counts?: Partial<Record<MascotDomain, number>>; selected?: MascotDomain | null; echoes?: boolean }) {
  const root = useRef<HTMLElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const gallery = useRef<MascotGallery | null>(null);
  const firstApply = useRef(true);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const [failure, setFailure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [ownOpen, setOpen] = useState<MascotDomain | null>(null);
  const open = selected === undefined ? ownOpen : selected;
  const id = useId();
  const identity = snapshot ? `${snapshot.context}:${snapshot.runId ?? snapshot.planHash ?? "unknown"}` : "";

  const hasSnapshot = snapshot !== null && snapshot !== undefined;

  useEffect(() => {
    if (!hasSnapshot || !slot.current || !root.current) return;
    const me = Symbol("strip");
    let disposed = false;
    let scene: MascotGallery | null = null;
    let isShared = false;
    let resize: ResizeObserver | null = null;
    let intersection: IntersectionObserver | null = null;
    let painter: (() => void) | null = null;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const invalidate = () => scene?.invalidate();
    const changeMotion = () => { scene?.setReducedMotion(motion.matches); invalidate(); };
    const fail = () => { if (!disposed) setFailure(true); };
    setReady(false);
    setFailure(false);
    void import("../mascots/actors/renderer.js").then(({ MascotGallery }) => {
      if (disposed || !slot.current || !root.current) return;
      try {
        // A shared gallery that lost its context (or was disposed) is replaced, never reused.
        if (shared && shared.owner === null && !healthy(shared.gallery)) {
          if (shared.release) clearTimeout(shared.release);
          shared.gallery.dispose();
          shared = null;
        }
        if (shared && shared.owner === null) {
          if (shared.release) clearTimeout(shared.release);
          shared.release = null;
          shared.owner = me;
          shared.onError = fail;
          scene = shared.gallery;
          isShared = true;
        } else if (!shared) {
          const created: SharedGallery = { gallery: null as unknown as MascotGallery, owner: me, release: null, onError: fail };
          created.gallery = new MascotGallery({ canvas: newCanvas(), reducedMotion: motion.matches, onError: () => created.onError?.() });
          shared = created;
          scene = created.gallery;
          isShared = true;
        } else {
          scene = new MascotGallery({ canvas: newCanvas(), reducedMotion: motion.matches, onError: fail });
        }
        slot.current.appendChild(scene.canvas);
        for (const d of latest.current!.domains) {
          const viewport = root.current.querySelector<HTMLElement>(`[data-viewport="${d.domain}"]`)!;
          if (scene.get(d.domain)) scene.bind(d.domain, viewport);
          else scene.add(d.domain, viewport, { status: d.status });
        }
        scene.setReducedMotion(motion.matches);
        if (echoes) {
          const painted = scene;
          painted.echoRoot = document;
          painter = () => {
            try {
              if (healthy(painted)) painted.render(0);
            } catch {
              // An echo that cannot be drawn stays empty; the strip itself reports a failed gallery.
            }
          };
          echoPainter = painter;
        }
        scene.visible = true;
        gallery.current = scene; firstApply.current = true;
        resize = new ResizeObserver(invalidate); resize.observe(root.current);
        intersection = new IntersectionObserver(([entry]) => { if (scene) { scene.visible = entry?.isIntersecting ?? true; invalidate(); } });
        intersection.observe(root.current);
        motion.addEventListener("change", changeMotion);
        window.addEventListener("scroll", invalidate, true);
        invalidate();
        setReady(true);
      } catch {
        if (scene && !isShared) scene.dispose();
        if (isShared && shared?.owner === me) { shared.gallery.dispose(); shared = null; }
        scene = null; isShared = false;
        fail();
      }
    }).catch(fail);
    return () => {
      disposed = true; resize?.disconnect(); intersection?.disconnect();
      motion.removeEventListener("change", changeMotion); window.removeEventListener("scroll", invalidate, true);
      if (painter && echoPainter === painter) echoPainter = null;
      if (scene) {
        scene.echoRoot = null;
        scene.canvas.remove();
        const current = shared;
        if (isShared && current && current.gallery === scene && current.owner === me) {
          // Kept for the next screen's strip; disposed if none takes it in time.
          scene.visible = false;
          current.owner = null;
          current.onError = null;
          current.release = setTimeout(() => {
            if (shared === current && current.owner === null) { current.gallery.dispose(); shared = null; }
          }, RELEASE_MS);
        } else if (!isShared) scene.dispose();
      }
      gallery.current = null;
    };
  }, [hasSnapshot, attempt]);

  // The canvas is not rendered by React (it moves between screens): hide it here when the animation failed.
  useEffect(() => {
    if (gallery.current) gallery.current.canvas.hidden = failure;
  }, [failure, ready]);

  // A new subject (another plan, the run id that became known) is a first application of statuses, not a rebuild.
  useEffect(() => {
    firstApply.current = true;
  }, [identity]);

  useEffect(() => {
    if (!snapshot || !ready || !gallery.current) return;
    for (const d of snapshot.domains) {
      const key = `${identity}:${d.domain}`;
      const previous = observed.get(key);
      const settled = firstApply.current && (snapshot.settled || previous === d.status);
      gallery.current.get(d.domain)?.setStatus(d.status, { hasFindings: d.hasFindings || d.hasWarnings, progress: null, settled });
      // Waiting for its turn in a run: dimmed, like the Semantic mascots. (In a configuration "waiting" means enabled.)
      gallery.current.setDimmed(d.domain, snapshot.context === "run" && d.status === "waiting", { immediate: settled });
      observed.set(key, d.status);
    }
    firstApply.current = false;
    while (observed.size > 600) observed.delete(observed.keys().next().value!);
    gallery.current.invalidate();
  }, [snapshot, ready, identity]);

  if (!snapshot) return loading ? <section className={`quality-mascots reserved quality-mascots--${variant}`} aria-busy="true" aria-label={t("mascot_configuration")} data-testid="quality-mascots-reserved" /> : null;
  const findingsMessage = t(snapshot.stopped ? "mascot_findings_stopped" : snapshot.settled ? "mascot_findings_done" : "mascot_partial_findings");
  const stoppedWithoutFindings = snapshot.stopped && !snapshot.domains.some((d) => d.hasFindings);
  const domainAnnouncement = snapshot.domains.map((d) => `${t(`mascot_domain_${d.domain}`)}: ${t(snapshot.context === "configuration" && d.status === "waiting" ? "mascot_enabled" : `mascot_status_${d.status}`)}${d.hasFindings ? `. ${findingsMessage}` : d.hasWarnings ? `. ${t("mascot_warnings")}` : ""}`).join(". ");
  const announcement = stoppedWithoutFindings ? `${domainAnnouncement}. ${t("mascot_checks_stopped")}` : domainAnnouncement;
  return (
    <section ref={root} className={`quality-mascots quality-mascots--${variant}`} aria-label={t(snapshot.context === "run" ? "mascot_run" : "mascot_configuration")} data-testid="quality-mascots" data-context={snapshot.context} data-variant={variant}>
      <div ref={slot} className="quality-mascots-canvas-slot" />
      <div className="quality-mascots-grid mascot-strip-grid">
        {variant === "mini" ? snapshot.domains.map((d) => {
          const tone = cardTone(d.status);
          return (
            <span key={d.domain} className="quality-mascot mascot-mini" data-domain={d.domain} data-status={d.status} data-tone={tone} title={`${t(`mascot_domain_${d.domain}`)}: ${t(`mascot_status_${d.status}`)}`}>
              <span className="quality-mascot-viewport mascot-mini-viewport" data-viewport={d.domain} aria-hidden="true" />
              {tone !== "neutral" ? <Icon name={tone === "ok" ? "check" : "alert"} /> : null}
            </span>
          );
        }) : variant !== "full" ? snapshot.domains.map((d) => {
          const label = t(snapshot.context === "configuration" && d.status === "waiting" ? "mascot_enabled" : `mascot_status_${d.status}`);
          const count = counts?.[d.domain];
          const toggle = () => {
            setOpen(open === d.domain ? null : d.domain);
            onSelect?.(d.domain, d.checks.map((c) => c.id));
          };
          return (
            <button key={d.domain} type="button" className="quality-mascot mascot-card" data-domain={d.domain} data-status={d.status} data-selection={d.selection} data-tone={variant === "cards" ? cardTone(d.status) : "neutral"} aria-expanded={open === d.domain} aria-controls={`${id}-${d.domain}`} aria-pressed={selected !== undefined ? selected === d.domain : undefined} onClick={toggle} title={t("mascot_details", { domain: t(`mascot_domain_${d.domain}`) })}>
              <span className="quality-mascot-viewport mascot-card-viewport" data-viewport={d.domain} aria-hidden="true" />
              <span className="mascot-card-text">
                <strong>{t(`mascot_domain_${d.domain}`)}</strong>
                <MascotStatus className="quality-mascot-status" status={d.status} tone={toneOf(snapshot.context, d.status)} icon={snapshot.context === "run" && d.status === "waiting" ? "hourglass" : (statusIcons[d.status] ?? "info")} label={label} />
                {variant === "cards" && snapshot.stopped && d.hasFindings ? <small>{findingsMessage}</small> : null}
                {variant === "cards" && count !== undefined ? <small className="mascot-card-count" data-testid={`mascot-count-${d.domain}`}>{count > 0 ? t("mascot_findings_count", { count }) : t("mascot_no_findings")}</small> : null}
              </span>
            </button>
          );
        }) : snapshot.domains.map((d) => (
          <div key={d.domain} className="quality-mascot mascot-strip-item" data-domain={d.domain} data-status={d.status} data-selection={d.selection}>
            <div className="quality-mascot-viewport mascot-strip-viewport" data-viewport={d.domain} aria-hidden="true" />
            <strong>{t(`mascot_domain_${d.domain}`)}</strong>
            <MascotStatus className="quality-mascot-status" status={d.status} tone={toneOf(snapshot.context, d.status)} icon={snapshot.context === "run" && d.status === "waiting" ? "hourglass" : (statusIcons[d.status] ?? "info")} label={t(snapshot.context === "configuration" && d.status === "waiting" ? "mascot_enabled" : `mascot_status_${d.status}`)} />
            {d.hasFindings ? <small>{findingsMessage}</small> : null}
            {!d.hasFindings && d.hasWarnings && (d.status === "processing" || d.status === "waiting") ? <small>{t("mascot_warnings")}</small> : null}
            {d.progress ? <small>{t("mascot_checks", { completed: d.progress.completed, total: d.progress.total })}</small> : null}
            {d.excluded ? <small>{t("mascot_excluded", { count: d.excluded })}</small> : null}
            {d.runOnlyExcluded ? <small>{t("mascot_run_excluded", { count: d.runOnlyExcluded })}</small> : null}
            {d.coverageGap ? <small>{t("mascot_gap")}</small> : null}
            <ul className="quality-mascot-subs mascot-strip-lines" aria-label={t("mascot_subdimensions")} data-testid={`quality-mascot-subs-${d.domain}`}>
              {d.subdimensions.map((s) => <li key={s.id} data-sub={s.id} data-covered={s.covered} data-status={s.status}>{t(`mascot_sub_${s.id}`)}{s.covered ? "" : ` · ${t("mascot_sub_not_covered")}`}</li>)}
            </ul>
            <button type="button" className="quality-mascot-details" aria-expanded={open === d.domain} aria-controls={`${id}-${d.domain}`} onClick={() => {
              setOpen(open === d.domain ? null : d.domain);
              onSelect?.(d.domain, d.checks.map((c) => c.id));
            }}>{t("mascot_details", { domain: t(`mascot_domain_${d.domain}`) })}</button>
          </div>
        ))}
      </div>
      {snapshot.domains.map((d) => open === d.domain ? <div key={d.domain} id={`${id}-${d.domain}`} className="quality-mascot-evidence">
        <strong>{t(`mascot_domain_${d.domain}`)}</strong>
        {d.checks.length ? <ul>{d.checks.map((c) => <li key={c.id}>{c.label} · {t(`mascot_status_${c.status}`)}{c.subdimension ? ` · ${t(`mascot_sub_${c.subdimension}`)}` : ""}{c.tags.length ? ` · ${c.tags.join(", ")}` : ""}{c.origin ? ` · ${c.origin}` : ""}
          {c.credit?.evidence ? <p className="small muted">{t("mascot_check_evidence", { tool: c.credit.tool, evidence: c.credit.evidence })}</p> : null}
          <p className="small muted">{c.reason}</p>
          {c.credit?.reason ? <p className="small muted">{c.credit.reason}</p> : null}
        </li>)}</ul> : <p>{t("mascot_evidence_unavailable")}</p>}
      </div> : null)}
      {snapshot.evidenceUnavailable ? <p className="small muted">{t("mascot_evidence_unavailable")}</p> : null}
      {snapshot.reduced ? <p className="small muted">{t("mascot_reduced")}</p> : null}
      {stoppedWithoutFindings ? <p className="small muted">{t("mascot_checks_stopped")}</p> : null}
      {snapshot.cancelling ? <p role="status">{t("mascot_cancelling")}</p> : null}
      {failure ? <p className="small muted" role="status">{t("mascot_fallback")} <button type="button" className="btn" onClick={() => setAttempt((n) => n + 1)}>{t("mascot_retry")}</button></p> : null}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
    </section>
  );
}
