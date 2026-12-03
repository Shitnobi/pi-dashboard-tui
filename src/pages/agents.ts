/**
 * Agents page — the main view.
 *
 * A responsive grid of tile cards, one per managing agent. Sub-agents and swarms
 * are nested inside their manager's block (see layout.ts), so a coordinator and
 * the workers it spawned always read together.
 */
import { computeLayout, columnCount } from "../layout.ts";
import { filterGroups } from "../store.ts";
import { formatAge } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

function emptyState(app: Dashboard): string[] {
	const t = app.theme;
	return [
		"",
		t.style("title", "  No agent sessions are reporting yet."),
		"",
		t.style("muted", "  This dashboard reads JSON snapshots written by the pi-dashboard extension."),
		t.style("muted", "  Install it once, then start pi in another terminal:"),
		"",
		t.style("dim", `    state dir  ${app.dir}`),
		t.style("dim", "    install    pi install /path/to/pi-dashboard"),
		"",
		t.style("muted", "  Sessions appear here within a couple of seconds of starting."),
		t.style("muted", "  Nothing showing up? pi-dashboard-tui --doctor says why."),
		t.style("muted", "  Press ? for keys, q to quit."),
	];
}

export const agentsPage: Page = {
	id: "agents",
	title: "Agents",
	tab: true,
	shortcut: "1",
	hint: "live tiles",
	help: [
		{ keys: "↑ ↓ ← →", description: "move between tiles (← → by one, ↑ ↓ by a row)" },
		{ keys: "enter", description: "open the selected agent in detail" },
		{ keys: "home / end", description: "first / last tile" },
		{ keys: "/", description: "filter by name, model, provider or summary" },
	],
	render(app: Dashboard): PageRender {
		const groups = filterGroups(app.fleet.groups, app.filter);
		if (groups.length === 0) {
			const header = app.filter ? [app.theme.style("warn", `  no agents match “${app.filter}” — esc clears the filter`)] : [];
			return { lines: app.filter ? [] : emptyState(app), header };
		}

		const layout = computeLayout(groups, {
			width: app.width,
			theme: app.theme,
			tick: app.tick,
			selectedKey: app.selection,
			summaryLines: app.bodyHeight >= 30 ? 4 : 3,
			maxColumns: 4,
		});

		const header: string[] = [];
		if (app.filter) {
			header.push(
				app.theme.style("warn", `  filter “${app.filter}” · ${groups.length} of ${app.fleet.groups.length} managers`),
			);
		}

		const entry = app.selection ? layout.index.get(app.selection) : undefined;
		return { lines: layout.lines, focus: entry?.top, header };
	},
	handleKey(key, app): boolean {
		const groups = filterGroups(app.fleet.groups, app.filter);
		if (groups.length === 0) return false;
		const cols = columnCount(app.width);
		const current = groups.findIndex((g) => g.key === app.selection);
		const index = current < 0 ? 0 : current;
		const clamp = (i: number): number => Math.max(0, Math.min(groups.length - 1, i));

		let next = index;
		switch (key.name) {
			case "right":
				next = clamp(index + 1);
				break;
			case "left":
				next = clamp(index - 1);
				break;
			case "down":
				next = clamp(index + cols);
				break;
			case "up":
				next = clamp(index - cols);
				break;
			case "home":
				next = 0;
				break;
			case "end":
				next = groups.length - 1;
				break;
			case "enter": {
				const group = groups[index];
				if (group) app.openDetail(group.key);
				return true;
			}
			default:
				return false;
		}
		const target = groups[next];
		if (target) app.select(target.key);
		return true;
	},
};

/** One-line fleet summary used by the top bar. */
export function fleetSummary(app: Dashboard): string {
	return fleetSummaryBits(app).join(" · ");
}

/**
 * The same summary as fragments, so the top bar can drop the least important
 * ones (the clock first, then "updated") instead of cutting the title in half on
 * a narrow terminal.
 */
export function fleetSummaryBits(app: Dashboard): string[] {
	const f = app.fleet;
	const bits: string[] = [];
	bits.push(`${f.groups.length} ${f.groups.length === 1 ? "manager" : "managers"}`);
	bits.push(`${f.liveCount} ${f.liveCount === 1 ? "session" : "sessions"}`);
	if (f.busyCount > 0) bits.push(`${f.busyCount} busy`);
	if (f.idleCount > 0) bits.push(`${f.idleCount} idle`);
	if (f.errorCount > 0) bits.push(`${f.errorCount} error`);
	if (f.staleCount > 0) bits.push(`${f.staleCount} no-signal`);
	if (f.loadedAt) bits.push(`updated ${formatAge(Date.now() - f.loadedAt)} ago`);
	return bits;
}
