/**
 * Capture learns your words (plan v3 "Smart capture", T-091). When you Tab a
 * row's area away from the AI's pick, the words that named it ("the client")
 * are remembered for the area you chose; next time the rules read them with
 * no AI call. A high-confidence AI pick you accept counts a hit, and is
 * trusted after 2. The writes go in the capture's own transaction, so Ctrl+Z
 * undoes them with it.
 */
import { type Op } from "../kernel/db";
import { type CommandItem } from "../features/ai/touchpoints";

export interface Alias {
  phrase: string;
  kind: "area" | "task" | "project" | "place";
  target_id: string;
  hits: number;
  origin: "user" | "ai";
}

/** Most used first. */
export const ALIASES_SQL = `SELECT phrase, kind, target_id, hits, origin FROM capture_aliases
  WHERE deleted_at IS NULL ORDER BY hits DESC, updated_at DESC`;

/** An AI-learned phrase is used once it has been accepted this many times. */
export const TRUST_HITS = 2;
/** How many phrases the COMMAND fact sheet carries. */
export const KNOWN_PHRASES = 40;
/** Longer than this is a sentence, not a name for an area. */
const MAX_PHRASE = 40;

/** The stored form of a phrase: lowercase, single spaces. */
export function phraseKey(text: string): string {
  return text.toLowerCase().trim().replace(/\s+/g, " ");
}

export const trusted = (alias: Alias): boolean =>
  alias.origin === "user" || alias.hits >= TRUST_HITS;

/** Trusted area phrases as extra areas for the rules (ParseOptions.areas). */
export function aliasAreas(
  aliases: readonly Alias[],
  areas: readonly { id: string }[],
): { id: string; name: string; alias: true }[] {
  const ids = new Set(areas.map((area) => area.id));
  return aliases
    .filter((alias) => alias.kind === "area" && trusted(alias) && ids.has(alias.target_id))
    .map((alias) => ({ id: alias.target_id, name: alias.phrase, alias: true as const }));
}

/** The top trusted phrases for the AI's fact sheet: `"the client" → jobb`. */
export function knownPhrases(
  aliases: readonly Alias[],
  areas: readonly { id: string }[],
  limit = KNOWN_PHRASES,
): { phrase: string; area: string }[] {
  return aliasAreas(aliases, areas)
    .slice(0, limit)
    .map((alias) => ({ phrase: alias.name, area: alias.id }));
}

/** A row as accepted: its item now, and the area the AI first gave it. */
export interface LearnRow {
  item: CommandItem;
  on: boolean;
  aiArea?: string | undefined;
}

/**
 * What accepting these rows teaches. For a row that is on and has the AI's
 * area words:
 * - you Tabbed to another area: the words mean that area (origin user);
 * - you Tabbed to no area: a phrase pointing at the AI's area is forgotten;
 * - you kept a high-confidence pick: one more hit (origin ai, kept as user
 *   if you taught it), but never over a phrase you taught for another area.
 */
export function learnOps(rows: readonly LearnRow[], aliases: readonly Alias[]): Op[] {
  const known = new Map(aliases.map((alias) => [alias.phrase, alias]));
  const ops = new Map<string, Op>();
  const put = (alias: Alias) => {
    known.set(alias.phrase, alias);
    ops.set(alias.phrase, {
      op: "upsert",
      table: "capture_aliases",
      id: alias.phrase,
      values: {
        kind: alias.kind,
        target_id: alias.target_id,
        hits: alias.hits,
        origin: alias.origin,
      },
    });
  };
  for (const { item, on, aiArea } of rows) {
    if (!on || !item.area_phrase) continue;
    const phrase = phraseKey(item.area_phrase);
    if (!phrase || phrase.length > MAX_PHRASE) continue;
    const chosen = item.area;
    const existing = known.get(phrase);
    const same = existing?.kind === "area" && existing.target_id === chosen;
    if (chosen && chosen !== aiArea) {
      put({
        phrase,
        kind: "area",
        target_id: chosen,
        hits: same && existing ? existing.hits + 1 : 1,
        origin: "user",
      });
    } else if (!chosen && aiArea) {
      if (existing?.kind === "area" && existing.target_id === aiArea) {
        known.delete(phrase);
        ops.set(phrase, { op: "delete", table: "capture_aliases", id: phrase });
      }
    } else if (chosen && item.confidence === "high") {
      if (same && existing) put({ ...existing, hits: existing.hits + 1 });
      else if (!existing || existing.origin === "ai")
        put({ phrase, kind: "area", target_id: chosen, hits: 1, origin: "ai" });
    }
  }
  return [...ops.values()];
}
