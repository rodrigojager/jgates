import { Icon } from "./icons";

/**
 * The notice of a screen the governed mode locks: the padlock and the screen's reason (from useGoverned), at the top of
 * the screen, so the person reads why the controls are disabled before trying one. Renders nothing without a reason.
 */
export function GovernedNotice({ reason, testId = "governed-note" }: { reason: string | null; testId?: string }) {
  if (!reason) return null;
  return (
    <div className="notice warn" role="status" data-testid={testId}>
      <Icon name="lock" />
      <p className="small">{reason}</p>
    </div>
  );
}
