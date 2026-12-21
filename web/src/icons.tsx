import type { ReactNode } from "react";

const icon = (d: ReactNode) => (
  <svg className="act-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);

/** Small 16px stroke icons put in front of screen, variant and part actions (same look everywhere). */
export const ACT = {
  open: icon(<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />),
  rename: icon(<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" />),
  duplicate: icon(
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h8" />
    </>,
  ),
  up: icon(<path d="M12 19V5M6 11l6-6 6 6" />),
  down: icon(<path d="M12 5v14M6 13l6 6 6-6" />),
  left: icon(<path d="M19 12H5M11 6l-6 6 6 6" />),
  right: icon(<path d="M5 12h14M13 6l6 6-6 6" />),
  trash: icon(<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />),
};
