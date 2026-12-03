/**
 * Live activity log — the raw event stream every tick writes, newest first.
 *
 * Useful when a summary looks wrong: you can see exactly which tool call or
 * status change produced it, for all sessions on the machine interleaved.
 */
import { readRecentEvents } from "../protocol.ts";
import { formatClock, truncateToWidth } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

const KIND_STYLE: Record<string, "accent" | "err" | "value" | "muted" | "ok" | "warn"> = {
	prompt: "value",
	tool: "accent",
	status: "muted",
	model: "ok",
	error: "err",
	end: "warn",
	swarm: "accent",
};

export const eventsPage: Page = {
	id: "events",
	title: "Activity",
	tab: true,
	shortcut: "2",
	hint: "event log",
	help: [
		{ keys: "↑ ↓ / pgup pgdn", description: "scroll the log" },
		{ keys: "g / G", description: "jump to newest / oldest" },
	],
	render(app: Dashboard): PageRender {
		const t = app.theme;
		const events = readRecentEvents(app.dir, 600).reverse();
		if (events.length === 0) {
			return {
				lines: [
					"",
					t.style("muted", "  No events recorded yet."),
					"",
					t.style("dim", `  The reporter appends one JSON line per action to ${app.dir}/events.jsonl`),
				],
			};
		}

		const counts = new Map<string, number>();
		for (const ev of events) counts.set(ev.kind, (counts.get(ev.kind) ?? 0) + 1);
		const summary = [...counts.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([kind, n]) => `${kind} ${n}`)
			.join(" · ");

		const nameWidth = Math.min(18, Math.max(...events.map((e) => e.name.length), 8));
		const lines = events.map((ev) => {
			const when = Number.isFinite(Date.parse(ev.ts)) ? formatClock(new Date(ev.ts)) : "--:--:--";
			const style = KIND_STYLE[ev.kind] ?? "muted";
			const name = ev.name.length > nameWidth ? `${ev.name.slice(0, nameWidth - 1)}…` : ev.name.padEnd(nameWidth);
			return truncateToWidth(
				`  ${t.style("dim", when)} ${t.style(style, ev.kind.padEnd(6))} ${t.style("label", name)} ${t.style("muted", ev.text)}`,
				app.width,
				"…",
			);
		});

		return {
			lines,
			header: [t.style("dim", `  newest first · ${events.length} events · ${summary}`)],
		};
	},
};
