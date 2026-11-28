// The governed mode on the Workspace screen. A project governed by a CI policy has its configuration locked: the server
// refuses PUT /api/workspace/settings (declaring, correcting or removing a component, the detection mode, the scope) with
// GOVERNED_LOCKED. The screen says so once, at its top, and disables each of those controls before the click. What only
// reads stays open: "Detectar novamente", the scope preview, "Por que foi detectado?", "Ver YAML".

/** The catalog key of the Workspace's governed sentence (it receives `{policy}`); pass it to useGoverned. */
export const WS_LOCK_REASON = "ws_governed";

/** The id of the governed notice at the top of the Workspace: every control it locks is described by it. */
export const WS_LOCK_NOTE = "ws-governed-note";

/** What a control the governed mode locks passes on: disabled, and described by the notice at the top of the screen. */
export function lockedControl(locked: boolean): { disabled?: true; "aria-describedby"?: string } {
  return locked ? { disabled: true, "aria-describedby": WS_LOCK_NOTE } : {};
}
