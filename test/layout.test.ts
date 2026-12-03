import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DEFAULT_SUMMARY_LINES,
	columnCount,
	computeLayout,
	renderAgentCard,
	renderChildrenTile,
	renderSwarmTile,
} from "../src/layout.ts";
import { buildFleet } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { snapshot, swarm } from "./helpers.ts";

const theme = createTheme({ color: false });
const colorTheme = createTheme({ color: true });

const ROOT = snapshot({
	sessionKey: "orch000001",
	name: "orchestrator",
	provider: "tokenfactory",
	model: "glm-5.3",
	summary: "Planning the tile layout: cards per session, child swarm tile underneath, status badges for busy/idle.",
});
const CHILD_A = snapshot({
	sessionKey: "child0000a",
	name: "scraper",
	parentSessionKey: "orch000001",
	model: "claude-haiku-4-5",
	status: "tool",
});
const CHILD_B = snapshot({
	sessionKey: "child0000b",
	name: "writer",
	parentSessionKey: "orch000001",
	model: "glm-5.3",
	status: "idle",
});

describe("columnCount", () => {
	it("fits as many minimum-width columns as possible", () => {
		assert.equal(columnCount(40), 1);
		assert.equal(columnCount(46), 1);
		assert.equal(columnCount(100), 2);
		assert.equal(columnCount(160), 3);
		assert.equal(columnCount(400), 4, "capped at four columns");
	});
});

const rootView = buildFleet("/state", [ROOT, CHILD_A, CHILD_B], [swarm()]).groups[0]!.root;
const childViews = buildFleet("/state", [ROOT, CHILD_A, CHILD_B], [swarm()]).groups[0]!.children;

describe("renderAgentCard", () => {
	const lines = renderAgentCard(rootView, { width: 60, theme, tick: 0 });

	it("draws a closed box of uniform width", () => {
		assert.equal(lines[0]!.startsWith("╭"), true);
		assert.equal(lines.at(-1)!.startsWith("╰"), true);
		for (const line of lines) assert.equal(visibleWidth(line), 60, line);
	});

	it("shows the agent name, provider and model", () => {
		const text = stripAnsi(lines.join("\n"));
		assert.ok(text.includes("orchestrator"));
		assert.ok(text.includes("tokenfactory"));
		assert.ok(text.includes("glm-5.3"));
	});

	it("shows a busy badge and the heartbeat age", () => {
		const text = stripAnsi(lines.join("\n"));
		assert.ok(text.includes("BUSY"));
		assert.ok(text.includes("turn 3"));
		assert.ok(text.includes("7 tools"));
		assert.ok(text.includes("ctx 42%"));
	});

	it("shows a live token speed and context usage in the footer", () => {
		const measured = renderAgentCard(
			{ ...rootView, tokensPerSecond: 273, snap: { ...rootView.snap, tokens: 42_000, contextPct: 42 } },
			{ width: 60, theme, tick: 0 },
		);
		assert.match(stripAnsi(measured.join("\n")), /⚡ 273 tok\/s/);
		assert.match(stripAnsi(measured.join("\n")), /⚡ 273 tok\/s · 42\.0k\/100k/, "the limit is derived from tokens and percent");

		const exact = renderAgentCard(
			{
				...rootView,
				snap: { ...rootView.snap, tokens: 64_000, contextPct: 50, contextWindow: 128_000 },
			},
			{ width: 60, theme, tick: 0 },
		);
		assert.match(stripAnsi(exact.join("\n")), /64\.0k\/128k/, "an explicit context window wins");

		const stale = renderAgentCard(
			{
				...rootView,
				tokensPerSecond: 273,
				snap: { ...rootView.snap, tokens: 42_000, contextPct: 42 },
				stale: true,
				heartbeatAgeMs: 90_000,
			},
			{ width: 60, theme, tick: 0 },
		);
		assert.doesNotMatch(stripAnsi(stale.join("\n")), /tok\/s/);
		assert.doesNotMatch(stripAnsi(stale.join("\n")), /42\.0k\/100k/, "a stale card does not show live counters");
	});

	it("renders the summary across the requested number of lines", () => {
		const text = stripAnsi(lines.join("\n"));
		assert.ok(text.includes("Planning the tile layout"));
		const summaryRows = lines.slice(5, 5 + DEFAULT_SUMMARY_LINES).filter((l) => stripAnsi(l).trim().length > 2);
		assert.ok(summaryRows.length >= 2);
	});

	it("marks an idle agent clearly", () => {
		const idle = renderAgentCard(
			{ ...rootView, snap: { ...rootView.snap, status: "idle", tokens: 42_000, contextPct: 42 } },
			{ width: 60, theme, tick: 0 },
		);
		const text = stripAnsi(idle.join("\n"));
		assert.ok(text.includes("IDLE"), text);
		assert.ok(/idle \d+[sm]/.test(text), "the footer should state how long it has been idle");
		assert.match(text, /42\.0k\/100k.*idle \d+[sm]/, "context use sits beside the idle age");
	});

	it("marks a stale agent as no-signal rather than busy", () => {
		const stale = renderAgentCard({ ...rootView, stale: true, heartbeatAgeMs: 90_000 }, { width: 60, theme, tick: 0 });
		const text = stripAnsi(stale.join("\n"));
		assert.ok(text.includes("NO SIGNAL"));
		assert.ok(text.includes("last seen"));
	});

	it("highlights the selected card", () => {
		const selected = renderAgentCard(rootView, { width: 60, theme: colorTheme, tick: 0, selected: true });
		assert.ok(selected[0]!.includes("\u001b["), "selected border should be coloured");
		const plain = renderAgentCard(rootView, { width: 60, theme: colorTheme, tick: 0 });
		assert.notEqual(selected[0], plain[0]);
	});

	it("adapts to narrow widths without overflowing", () => {
		for (const width of [32, 40, 52]) {
			for (const line of renderAgentCard(rootView, { width, theme, tick: 0 })) {
				assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
			}
		}
	});
});

describe("renderChildrenTile / renderSwarmTile", () => {
	it("lists the child count and their models", () => {
		const lines = renderChildrenTile(childViews, { width: 60, theme, tick: 0 });
		const text = stripAnsi(lines.join("\n"));
		assert.ok(text.includes("sub-agents"));
		assert.ok(text.includes("2 agents"));
		assert.ok(text.includes("1 busy"));
		assert.ok(text.includes("1 idle"));
		assert.ok(text.includes("claude-haiku-4-5"));
		for (const line of lines) assert.equal(visibleWidth(line), 60);
	});

	it("renders a swarm tile with count, status and models", () => {
		const view = { snap: swarm(), ageMs: 30_000, ended: false, members: [] };
		const lines = renderSwarmTile(view, { width: 60, theme, tick: 0 });
		const text = stripAnsi(lines.join("\n"));
		assert.ok(text.includes("review pass"));
		assert.ok(text.includes("running"));
		assert.ok(text.includes("3 agents"));
		assert.ok(text.includes("glm-5.3"));
	});

	it("adds a live progress row when the owner named its members", () => {
		const snap = swarm({
			ownerSessionKey: "orch000001",
			count: 2,
			members: [
				{ name: "scraper", model: "claude-haiku-4-5", sessionKey: "child0000a" },
				{ name: "writer", model: "claude-haiku-4-5", sessionKey: "child0000b" },
			],
		});
		const view = buildFleet("/state", [ROOT, CHILD_A, CHILD_B], [snap]).swarms[0]!;
		const text = stripAnsi(renderSwarmTile(view, { width: 60, theme, tick: 0 }).join("\n"));
		assert.ok(text.includes("1 busy"), text);
		assert.ok(text.includes("1 idle"), text);
	});
});

describe("computeLayout", () => {
	const fleet = buildFleet("/state", [ROOT, CHILD_A, CHILD_B], [swarm({ ownerSessionKey: "orch000001" })]);

	it("keeps every line inside the requested width", () => {
		for (const width of [80, 100, 120, 200]) {
			const layout = computeLayout(fleet.groups, { width, theme, tick: 0 });
			for (const line of layout.lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
		}
	});

	it("places the sub-agent tile below its manager card", () => {
		const layout = computeLayout(fleet.groups, { width: 60, theme, tick: 0 });
		const text = layout.lines.map((l) => stripAnsi(l));
		const cardTop = text.findIndex((l) => l.includes("orchestrator"));
		const childTop = text.findIndex((l) => l.includes("sub-agents"));
		const swarmTop = text.findIndex((l) => l.includes("◆ swarm"));
		assert.ok(cardTop >= 0 && childTop > cardTop, "sub-agents must render under the card");
		assert.ok(swarmTop > childTop, "swarm tile must render under the sub-agent tile");
	});

	it("packs two managers side by side when width allows", () => {
		const other = snapshot({ sessionKey: "other00001", name: "second-manager", pid: process.pid });
		const two = buildFleet("/state", [ROOT, other], []);
		const layout = computeLayout(two.groups, { width: 118, theme, tick: 0 });
		assert.equal(layout.cols, 2);
		const firstRow = stripAnsi(layout.lines[0] ?? "");
		assert.ok(firstRow.includes("╭") && firstRow.split("╭").length === 3, "two boxes should share the first row");
	});

	it("indexes each group for scroll-into-view", () => {
		const layout = computeLayout(fleet.groups, { width: 60, theme, tick: 0 });
		const entry = layout.index.get("orch000001");
		assert.ok(entry);
		assert.ok(entry!.height > 0);
		assert.ok(stripAnsi(layout.lines[entry!.top] ?? "").includes("╭"));
	});
});
