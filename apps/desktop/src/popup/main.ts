// The important-notice pop-up (src-tauri popup.rs). Plain TypeScript, like
// the capture box, to keep the webview small; it exists only while a notice
// waits for an answer. Buttons go back to Rust, which runs the same handler
// as the toast's and then shows the next notice or closes this window.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import "@fontsource-variable/bricolage-grotesque";
import "../theme/tokens.css";
import "./popup.css";
import { applyTheme, cachedTheme } from "../theme/theme";
import { type PopupNotice, popupView } from "./view";

applyTheme(cachedTheme());

const title = document.getElementById("popup-title");
const body = document.getElementById("popup-body");
const buttons = document.getElementById("popup-buttons");

const answer = (action: string | null) =>
  void invoke("popup_act", { action }).catch(() => undefined);

async function load(): Promise<void> {
  const view = popupView(await invoke<PopupNotice | null>("popup_get"));
  if (!view) return;
  if (title) title.textContent = view.title;
  if (body) body.textContent = view.body;
  buttons?.replaceChildren(
    ...view.buttons.map((button, index) => {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = button.label;
      if (index === 0) element.className = "primary";
      element.addEventListener("click", () => answer(button.action));
      return element;
    }),
  );
}

const quietly = () => void load().catch(() => undefined);

document.getElementById("popup-close")?.addEventListener("click", () => answer(null));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") answer(null);
});
void listen("popup-changed", quietly);
quietly();
