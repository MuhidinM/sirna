/**
 * Hide money (#238): one switch on the rail masks every amount in the main
 * window. Saved as `ui.hide_money`, cached for the first paint like the
 * theme, so numbers never flash before the setting is read.
 */
import { useSyncExternalStore } from "react";

import { transact } from "../kernel/db";
import { MONEY_EVENT, moneyHidden, setMoneyHidden } from "../kernel/money";

const CACHE_KEY = "sirna.hideMoney";
export const HIDE_MONEY_KEY = "ui.hide_money";
export const HIDE_MONEY_SQL = "SELECT value_json FROM core_settings WHERE key = 'ui.hide_money'";

/** Reads the cached choice into the formatter (before the first render). */
export function applyCachedMoneyHidden(): void {
  try {
    setMoneyHidden(localStorage.getItem(CACHE_KEY) === "true");
  } catch {
    // No storage: the setting confirms it once read.
  }
}

/** Shows the choice at once and caches it. */
export function applyMoneyHidden(on: boolean): void {
  setMoneyHidden(on);
  try {
    localStorage.setItem(CACHE_KEY, String(on));
  } catch {
    // The setting in SQLite is the source of truth.
  }
}

/** The setting's value (a JSON boolean) as on/off. */
export function hiddenFromSetting(valueJson: string | undefined | null): boolean {
  try {
    return valueJson ? JSON.parse(valueJson) === true : false;
  } catch {
    return false;
  }
}

/** Hides or shows money at once and saves it. */
export function transactMoneyHidden(on: boolean): Promise<unknown> {
  applyMoneyHidden(on);
  return transact(
    "user",
    [
      {
        op: "upsert",
        table: "core_settings",
        id: HIDE_MONEY_KEY,
        values: { value_json: JSON.stringify(on) },
      },
    ],
    "settings",
  );
}

function subscribe(onChange: () => void) {
  window.addEventListener(MONEY_EVENT, onChange);
  return () => window.removeEventListener(MONEY_EVENT, onChange);
}

/** Whether money is hidden now. */
export function useMoneyHidden(): boolean {
  return useSyncExternalStore(subscribe, moneyHidden, moneyHidden);
}
