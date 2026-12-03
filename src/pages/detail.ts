/**
 * Detail page — everything about one session, plus its sub-agents and swarms.
 *
 * Opened with Enter on the agents page; Esc returns. The card at the top is
 * rendered at full width, so the whole ~240-character summary is visible here
 * even when the tile grid had room for only part of it.
 */
import { renderAgentCard, renderChildrenTile, renderSwarmTile } from "../layout.ts";
import { readRecentEvents } from "../protocol.ts";
import { badgeFor, isIdle, statusLine, uniqueModels } from "../status.ts";
import { formatAge, formatClock, padToWidth, truncateToWidth } from "../text.ts";
import type { AgentView, Group } from "../store.ts";
import type { AgentSnapshot } from "../protocol.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

/** The one-line description, with "≈" when it was derived rather than written. */
function goalLine(snap: AgentSnapshot, t: Dashboard["theme"]): string {
	if (!snap.goal) return t.style("dim", "(not described yet)");
	const text = `${snap.goalSource === "prompt" ? "≈ " : ""}${snap.goal}`;
	return t.style(snap.goalSource === "prompt" ? "muted" : "header", text);
}

function field(theme: Dashboard["theme"], label: string, value: string, width: number, labelWidth = 14): string {
	const pad = padToWidth(theme.style("label", label), labelWidth);
	const room = Math.max(4, width - labelWidth - 3);
	return `  ${pad}  ${truncateToWidth(value, room, "…")}`;
}

function childRows(group: Group, app: Dashboard): string[] {
	const t = app.theme;
	if (group.children.length === 0) return [];
	const lines: string[] = ["", t.style("child", `  sub-agents (${group.children.length})`)];
	for (const child of group.children) {
		const badge = badgeFor(child, app.tick);
		const left =
			`  ${t.style(badge.textStyle, badge.glyph)} ` +
			`${t.style("value", padToWidth(truncateToWidth(child.name, 22, "…"), 22))} ` +
			`${t.style(badge.style, ` ${badge.text} `)} ` +
			`${t.style("accent", padToWidth(truncateToWidth(child.snap.model ?? "?", 24, "…"), 24))} ` +
			`${t.style("dim", statusLine(child, app.tick))}`;
		lines.push(truncateToWidth(left, app.width, "…"));
	}
	return lines;
}

function swarmRows(group: Group, app: Dashboard): string[] {
	const t = app.theme;
	if (group.swarms.length === 0) return [];
	const lines: string[] = ["", t.style("swarm", `  swarms (${group.swarms.length})`)];
	for (const swarm of group.swarms) {
		lines.push(
			truncateToWidth(
				`  ${t.style("swarm", "◆")} ${padToWidth(t.style("value", swarm.snap.label), 24)} ` +
					`${t.style("accent", padToWidth(String(swarm.snap.count), 3, "right"))} agents ` +
					`${t.style("dim", `· ${swarm.snap.status} · ${formatAge(swarm.ageMs)} · ${uniqueModels(swarm.snap.models).join(", ") || "?"}`)}`,
				app.width,
				"…",
			),
		);
	}
	return lines;
}

function activityRows(agent: AgentView, app: Dashboard): string[] {
	const t = app.theme;
	const events = readRecentEvents(app.dir, 400)
		.filter((e) => e.sessionKey === agent.key)
		.slice(-14)
		.reverse();
	if (events.length === 0) return [];
	const lines: string[] = ["", t.style("label", "  recent activity")];
	for (const ev of events) {
		const when = Number.isFinite(Date.parse(ev.ts)) ? formatClock(new Date(ev.ts)) : "--:--:--";
		const style =
			ev.kind === "error" ? "err" : ev.kind === "tool" ? "accent" : ev.kind === "prompt" ? "value" : "muted";
		lines.push(
			truncateToWidth(
				`  ${t.style("dim", when)} ${t.style(style, padToWidth(ev.kind, 6))} ${t.style("muted", ev.text)}`,
				app.width,
				"…",
			),
		);
	}
	return lines;
}

export const detailPage: Page = {
	id: "detail",
	title: "Detail",
	tab: false,
	hint: "one agent",
	help: [
		{ keys: "esc", description: "back to the tile grid" },
		{ keys: "e", description: "jump to the live activity log" },
	],
	render(app: Dashboard): PageRender {
		const group = app.selectedGroup();
		if (!group) {
			return { lines: [app.theme.style("muted", "  no agent selected")], subtitle: "detail" };
		}
		const t = app.theme;
		const agent = group.root;
		const snap = agent.snap;
		const lines: string[] = [];

		// Four summary lines rather than five: the card body now leads with the
		// goal line, and the detail page below it must still fit a 24-row terminal.
		lines.push(...renderAgentCard(agent, { width: app.width, theme: t, tick: app.tick, summaryLines: 4, selected: true }));

		const ctx =
			typeof snap.contextPct === "number" && snap.contextPct > 0
				? `${Math.round(snap.contextPct)}%${snap.tokens ? ` · ${snap.tokens} tokens` : ""}`
				: "not reported";
		const parentName = app.fleet.agents.find((a) => a.key === snap.parentSessionKey)?.name;
		const heartbeat = agent.stale
			? t.style("warn", `stale — last seen ${formatAge(agent.heartbeatAgeMs)} ago`)
			: `${formatAge(agent.heartbeatAgeMs)} ago`;

		lines.push("");
		lines.push(field(t, "session", `${snap.name}  ${t.style("dim", `(${snap.sessionKey})`)}`, app.width));
		lines.push(field(t, "provider", t.style("accent", agent.provider), app.width));
		lines.push(field(t, "model", `${agent.model}${snap.thinking ? t.style("dim", ` · thinking ${snap.thinking}`) : ""}`, app.width));
		if (snap.api) lines.push(field(t, "api", t.style("muted", snap.api), app.width));
		lines.push(field(t, "state", `${t.style("value", isIdle(agent) ? "IDLE" : badgeFor(agent, app.tick).text)} · ${statusLine(agent, app.tick)}`, app.width));
		lines.push(field(t, "goal", goalLine(snap, t), app.width));
		lines.push(field(t, "activity", snap.activity || "—", app.width));
		lines.push(field(t, "turns", `${snap.turn} · ${snap.tools} tool calls${snap.toolErrors ? ` · ${snap.toolErrors} failed` : ""}`, app.width));
		lines.push(field(t, "context", ctx, app.width));
		lines.push(field(t, "cwd", snap.cwd, app.width));
		lines.push(field(t, "parent", parentName ?? snap.parentSessionKey ?? "— (top level)", app.width));
		lines.push(field(t, "host / pid", `${snap.host} · ${snap.pid} · ${snap.mode}`, app.width));
		lines.push(
			field(
				t,
				"started",
				`${Number.isFinite(Date.parse(snap.startedAt)) ? formatClock(new Date(snap.startedAt)) : "?"} · up ${formatAge(agent.ageMs)}`,
				app.width,
			),
		);
		lines.push(field(t, "heartbeat", heartbeat, app.width));
		if (snap.task) lines.push(field(t, "task", t.style("muted", snap.task), app.width));
		if (snap.sessionFile) lines.push(field(t, "session file", t.style("dim", snap.sessionFile), app.width));

		lines.push(...childRows(group, app));
		lines.push(...swarmRows(group, app));

		if (group.children.length > 0) {
			lines.push("");
			lines.push(t.style("label", "  sub-agent tiles"));
			lines.push(...renderChildrenTile(group.children, { width: app.width, theme: t, tick: app.tick }));
		}
		for (const swarm of group.swarms) {
			lines.push(...renderSwarmTile(swarm, { width: app.width, theme: t, tick: app.tick }));
		}

		lines.push(...activityRows(agent, app));

		return { lines, subtitle: `detail · ${agent.name}` };
	},
	handleKey(key, app): boolean {
		if (key.name === "esc") {
			app.closeDetail();
			return true;
		}
		if (key.name === "char" && key.ch === "e") {
			app.setPage("events");
			return true;
		}
		return false;
	},
};
