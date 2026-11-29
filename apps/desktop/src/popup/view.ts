/**
 * The important-notice pop-up (plan "Sirna's notifications during Do not
 * disturb"): what Rust sends (popup.rs `View`) and what the page draws. Pure:
 * main.ts fetches the notice and draws what this returns.
 */

export interface PopupNotice {
  title: string;
  body: string;
  buttons: { label: string; action: string }[];
}

export interface PopupButton {
  label: string;
  /** Sent back to Rust; null closes the pop-up and runs nothing. */
  action: string | null;
}

export interface PopupView {
  title: string;
  body: string;
  buttons: PopupButton[];
}

/** A toast shows at most five buttons; so does the pop-up. */
export const MAX_BUTTONS = 5;

export function popupView(notice: PopupNotice | null): PopupView | null {
  if (!notice) return null;
  const buttons: PopupButton[] = notice.buttons
    .filter((button) => button.label.trim() && button.action)
    .slice(0, MAX_BUTTONS)
    .map(({ label, action }) => ({ label, action }));
  return {
    title: notice.title.trim() || "Sirna",
    body: notice.body,
    // A notice without buttons (a prayer time) still needs a way to answer it.
    buttons: buttons.length ? buttons : [{ label: "OK", action: null }],
  };
}
