/**
 * Status vocabulary: how a session state becomes a word, a colour and a glyph.
 *
 * Keeping this in one place means the tile grid, the detail page and the status
 * bar can never disagree about whether an agent is busy, idle or gone.
 */
import type { StyleName } from "./theme.ts";
import type { Theme } from "./theme.ts";
import type { AgentStatus } from "./protocol.ts";
import type { AgentView } from "./store.ts";
import { formatAge } from "./text.ts";

/** Braille spinner, advanced by the render loop. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(tick: number): string {
	return SPINNER[Math.abs(tick) % SPINNER.length] ?? "⠋";
}

export type BadgeKind = "busy" | "idle" | "wait" | "error" | "stale" | "ended" | "start";

export interface Badge {
	kind: BadgeKind;
	/** Short uppercase word for the tile corner. */
	text: string;
	/** Colour style for a filled badge. */
	style: StyleName;
	/** Colour style for plain text (borders, detail page). */
	textStyle: StyleName;
	glyph: string;
}

/** Is this view idle right now? (Idle is called out separately from "not busy".) */
export function isIdle(view: AgentView): boolean {
	return !view.stale && !view.ended && view.snap.status === "idle";
}

export function badgeFor(view: AgentView, tick = 0): Badge {
	if (view.stale) {
		return { kind: "stale", text: "NO SIGNAL", style: "badgeStale", textStyle: "warn", glyph: "◌" };
	}
	const status: AgentStatus = view.snap.status;
	switch (status) {
		case "ended":
			return { kind: "ended", text: "CLOSED", style: "badgeEnd", textStyle: "dim", glyph: "✔" };
		case "error":
			return { kind: "error", text: "ERROR", style: "badgeErr", textStyle: "err", glyph: "✖" };
		case "idle":
			return { kind: "idle", text: "IDLE", style: "badgeIdle", textStyle: "idle", glyph: "☾" };
		case "waiting":
			return { kind: "wait", text: "WAITING", style: "badgeWait", textStyle: "ok", glyph: "◍" };
		case "starting":
			return { kind: "start", text: "STARTING", style: "badgeBusy", textStyle: "busy", glyph: "◐" };
		case "thinking":
		case "streaming":
		case "tool":
			return { kind: "busy", text: "BUSY", style: "badgeBusy", textStyle: "busy", glyph: spinnerFrame(tick) };
		default:
			return { kind: "idle", text: "IDLE", style: "badgeIdle", textStyle: "idle", glyph: "☾" };
	}
}

/** Long-form status used on the detail page: "tool · bash 12s". */
export function statusLine(view: AgentView, tick = 0): string {
	const badge = badgeFor(view, tick);
	const age = formatAge(view.statusAgeMs);
	if (view.stale) return `no heartbeat for ${formatAge(view.heartbeatAgeMs)}`;
	if (badge.kind === "busy") {
		const phase =
			view.snap.phase && view.snap.phase !== "thinking" && view.snap.phase !== view.snap.status
				? ` · ${view.snap.phase}`
				: "";
		return `${view.snap.status}${phase} ${age}`;
	}
	if (badge.kind === "idle") return `idle ${age}`;
	if (badge.kind === "wait") return `waiting for input ${age}`;
	if (badge.kind === "error") return `error ${age}`;
	if (badge.kind === "ended") return `closed ${formatAge(view.ageMs)} after start`;
	return `${view.snap.status} ${age}`;
}

/** Filled badge with a padded, single-space-margined label. */
export function paintBadge(theme: Theme, badge: Badge, extra?: string): string {
	const label = extra ? `${badge.text} ${extra}` : badge.text;
	return theme.style(badge.style, ` ${label} `);
}

export function statusWord(status: AgentStatus): string {
	switch (status) {
		case "tool":
			return "running a tool";
		case "thinking":
			return "thinking";
		case "streaming":
			return "writing a reply";
		case "waiting":
			return "waiting for input";
		case "idle":
			return "idle";
		case "starting":
			return "starting up";
		case "error":
			return "error";
		case "ended":
			return "closed";
		default:
			return status;
	}
}

/** Counts for a sub-agent tile: "3 agents · 2 busy · 1 idle". */
export function childSummary(children: AgentView[]): string {
	const busy = children.filter((c) => !c.stale && !c.ended && c.snap.status !== "idle").length;
	const idle = children.filter(isIdle).length;
	const dead = children.filter((c) => c.stale || c.ended).length;
	const parts = [`${children.length} ${children.length === 1 ? "agent" : "agents"}`];
	if (busy) parts.push(`${busy} busy`);
	if (idle) parts.push(`${idle} idle`);
	if (dead) parts.push(`${dead} gone`);
	return parts.join(" · ");
}

export function uniqueModels(models: Array<string | undefined>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const m of models) {
		if (!m || m === "?") continue;
		if (seen.has(m)) continue;
		seen.add(m);
		out.push(m);
	}
	return out;
}
