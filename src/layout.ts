/**
 * Tile rendering and grid packing.
 *
 * One agent = one card. Sub-agents owned by that agent become a compact tile
 * directly *below* the card, and each swarm they declared gets its own tile
 * below that, so a manager and everything it spawned read as one block.
 *
 * Cards are packed into a responsive grid: as many columns as fit at the
 * minimum width, uniform column width so borders line up, all rows top-aligned.
 */
import type { Theme, StyleName } from "./theme.ts";
import type { AgentView, Group, SwarmView } from "./store.ts";
import { isBusy } from "./store.ts";
import { progressText, swarmProgress, swarmStatusStyle } from "./swarm.ts";
import { badgeFor, childSummary, isIdle, paintBadge, statusWord, uniqueModels } from "./status.ts";
import { formatAge, padToWidth, truncateToWidth, visibleWidth, wrapClamped } from "./text.ts";
import { formatTokenCount, formatTokenSpeed } from "./tokenspeed.ts";

export const MIN_CARD_WIDTH = 46;
export const DEFAULT_SUMMARY_LINES = 4;
export const GRID_GAP = 2;

export interface TileOptions {
	width: number;
	theme: Theme;
	tick: number;
	selected?: boolean;
	now?: number;
	summaryLines?: number;
}

// ---- box primitives --------------------------------------------------------

function borderStyle(theme: Theme, selected?: boolean): StyleName {
	return selected ? "boxFocus" : "box";
}

function topBorder(width: number, title: string, theme: Theme, style: StyleName): string {
	if (width <= 1) return theme.style(style, "╭");
	const inner = width - 2;
	const text = title ? ` ${title} ` : "";
	const room = inner - visibleWidth(text) - 1;
	if (room < 0) {
		return theme.style(style, `╭${truncateToWidth(text, inner - 1, "")}╮`);
	}
	return theme.style(style, `╭─${text}${"─".repeat(room)}╮`);
}

function bottomBorder(width: number, theme: Theme, style: StyleName): string {
	if (width <= 1) return theme.style(style, "╰");
	return theme.style(style, `╰${"─".repeat(width - 2)}╯`);
}

function separator(width: number, theme: Theme, style: StyleName): string {
	if (width <= 1) return theme.style(style, "├");
	return theme.style(style, `├${"─".repeat(width - 2)}┤`);
}

/** │ content │ — content is padded/clipped to the available inner width. */
function row(content: string, width: number, theme: Theme, style: StyleName): string {
	const inner = width - 4;
	const body = padToWidth(content, Math.max(0, inner));
	return `${theme.style(style, "│")} ${body} ${theme.style(style, "│")}`;
}

/** │ left ... right │ with the right block flush to the border. */
function splitRow(left: string, right: string, width: number, theme: Theme, style: StyleName): string {
	const inner = width - 4;
	const rightText = truncateToWidth(right, Math.max(0, inner - 2), "");
	const room = Math.max(0, inner - visibleWidth(rightText) - 1);
	const leftText = truncateToWidth(left, room, "");
	const gap = Math.max(1, inner - visibleWidth(leftText) - visibleWidth(rightText));
	const body = leftText + " ".repeat(gap) + rightText;
	return `${theme.style(style, "│")} ${padToWidth(body, Math.max(0, inner))} ${theme.style(style, "│")}`;
}

// ---- agent card ------------------------------------------------------------

function modelLine(view: AgentView, theme: Theme): string {
	const model = view.snap.model ?? view.snap.modelName ?? "?";
	const thinking = view.snap.thinking && view.snap.thinking !== "off" ? ` (${view.snap.thinking})` : "";
	return (
		theme.style("accent", view.provider) +
		theme.style("dim", " · ") +
		theme.style("value", truncateToWidth(model, 28, "…")) +
		theme.style("dim", thinking)
	);
}

function metaLine(view: AgentView, theme: Theme): string {
	const { snap } = view;
	const bits: string[] = [];
	bits.push(`turn ${snap.turn}`);
	bits.push(`${snap.tools} ${snap.tools === 1 ? "tool" : "tools"}`);
	if (snap.toolErrors > 0) bits.push(theme.style("err", `${snap.toolErrors} failed`));
	if (typeof snap.contextPct === "number" && snap.contextPct > 0) bits.push(`ctx ${Math.round(snap.contextPct)}%`);
	bits.push(`pid ${snap.pid}`);
	return theme.style("label", bits.join(theme.style("dim", " · ")));
}

/**
 * Context size and limit. `tokens` is the reporter's current context usage;
 * when it does not publish a window, the percentage it does publish is enough
 * to recover the limit (a rounded percentage makes the result approximate).
 */
function contextUsage(snap: AgentView["snap"]): { used: number; limit: number } | undefined {
	const used = typeof snap.tokens === "number" && Number.isFinite(snap.tokens) && snap.tokens > 0 ? snap.tokens : undefined;
	if (used === undefined) return undefined;
	if (typeof snap.contextWindow === "number" && snap.contextWindow > 0) {
		return { used, limit: snap.contextWindow };
	}
	if (typeof snap.contextPct === "number" && snap.contextPct > 0) {
		return { used, limit: Math.round(used / (snap.contextPct / 100)) };
	}
	return undefined;
}

const ACTIVITY_ICON: Record<string, string> = {
	thinking: "…",
	streaming: "✎",
	tool: "⚙",
	idle: "☾",
	waiting: "?",
	error: "✖",
	starting: "◐",
	ended: "✔",
};

/**
 * The tile card itself: name + state badge, provider/model, counters, the
 * ~240-char activity summary, and a footer with the latest action and heartbeat.
 */
export function renderAgentCard(view: AgentView, opts: TileOptions): string[] {
	const { theme, width, tick } = opts;
	const summaryLines = opts.summaryLines ?? DEFAULT_SUMMARY_LINES;
	const style = borderStyle(theme, opts.selected);
	const badge = badgeFor(view, tick);
	const dim = view.stale || view.ended ? "dim" : undefined;

	const nameStyle: StyleName = opts.selected ? "title" : view.stale || view.ended ? "muted" : "header";
	const glyph = theme.style(badge.textStyle, badge.glyph);
	const name = theme.style(nameStyle, truncateToWidth(view.name, Math.max(6, width - 20), "…"));
	const title = `${glyph} ${name}`;

	const lines: string[] = [];
	lines.push(topBorder(width, "", theme, style));
	lines.push(splitRow(title, paintBadge(theme, badge), width, theme, style));
	lines.push(row(modelLine(view, theme), width, theme, style));
	lines.push(row(metaLine(view, theme), width, theme, style));
	lines.push(separator(width, theme, style));

	const inner = width - 4;
	const summary = view.snap.summary || view.snap.activity || "(no activity reported)";
	// Line one of the body is what the thread is for, taken from the request that
	// opened it; the lines under it are what it is doing now. A derived goal (no
	// model call was available) carries "≈", so a reader can tell the two apart
	// without opening the detail page.
	const goal = view.snap.goal?.trim() ?? "";
	const goalText = goal ? `${view.snap.goalSource === "prompt" ? "≈ " : ""}${goal}` : "";
	const goalLines = goalText ? 1 : 0;
	const bodyLines = Math.max(1, summaryLines - goalLines);
	if (goalLines) {
		const clipped = truncateToWidth(goalText, Math.max(8, inner), "…");
		lines.push(row(theme.style(dim ? "dim" : "header", clipped), width, theme, style));
	}
	const wrapped = wrapClamped(summary, Math.max(8, inner), bodyLines);
	const summaryStyle: StyleName = dim ? "dim" : view.snap.status === "error" ? "err" : "value";
	for (let i = 0; i < bodyLines; i++) {
		const text = wrapped[i] ?? "";
		lines.push(row(text ? theme.style(summaryStyle, text) : "", width, theme, style));
	}

	lines.push(separator(width, theme, style));

	const icon = ACTIVITY_ICON[view.snap.status] ?? "·";
	const age = formatAge(view.statusAgeMs);
	const activity = view.snap.activity && view.snap.activity !== summary ? view.snap.activity : "";
	// While a tool runs, the activity line already carries its own elapsed time, so
	// the right-hand age would just repeat it. Show the age for every other state.
	const busy = isBusy(view.snap.status) && !view.stale && !view.ended;
	const leftText = `${icon} ${activity || view.snap.phase}${busy && !activity ? ` ${age}` : ""}`;
	const left = view.stale
		? theme.style("warn", `◌ last seen ${formatAge(view.heartbeatAgeMs)} ago`)
		: theme.style("muted", truncateToWidth(leftText, Math.max(7, inner - 10), "…"));
	// A fresh token reading replaces the right-hand age, so a working card shows
	// how fast it is writing instead of a number that only counts status time.
	const speed = view.stale || view.ended ? undefined : formatTokenSpeed(view.tokensPerSecond);
	const context = view.stale || view.ended ? undefined : contextUsage(view.snap);
	const rightBits: string[] = [];
	if (speed) rightBits.push(theme.style("accent", `⚡ ${speed}`));
	if (context) {
		const used = formatTokenCount(context.used) ?? String(context.used);
		const limit = formatTokenCount(context.limit) ?? String(context.limit);
		rightBits.push(theme.style("value", `${used}/${limit}`));
	}
	// A live speed replaces the status age (as before); without one, keep the age
	// beside context use so idle/error stays readable at a glance.
	if (!view.stale && !busy && !speed) {
		rightBits.push(theme.style(dim === "dim" ? "dim" : "label", `${statusWord(view.snap.status).toLowerCase()} ${age}`));
	}
	const right = view.stale ? "" : rightBits.join(theme.style("dim", " · "));
	lines.push(splitRow(left, right, width, theme, style));
	lines.push(bottomBorder(width, theme, style));

	return lines;
}

// ---- sub-agent tile --------------------------------------------------------

/**
 * Sub-agent / swarm tile: a compact block listing how many agents there are,
 * which models they use, and one line per visible child.
 */
export function renderChildrenTile(children: AgentView[], opts: TileOptions): string[] {
	const { theme, width, tick } = opts;
	const style: StyleName = "child";
	const inner = width - 4;
	const lines: string[] = [];

	const busyMark = children.some((c) => isBusy(c.snap.status) && !c.stale);
	const title = busyMark
		? `${theme.style("child", "sub-agents")} ${theme.style("dim", "· live")}`
		: theme.style("child", "sub-agents");
	lines.push(topBorder(width, title, theme, "box"));
	lines.push(row(theme.style("value", childSummary(children)), width, theme, "box"));

	const models = uniqueModels(children.map((c) => c.snap.model ?? c.snap.modelName));
	if (models.length > 0) {
		const label = models.length === 1 ? "model" : "models";
		lines.push(
			row(
				theme.style("label", `${label}: `) + theme.style("accent", truncateToWidth(models.join(", "), inner - 9, "…")),
				width,
				theme,
				"box",
			),
		);
	}

	const maxMembers = Math.max(0, Math.min(children.length, 3));
	for (let i = 0; i < maxMembers; i++) {
		const child = children[i];
		const b = badgeFor(child, tick);
		const word =
			b.kind === "busy"
				? `${child.snap.status === "tool" ? "tool" : child.snap.status} ${formatAge(child.statusAgeMs)}`
				: b.kind === "idle"
					? `idle ${formatAge(child.statusAgeMs)}`
					: b.text.toLowerCase();
		const name = truncateToWidth(child.name, Math.max(4, inner - 20), "…");
		lines.push(
			row(
				theme.style(b.textStyle, `${b.glyph} `) +
					theme.style("value", name) +
					theme.style("dim", " · ") +
					theme.style(b.textStyle, word),
				width,
				theme,
				"box",
			),
		);
	}
	if (children.length > maxMembers) {
		lines.push(row(theme.style("dim", `… ${children.length - maxMembers} more`), width, theme, "box"));
	}

	if (models.length === 0 && children.every((c) => c.snap.model === undefined)) {
		lines.push(row(theme.style("dim", "model not reported yet"), width, theme, "box"));
	}

	lines.push(bottomBorder(width, theme, "box"));
	return lines;
}

/** Declared swarm: agent count, models, status, and live member progress. */
export function renderSwarmTile(swarm: SwarmView, opts: TileOptions): string[] {
	const { theme, width } = opts;
	const inner = width - 4;
	const snap = swarm.snap;
	const statusStyle: StyleName = swarmStatusStyle(snap.status);
	const title = `${theme.style("swarm", "◆ swarm")} ${theme.style("value", truncateToWidth(snap.label, 24, "…"))}`;
	const lines: string[] = [];
	lines.push(topBorder(width, title, theme, "box"));
	lines.push(
		row(
			theme.style(statusStyle, snap.status) +
				theme.style("dim", " · ") +
				theme.style("value", `${snap.count} ${snap.count === 1 ? "agent" : "agents"}`) +
				theme.style("dim", ` · ${formatAge(swarm.ageMs)}`),
			width,
			theme,
			"box",
		),
	);
	// A tile with resolved members says what they are doing; without a member
	// list there is nothing honest to add, so the row is omitted.
	const progress = swarmProgress(swarm);
	const progressSummary = progressText(progress);
	if (progressSummary) {
		lines.push(row(theme.style("muted", truncateToWidth(progressSummary, inner, "…")), width, theme, "box"));
	}
	const models = uniqueModels(snap.models);
	lines.push(
		row(
			theme.style("label", models.length === 1 ? "model: " : "models: ") +
				theme.style("accent", truncateToWidth(models.join(", ") || "?", Math.max(4, inner - 9), "…")),
			width,
			theme,
			"box",
		),
	);
	lines.push(bottomBorder(width, theme, "box"));
	return lines;
}

// ---- group -----------------------------------------------------------------

export interface GroupTileResult {
	lines: string[];
	/** Line offset (within `lines`) of the root card, for scroll-into-view. */
	cardTop: number;
}

/** Manager card, then its sub-agent tile, then one tile per declared swarm. */
export function renderGroup(group: Group, opts: TileOptions): GroupTileResult {
	const lines = renderAgentCard(group.root, opts);
	if (group.children.length > 0) {
		lines.push(...renderChildrenTile(group.children, opts));
	}
	for (const swarm of group.swarms) {
		lines.push(...renderSwarmTile(swarm, opts));
	}
	return { lines, cardTop: 0 };
}

// ---- grid ------------------------------------------------------------------

export interface LayoutOptions {
	width: number;
	theme: Theme;
	tick: number;
	selectedKey?: string;
	summaryLines?: number;
	minColWidth?: number;
	maxColumns?: number;
	gap?: number;
}

export interface Layout {
	lines: string[];
	/** Group key → first/last line of its block, for scrolling. */
	index: Map<string, { top: number; height: number }>;
	/** Group keys in reading order (row-major). */
	order: string[];
	cols: number;
	colWidth: number;
}

export function columnCount(width: number, minColWidth = MIN_CARD_WIDTH, maxColumns = 4, gap = GRID_GAP): number {
	if (width <= 0) return 1;
	const fit = Math.floor((width + gap) / (minColWidth + gap));
	return Math.max(1, Math.min(maxColumns, fit));
}

/** Build the full tile grid as flat lines, with an index for scrolling. */
export function computeLayout(groups: Group[], opts: LayoutOptions): Layout {
	const { theme, tick, width } = opts;
	const gap = opts.gap ?? GRID_GAP;
	const cols = columnCount(width, opts.minColWidth, opts.maxColumns, gap);
	const colWidth = Math.max(20, Math.floor((width - gap * (cols - 1)) / cols));

	const lines: string[] = [];
	const index = new Map<string, { top: number; height: number }>();
	const order: string[] = [];

	for (let start = 0; start < groups.length; start += cols) {
		const rowGroups = groups.slice(start, start + cols);
		const rendered = rowGroups.map((group) =>
			renderGroup(group, {
				width: colWidth,
				theme,
				tick,
				selected: group.key === opts.selectedKey,
				summaryLines: opts.summaryLines,
			}).lines,
		);
		const rowHeight = Math.max(...rendered.map((r) => r.length), 0);
		const rowTop = lines.length;

		for (let i = 0; i < rowHeight; i++) {
			const cells: string[] = [];
			for (const block of rendered) {
				cells.push(padToWidth(block[i] ?? "", colWidth));
			}
			lines.push(truncateToWidth(cells.join(" ".repeat(gap)), width, ""));
		}

		rowGroups.forEach((group, i) => {
			index.set(group.key, { top: rowTop, height: rendered[i]?.length ?? 0 });
			order.push(group.key);
		});

		lines.push("");
	}

	return { lines, index, order, cols, colWidth };
}

// ---- misc ------------------------------------------------------------------

/** One-line descriptor used by the detail page and by search results. */
export function describe(view: AgentView, theme: Theme): string {
	const parts = [
		theme.style("accent", view.provider),
		theme.style("value", view.snap.model ?? view.snap.modelName ?? "?"),
		theme.style("dim", `pid ${view.snap.pid}`),
		theme.style("dim", view.snap.cwd),
	];
	return parts.join(theme.style("dim", " · "));
}

export function layoutFooter(left: string, right: string, width: number): string {
	const rightText = truncateToWidth(right, Math.max(0, width - 2), "");
	const leftWidth = Math.max(0, width - visibleWidth(rightText) - 1);
	return `${padToWidth(truncateToWidth(left, leftWidth, "…"), leftWidth)} ${rightText}`;
}
