/** Context-window occupancy in the chat status line and Agents-page snapshots. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App } from "../src/app.ts";
import { DashboardStore } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi } from "../src/text.ts";
import { tempDir, writeState } from "./helpers.ts";
import { seedChat } from "./chatfixtures.ts";

const theme = createTheme({ color: false });

function app(dir: string): App {
	const a = new App({
		dir,
		store: new DashboardStore({ dir, reap: false }),
		theme,
		color: false,
		ttlMs: 60_000,
		intervalMs: 1_000,
		chat: { enabled: true, host: "manual" },
	});
	a.setPage("chat");
	return a;
}

function lines(a: App, width = 160, height = 30): string[] {
	return a.renderFrame(width, height).lines.map((line) => stripAnsi(line));
}

describe("chat context usage", () => {
	it("shows the current percentage and window in the chat status line", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, {
			name: "context chat",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
			contextUsage: { tokens: 54_000, contextWindow: 128_000, percent: 42.1875 },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		assert.match(lines(a, 100).join("\n"), /ctx 42%\/128k/);
	});

	it("shows an unknown reading after compaction instead of a stale number", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, {
			name: "compacted chat",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
			contextUsage: { tokens: null, contextWindow: 128_000, percent: null },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		assert.match(lines(a, 100).join("\n"), /ctx \?\/128k/);
	});

	it("publishes hosted chat context to the Agents page too", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, {
			name: "hosted context",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
			piPid: process.pid,
			contextUsage: { tokens: 54_000, contextWindow: 128_000, percent: 42.1875 },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		const snap = a.chatBoard.agentSnapshots().find((entry) => entry.name === "hosted context");
		assert.ok(snap, "the hosted chat is on the Agents page");
		assert.equal(snap.contextPct, 42.1875);
		assert.equal(snap.tokens, 54_000);
		assert.equal(snap.contextWindow, 128_000);
	});
});