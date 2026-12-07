/**
 * Every task's focused time (#250), read once for the whole window and again
 * when data or a run changes, however many rows show it.
 */
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

import { query } from "../kernel/db";
import { readTaskTimes, TASK_TIMES_SQL, type TaskTime } from "../features/focus/taskTime";

let times: Map<string, TaskTime> = new Map();
const listeners = new Set<() => void>();
let stops: Promise<() => void>[] = [];

function load() {
  query<{ task_id: string; minutes: number; runs: number }>(TASK_TIMES_SQL)
    .then((rows) => {
      times = readTaskTimes(rows);
      for (const listener of listeners) listener();
    })
    .catch(() => undefined);
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  if (listeners.size === 1) {
    load();
    stops = [listen("data-changed", load), listen("focus-changed", load)];
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      for (const stop of stops) void stop.then((unlisten) => unlisten());
      stops = [];
    }
  };
}

const read = () => times;

/** Focused time by task id; empty until the first read lands. */
export function useTaskTimes(): Map<string, TaskTime> {
  return useSyncExternalStore(subscribe, read, read);
}
