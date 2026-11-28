import { useMemo, useState } from "react";
import { CustomToolDialog } from "../tools/custom-dialog";
import { Details, NaAction, StateLine, capabilityStates, summaryText, type CapState, type CapabilityCatalog, type StateContext } from "../validations-review/capability-states";
import { api } from "../../api";
import { ErrorNotice, Pill } from "../../components/common";
import { Icon } from "../../components/icons";
import { LockedField } from "../../components/LockedField";
import { OriginButton, OriginLine, type OriginRef, type SaveTarget } from "../../components/origin";
import { useToast } from "../../components/Toast";
import { t } from "../../i18n";
import { Switch } from "./switch";

interface Lock {
  selector: string;
  reason: string;
  file: string | null;
  path: string | null;
}

interface ItemBase {
  selector: string;
  enabled: boolean;
  reason: string;
  decision: (OriginRef & { value: unknown }) | null;
  locked: Lock[];
  saveTo: SaveTarget | null;
  /** "available" written for this selector (on only where a tool for it exists); null otherwise. */
  when?: string | null;
}

interface RuleView extends ItemBase {
  id: string;
  label: string;
}
interface ToolView extends ItemBase {
  id: string;
  label: string;
  /** ADR-0022: absent or "core" runs as it always did; "main" and "extended" run from a profile of that tier up. */
  tier?: "core" | "main" | "extended";
  alsoCapabilities: string[];
  rules: RuleView[];
}
interface CapabilityView extends ItemBase {
  id: string;
  label: string;
  description: string;
  /** "available": on only where a tool for it exists; null: on means required (or it is off). */
  when?: string | null;
  tools: ToolView[];
}
export interface CategoryView extends ItemBase {
  id: string;
  label: string;
  description: string;
  capabilities: CapabilityView[];
}

interface SelectorItem extends ItemBase {
  id: string;
  label: string;
}
export interface SelectorGroup {
  kind: "pii" | "architecture" | "component";
  items: SelectorItem[];
}

type Toggle = (changes: Array<{ selector: string; enabled: boolean; when?: "available" | null }>, note?: string) => void;

/**
 * The editor embedded in the first-run wizard (ADR-0008): the switches write to the wizard's draft through `write`, and
 * nothing leads out of the wizard (no "why is this on?", no tool page, no own-tool dialog, no actions of other screens).
 */
export interface DraftEditing {
  write: (changes: Array<{ selector: string; enabled: boolean; when?: "available" | null }>) => Promise<{ view?: unknown }>;
}

type Mode = "required" | "available" | "off";
const MODES: Mode[] = ["required", "available", "off"];
const modeOf = (c: CapabilityView): Mode => (!c.enabled ? "off" : c.when === "available" ? "available" : "required");

/**
 * A capability's three states in the profile, as one labelled select: required (without a tool here the validation
 * blocks), on where a tool exists (never blocks), or off. Below it, what the plan of this profile says about it here:
 * will run (with which tools), does not apply here (why, and the action that would enable it) or off and by whom.
 */
function CapabilityRow({ capability, state, ctx, editable, busy, onToggle, profile, inDraft }: { capability: CapabilityView; state: CapState | undefined; ctx: StateContext; editable: boolean; busy: boolean; onToggle: Toggle; profile: string; inDraft: boolean }) {
  const lock = capability.locked[0];
  const mode = modeOf(capability);
  const id = `cap-mode-${capability.id}`;
  const change = (next: Mode) => {
    if (next === "off") onToggle([{ selector: capability.selector, enabled: false }]);
    else onToggle([{ selector: capability.selector, enabled: true, when: next === "available" ? "available" : null }]);
  };
  return (
    <div className="check-row level-capability" data-selector={capability.selector} data-enabled={capability.enabled} data-mode={mode} data-locked={lock ? "true" : "false"}>
      <div className="check-main">
        {lock ? (
          <div className="grow" data-testid="locked-item">
            <LockedField label={capability.label} value={capability.enabled ? t("cfgp_locked_on") : t("cfgp_locked_off")} reason={t("cfgp_locked_reason", { reason: lock.reason, file: lock.file ?? t("origin_no_file") })} />
          </div>
        ) : (
          <div className="grow">
            <label htmlFor={id}>
              <strong>{capability.label}</strong>
            </label>
            {capability.description ? <p className="small muted">{capability.description}</p> : null}
          </div>
        )}
        <select
          id={id}
          className="input cap-mode"
          aria-label={capability.label}
          aria-describedby={`${id}-help`}
          value={mode}
          disabled={Boolean(lock) || !editable || busy}
          onChange={(e) => change(e.target.value as Mode)}
          data-testid="capability-mode"
        >
          {MODES.map((m) => (
            <option key={m} value={m}>
              {t(`cfgp_mode_${m}`)}
            </option>
          ))}
        </select>
      </div>
      <p className="small muted cap-mode-help" id={`${id}-help`}>
        {t(`cfgp_mode_${mode}_help`)}
      </p>
      {state ? (
        <div className="cap-status" data-testid="capability-status" data-state={state.kind}>
          <StateLine state={state} />
        </div>
      ) : null}
      {state?.kind === "na" ? (
        <>
          {inDraft ? null : <NaAction state={state} ctx={ctx} />}
          <Details na={state.na} />
        </>
      ) : null}
      <OriginLine origin={capability.decision} saveTo={editable ? capability.saveTo : null} fallback={t(`cfgp_reason_${capability.reason}`)} />
      {inDraft ? null : <OriginButton selector={capability.selector} profile={profile} label={capability.label} />}
    </div>
  );
}

/** One check: its toggle (or the padlock with the reason when the policy locks it), the origin and "why is this on?". */
function CheckRow({ label, secondary, description, item, profile, editable, busy, onToggle, level, inDraft }: { label: string; secondary?: string; description?: string; item: ItemBase; profile: string; editable: boolean; busy: boolean; onToggle: Toggle; level: "capability" | "tool" | "rule"; inDraft: boolean }) {
  const lock = item.locked[0];
  return (
    <div className={`check-row level-${level}`} data-selector={item.selector} data-enabled={item.enabled} data-locked={lock ? "true" : "false"}>
      <div className="check-main">
        {lock ? (
          <div className="grow" data-testid="locked-item">
            <LockedField
              label={label}
              value={item.enabled ? t("cfgp_locked_on") : t("cfgp_locked_off")}
              reason={t("cfgp_locked_reason", { reason: lock.reason, file: lock.file ?? t("origin_no_file") })}
            />
          </div>
        ) : (
          <div className="grow">
            <strong>{label}</strong>
            {secondary && secondary !== label ? (
              <>
                {" "}
                <code className="muted small" data-testid="secondary-id">
                  {secondary}
                </code>
              </>
            ) : null}
            {description ? <p className="small muted">{description}</p> : null}
          </div>
        )}
        {level === "tool" && item.when === "available" ? (
          // A "when available" written for this check (by hand, or by a template): the three states, as for a capability.
          <select
            className="input cap-mode"
            aria-label={label}
            value={!item.enabled ? "off" : "available"}
            disabled={Boolean(lock) || !editable || busy}
            onChange={(e) => {
              const next = e.target.value as Mode;
              onToggle([next === "off" ? { selector: item.selector, enabled: false } : { selector: item.selector, enabled: true, when: next === "available" ? "available" : null }]);
            }}
            data-testid="check-mode"
          >
            {MODES.map((m) => (
              <option key={m} value={m}>
                {t(`cfgp_mode_${m}`)}
              </option>
            ))}
          </select>
        ) : (
          <Switch checked={item.enabled} label={label} disabled={Boolean(lock) || !editable} busy={busy} onChange={(next) => onToggle([{ selector: item.selector, enabled: next }])} />
        )}
      </div>
      <OriginLine origin={item.decision} saveTo={editable ? item.saveTo : null} fallback={t(`cfgp_reason_${item.reason}`)} />
      {inDraft ? null : <OriginButton selector={item.selector} profile={profile} label={label} />}
    </div>
  );
}

function ToolRow({ tool, capabilityLabel, profile, editable, busy, onToggle, inDraft }: { tool: ToolView; capabilityLabel: string; profile: string; editable: boolean; busy: boolean; onToggle: Toggle; inDraft: boolean }) {
  return (
    <div className="tool-block" data-tool={tool.id}>
      <CheckRow label={tool.label} secondary={tool.id} item={tool} profile={profile} editable={editable} busy={busy} onToggle={onToggle} level="tool" inDraft={inDraft} />
      {tool.tier && tool.tier !== "core" ? (
        // A tool above the profile's tier is off, and says why; its switch above turns it on for this profile.
        <p className="small tool-note" data-testid="tool-tier" data-tier={tool.tier} data-above={tool.reason === "ABOVE_TIER" ? "true" : "false"}>
          {tool.reason === "ABOVE_TIER" ? t(`cfgp_tier_above_${tool.tier}`) : t(`cfgp_tier_${tool.tier}`)}
        </p>
      ) : null}
      {tool.alsoCapabilities.length > 0 ? (
        <p className="small muted tool-note">{t("cfgp_tool_shared", { capability: capabilityLabel, others: tool.alsoCapabilities.join(", ") })}</p>
      ) : null}
      {!tool.id.includes(".") && !inDraft ? (
        <p className="small tool-note">
          <a href={`#/tools/${encodeURIComponent(tool.id)}`}>{t("cfgp_tool_options", { tool: tool.label })}</a>
        </p>
      ) : null}
      {tool.rules.length > 0 ? (
        <div className="rules-block" role="group" aria-label={t("cfgp_rules_of", { tool: tool.label })}>
          <h5>{t("cfgp_rules")}</h5>
          {tool.rules.map((rule) => (
            <CheckRow key={rule.selector} label={rule.label} item={rule} profile={profile} editable={editable} busy={busy} onToggle={onToggle} level="rule" inDraft={inDraft} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CapabilityBlock({ capability, state, ctx, profile, editable, busy, onToggle, inDraft }: { capability: CapabilityView; state: CapState | undefined; ctx: StateContext; profile: string; editable: boolean; busy: boolean; onToggle: Toggle; inDraft: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="capability" data-capability={capability.id}>
      <CapabilityRow capability={capability} state={state} ctx={ctx} profile={profile} editable={editable} busy={busy} onToggle={onToggle} inDraft={inDraft} />
      {capability.tools.length > 0 ? (
        <>
          <button type="button" className="btn link-btn tools-toggle" aria-expanded={open} aria-controls={`tools-${capability.id}`} onClick={() => setOpen(!open)}>
            <Icon name="chevron" />
            {t("cfgp_tools_toggle", { count: capability.tools.length, capability: capability.label })}
          </button>
          {open ? (
            <div id={`tools-${capability.id}`} className="tools-list">
              {capability.tools.map((tool) => (
                <ToolRow key={tool.id} tool={tool} capabilityLabel={capability.label} profile={profile} editable={editable} busy={busy} onToggle={onToggle} inDraft={inDraft} />
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <p className="small muted tool-note">{t("cfgp_no_tools")}</p>
      )}
    </li>
  );
}

function CategoryBlock({ category, states, ctx, profile, editable, busy, pending, onToggle, onAddOwn, ownLocked }: { category: CategoryView; states: Map<string, CapState>; ctx: StateContext; profile: string; editable: boolean; busy: boolean; pending: string | null; onToggle: Toggle; onAddOwn: (() => void) | null; ownLocked: boolean }) {
  const inDraft = onAddOwn === null;
  const own = category.id === "custom";
  const [open, setOpen] = useState(false);
  const caps = category.capabilities;
  const onCount = caps.filter((c) => c.enabled).length;
  // Turning a category off writes the category and each capability that is on, so nothing stays on without being said;
  // a capability the policy locks stays on. Turning it on also turns on the capabilities that have a tool to run them.
  const toggleCategory = (next: boolean) => {
    const changes = [{ selector: category.selector, enabled: next }];
    for (const cap of caps) {
      if (next && cap.tools.length > 0 && !cap.enabled) changes.push({ selector: cap.selector, enabled: true });
      if (!next && cap.enabled && cap.locked.length === 0) changes.push({ selector: cap.selector, enabled: false });
    }
    onToggle(changes);
  };
  const lockedInside = caps.filter((c) => c.locked.length > 0 && c.enabled).length;
  return (
    <section className="category" data-category={category.id} aria-labelledby={`cat-${category.id}`}>
      <div className="check-main">
        <button type="button" className="btn icon-only" aria-expanded={open} aria-controls={`cat-body-${category.id}`} aria-label={t("cfgp_category_open", { name: category.label })} onClick={() => setOpen(!open)}>
          <Icon name="chevron" />
        </button>
        <div className="grow">
          <h3 id={`cat-${category.id}`}>{category.label}</h3>
          <p className="small muted">
            {category.description} {own && caps.length === 0 ? t("cfgp_custom_empty") : t("cfgp_category_count", { on: onCount, total: caps.length })}
          </p>
        </div>
        {own && onAddOwn ? (
          // An own tool is written to the project's tools.yml: the governed mode refuses it (a starter profile does not).
          <button type="button" className="btn" data-testid="add-own-tool" disabled={ownLocked} onClick={onAddOwn}>
            <Icon name="tools" />
            {t("cfgp_custom_add")}
          </button>
        ) : null}
        {lockedInside > 0 ? <Pill tone="gold">{t("cfgp_category_locked", { count: lockedInside })}</Pill> : null}
        <Switch checked={category.enabled} label={t("cfgp_category_switch", { name: category.label })} disabled={!editable} busy={busy} pending={pending === category.selector} onChange={toggleCategory} testId={`category-${category.id}`} />
      </div>
      {open ? (
        <ul id={`cat-body-${category.id}`} className="capabilities">
          {caps.map((cap) => (
            <CapabilityBlock key={cap.id} capability={cap} state={states.get(cap.id)} ctx={ctx} profile={profile} editable={editable} busy={busy} onToggle={onToggle} inDraft={inDraft} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The personal data entities, the architecture rules and the components the profile can switch (pii:, architecture:, component:). */
function Selectors({ groups, profile, editable, busy, onToggle, inDraft }: { groups: SelectorGroup[]; profile: string; editable: boolean; busy: boolean; onToggle: Toggle; inDraft: boolean }) {
  const shown = groups.filter((g) => g.items.length > 0);
  if (shown.length === 0) return null;
  return (
    <section className="category" data-category="selectors" aria-labelledby="cfgp-selectors-title" data-testid="selectors">
      <div>
        <h3 id="cfgp-selectors-title">{t("cfgp_selectors_title")}</h3>
        <p className="small muted">{t("cfgp_selectors_lead")}</p>
      </div>
      {shown.map((group) => (
        <div key={group.kind} className="stack" role="group" aria-labelledby={`cfgp-sel-${group.kind}`} data-selector-kind={group.kind}>
          <h4 id={`cfgp-sel-${group.kind}`}>{t(`cfgp_selectors_${group.kind}`)}</h4>
          {group.items.map((item) => (
            <CheckRow key={item.selector} label={item.label} secondary={item.selector} item={item} profile={profile} editable={editable} busy={busy} onToggle={onToggle} level="rule" inDraft={inDraft} />
          ))}
        </div>
      ))}
    </section>
  );
}

/** "O que você quer proteger?": categories that open into capabilities, tools and rules, each with its own toggle. */
export function Protect({ categories, selectors, universe, plan, profile, editable, lockedReason, onChanged, draft }: { categories: CategoryView[]; selectors: SelectorGroup[]; universe: { components: string[]; tools: string[] }; plan: any; profile: string; editable: boolean; /** The governed mode's reason: nothing here writes the project. */ lockedReason?: string | null; onChanged: (answer: { view?: unknown } | null) => void; draft?: DraftEditing }) {
  const [ownDialog, setOwnDialog] = useState(false);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // The selector whose write is in flight: its switch shows the turning ring until the answer arrives.
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  // What the plan of this profile says about each capability here (will run, not applicable and why, off and by whom).
  const states = useMemo(() => {
    const catalog: CapabilityCatalog = {
      categories: categories.map((c) => ({ id: c.id, label: c.label })),
      capabilities: categories.flatMap((c) => c.capabilities.map((cap) => ({ id: cap.id, label: cap.label, description: cap.description, category: c.id, enabled: cap.enabled, when: cap.when ?? null, decision: cap.decision as any }))),
    };
    return new Map(capabilityStates(plan, catalog).flatMap((g) => g.items.map((s) => [s.id, s] as const)));
  }, [categories, plan]);
  const ctx: StateContext = { profile: editable ? profile : null, onChanged: () => onChanged(null) };
  const counts = { run: 0, na: 0, off: 0, blocked: 0 };
  for (const s of states.values()) counts[s.kind] += 1;

  const onToggle: Toggle = async (changes) => {
    setBusy(true);
    setPending(changes[0]?.selector ?? null);
    setError(null);
    try {
      const answer = draft ? await draft.write(changes) : await api("PUT", "/api/config/selection", { profile, changes });
      toast(t(draft ? "cfgp_saved_draft" : "cfgp_saved", { count: changes.length, profile }), "ok");
      onChanged(answer);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  return (
    <section className="card pad stack" aria-labelledby="cfgp-protect-title">
      <div>
        <h2 id="cfgp-protect-title">{t("cfgp_protect_title")}</h2>
        <p className="small muted">{t(draft ? "cfgp_protect_lead_draft" : "cfgp_protect_lead", { profile })}</p>
      </div>
      {lockedReason ? (
        <div className="notice warn" role="status" data-testid="governed-profile">
          <Icon name="lock" />
          <span>{lockedReason}</span>
        </div>
      ) : !editable ? (
        <div className="notice warn" role="status" data-testid="readonly-profile">
          <Icon name="lock" />
          <span>{t("cfgp_readonly_notice", { profile })}</span>
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} /> : null}
      {plan ? (
        <p className="small" data-testid="capability-summary">
          {summaryText(counts)}
        </p>
      ) : null}
      <div className="categories" data-testid="categories">
        {categories.map((c) => (
          <CategoryBlock key={c.id} category={c} states={states} ctx={ctx} profile={profile} editable={editable} busy={busy} pending={pending} onToggle={onToggle} onAddOwn={draft ? null : () => setOwnDialog(true)} ownLocked={Boolean(lockedReason)} />
        ))}
      </div>
      <Selectors groups={selectors} profile={profile} editable={editable} busy={busy} onToggle={onToggle} inDraft={draft !== undefined} />
      {ownDialog ? (
        <CustomToolDialog
          components={universe.components}
          existing={universe.tools}
          onClose={(saved) => {
            setOwnDialog(false);
            if (saved) onChanged(null);
          }}
        />
      ) : null}
    </section>
  );
}
