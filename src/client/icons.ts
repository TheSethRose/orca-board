import type { ColumnKey } from "../board";

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

/** One icon per status column. Decorative: the column title says the same thing. */
export const STATUS_ICONS: Record<ColumnKey, string> = {
  needs_you: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5"/><path d="M12 16.5h.01"/>'),
  in_progress: svg(
    '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/>',
  ),
  waiting: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  planned: svg('<circle cx="12" cy="12" r="9" stroke-dasharray="2.6 3.1"/>'),
  done: svg('<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.8-5"/>'),
};

export const PR_ICON = svg(
  '<circle cx="6" cy="6" r="2.25"/><circle cx="6" cy="18" r="2.25"/><circle cx="18" cy="18" r="2.25"/><path d="M6 8.25v7.5"/><path d="M18 15.75V9a3 3 0 0 0-3-3h-4.5"/><path d="m12.5 3.75-2.25 2.25 2.25 2.25"/>',
);

export const ARROW_ICON = svg('<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>');

export const CLOSE_ICON = svg('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>');

/** Disclosure chevron for existing collapsible controls (Done toggle, automation runs). */
export const CHEVRON_DOWN_ICON = svg('<path d="m6 9 6 6 6-6"/>');

export const LOCK_ICON = svg(
  '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
);

export const COPY_ICON = svg(
  '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
);

export const CHECK_ICON = svg('<path d="m4.5 12.5 5 5 10-11"/>');

export const SEND_ICON = svg('<path d="M22 2 11 13"/><path d="m22 2-7 20-4-9-9-4Z"/>');

/** Paperclip for the Attach file button. Decorative; the button label says the same thing. */
export const PAPERCLIP_ICON = svg(
  '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
);

/** Page outline for a non-image attachment row. Decorative; the file name says the rest. */
export const FILE_ICON = svg(
  '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
);

export const EYE_OFF_ICON = svg(
  '<path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/>',
);

export const REFRESH_ICON = svg(
  '<path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
);

/** Envelope for bot-to-bot messages: the Messages button and the per-card badge. Decorative; the button carries the label. */
export const MESSAGE_ICON = svg(
  '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
);

/** Magnifier for the header search box. Decorative; the input label says the same thing. */
export const SEARCH_ICON = svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>');

/** Sliders for the View button: three stepped lines, feather style like REFRESH_ICON. Decorative; the button label says View. */
export const SLIDERS_ICON = svg(
  '<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/>',
);

/** Drag grip: two columns of dots. Decorative; the handle button carries the label. */
export const GRIP_ICON = svg(
  '<circle cx="9" cy="5" r="1.8" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="9" cy="19" r="1.8" fill="currentColor" stroke="none"/><circle cx="15" cy="5" r="1.8" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="15" cy="19" r="1.8" fill="currentColor" stroke="none"/>',
);
