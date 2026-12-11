import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api } from "../../api";
import { currentQuery } from "../../app/route";
import { useShell } from "../../app/shell-context";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { GovernedNotice } from "../../components/GovernedNotice";
import { Icon } from "../../components/icons";
import { IconButton, PageHeader } from "../../components/page";
import { useGoverned } from "../../components/useGoverned";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { ALL_METHODS, entriesOf, entryCustomized, entryOfPart, entryParts, entryProblems, entryTitle, globalEntry, methodLabel, partKey, stageName, type Draft, type Entry, type InstructionMode, type InstructionsList, type MethodView, type PartSummary, type ProblemView, type WriteAnswer } from "./model";
import { EntryBody } from "./part";
import "./instructions.css";

// AI review > Instructions: what each review method is told, and the text this project puts in its place or adds to
// it (.jgates/ai-review), without editing the files by hand. On the left the methods and one entry for the text every
// method gets; on the right the parts of the chosen one in the order a review uses them, each opening in place with
// the method's own text and an editor for the project's. A link may name what to open:
// #/semantic/instructions?method=general-review&part=extra.
export const screen: ScreenMeta = { id: "semantic-instructions", path: "/semantic/instructions", area: "semantic", navLabel: "semins_nav", navPath: "/semantic/instructions", order: 55, icon: "edit" };

/** Stands for a value a sentence of the catalog shows as code: the sentence is cut there and the value goes in between. */
const MARK = "\u0000";
function withCode(sentence: string, value: string): ReactNode {
  const [before, after] = sentence.split(MARK);
  return (
    <>
      {before}
      <code>{value}</code>
      {after ?? ""}
    </>
  );
}

/** What a stage entry's files do, in words, beside its state. */
function customizedHow(entry: Entry): string | null {
  if (entry.kind !== "stage") return null;
  const replaced = entry.replace?.state === "customized";
  const added = entry.append?.state === "customized";
  return replaced && added ? t("semins_detail_both") : replaced ? t("semins_detail_replace") : added ? t("semins_detail_append") : null;
}

interface EntryRowProps {
  method: MethodView | null;
  entry: Entry;
  open: boolean;
  onToggle: () => void;
  startMode?: InstructionMode;
  limitBytes: number;
  locked: boolean;
  drafts: Readonly<Record<string, Draft>>;
  onDraft: (key: string, draft: Draft | null) => void;
  onWritten: (answer: WriteAnswer) => void;
  onStale: () => void;
}

/** One part of the instructions: a line with its name and state that opens in place. */
function EntryRow({ method, entry, open, onToggle, startMode, limitBytes, locked, drafts, onDraft, onWritten, onStale }: EntryRowProps) {
  const id = useId();
  const head = useRef<HTMLButtonElement>(null);
  const title = entryTitle(method?.id ?? null, entry);
  const customized = entryCustomized(entry);
  const how = customizedHow(entry);
  const unsaved = entryParts(entry).some((p) => drafts[partKey(p)]?.dirty);
  const hint =
    entry.kind === "criteria" && method
      ? t("semins_entry_criteria_hint", { stages: method.criteriaStages.map((stage) => stageName(method.id, method.parts.find((p) => p.stage?.id === stage)?.stage ?? { id: stage, label: stage })).join(", ") })
      : entry.kind === "stage"
        ? null
        : t(`semins_entry_${entry.kind}_hint`);
  return (
    <li className="semins-entry" data-testid="semins-entry" data-part={(entry.replace ?? entry.append)?.part} data-open={open ? "true" : "false"} data-state={customized ? "customized" : "default"}>
      <button ref={head} type="button" className="semins-entry-head" aria-expanded={open} aria-controls={`${id}-panel`} onClick={onToggle}>
        <span className={`semins-chevron${open ? " open" : ""}`} aria-hidden="true">
          <Icon name="chevron" />
        </span>
        <span className="semins-entry-title">
          <strong>{title}</strong>
          {entry.stage ? <code>{entry.stage.id}</code> : null}
          {hint ? <span className="small muted">{hint}</span> : null}
        </span>
        <span className="row wrap semins-pills">
          {how ? <span className="small muted">{how}</span> : null}
          {entryProblems(entry).length > 0 ? <Pill tone="red">{t("semins_state_problem")}</Pill> : null}
          {unsaved ? <Pill tone="gold">{t("semins_state_unsaved")}</Pill> : null}
          <Pill {...(customized ? { tone: "green" as const } : {})}>
            <span data-testid="semins-entry-state">{t(customized ? "semins_state_customized" : "semins_state_default")}</span>
          </Pill>
        </span>
      </button>
      {open ? (
        <div id={`${id}-panel`} className="semins-entry-body" role="group" aria-label={title}>
          <EntryBody entry={entry} name={title} limitBytes={limitBytes} locked={locked} drafts={drafts} onDraft={onDraft} onWritten={onWritten} onStale={onStale} focusHead={() => head.current?.focus()} {...(startMode ? { startMode } : {})} />
        </div>
      ) : null}
    </li>
  );
}

/** The marks of a line of the methods list: a problem, something typed and not saved, a text of the project in use. */
function Marks({ problem, unsaved, customized }: { problem: boolean; unsaved: boolean; customized: boolean }) {
  return (
    <>
      {problem ? <Pill tone="red">{t("semins_state_problem")}</Pill> : null}
      {unsaved ? <Pill tone="gold">{t("semins_state_unsaved")}</Pill> : null}
      {customized ? <Pill tone="green">{t("semins_state_customized")}</Pill> : null}
    </>
  );
}

export default function SemanticInstructionsScreen() {
  const { info } = useShell();
  const governed = useGoverned("semins_governed");
  const list = useAsync(() => api<InstructionsList>("GET", "/api/semantic/instructions"), "semantic-instructions");
  // What the address asked to open, read once: the choices made on the screen afterwards are its own state.
  const [asked] = useState(() => {
    const query = currentQuery();
    return { method: query.get("method"), part: query.get("part") };
  });
  const [selected, setSelected] = useState<string | null>(null);
  // The open entry: undefined until the person opens or closes one (the screen then decides what starts open).
  const [opened, setOpened] = useState<string | null | undefined>(undefined);
  // What was typed and not saved, by part: kept while the screen is open, whatever is opened or closed meanwhile.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  const chosen = useRef(false);

  const onDraft = useCallback((key: string, draft: Draft | null) => {
    setDrafts((all) => {
      const next = { ...all };
      if (draft) next[key] = draft;
      else delete next[key];
      return next;
    });
  }, []);

  // A method chosen by the person: the reading goes on at its title (the list may be far above it on a narrow page).
  useEffect(() => {
    if (chosen.current) heading.current?.focus();
  }, [selected]);

  const policyMode = info?.policyMode === true;
  const header = (
    <PageHeader icon="edit" title={t("semins_title")} purpose={t("semins_lead")} actions={policyMode ? undefined : <IconButton icon="history" label={t("semins_to_history")} href="#/semantic" />}>
      <Updating active={list.reloading} />
    </PageHeader>
  );
  const data = list.data;
  if (!data) {
    return (
      <div className="stack">
        {header}
        {list.error ? <ErrorNotice error={list.error} onRetry={list.reload} /> : <Loading />}
      </div>
    );
  }

  const locked = governed.governed || !data.editable;
  const lockedReason = governed.reason ?? (data.locked ? t("semins_governed", { policy: data.locked.policy }) : null);
  const start = asked.method !== null && data.methods.some((m) => m.id === asked.method) ? asked.method : asked.part === data.global.part ? ALL_METHODS : (data.methods[0]?.id ?? ALL_METHODS);
  const selection = selected ?? start;
  const method = selection === ALL_METHODS ? null : (data.methods.find((m) => m.id === selection) ?? null);
  const entries = method ? entriesOf(method) : [globalEntry(data.global)];
  // The entry a link named opens at once; a lone entry (the text of every method) is open from the start.
  const linked = selected === null && asked.part !== null ? entryOfPart(entries, asked.part) : undefined;
  const openId = opened !== undefined ? opened : (linked?.id ?? (entries.length === 1 ? (entries[0] as Entry).id : null));
  const linkedMode: InstructionMode | undefined = asked.part?.startsWith("stage-append:") ? "append" : asked.part?.startsWith("stage:") ? "replace" : undefined;
  const name = method ? methodLabel(method.id) : t("semins_all_methods");
  // One sentence about the method, in the words the choice of methods uses (a method without one shows none).
  const summary = method ? tOr(`semcfg_method_${method.id}_hint`, "") : t("semins_all_methods_lead");
  const unsavedIn = (parts: PartSummary[]): boolean => parts.some((p) => drafts[partKey(p)]?.dirty);
  // Files of the method's folder that are no part of it (a name with a typo): they belong to the method, not to an entry.
  const stray = method ? data.problems.filter((p) => p.method === method.id && p.part === null) : [];

  const select = (id: string, open?: string) => {
    chosen.current = true;
    // The method already shown keeps what is open in it; the reading still goes to its title.
    if (id === selection) heading.current?.focus();
    setSelected(id);
    if (id !== selection || open !== undefined) setOpened(open);
  };

  /** Opens the part a problem belongs to, when it belongs to one. */
  const jump = (problem: ProblemView) => {
    const target = problem.method !== null && data.methods.some((m) => m.id === problem.method) ? problem.method : ALL_METHODS;
    const owner = data.methods.find((m) => m.id === target);
    const candidates = owner ? entriesOf(owner) : [globalEntry(data.global)];
    select(target, problem.part ? entryOfPart(candidates, problem.part)?.id : undefined);
  };
  const reachable = (problem: ProblemView): boolean => (problem.method !== null && data.methods.some((m) => m.id === problem.method)) || problem.part === data.global.part;

  return (
    <div className="stack">
      {header}
      <GovernedNotice reason={locked ? lockedReason : null} />
      {data.problems.length > 0 ? (
        <div className="notice error" role="alert" data-testid="semins-problems" data-count={data.problems.length}>
          <Icon name="alert" />
          <div className="grow stack tight">
            <strong>{t("semins_problems_title", { count: data.problems.length })}</strong>
            <p>{t("semins_problems_lead")}</p>
            <ul className="semins-problem-list">
              {data.problems.map((p) => (
                <li key={`${p.code}:${p.file}`} data-problem={p.code}>
                  {p.message}
                  {reachable(p) ? (
                    <>
                      {" "}
                      <button type="button" className="link-btn" onClick={() => jump(p)} aria-label={t("semins_problem_open_label", { name: p.method !== null ? methodLabel(p.method) : t("semins_all_methods") })}>
                        {t("semins_problem_open")}
                      </button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      <section className="card flat semins-about-card" aria-labelledby="semins-about" data-testid="semins-about">
        <h2 id="semins-about">{t("semins_about_title")}</h2>
        <dl className="kv semins-about">
          <dt>{t("semins_about_can")}</dt>
          <dd>{t("semins_about_can_text")}</dd>
          <dt>{t("semins_about_cannot")}</dt>
          <dd>{t("semins_about_cannot_text")}</dd>
          <dt>{t("semins_about_record")}</dt>
          <dd>{t("semins_about_record_text")}</dd>
          <dt>{t("semins_about_where")}</dt>
          <dd data-testid="semins-folder">{withCode(t(policyMode ? "semins_about_where_policy_text" : "semins_about_where_text", { folder: MARK }), `${data.folder}/`)}</dd>
        </dl>
      </section>

      {data.methods.length === 0 ? <p className="small muted">{t("semins_empty")}</p> : null}
      <div className="semins-layout" aria-busy={list.reloading || undefined}>
        <nav aria-label={t("semins_methods_label")}>
          <ul className="semins-methods" data-testid="semins-methods">
            {data.methods.map((m) => (
              <li key={m.id}>
                <button type="button" className="file-item" aria-current={selection === m.id ? "true" : undefined} data-method={m.id} onClick={() => select(m.id)}>
                  <span className="grow">{methodLabel(m.id)}</span>
                  <Marks problem={data.problems.some((p) => p.method === m.id)} unsaved={unsavedIn(m.parts)} customized={m.parts.some((p) => p.state === "customized")} />
                </button>
              </li>
            ))}
            <li className="semins-all">
              <button type="button" className="file-item" aria-current={selection === ALL_METHODS ? "true" : undefined} data-method={ALL_METHODS} onClick={() => select(ALL_METHODS)}>
                <span className="grow">{t("semins_all_methods")}</span>
                <Marks problem={data.global.problems.length > 0} unsaved={unsavedIn([data.global])} customized={data.global.state === "customized"} />
              </button>
            </li>
          </ul>
        </nav>

        <section className="semins-detail" aria-labelledby="semins-detail-title" data-testid="semins-detail" data-method={selection}>
          <div className="semins-detail-head">
            <h2 id="semins-detail-title" ref={heading} tabIndex={-1}>
              {name}
            </h2>
            {summary ? <p className="small muted">{summary}</p> : null}
            {method ? <p className="small muted">{withCode(t("semins_method_folder", { folder: MARK }), `${data.folder}/${method.id}/`)}</p> : null}
          </div>
          {method && !method.available ? (
            <div className="notice warn" role="status">
              <Icon name="alert" />
              <p>{t("semins_method_unavailable")}</p>
            </div>
          ) : null}
          {stray.length > 0 ? (
            <div className="notice error" role="alert" data-testid="semins-method-problems">
              <Icon name="alert" />
              <div className="grow stack tight">
                {stray.map((p) => (
                  <p key={`${p.code}:${p.file}`}>{p.message}</p>
                ))}
              </div>
            </div>
          ) : null}
          <ul className="semins-entries" aria-label={t("semins_parts_label", { method: name })}>
            {entries.map((entry) => (
              <EntryRow
                key={entry.id}
                method={method}
                entry={entry}
                open={openId === entry.id}
                onToggle={() => setOpened(openId === entry.id ? null : entry.id)}
                limitBytes={data.limitBytes}
                locked={locked}
                drafts={drafts}
                onDraft={onDraft}
                onWritten={(answer) => list.prime(answer.instructions)}
                onStale={list.reload}
                {...(linked?.id === entry.id && linkedMode ? { startMode: linkedMode } : {})}
              />
            ))}
          </ul>
          {method && data.global.state === "customized" ? (
            <p className="small muted" data-testid="semins-shared-note">
              {t("semins_shared_applies")}{" "}
              <button type="button" className="link-btn" onClick={() => select(ALL_METHODS)}>
                {t("semins_shared_open")}
              </button>
            </p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
