import { useState, type FormEvent } from "react";
import { api } from "../../api";
import { Dialog, ErrorNotice, Loading, Spinner, useAsync } from "../../components/common";
import { GovernedNotice } from "../../components/GovernedNotice";
import { Icon } from "../../components/icons";
import { ValuePicker } from "../../components/pickers";
import { useToast } from "../../components/Toast";
import { useGoverned } from "../../components/useGoverned";
import { t } from "../../i18n";
import type { Declared } from "./components-tab";
import { WS_LOCK_REASON } from "./lock";

interface VocabularyFramework {
  id: string;
  label: string;
}
interface VocabularyLanguage {
  id: string;
  label: string;
  supported: boolean;
  /** A language without a stack for which the bundled JGates Semgrep pack has rules. */
  packRules?: boolean;
  frameworks: VocabularyFramework[];
}
export interface Vocabulary {
  languages: VocabularyLanguage[];
  folders: Array<{ path: string; detected: boolean }>;
}

/** The id of the governed notice inside the dialog: the save button it locks is described by it. */
const DIALOG_LOCK_NOTE = "ws-decl-governed-note";

/** Select value of the "Outro…" option (never a canonical id: ids have no underscore at the start). */
const OTHER = "__other__";

/**
 * The stored value of an explicit "no framework" (NO_FRAMEWORK of core/discovery, also what the guided setup saves):
 * discovery leaves such a component without a framework even when it detects one. An omitted key lets discovery decide.
 */
const NO_FRAMEWORK = "none";

/** The id discovery would give a folder (same rule as the core's makeId), unique among the declared ones. */
export function suggestId(folder: string, taken: string[]): string {
  const clean = folder.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  const base = clean === "" || clean === "." ? "root" : clean.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "");
  const stem = base === "" ? "component" : base;
  let id = stem;
  for (let n = 2; taken.includes(id); n += 1) id = `${stem}-${n}`;
  return id;
}

/** A free value turned into the canonical id when it names a known entry ("C++" -> cpp), else lowercased. */
function canonical(value: string, known: Array<{ id: string; label: string }>): string {
  const v = value.trim().toLowerCase();
  return known.find((k) => k.id === v || k.label.toLowerCase() === v)?.id ?? v;
}

/** Splits a saved value into the select choice and the free text behind "Outro…". */
function choiceOf(value: string | undefined, known: Array<{ id: string }>): { choice: string; other: string } {
  if (!value) return { choice: "", other: "" };
  return known.some((k) => k.id === value) ? { choice: value, other: "" } : { choice: OTHER, other: value };
}

function uniqueFrameworks(languages: VocabularyLanguage[]): VocabularyFramework[] {
  const seen = new Map<string, VocabularyFramework>();
  for (const l of languages) for (const f of l.frameworks) if (!seen.has(f.id)) seen.set(f.id, f);
  return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label, "en"));
}

function Help({ id, children }: { id: string; children: string }) {
  return (
    <p id={id} className="ws-help">
      {children}
    </p>
  );
}

/** Declares a component or corrects a declared one; the file is changed by patch and its comments stay. */
export function DeclareDialog(props: { title: string; initial: Declared; declared: Declared[]; revision: string | null; onClose: () => void; onSaved: () => void }) {
  const vocabulary = useAsync(() => api("GET", "/api/workspace/vocabulary") as Promise<Vocabulary>, "ws-vocabulary");
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      {vocabulary.error ? (
        <ErrorNotice error={vocabulary.error} onRetry={vocabulary.reload} />
      ) : !vocabulary.data ? (
        <Loading />
      ) : (
        <DeclareForm {...props} vocabulary={vocabulary.data} />
      )}
    </Dialog>
  );
}

function DeclareForm({
  initial,
  declared,
  revision,
  onClose,
  onSaved,
  vocabulary,
}: {
  initial: Declared;
  declared: Declared[];
  revision: string | null;
  onClose: () => void;
  onSaved: () => void;
  vocabulary: Vocabulary;
}) {
  const toast = useToast();
  // Saving writes .jgates/workspace.yml, which the server refuses in governed mode. The buttons that open this dialog
  // (the Workspace cards, the wizard's project step) are disabled there; this is the dialog's own guard, with the
  // reason shown next to the save button, because the notice of the screen behind a modal dialog cannot be read.
  const governed = useGoverned(WS_LOCK_REASON);
  const languages = vocabulary.languages;
  const taken = declared.filter((d) => d.id !== initial.id).map((d) => d.id);
  const lang0 = choiceOf(initial.language, languages);
  const allFrameworks = uniqueFrameworks(languages);
  // The stored sentinel is the None choice, never a typed framework called "none".
  const fw0 = initial.framework === NO_FRAMEWORK ? { choice: NO_FRAMEWORK, other: "" } : choiceOf(initial.framework, initial.language ? (languages.find((l) => l.id === initial.language)?.frameworks ?? []) : allFrameworks);

  const [path, setPath] = useState(initial.path);
  const [id, setId] = useState(initial.id);
  // A new declaration follows the path until the user edits the identifier.
  const [idTouched, setIdTouched] = useState(initial.id !== "");
  const [language, setLanguage] = useState(lang0.choice);
  const [languageOther, setLanguageOther] = useState(lang0.other);
  const [framework, setFramework] = useState(fw0.choice);
  const [frameworkOther, setFrameworkOther] = useState(fw0.other);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  // After saving a component of a language JGates has no checks for: the offer to add an own tool for it.
  const [offer, setOffer] = useState<{ language: string; component: string } | null>(null);

  const selected = languages.find((l) => l.id === language);
  // With the language left to detection every known framework is offered; otherwise only the language's own.
  const frameworks = language === "" ? allFrameworks : (selected?.frameworks ?? []);
  const supported = languages.filter((l) => l.supported);
  const unsupported = languages.filter((l) => !l.supported);
  const typedLanguage = language === OTHER && languageOther.trim() ? languages.find((l) => l.id === canonical(languageOther, languages)) : undefined;
  const unsupportedNotice = (l: VocabularyLanguage): string => t(l.packRules ? "ws_language_unsupported_notice_pack" : "ws_language_unsupported_notice", { name: l.label });
  const notice: string | null =
    selected && !selected.supported
      ? unsupportedNotice(selected)
      : language === OTHER && languageOther.trim()
        ? typedLanguage
          ? typedLanguage.supported
            ? null
            : unsupportedNotice(typedLanguage)
          : t("ws_language_unknown_notice")
        : null;
  const frameworkHelp =
    language === ""
      ? t("ws_help_framework_all")
      : selected && frameworks.length === 0
        ? t("ws_help_framework_none_known", { name: selected.label })
        : t("ws_help_framework");

  const changePath = (value: string) => {
    setPath(value);
    if (!idTouched) setId(value.trim() ? suggestId(value, taken) : "");
  };
  const changeLanguage = (value: string) => {
    setLanguage(value);
    // A framework of another language would be a wrong pair: back to detection (a typed one and None stay).
    const next = value === "" ? allFrameworks : (languages.find((l) => l.id === value)?.frameworks ?? []);
    if (framework !== OTHER && framework !== NO_FRAMEWORK && !next.some((f) => f.id === framework)) setFramework("");
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (governed.governed) return;
    setSaving(true);
    setError(null);
    const lang = language === OTHER ? canonical(languageOther, languages) : language;
    const fw = framework === OTHER ? canonical(frameworkOther, allFrameworks) : framework;
    // Fields the dialog does not edit (kind, include, exclude, enabled) are kept as they are in the file.
    const entry: Declared = { ...initial, id: id.trim(), path: path.trim() };
    delete entry.language;
    delete entry.framework;
    if (lang) entry.language = lang;
    // Detection ("") leaves the key out; None is saved as the sentinel, so a detected framework does not come back.
    if (fw) entry.framework = fw;
    const next = declared.some((d) => d.id === initial.id) ? declared.map((d) => (d.id === initial.id ? entry : d)) : [...declared, entry];
    try {
      await api("PUT", "/api/workspace/settings", { expectedRevision: revision, components: next });
      toast(t("ws_saved_toast"), "ok");
      onSaved();
      const known = languages.find((l) => l.id === lang);
      if (known && !known.supported) setOffer({ language: known.label, component: entry.id });
      else if (lang && !known) setOffer({ language: lang, component: entry.id });
      else onClose();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  if (offer) {
    return (
      <div className="stack" data-testid="own-tool-offer">
        <div className="notice info" role="status">
          <Icon name="info" />
          <p>{t("ctl_unsupported_offer", { language: offer.language })}</p>
        </div>
        <div className="row">
          <a className="btn primary" href={`#/tools?custom=1&component=${encodeURIComponent(offer.component)}`} onClick={onClose}>
            <Icon name="plus" />
            {t("ctl_unsupported_action")}
          </a>
          <button type="button" className="btn" onClick={onClose}>
            <Icon name="clock" />
            {t("ws_offer_later")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="stack" onSubmit={submit} data-testid="declare-form">
      <div className="ws-form-grid">
        <div className="ws-field">
          <label htmlFor="ws-decl-path">{t("ws_field_path")}</label>
          <ValuePicker id="ws-decl-path" source={{ name: "project-folder" }} value={path} fieldLabel={t("ws_field_path")} describedBy="ws-decl-path-help" autoFocus onChange={changePath} />
          <Help id="ws-decl-path-help">{t("ws_help_path")}</Help>
        </div>

        <div className="ws-field">
          <label htmlFor="ws-decl-id">{t("ws_field_id")}</label>
          <input
            id="ws-decl-id"
            data-free-text="identifier"
            type="text"
            required
            autoComplete="off"
            spellCheck={false}
            value={id}
            pattern="[a-z0-9][a-z0-9._\-]*"
            title={t("ws_help_id")}
            onChange={(e) => {
              setId(e.target.value);
              setIdTouched(true);
            }}
            aria-describedby="ws-decl-id-help"
          />
          <Help id="ws-decl-id-help">{t("ws_help_id")}</Help>
        </div>

        <div className="ws-field">
          <label htmlFor="ws-decl-language">{t("ws_field_language")}</label>
          <select id="ws-decl-language" value={language} onChange={(e) => changeLanguage(e.target.value)} aria-describedby="ws-decl-language-help">
            <option value="">{t("ws_language_detect")}</option>
            <optgroup label={t("ws_language_group_supported")}>
              {supported.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </optgroup>
            <optgroup label={t("ws_language_group_unsupported")}>
              {unsupported.map((l) => (
                <option key={l.id} value={l.id}>
                  {t("ws_language_unsupported_option", { name: l.label })}
                </option>
              ))}
            </optgroup>
            <option value={OTHER}>{t("ws_option_other")}</option>
          </select>
          <Help id="ws-decl-language-help">{t("ws_help_language")}</Help>
          {language === OTHER ? (
            <>
              <label htmlFor="ws-decl-language-other">{t("ws_field_language_other")}</label>
              <input
                id="ws-decl-language-other"
                data-free-text="other-language"
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                maxLength={60}
                value={languageOther}
                onChange={(e) => setLanguageOther(e.target.value)}
                aria-describedby="ws-decl-language-other-help"
              />
              <Help id="ws-decl-language-other-help">{t("ws_help_language_other")}</Help>
            </>
          ) : null}
          {notice ? (
            <div className="notice info" role="status" data-testid="language-notice">
              <Icon name="info" />
              <span>{notice}</span>
            </div>
          ) : null}
        </div>

        <div className="ws-field">
          <label htmlFor="ws-decl-framework">{t("ws_field_framework")}</label>
          <select id="ws-decl-framework" value={framework} onChange={(e) => setFramework(e.target.value)} aria-describedby="ws-decl-framework-help">
            <option value="">{t("ws_framework_detect")}</option>
            <option value={NO_FRAMEWORK}>{t("ws_framework_none")}</option>
            {frameworks.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
            <option value={OTHER}>{t("ws_option_other")}</option>
          </select>
          <Help id="ws-decl-framework-help">{frameworkHelp}</Help>
          {framework === OTHER ? (
            <>
              <label htmlFor="ws-decl-framework-other">{t("ws_field_framework_other")}</label>
              <input
                id="ws-decl-framework-other"
                data-free-text="other-framework"
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                maxLength={60}
                value={frameworkOther}
                onChange={(e) => setFrameworkOther(e.target.value)}
                aria-describedby="ws-decl-framework-other-help"
              />
              <Help id="ws-decl-framework-other-help">{t("ws_help_framework_other")}</Help>
            </>
          ) : null}
        </div>
      </div>
      <p className="small">{t("ws_declare_hint")}</p>
      {error ? <ErrorNotice error={error} /> : null}
      {governed.governed ? (
        <div id={DIALOG_LOCK_NOTE}>
          <GovernedNotice reason={governed.reason} testId="declare-governed" />
        </div>
      ) : null}
      <div className="row">
        <button type="submit" className="btn primary" disabled={saving || path.trim() === "" || governed.governed} {...(governed.governed ? { "aria-describedby": DIALOG_LOCK_NOTE } : {})}>
          {saving ? <Spinner /> : <Icon name="check" />}
          {saving ? t("ws_saving") : t("ws_declare_save")}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          <Icon name="x" />
          {t("cancel")}
        </button>
      </div>
    </form>
  );
}
