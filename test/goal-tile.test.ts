/**
 * The goal line on a tile: what a thread is for, above what it is doing now.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SUMMARY_LINES, renderAgentCard } from "../src/layout.ts";
import { buildFleet, matchesFilter } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi } from "../src/text.ts";
import { snapshot } from "./helpers.ts";

const theme = createTheme({ color: false });

function card(over: Parameters<typeof snapshot>[0], summaryLines = DEFAULT_SUMMARY_LINES): string {
	const view = buildFleet("state-dir", [snapshot(over)], []).groups[0]!.root;
	return renderAgentCard(view, { width: 60, theme, tick: 0, summaryLines }).map(stripAnsi).join("\n");
}

describe("the goal line", () => {
	it("leads the body, above the live summary", () => {
		const text = card({ goal: "Ship the fleet dashboard", goalSource: "model", summary: "Editing src/app.ts" });
		const goalAt = text.indexOf("Ship the fleet dashboard");
		const summaryAt = text.indexOf("Editing src/app.ts");
		assert.ok(goalAt > 0, text);
		assert.ok(goalAt < summaryAt, `goal must come first:\n${text}`);
	});

	it("marks a derived description with ≈ and leaves a written one plain", () => {
		const derived = card({ goal: "Fix the scrollbar gutter", goalSource: "prompt" });
		assert.ok(derived.includes("≈ Fix the scrollbar gutter"), derived);
		const written = card({ goal: "Fix the scrollbar gutter", goalSource: "model" });
		assert.ok(written.includes("Fix the scrollbar gutter"));
		assert.ok(!written.includes("≈"), written);
	});

	it("takes one of the summary lines instead of growing the tile", () => {
		const plain = card({ summary: "one two three four five six seven eight nine ten eleven twelve" });
		const described = card({
			goal: "Ship the fleet dashboard",
			goalSource: "model",
			summary: "one two three four five six seven eight nine ten eleven twelve",
		});
		assert.equal(described.split("\n").length, plain.split("\n").length);
	});

	it("says nothing at all when no description was published", () => {
		// An old reporter (v0.2.x) does not send `goal`; the tile must look the same.
		const text = card({ summary: "Editing src/app.ts" });
		assert.ok(!text.includes("null"), text);
		assert.ok(!text.includes("undefined"), text);
		assert.ok(text.includes("Editing src/app.ts"));
	});

	it("is searchable with the filter", () => {
		const agents = [
			snapshot({ sessionKey: "one0000001", name: "one", goal: "Ship the fleet dashboard", goalSource: "model" }),
			snapshot({ sessionKey: "two0000002", name: "two", goal: "Rewrite the changelog", goalSource: "model" }),
		];
		const fleet = buildFleet("state-dir", agents, []);
		const hits = fleet.agents.filter((a) => matchesFilter(a, "fleet dashboard")).map((a) => a.name);
		assert.deepEqual(hits, ["one"]);
	});
});
