// The choice of the gate and of the target, one component for the wizard's review (step 6) and for Nova validação:
// radios for the gate (Quality, Semantic, both; Semantic is offered disabled, with the reason and its action, while it
// has no provider) and for the target (workspace, last commit, branch changes naming their base, comparison, pull
// request, folder), selects of branches, tags and recent commits instead of typed references, the folder picker for a
// folder, and the button that saves the choice as the project's default in jgates.yml > selection.
//
// Two layouts: "rows" (the wizard: every radio as a line, the save button under the target) and "cards" (Nova
// validação: the gates as three cards with an icon, the three most used targets in sight and the rare ones folded, the
// save button in the screen's ActionBar through `useDefaultSaver` and `SaveDefaultButton`).
import { useEffect, useState } from "react";
import { api } from "../../api";
import { ErrorNotice } from "../../components/common";
import { Icon, type IconName } from "../../components/icons";
import { Fold, IconButton } from "../../components/page";
import { ValuePicker, usePicker } from "../../components/pickers";
import { t } from "../../i18n";
import { useShell } from "../../app/shell-context";
import type { GateChoice, TargetKind, ValidationRequest } from "./request";
import "./gate-target.css";

/** What GET /api/validations/choose says about the gates and the saved default (the rest of it is Escolher's). */
export interface ChooseSelection {
  gates: { semantic: { configured: boolean; reason: { code: string; message: string } | null; action: { type: string; route: string; label: string } | null } };
  saved: { gates: string[] | null; scope: "changed" | "full" | "paths" | null; paths: string[]; base: string | null; revision: string | null };
}

const GATES: GateChoice[] = ["quality", "semantic", "both"];
const GATE_ICONS: Record<GateChoice, IconName> = { quality: "check-circle", semantic: "spark", both: "arrow" };
const TARGETS: TargetKind[] = ["full", "last-commit", "changed", "compare", "pr", "paths"];
/** The targets used every day; the others are one click away in the cards layout. */
const COMMON_TARGETS: TargetKind[] = ["full", "last-commit", "changed"];
const RARE_TARGETS: ReadonlySet<TargetKind> = new Set(["compare", "pr", "paths"]);
const NEEDS_GIT: ReadonlySet<TargetKind> = new Set(["last-commit", "changed", "compare", "pr"]);
/** The branches a base is looked for in, first match wins. */
const BASES = ["main", "master", "trunk", "develop"];

function useDetectedBase(repository: boolean): { base: string | null; loading: boolean } {
  const refs = usePicker(repository ? { name: "git-ref" } : null);
  const branches = (refs.list?.items ?? []).filter((i) => i.group === "branch").map((i) => i.value);
  return { base: BASES.find((b) => branches.includes(b)) ?? null, loading: refs.loading };
}

/** The request a project's saved default stands for (jgates.yml > selection), to preselect it. */
export function savedRequest(saved: ChooseSelection["saved"] | undefined): Partial<ValidationRequest> {
  if (!saved) return {};
  const out: Partial<ValidationRequest> = {};
  if (saved.gates) out.gates = saved.gates.includes("semantic") ? (saved.gates.includes("quality") ? "both" : "semantic") : "quality";
  if (saved.scope === "full") out.target = "full";
  else if (saved.scope === "changed") {
    out.target = "changed";
    out.base = saved.base ?? "";
  }
  else if (saved.scope === "paths") {
    out.target = "paths";
    out.paths = saved.paths;
  }
  return out;
}

/**
 * Why the chosen target cannot be reviewed yet, or null: the folder and the two ends of a pull request are needed. The
 * AI review alone needs the folder too: the target becomes the starting scope of its setup (Nova validação hands it over).
 */
export function targetProblem(request: ValidationRequest): "path" | "refs" | null {
  if (request.target === "paths" && !request.paths.some((path) => path !== "")) return "path";
  if (request.target === "pr" && (request.base.trim() === "" || request.head.trim() === "")) return "refs";
  return null;
}

const key = (target: TargetKind): string => target.replace(/-/g, "_");

/** "Quality, Semantic or both" as the list the project saves. */
const gatesList = (gates: GateChoice): string[] => (gates === "both" ? ["quality", "semantic"] : [gates]);

/** Saving the gate and the target as the project's default: its state, shared by the choice and the button. */
export interface DefaultSaver {
  saveable: boolean;
  /** The project is governed by a CI policy: its configuration is not written from here (the reason is shown). */
  locked: boolean;
  /** Why the save is locked (governed mode), or null. */
  lockedReason: string | null;
  saving: boolean;
  saved: boolean;
  failure: unknown;
  save: () => Promise<void>;
  /** The choice changed after a save: the "saved" status no longer applies. */
  dirty: () => void;
}

export function useDefaultSaver(request: ValidationRequest, revision: string | null | undefined, repository: boolean, onSaved?: () => void): DefaultSaver {
  const { info } = useShell();
  const { base: detectedBase, loading: detectingBase } = useDetectedBase(repository);
  // The server refuses the write in governed mode (GOVERNED_LOCKED); the button says so before the click.
  const locked = info?.mode === "governed";
  const lockedReason = locked ? t("gtc_governed_locked", { policy: info?.governed?.policy ?? "" }) : null;
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [reviewedRevision, setReviewedRevision] = useState<string | null>(null);
  useEffect(() => {
    if (revision) setReviewedRevision((reviewed) => reviewed ?? revision);
  }, [revision]);
  const saveable = request.target === "full" || (request.target === "changed" && !detectingBase) || (request.target === "paths" && targetProblem(request) === null);

  async function save() {
    if (!reviewedRevision) return;
    setSaving(true);
    setFailure(null);
    try {
      const scope = request.target === "paths" ? "paths" : request.target === "changed" ? "changed" : "full";
      const base = request.base.trim();
      const result = await api<{ saved: ChooseSelection["saved"] }>("PUT", "/api/validations/selection", {
        gates: gatesList(request.gates),
        scope,
        ...(scope === "paths" ? { paths: request.paths } : {}),
        ...(scope === "changed" && base && base !== detectedBase ? { base } : {}),
        expectedRevision: reviewedRevision,
      });
      setReviewedRevision(result.saved.revision);
      setSaved(true);
      onSaved?.();
    } catch (e) {
      setFailure(e);
    } finally {
      setSaving(false);
    }
  }

  return { saveable: saveable && !locked && reviewedRevision !== null, locked, lockedReason, saving, saved, failure, save, dirty: () => setSaved(false) };
}

/**
 * The button that saves the choice as the project's default, for a screen that shows it outside the choice (its
 * ActionBar). The note it refers to stays under the target (`${idPrefix}-default-note`).
 */
export function SaveDefaultButton({ saver, idPrefix, label }: { saver: DefaultSaver; idPrefix: string; label: string }) {
  return (
    <div className="row wrap gtc-save" data-testid="save-default-block">
      <button type="button" className="btn" disabled={!saver.saveable || saver.saving} aria-describedby={`${idPrefix}-default-note`} onClick={() => void saver.save()} data-testid="save-default">
        <Icon name="star" />
        {label}
      </button>
      {saver.saved ? (
        <span className="small" role="status" data-testid="default-saved">
          {t("gtc_default_saved")}
        </span>
      ) : null}
      {saver.failure ? <ErrorNotice error={saver.failure} /> : null}
    </div>
  );
}

interface Props {
  request: ValidationRequest;
  set: (patch: Partial<ValidationRequest>) => void;
  data: ChooseSelection | null;
  /** The branch the workspace is on, or null (no Git, or a detached HEAD); null `git` is a folder that is not a repository. */
  git: { branch: string | null; detached: boolean } | null;
  /** Prefix of the ids (the wizard and Escolher never show at once, but each id is unique anyway). */
  idPrefix: string;
  /** Called after the default was saved, so the caller can read it again. */
  onSaved?: () => void;
  /** "rows" (default): every radio a line; "cards": the gates as cards and the rare targets folded. */
  layout?: "rows" | "cards";
  /** The caller shows the save button itself (SaveDefaultButton) with this state; the choice keeps only its note. */
  saver?: DefaultSaver;
}

export function GateTargetChoice({ request, set, data, git, idPrefix, onSaved, layout = "rows", saver: external }: Props) {
  const semantic = data?.gates.semantic ?? null;
  const semanticOff = semantic !== null && !semantic.configured;
  const repository = git !== null;
  const { base } = useDetectedBase(repository);
  const current = git?.detached ? null : (git?.branch ?? null);
  const problem = targetProblem(request);
  const own = useDefaultSaver(request, data?.saved?.revision, repository, onSaved);
  const saver = external ?? own;
  const [folderDraft, setFolderDraft] = useState<string | null>(null);
  const [automaticBase, setAutomaticBase] = useState(false);
  const useAutomaticBase = automaticBase || (data?.saved?.scope === "changed" && data.saved.base === null);
  const cards = layout === "cards";
  // The rare targets open by themselves once one of them is the choice (and stay open: closing is the person's call).
  const [rareOpen, setRareOpen] = useState(() => RARE_TARGETS.has(request.target));
  useEffect(() => {
    if (RARE_TARGETS.has(request.target)) setRareOpen(true);
  }, [request.target]);

  // The base a branch is compared with, and the branch of a pull request, start at what the repository says.
  useEffect(() => {
    if (((request.target === "changed" && !useAutomaticBase) || request.target === "compare" || request.target === "pr") && request.base === "" && base) set({ base });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.target, request.base, base, useAutomaticBase]);
  useEffect(() => {
    if (request.target === "pr" && request.head === "" && current) set({ head: current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.target, request.head, current]);
  // A request from before the gate was disabled cannot keep selecting it.
  useEffect(() => {
    if (semanticOff && request.gates !== "quality") set({ gates: "quality" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [semanticOff, request.gates]);
  // A request of an older screen: the project at one commit is read as a comparison of that commit.
  useEffect(() => {
    if (request.target === "commit") set({ target: "compare" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.target]);
  // A target that needs Git cannot stay chosen in a folder that is not a repository.
  useEffect(() => {
    if (!repository && NEEDS_GIT.has(request.target)) set({ target: "full" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repository, request.target]);

  const targetLabel = (target: TargetKind): string => {
    if (target === "changed") {
      const displayedBase = request.base || (useAutomaticBase ? null : base);
      return displayedBase ? t("gtc_target_changed_named", { base: displayedBase }) : t("vch_target_changed");
    }
    return t(`gtc_target_${key(target)}`);
  };
  const noGit = !repository;
  const id = (name: string) => `${idPrefix}-${name}`;

  function addFolder(path: string) {
    const folder = path.trim();
    if (folder && !request.paths.includes(folder)) {
      set({ paths: [...request.paths, folder] });
      saver.dirty();
    }
    setFolderDraft(null);
  }

  const gateRow = (gates: GateChoice) => {
    const off = semanticOff && gates !== "quality";
    return (
      <label key={gates} className="row" style={{ gap: 8, alignItems: "flex-start" }} data-gate={gates} data-disabled={off ? "true" : undefined}>
        <input
          type="radio"
          name={id("gates")}
          value={gates}
          checked={request.gates === gates}
          disabled={off}
          aria-describedby={off ? id("semantic-off") : undefined}
          onChange={() => {
            set({ gates });
            saver.dirty();
          }}
        />
        <span>
          <strong>{t(`vch_gates_${gates}`)}</strong>
          <span className="muted small"> · {t(`vch_gates_${gates}_hint`)}</span>
        </span>
      </label>
    );
  };

  // A card is a native radio stretched over the card: the arrow keys, the checked state and the accessible name (the
  // title; the sentence describes it) are the platform's; the card only draws it with the look of a HubCard.
  const gateCard = (gates: GateChoice) => {
    const off = semanticOff && gates !== "quality";
    const checked = request.gates === gates;
    return (
      <label key={gates} className="hub-card gtc-card" data-gate={gates} data-checked={checked ? "true" : "false"} data-disabled={off ? "true" : undefined}>
        <input
          type="radio"
          className="gtc-card-input"
          name={id("gates")}
          value={gates}
          checked={checked}
          disabled={off}
          aria-labelledby={id(`gate-${gates}-title`)}
          aria-describedby={[id(`gate-${gates}-text`), off ? id("semantic-off") : ""].filter(Boolean).join(" ")}
          onChange={() => {
            set({ gates });
            saver.dirty();
          }}
        />
        <span className="hub-card-icon" aria-hidden="true">
          <Icon name={GATE_ICONS[gates]} />
        </span>
        <span className="hub-card-title" id={id(`gate-${gates}-title`)}>
          {t(`vch_gates_${gates}`)}
          {checked ? <Icon name="check" /> : null}
        </span>
        <span className="hub-card-text" id={id(`gate-${gates}-text`)}>
          {t(`gtc_gate_${gates}_text`)}
        </span>
      </label>
    );
  };

  const targetRow = (target: TargetKind) => {
    const off = NEEDS_GIT.has(target) && noGit;
    return (
      <div key={target} className="stack tight" data-target={target}>
        <label className="row" style={{ gap: 8, alignItems: "flex-start" }}>
          <input
            type="radio"
            name={id("target")}
            value={target}
            checked={request.target === target}
            disabled={off}
            aria-describedby={off ? id("no-git") : undefined}
            onChange={() => {
              set(target === "paths" ? { target, head: "" } : { target });
              saver.dirty();
            }}
          />
          <span>
            <strong>{targetLabel(target)}</strong>
            <span className="muted small"> · {t(`gtc_target_${key(target)}_hint`)}</span>
          </span>
        </label>
        {request.target === target && target === "last-commit" ? <p className="small muted gtc-sub">{t("gtc_last_commit_note")}</p> : null}
        {request.target === target && target === "changed" ? (
          <div className="gtc-sub stack tight">
            <label htmlFor={id("changed-base")}>{t("vch_field_base")}</label>
            <ValuePicker id={id("changed-base")} source={{ name: "git-ref" }} value={request.base || null} fieldLabel={t("vch_field_base")} placeholder={t("gtc_automatic_base")} onChange={(next) => { set({ base: next }); saver.dirty(); }} />
            {request.base ? (
              <div>
                <button type="button" className="btn" onClick={() => { setAutomaticBase(true); set({ base: "" }); saver.dirty(); }}>
                  <Icon name="arrow" /> {t("gtc_use_automatic_base")}
                </button>
              </div>
            ) : <p className="small muted">{t("gtc_changed_no_base")}</p>}
            {base && request.base.trim() === base ? <p className="small muted">{t("gtc_detected_base_hint", { base })}</p> : null}
          </div>
        ) : null}
        {request.target === target && (target === "compare" || target === "pr") ? (
          <div className="gtc-sub stack tight">
            <label htmlFor={id(`${target}-base`)}>{t(target === "pr" ? "gtc_pr_base" : "vch_field_base")}</label>
            <ValuePicker id={id(`${target}-base`)} source={{ name: "git-ref" }} value={request.base || null} fieldLabel={t(target === "pr" ? "gtc_pr_base" : "vch_field_base")} placeholder={t("gtc_choose_ref")} onChange={(next) => set({ base: next })} />
            <label htmlFor={id(`${target}-head`)}>{t(target === "pr" ? "gtc_pr_head" : "vch_field_head")}</label>
            <ValuePicker id={id(`${target}-head`)} source={{ name: "git-ref" }} value={request.head || null} fieldLabel={t(target === "pr" ? "gtc_pr_head" : "vch_field_head")} placeholder={t(target === "pr" ? "gtc_choose_ref" : "gtc_work_tree")} onChange={(next) => set({ head: next })} />
            {target === "pr" && problem === "refs" ? (
              <p className="small field-problem" role="status" data-testid="refs-problem">
                {t("gtc_pr_required")}
              </p>
            ) : null}
            <p className="muted small">{t(target === "pr" ? "gtc_pr_note" : "gtc_compare_note")}</p>
          </div>
        ) : null}
        {request.target === target && target === "paths" ? (
          <div className="gtc-sub stack tight">
            <label htmlFor={id("path")}>{t("vch_field_path")}</label>
            <ValuePicker id={id("path")} source={{ name: "project-folder" }} value={folderDraft ?? request.paths[0] ?? null} fieldLabel={t("vch_field_path")} placeholder={t("gtc_choose_folder")} describedBy={problem === "path" ? "vch-path-problem" : undefined} onChange={addFolder} onTypedChange={setFolderDraft} />
            {folderDraft !== null ? (
              <div>
                <button type="button" className="btn" disabled={!folderDraft.trim()} onClick={() => addFolder(folderDraft)}>
                  <Icon name="plus" /> {t("gtc_add_folder")}
                </button>
              </div>
            ) : null}
            {request.paths.length > 0 ? (
              <ul className="stack tight">
                {request.paths.map((path, index) => (
                  <li className="row wrap" key={`${index}:${path}`}>
                    <span>{path}</span>
                    <IconButton icon="trash" label={t("gtc_remove_folder", { path })} onClick={() => {
                      set({ paths: request.paths.filter((_, position) => position !== index) });
                      saver.dirty();
                    }} />
                  </li>
                ))}
              </ul>
            ) : null}
            {problem === "path" ? (
              <span className="small field-problem" id="vch-path-problem" role="status" data-testid="path-problem">
                {t("vch_path_required")}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const note = (
    <p className="small muted" id={id("default-note")} data-testid="default-note">
      {saver.locked ? saver.lockedReason : saver.saveable ? t("gtc_default_note") : t("gtc_default_not_saveable")}
      {data?.saved.scope ? ` ${t("gtc_default_current", { gates: gatesText(data.saved.gates), scope: t(`gtc_scope_${data.saved.scope}`) })}` : ""}
    </p>
  );

  return (
    <>
      <section className={cards ? "stack" : "card flat stack"} aria-labelledby={id("gates")} data-testid="gate-choice">
        <h2 id={id("gates")}>{t("vch_gates_title")}</h2>
        <p className="muted small">{t("vch_gates_lead")}</p>
        <div role="radiogroup" aria-labelledby={id("gates")} className={cards ? "gtc-cards" : "stack"} style={cards ? undefined : { gap: 8 }}>
          {GATES.map(cards ? gateCard : gateRow)}
        </div>
        {semanticOff ? (
          <div className="notice warn" role="status" id={id("semantic-off")} data-testid="semantic-off">
            <div className="stack tight grow">
              <p className="small">{semantic?.reason?.message}</p>
              {semantic?.action ? (
                <div>
                  <a className="btn" href={`#/${semantic.action.route}`}>
                    <Icon name="settings" />
                    {semantic.action.label}
                  </a>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        {request.gates === "both" ? (
          <label className="row" style={{ gap: 8, alignItems: "flex-start" }}>
            <input type="checkbox" checked={request.manualAdvance} onChange={(e) => set({ manualAdvance: e.target.checked })} />
            <span>
              {t("vch_gates_manual")}
              <span className="muted small"> · {t("vch_gates_manual_hint")}</span>
            </span>
          </label>
        ) : null}
      </section>

      <section className="card flat stack" aria-labelledby={id("target")} data-testid="target-choice">
        <h2 id={id("target")}>{t("vch_target_title")}</h2>
        <div role="radiogroup" aria-labelledby={id("target")} className="stack" style={{ gap: 8 }}>
          {cards ? (
            <>
              {COMMON_TARGETS.map(targetRow)}
              <Fold summary={t("gtc_more_targets")} icon="more" open={rareOpen} testId="more-targets">
                {TARGETS.filter((target) => RARE_TARGETS.has(target)).map(targetRow)}
              </Fold>
            </>
          ) : (
            TARGETS.map(targetRow)
          )}
        </div>
        {noGit ? (
          <p className="small muted" id={id("no-git")}>
            {t("gtc_no_git")}
          </p>
        ) : null}

        {external ? (
          <div className="gtc-default">{note}</div>
        ) : (
          <div className="stack tight gtc-default" data-testid="save-default-block">
            <div className="row wrap">
              <button type="button" className="btn" disabled={!saver.saveable || saver.saving} aria-describedby={id("default-note")} onClick={() => void saver.save()} data-testid="save-default">
                <Icon name="star" />
                {t("gtc_save_default")}
              </button>
              {saver.saved ? (
                <span className="small" role="status" data-testid="default-saved">
                  {t("gtc_default_saved")}
                </span>
              ) : null}
            </div>
            {note}
            {saver.failure ? <ErrorNotice error={saver.failure} /> : null}
          </div>
        )}
      </section>
    </>
  );
}

function gatesText(gates: string[] | null): string {
  if (!gates || gates.length === 0) return t("vch_gates_quality");
  return gates.includes("semantic") ? (gates.includes("quality") ? t("vch_gates_both") : t("vch_gates_semantic")) : t("vch_gates_quality");
}
