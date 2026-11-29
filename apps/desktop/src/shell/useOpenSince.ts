import { OPEN_SINCE_SQL, readOpenSince } from "../features/plan/open";
import { useLiveQuery } from "./useLiveQuery";

/**
 * The day open days started (`plan.open_since`, ADR 0013): null before the
 * switch, undefined while it loads.
 */
export function useOpenSince(): string | null | undefined {
  const rows = useLiveQuery<{ value_json: string }>(OPEN_SINCE_SQL);
  return rows.loading ? undefined : readOpenSince(rows.rows[0]?.value_json);
}
