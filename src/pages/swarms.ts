/**
 * Swarms page.
 *
 * A "swarm" is a dashboard-side convention, not a pi core concept: a managing
 * agent declares a group of sub-agents it is about to fan out, and the reporter
 * writes a swarm snapshot next to the session snapshots. This page is the
 * fleet-wide index: one row per declared swarm, grouped under its owner, with
 * the live state of the members the owner named.
 *
 * `↑`/`↓` pick a swarm, `↵` opens it (`src/pages/swarm-detail.ts`), `f` cycles a
 * status filter, `o` jumps to the owning session. Nothing here mutates the fleet:
 * the dashboard is a reader, so abort/retry are deliberately not offered — those
 * belong to the session that declared the swarm.
 */
import { isBusy } from "../store.ts";
import {
	memberState,
	nextSwarmFilter,
	progressText,
	stateGlyph,
	swarmProgress,
	swarmStatusStyle,
	visibleSwarms,
} from "../swarm.ts";
import type { SwarmView } from "../store.ts";
import { formatAge, padToWidth, truncateToWidth, wrapText } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

const STATE_STYLE = {
	busy: "busy",
	idle: "idle",
	waiting: "ok",
	error: "err",
	gone: "dim",
	unknown: "muted",
} as const;

function emptyFleet(app: Dashboard): string[] {
	const t = app.theme;
	return [
		"",
		t.style("title", "  No swarms declared."),
		"",
		t.style("muted", "  Sub-agents that a session spawns show up automatically under that session's tile."),
		t.style("muted", "  A swarm snapshot additionally groups them as one labelled unit:"),
		"",
		t.style("dim", '    pi.events.emit("dashboard:swarm", { label: "review pass", count: 4, models: [...] })'),
		t.style("dim", "    — or the agent calls the dashboard_report_swarm tool"),
		"",
		t.style("muted", "  Name the members (and their sessionKey) and this page links each one to its live session,"),
		t.style("muted", "  so you can see which workers are still busy and which have gone quiet."),
	];
}

function header(app: Dashboard, visible: SwarmView[], total: number): string[] {
	const t = app.theme;
	const running = visible.filter((s) => s.snap.status === "running").length;
	const filterNote =
		app.swarmFilter === "all" ? "all statuses" : t.style("warn", `filter: ${app.swarmFilter} (f cycles, esc clears)`);
	const count = app.swarmFilter === "all" ? `${total} swarms` : `${visible.length} of ${total} swarms`;
	return [
		t.style("dim", `  ${count} · ${running} running · `) + t.style("muted", filterNote),
		t.style("dim", "  ↑↓ select · ↵ members · o owner · f status filter · r reload"),
	];
}

/** One row per member, indented under its swarm. */
function memberRows(app: Dashboard, swarm: SwarmView): string[] {
	const t = app.theme;
	return swarm.members.map((member) => {
		const state = memberState(member);
		const live = member.live;
		const status = live
			? `${t.style(STATE_STYLE[state], state)}${t.style("dim", ` ${formatAge(live.statusAgeMs)}`)}`
			: t.style("dim", member.declared ? `declared ${member.declared}` : "unlinked");
		const tail = live
			? t.style("dim", `${live.snap.tools} tools${live.snap.activity ? ` · ${live.snap.activity}` : ""}`)
			: t.style("dim", "no live session");
		return truncateToWidth(
			`        ${t.style(STATE_STYLE[state], stateGlyph(state))} ` +
				`${t.style("muted", truncateToWidth(member.name ?? "unnamed", 20, "…").padEnd(20))} ` +
				`${t.style("accent", truncateToWidth(member.model ?? "?", 18, "…").padEnd(18))} ` +
				`${padToWidth(status, 18)} ${tail}`,
			app.width,
			"…",
		);
	});
}

export const swarmsPage: Page = {
	id: "swarms",
	title: "Swarms",
	tab: true,
	shortcut: "3",
	hint: "declared groups",
	help: [
		{ keys: "↑ ↓", description: "select a swarm" },
		{ keys: "↵", description: "open it: members, live status, links" },
		{ keys: "f", description: "cycle the status filter (all → running → planned → done → …)" },
		{ keys: "o", description: "open the session that declared it" },
		{ keys: "esc", description: "clear the filter / back to the grid" },
		{ keys: "1", description: "back to the tile grid" },
	],
	render(app: Dashboard): PageRender {
		const t = app.theme;
		const all = app.fleet.swarms;
		if (all.length === 0) return { lines: emptyFleet(app) };

		const visible = visibleSwarms(all, app.swarmFilter);
		const pinned = header(app, visible, all.length);
		if (visible.length === 0) {
			return {
				lines: [
					"",
					t.style("warn", `  No swarm is “${app.swarmFilter}”.`),
					"",
					t.style("muted", "  f cycles the filter, esc shows every status."),
				],
				header: pinned,
			};
		}

		const lines: string[] = [];
		const rows = new Map<string, number>();
		let lastOwner: string | undefined;

		for (const swarm of visible) {
			const owner = app.fleet.agents.find((a) => a.key === swarm.snap.ownerSessionKey);
			const ownerName = owner?.name ?? swarm.snap.ownerName ?? swarm.snap.ownerSessionKey;
			if (ownerName !== lastOwner) {
				lastOwner = ownerName;
				const ownerBusy = owner ? isBusy(owner.snap.status) : false;
				lines.push("");
				lines.push(
					`  ${t.style("child", "▸")} ${t.style("header", ownerName)} ${t.style("dim", ownerBusy ? "· busy" : "· idle")}`,
				);
			}

			const progress = swarmProgress(swarm);
			const selected = swarm.snap.swarmKey === app.swarmSelection;
			// Every row pads the label the same way so the selected row does not shift.
			const label = ` ${truncateToWidth(swarm.snap.label, 22, "…").padEnd(22)} `;
			const row =
				`    ${selected ? t.style("accent", "▸") : t.style("dim", " ")} ${t.style("swarm", "◆")} ` +
				`${selected ? t.style("selected", label) : t.style("value", label)} ` +
				`${t.style(swarmStatusStyle(swarm.snap.status), swarm.snap.status.padEnd(9))} ` +
				`${t.style("accent", String(swarm.snap.count).padStart(3))} ${swarm.snap.count === 1 ? "agent " : "agents"}  ` +
				`${t.style("muted", progressText(progress) || "no member detail")}  ` +
				`${t.style("dim", `${formatAge(swarm.ageMs)} · ${swarm.snap.models.join(", ") || "?"}`)}`;
			rows.set(swarm.snap.swarmKey, lines.length);
			lines.push(truncateToWidth(row, app.width, "…"));

			// Members are the reason this page exists now: show them for the
			// selection (and for a small fleet, for every swarm).
			if (selected || visible.length <= 3) lines.push(...memberRows(app, swarm));
		}

		lines.push("");
		for (const note of wrapText(
			"members are matched to live sessions by sessionKey/name; unlinked ones are declarations only",
			Math.max(20, app.width - 4),
		)) {
			lines.push(t.style("dim", `  ${note}`));
		}

		const selected = app.swarmSelection;
		return {
			lines,
			focus: selected ? Math.max(0, (rows.get(selected) ?? 1) - 1) : undefined,
			header: pinned,
		};
	},
	handleKey(key, app): boolean {
		const visible = visibleSwarms(app.fleet.swarms, app.swarmFilter);
		if (key.name === "esc") {
			if (app.swarmFilter !== "all") {
				app.setSwarmFilter("all");
				return true;
			}
			return false;
		}
		if (key.name === "char" && key.ch === "f") {
			const all = app.fleet.swarms;
			if (all.length === 0) return false;
			app.setSwarmFilter(nextSwarmFilter(app.swarmFilter));
			return true;
		}
		if (key.name === "char" && key.ch === "o") {
			const swarm = app.selectedSwarm();
			if (!swarm) return true;
			if (app.fleet.groups.some((g) => g.key === swarm.snap.ownerSessionKey)) {
				app.openDetail(swarm.snap.ownerSessionKey);
			} else {
				app.notify("the owning session is not reporting any more", "warn");
			}
			return true;
		}
		if (visible.length === 0) return false;

		const current = visible.findIndex((s) => s.snap.swarmKey === app.swarmSelection);
		const index = current < 0 ? 0 : current;
		const clamp = (i: number): number => Math.max(0, Math.min(visible.length - 1, i));
		let next = index;

		switch (key.name) {
			case "up":
				next = clamp(index - 1);
				break;
			case "down":
				next = clamp(index + 1);
				break;
			case "home":
				next = 0;
				break;
			case "end":
				next = visible.length - 1;
				break;
			case "enter": {
				const target = visible[index];
				if (target) app.openSwarmDetail(target.snap.swarmKey);
				return true;
			}
			case "char":
				// Moving with j/k keeps the hands on the home row, like the rest of the TUI.
				if (key.ch === "j") next = clamp(index + 1);
				else if (key.ch === "k") next = clamp(index - 1);
				else return false;
				break;
			default:
				return false;
		}

		const target = visible[next];
		if (target) app.selectSwarm(target.snap.swarmKey);
		return true;
	},
};
