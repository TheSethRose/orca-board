/** The card controls a keyboard user can land on. */
export type Control = "pr" | "open" | "copy" | "answer";

/** Where focus was before a re-render. */
export interface FocusSpot {
  id: string;
  control: Control;
  column: string;
}

export type FocusTarget = { card: string; control: Control } | { column: string };

/**
 * Picks where focus goes after a re-render: the same control on the same card, else the card's
 * other control, else the column the card is in now, else the column it was in.
 */
export function focusTarget(
  spot: FocusSpot,
  card: { column: string; controls: Control[] } | null,
): FocusTarget {
  if (!card) return { column: spot.column };
  const control = card.controls.includes(spot.control) ? spot.control : card.controls[0];
  return control ? { card: spot.id, control } : { column: card.column };
}
