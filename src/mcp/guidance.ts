/** D18, D69, D28: how the LLM works on canvas comments. Used by the server instructions, the tool description and the `listen` prompt. */
export const LISTEN_LOOP =
  "After open_canvas, keep a loop going for as long as the chat is active: call wait_for_comments; it returns when a person comments on the canvas or after about 50 s with no events (then call it again at once). " +
  'For each comment: (1) set_comment_status {status:"working"}; (2) read_canvas with scope {comment: "<id>"}; (3) work out what a vague request means and change the canvas directly with edit_elements or write_wf; ' +
  "if the change would alter work the person did not ask you to touch, use suggest instead (they then apply or dismiss it); " +
  '(4) reply_comment with a one-line summary of what you did and status "resolved"; (5) call wait_for_comments again. ' +
  'Ask a question only when you are truly blocked: reply_comment with status "open", then go on listening.';

export const SERVER_INSTRUCTIONS =
  "cw is a shared wireframe canvas. Open it with open_canvas, then read and edit it with read_canvas, edit_elements and write_wf. " +
  "A canvas has screens; a screen can have variants (alternative versions, one is main) and can use shared parts (a header drawn once, placed on many screens). " +
  'To see how a screen looks, call read_canvas with format "png" (an image; scope "selection" or {comment} crops to that area); use "wf" or "elements" for structure. export writes .wf, SVG or PNG files to disk. ' +
  "Everything is recorded: timeline lists who changed what, checkpoint saves a named state, undo reverts only your own newest change (if a person touched those elements since, it becomes a suggestion), restore proposes an earlier checkpoint or entry as suggestions. A checkpoint is made automatically before your edits. People's edits always win: never revert them yourself. " +
  "manage_screens, manage_variants and manage_parts add, copy, rename and delete them; pass `part` to read_canvas, edit_elements, write_wf and suggest to work on a part. get_context lists the screens and parts. " +
  `People mark areas of the canvas with comments for you. ${LISTEN_LOOP}`;

export const LISTEN_PROMPT = `Listen for canvas comments and work on them.\n\n${LISTEN_LOOP}\n\nStart now: call open_canvas if no canvas is open yet, then wait_for_comments.`;
