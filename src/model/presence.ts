/**
 * Awareness state shared by the server and the web app (spec §5, plan-m2 "Shared contract").
 * Every browser tab sets a `HumanAwareness`; the server sets one `LlmAwareness` per hosted doc.
 * `selection` and `dragging` hold plain element ids (not exposed `<screen>/<variant>/<id>` ids).
 */

export interface HumanUser {
  id: string;
  name: string;
  color: string;
  kind: "human";
}

export interface LlmUser {
  id: "llm";
  name: "Claude";
  color: string;
  kind: "llm";
}

export interface HumanAwareness {
  user: HumanUser;
  /** screen id shown */
  screen: string;
  /** variant id shown */
  variant: string;
  selection: string[];
  /** canvas px; null when the pointer is off the canvas */
  cursor: { x: number; y: number } | null;
  /** element id being moved or resized right now */
  dragging: string | null;
}

export interface LlmAwareness {
  user: LlmUser;
  /** of its last edit or read */
  screen: string;
  variant: string;
  /** ids added or updated by its last edit */
  selection: string[];
  cursor: null;
  dragging: null;
  /** ms epoch of its last tool call */
  activeAt: number;
  /** set by the `set_status` tool (D72): true while the LLM works on a task */
  working: boolean;
  /** short remark of `set_status({working: true, note})`; shown as the Claude chip's tooltip, absent when idle */
  note?: string;
  /** D18: true while a `wait_for_comments` call is pending (and 10 s after the last one ended) */
  listening: boolean;
}

export type AwarenessState = HumanAwareness | LlmAwareness;

export const LLM_COLOR = "#c2410c";

export const LLM_USER: LlmUser = { id: "llm", name: "Claude", color: LLM_COLOR, kind: "llm" };
