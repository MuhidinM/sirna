/**
 * Which ledger entries are real money in or out (R-MON-01). Moves between
 * your own accounts (transfers, loans) are not, and neither is a balance
 * adjustment: setting an account's balance books the gap as "Unrecorded
 * spending" or "Unrecorded income" (origin `reconcile`, reconcileOps) so the
 * balance is right, but nobody spent or earned it on that day. Every sum of
 * spending or income uses this; balances count every entry.
 *
 * An adjustment stays one only while it has no category: once you edit it in
 * the Ledger to a category ("that was groceries"), it is real spending again.
 * `origin` is kept on edit because undo_blocked.sql reads it.
 */
export const ADJUSTMENT = "reconcile";

/** SQL: the entry (alias `m`, or none) is real spending or income. */
export const realFlowSql = (alias = "") => {
  const col = alias ? `${alias}.` : "";
  return `${col}transfer_id IS NULL AND NOT (${col}origin IS '${ADJUSTMENT}' AND ${col}category_id IS NULL)`;
};

/** The same rule over a row already read. */
export const isRealFlow = (row: {
  transfer_id?: string | null;
  origin?: string | null;
  category_id?: string | null;
}) => !row.transfer_id && !(row.origin === ADJUSTMENT && !row.category_id);
