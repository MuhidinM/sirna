/**
 * What Sirna learned about your guesses (plan_calib, T-103), read once for
 * the page: every task row's "~40 min" uses it without a query of its own.
 */
import { createContext, type ReactNode, useContext, useMemo } from "react";

import { CALIB_SQL, type CalibMap, readCalib } from "../features/plan/calib";
import { useLiveQuery } from "./useLiveQuery";

const CalibContext = createContext<CalibMap | undefined>(undefined);

export function CalibProvider({ children }: { children: ReactNode }) {
  const rows = useLiveQuery<{
    area_id: string;
    source: string;
    multiplier: number;
    area_name: string | null;
  }>(CALIB_SQL).rows;
  const calib = useMemo(() => readCalib(rows), [rows]);
  return <CalibContext.Provider value={calib}>{children}</CalibContext.Provider>;
}

/** The area × source multipliers; undefined outside the app's pages. */
export function useCalib(): CalibMap | undefined {
  return useContext(CalibContext);
}
