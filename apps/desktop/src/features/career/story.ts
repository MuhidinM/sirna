/**
 * The story bank (T-104, R-FWD-02): stories for behavioural questions, each a
 * note_items row of kind 'story' (title its name, body your rough words) with
 * Situation, Task, Action and Result as JSON in `star_json`. The AI can draft
 * the four fields from the rough words (touchpoints.ts STAR); the draft only
 * fills the form, can be undone, and nothing is saved until you press Save.
 * Pure helpers; the screen is shell/Career.tsx.
 */
import { type Op } from "../../kernel/db";
import { type StarFacts, type StarReply, STAR_PARTS } from "../ai/touchpoints";

export type Star = StarReply;
export const EMPTY_STAR: Star = { s: "", t: "", a: "", r: "" };
export const STAR_LABELS: Record<keyof Star, string> = {
  s: "Situation",
  t: "Task",
  a: "Action",
  r: "Result",
};

export interface StoryRow {
  id: string;
  title: string | null;
  body: string;
  star_json: string | null;
}

export const STORIES_SQL = `
  SELECT id, title, body, star_json FROM note_items
  WHERE kind = 'story' AND status = 'kept' AND deleted_at IS NULL
  ORDER BY updated_at DESC, id DESC`;

/** The STAR fields stored on a story; empty ones for none or bad JSON. */
export function readStar(json: string | null): Star {
  if (!json) return { ...EMPTY_STAR };
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object") return { ...EMPTY_STAR };
    const record = value as Record<string, unknown>;
    const star = { ...EMPTY_STAR };
    for (const part of STAR_PARTS)
      if (typeof record[part] === "string") star[part] = record[part] as string;
    return star;
  } catch {
    return { ...EMPTY_STAR };
  }
}

/** A story being edited: the fields, and what they were before an AI draft (for Undo). */
export interface StoryForm {
  title: string;
  body: string;
  star: Star;
  /** The fields before the last draft filled them; undefined when there is nothing to undo. */
  beforeDraft?: Star;
}

export function formOf(row: StoryRow | undefined): StoryForm {
  return row
    ? { title: row.title ?? "", body: row.body, star: readStar(row.star_json) }
    : { title: "", body: "", star: { ...EMPTY_STAR } };
}

/** The draft fills the four fields; the old ones are kept so Undo can put them back. */
export function applyDraft(form: StoryForm, draft: StarReply): StoryForm {
  const star = { ...EMPTY_STAR };
  for (const part of STAR_PARTS) star[part] = draft[part].trim();
  return { ...form, star, beforeDraft: form.star };
}

export function undoDraft(form: StoryForm): StoryForm {
  if (!form.beforeDraft) return form;
  return { title: form.title, body: form.body, star: form.beforeDraft };
}

/** What the STAR draft is sent: your rough words only. Null when there are none. */
export function starFacts(form: StoryForm): StarFacts | null {
  const story = form.body.trim();
  return story ? { story } : null;
}

/** The name a story without one gets: its first words. */
export function storyTitle(form: Pick<StoryForm, "title" | "body">): string {
  const title = form.title.trim();
  if (title) return title;
  const words = form.body.trim().split(/\s+/).slice(0, 6).join(" ");
  return words || "Untitled story";
}

/** Save: a new story, or the changes to one. Null when nothing was typed. */
export function saveOps(form: StoryForm, id: string | null, newId: () => string): Op[] | null {
  const empty = STAR_PARTS.every((part) => !form.star[part].trim());
  if (!form.body.trim() && !form.title.trim() && empty) return null;
  const values = {
    title: storyTitle(form),
    body: form.body.trim(),
    star_json: JSON.stringify(
      Object.fromEntries(STAR_PARTS.map((part) => [part, form.star[part].trim()])),
    ),
  };
  if (id) return [{ op: "update", table: "note_items", id, values }];
  return [
    {
      op: "insert",
      table: "note_items",
      id: newId(),
      values: { kind: "story", status: "kept", origin: "notes", ...values },
    },
  ];
}
