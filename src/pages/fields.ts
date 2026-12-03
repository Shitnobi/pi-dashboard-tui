/**
 * Shared formatting for the "label  value" rows used by the detail pages.
 *
 * Kept in one place so the session detail page and the swarm detail page line up
 * their columns: a page that invents its own padding breaks the alignment of the
 * other one as soon as a label grows.
 */
import { padToWidth, truncateToWidth } from "../text.ts";
import type { Theme } from "../theme.ts";

export const FIELD_LABEL_WIDTH = 14;

export function field(
	theme: Theme,
	label: string,
	value: string,
	width: number,
	labelWidth = FIELD_LABEL_WIDTH,
): string {
	const pad = padToWidth(theme.style("label", label), labelWidth);
	const room = Math.max(4, width - labelWidth - 4);
	return `  ${pad}  ${truncateToWidth(value, room, "…")}`;
}

/** A small section heading, e.g. "  members (2 of 3)". */
export function section(theme: Theme, title: string): string {
	return theme.style("label", `  ${title}`);
}
