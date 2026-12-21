import {
  pinNumbers,
  isOrphaned,
  readComments,
  readSuggestions,
  type AuthorRef,
  type CommentPlain,
  type SuggestionPlain,
  type SuggestionStatus,
} from "../model/comments.js";
import { getVariant, getVariantElements } from "../model/doc.js";
import type { HostedDoc } from "../server/host.js";
import { exposeId } from "./context.js";

/** D29: who the LLM is in comments, replies and suggestions. */
export const LLM_AUTHOR: AuthorRef = { id: "llm", name: "Claude", kind: "llm" };

/** A comment as the LLM sees it: element ids exposed, pin number, orphan flag and its suggestions. */
export interface ThreadOut extends Omit<CommentPlain, "elementIds"> {
  /** exposed ids `<screen>/<variant>/<id>` */
  elementIds: string[];
  /** pin number on its screen/variant */
  n: number;
  orphaned: boolean;
  /** its screen or part was deleted (the thread is resolved and read-only history) */
  containerGone: boolean;
  suggestions: Array<{ id: string; status: SuggestionStatus; summary: string }>;
}

export interface SuggestionOut {
  id: string;
  status: SuggestionStatus;
  summary: string;
  screen: string;
  variant: string;
  comment_id: string | null;
  ops_count: number;
  author: string;
  decided_by: string | null;
}

export function suggestionOut(s: SuggestionPlain): SuggestionOut {
  return {
    id: s.id,
    status: s.status,
    summary: s.summary,
    screen: s.screen,
    variant: s.variant,
    comment_id: s.commentId,
    ops_count: s.ops.length,
    author: s.author.name,
    decided_by: s.decidedBy?.name ?? null,
  };
}

/** All threads of the doc, oldest first. */
export function readThreads(doc: HostedDoc): ThreadOut[] {
  const comments = readComments(doc.ydoc);
  const pins = pinNumbers(comments);
  const suggestions = readSuggestions(doc.ydoc);
  const existing = new Map<string, Set<string>>();
  const idsOf = (screen: string, variant: string): Set<string> => {
    const key = `${screen}/${variant}`;
    let ids = existing.get(key);
    if (!ids) {
      const v = getVariant(doc.ydoc, screen, variant);
      ids = new Set(v ? getVariantElements(v).keys() : []);
      existing.set(key, ids);
    }
    return ids;
  };
  // D87: comments of a deleted screen/part are resolved by the delete and stay readable (`containerGone`)
  return comments.map((c) => {
    const t = { screenId: c.screen, variantId: c.variant };
    const containerGone = getVariant(doc.ydoc, c.screen, c.variant) === undefined;
    return {
      ...c,
      elementIds: c.elementIds.map((id) => exposeId(t, id)),
      n: pins.get(c.id) ?? 0,
      orphaned: !containerGone && isOrphaned(c, idsOf(c.screen, c.variant)),
      containerGone,
      suggestions: suggestions.filter((s) => s.commentId === c.id).map((s) => ({ id: s.id, status: s.status, summary: s.summary })),
    };
  });
}

/** One thread by comment id; throws an Error for the LLM when it does not exist. */
export function threadById(doc: HostedDoc, id: string): ThreadOut {
  const t = readThreads(doc).find((x) => x.id === id);
  if (!t) throw new Error(`unknown comment "${id}"; list_comments shows the ids`);
  return t;
}
