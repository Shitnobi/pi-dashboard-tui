import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { App } from "../src/app.ts";
import type { Key } from "../src/keys.ts";
import { Screen } from "../src/screen.ts";
import { DashboardStore } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { snapshot, swarm, event, tempDir, writeState } from "./helpers.ts";

const theme = createTheme({ color: false });

class FakeOut {
	isTTY = true;
	columns = 110;
	rows = 34;
	chunks: string[] = [];
	write(chunk: string): boolean {
		this.chunks.push(chunk);
		return true;
	}
	get text(): string {
		return this.chunks.join("");
	}
}

class FakeIn extends EventEmitter {
	isTTY = true;
	raw = false;
	setRawMode(mode: boolean): void {
		this.raw = mode;
	}
	resume(): void {}
	pause(): void {}
}

function makeStore(
	agents: Parameters<typeof writeState>[1] = [],
	swarms: Parameters<typeof writeState>[2] = [],
	events: Parameters<typeof writeState>[3] = [],
) {
	const dir = tempDir();
	writeState(dir, agents, swarms, events);
	return { dir, store: new DashboardStore({ dir, reap: false }) };
}

const ORCH = snapshot({
	sessionKey: "orch000001",
	name: "orchestrator",
	provider: "tokenfactory",
	model: "glm-5.3",
	summary: "Coordinating two workers",
});
const CHILD = snapshot({ sessionKey: "child0000a", name: "scraper", parentSessionKey: "orch000001", status: "tool" });
const OTHER = snapshot({ sessionKey: "other00001", name: "solo-writer", status: "idle" });

function makeApp(agents = [ORCH, CHILD, OTHER], swarms = [swarm({ ownerSessionKey: "orch000001" })]) {
	const { dir, store } = makeStore(agents, swarms, [
		event({ text: "bash(npm test)" }),
		event({ kind: "prompt", text: "build the dashboard", ts: new Date(Date.now() - 30_000).toISOString() }),
	]);
	const app = new App({ dir, store, theme, ttlMs: 60_000, intervalMs: 1_000 });
	return { app, dir, store };
}

function frame(app: App, width = 110, height = 34): string[] {
	return app.renderFrame(width, height).lines.map((l) => stripAnsi(l));
}

function press(app: App, key: Key): void {
	app.handleKey(key);
}

describe("App.renderFrame", () => {
	it("returns exactly the requested height and never exceeds the width", () => {
		const { app } = makeApp();
		for (const [w, h] of [
			[60, 20],
			[110, 34],
			[200, 50],
		] as const) {
			const frameLines = app.renderFrame(w, h).lines;
			assert.equal(frameLines.length, h);
			for (const line of frameLines) assert.ok(visibleWidth(line) <= w, `w=${w}: ${line}`);
		}
	});

	// The scrollbar owns the last column. Laying the body out to the full width and
	// then painting the bar over it clipped the right border of the right-hand
	// card, so a scrolled fleet looked like a box that had been torn open.
	it("gives the scrollbar its own column, leaving card borders closed", () => {
		// Three plain managers in a short body: the grid reaches the right edge and
		// the body overflows, which is exactly when the bar used to eat the border.
		const row = Array.from({ length: 3 }, (_, i) =>
			snapshot({ sessionKey: `mgr${String(i).padStart(7, "0")}`, name: `manager-${i}` }),
		);
		const { app } = makeApp(row, []);
		for (const [w, h] of [
			[80, 14],
			[90, 18],
			[100, 12],
		] as const) {
			const lines = frame(app, w, h);
			assert.ok(
				lines.some((l) => l.trimEnd().endsWith("█") || /█$/.test(l)),
				`the scrollbar thumb is drawn at w=${w}`,
			);
			for (const line of lines) {
				assert.equal(
					(line.match(/╭/g) ?? []).length,
					(line.match(/╮/g) ?? []).length,
					`unclosed top border at w=${w}: ${line}`,
				);
				assert.equal(
					(line.match(/╰/g) ?? []).length,
					(line.match(/╯/g) ?? []).length,
					`unclosed bottom border at w=${w}: ${line}`,
				);
			}
		}
	});

	it("drops clock and activity rather than the app name on a narrow terminal", () => {
		const { app } = makeApp();
		for (const w of [60, 72, 80]) {
			const header = stripAnsi(app.renderFrame(w, 20).lines[0]!);
			assert.ok(header.includes("pi dashboard"), `w=${w}: ${header}`);
			assert.ok(visibleWidth(header) <= w, `w=${w}: ${header}`);
		}
		// At a comfortable width the clock is still there.
		assert.match(stripAnsi(app.renderFrame(120, 30).lines[0]!), /\d\d:\d\d:\d\d/);
	});

	it("wraps the swarms footnote instead of cutting a word in half", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "3" });
		const text = frame(app, 80, 30).join("\n");
		assert.ok(text.includes("declarations only"), "the footnote survives wrapping intact");
	});

	it("draws the title, tab bar, hints and status line", () => {
		const { app } = makeApp();
		const lines = frame(app);
		assert.ok(lines[0]!.includes("pi dashboard"));
		assert.ok(lines[1]!.includes("1 Agents"));
		assert.ok(lines[1]!.includes("2 Activity"));
		assert.ok(lines[1]!.includes("5 Help"));
		assert.ok(lines.at(-2)!.includes("q quit"));
		assert.ok(lines.at(-2)!.includes("? help"));
	});

	it("renders one card per manager plus nested sub-agent and swarm tiles", () => {
		const { app } = makeApp();
		const text = frame(app).join("\n");
		assert.ok(text.includes("orchestrator"));
		assert.ok(text.includes("solo-writer"));
		assert.ok(text.includes("sub-agents"));
		assert.ok(text.includes("1 agent"));
		assert.ok(text.includes("review pass"));
	});

	it("denotes an idle agent", () => {
		const { app } = makeApp([OTHER], []);
		const text = frame(app).join("\n");
		assert.ok(text.includes("IDLE"));
		assert.ok(/idle \d+[sm]/.test(text));
	});

	it("shows the provider and model on every card", () => {
		const { app } = makeApp();
		const text = frame(app).join("\n");
		assert.ok(text.includes("tokenfactory · glm-5.3"));
	});

	it("shows terminal sessions discovered by chat on the Agents page", () => {
		const dir = tempDir();
		writeState(dir, []);
		const app = new App({
			dir,
			store: new DashboardStore({ dir, reap: false }),
			theme,
			ttlMs: 60_000,
			intervalMs: 1_000,
			chat: {
				enabled: true,
				host: "manual",
				external: true,
				discover: () => [
					{
						id: "pi:terminal-agents",
						kind: "session",
						name: "terminal work",
						cwd: "/work/project",
						provider: "idunno",
						model: "kimi-k3",
						status: "busy",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						pid: process.pid,
						tty: "pts/8",
						records: [
							{
								v: 1,
								seq: 1,
								ts: new Date().toISOString(),
								k: "user",
								text: "refactor the parser",
							},
							{
								v: 1,
								seq: 2,
								ts: new Date().toISOString(),
								k: "assistant",
								text: "Looking at the tokenizer now",
							},
						],
						offset: 10,
						prompts: 1,
						turns: 1,
					},
				],
			},
		});
		app.reload();
		const text = frame(app).join("\n");
		assert.match(text, /terminal work/);
		assert.match(text, /interactive \(terminal\)|kimi-k3/);
		assert.match(text, /Looking at the tokenizer/);
	});

	it("shows an empty state with instructions", () => {
		const { app } = makeApp([], []);
		const text = frame(app).join("\n");
		assert.ok(text.includes("No agent sessions"));
		assert.ok(text.includes("pi-dashboard"));
	});

	it("counts busy, idle, error and stale sessions in the header", () => {		const { app } = makeApp(
			[
				ORCH,
				snapshot({ sessionKey: "idle000001", name: "idle-one", status: "idle" }),
				snapshot({ sessionKey: "err0000001", name: "err-one", status: "error" }),
			],
			[],
		);
		const header = frame(app)[0]!;
		assert.ok(header.includes("1 busy"), header);
		assert.ok(header.includes("1 idle"), header);
		assert.ok(header.includes("1 error"), header);
	});
});

describe("navigation", () => {
	it("moves the selection between tiles", () => {
		const { app } = makeApp();
		assert.equal(app.selection, "orch000001");
		press(app, { name: "right" });
		assert.equal(app.selection, "other00001");
		press(app, { name: "left" });
		assert.equal(app.selection, "orch000001");
	});

	it("clamps at the ends instead of wrapping", () => {
		const { app } = makeApp();
		press(app, { name: "left" });
		assert.equal(app.selection, "orch000001");
		press(app, { name: "end" });
		assert.equal(app.selection, "other00001");
		press(app, { name: "right" });
		assert.equal(app.selection, "other00001");
	});

	it("opens the detail page on enter and returns on escape", () => {
		const { app } = makeApp();
		press(app, { name: "enter" });
		let text = frame(app).join("\n");
		assert.ok(text.includes("detail · orchestrator"), text.slice(0, 400));
		assert.ok(text.includes("session"));
		assert.ok(text.includes("heartbeat"));
		assert.ok(text.includes("sub-agents (1)"));

		press(app, { name: "esc" });
		text = frame(app).join("\n");
		assert.ok(!text.includes("detail · orchestrator"));
		assert.ok(text.includes("1 Agents"));
	});

	it("switches pages by number and by tab", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "2" });
		assert.ok(frame(app).join("\n").includes("newest first"));
		press(app, { name: "char", ch: "5" });
		assert.ok(frame(app).join("\n").includes("Reading the tiles"));
		press(app, { name: "tab" });
		assert.ok(frame(app).join("\n").includes("Agents"));
		press(app, { name: "tab", shift: true });
		assert.ok(frame(app).join("\n").includes("Reading the tiles"));
	});

	it("filters the grid and clears the filter", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "/" });
		for (const ch of "solo") press(app, { name: "char", ch });
		press(app, { name: "enter" });
		const text = frame(app).join("\n");
		assert.ok(text.includes("filter “solo”"), text.slice(0, 300));
		assert.ok(text.includes("solo-writer"));
		assert.ok(!text.includes("orchestrator"));

		press(app, { name: "esc" });
		assert.ok(frame(app).join("\n").includes("orchestrator"));
	});

	it("cancels a filter with escape", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "/" });
		press(app, { name: "char", ch: "x" });
		press(app, { name: "esc" });
		assert.equal(app.filter, "");
		assert.ok(frame(app).join("\n").includes("filter cancelled"));
	});

	it("moves the filter caret instead of deleting back to it", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "/" });
		for (const ch of "solo") press(app, { name: "char", ch });
		press(app, { name: "left" });
		press(app, { name: "char", ch: "X" });
		assert.equal(app.filter, "solXo", "typing inserts at the caret");
		press(app, { name: "home" });
		press(app, { name: "char", ch: ">" });
		assert.equal(app.filter, ">solXo");
		press(app, { name: "pgdn" });
		press(app, { name: "char", ch: "!" });
		assert.equal(app.filter, ">solXo!", "page down reaches the end");
		press(app, { name: "backspace" });
		assert.equal(app.filter, ">solXo");
	});

	it("cycles the sort mode with s", () => {
		const { app } = makeApp();
		assert.equal(app.sort, "spawn");
		press(app, { name: "char", ch: "s" });
		assert.equal(app.sort, "busy");
		press(app, { name: "char", ch: "s" });
		assert.equal(app.sort, "name");
		press(app, { name: "char", ch: "s" });
		assert.equal(app.sort, "spawn");
	});

	it("toggles pause and reports it in the frame", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "p" });
		assert.equal(app.paused, true);
		const lines = frame(app);
		assert.ok(lines[1]!.includes("PAUSED"));
		assert.ok(lines.at(-1)!.includes("paused"));
	});

	it("shows a message in the status line", () => {
		const { app } = makeApp();
		app.notify("hello there");
		assert.ok(frame(app).at(-1)!.includes("hello there"));
	});

	it("scrolls long pages with the arrow keys", () => {
		const { app } = makeApp();
		press(app, { name: "char", ch: "5" });
		// The help page grows as the app does, so page down until the view stops
		// moving rather than assuming one press reaches the end.
		let before = "";
		for (let i = 0; i < 12; i++) {
			before = frame(app).join("\n");
			press(app, { name: "pgdn" });
			if (frame(app).join("\n") === before) break;
		}
		assert.ok(frame(app).join("\n").includes("Extending"), "pgdn should reach the bottom of the help page");
	});

	it("ignores unknown keys", () => {
		const { app } = makeApp();
		const before = frame(app).join("\n");
		press(app, { name: "char", ch: "\u0000" });
		assert.equal(frame(app).join("\n"), before);
	});
});

describe("live loop", () => {
	it("quits on q, restores the terminal, and resolves run()", async () => {
		const { app, store } = makeApp();
		const out = new FakeOut();
		const input = new FakeIn();
		const screen = new Screen({ out, input });
		const appWithScreen = new App({
			dir: store.dir,
			store,
			theme,
			screen,
			ttlMs: 60_000,
			intervalMs: 1_000,
			tickMs: 50,
		});

		const running = appWithScreen.run();
		await new Promise((r) => setTimeout(r, 80));
		assert.ok(out.text.includes("pi dashboard"), "the first frame is drawn on start");
		assert.equal(input.raw, true, "the terminal is put in raw mode");
		assert.ok(out.text.includes("\u001b[?1049h"), "the alternate screen is entered");

		input.emit("data", Buffer.from("q"));
		await running;

		assert.equal(input.raw, false, "raw mode is restored");
		assert.ok(out.text.includes("\u001b[?1049l"), "the alternate screen is left");
		assert.ok(out.text.includes("\u001b[?25h"), "the cursor is shown again");
		// timers must be gone: no further writes after a tick
		const settled = out.text.length;
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(out.text.length, settled);
		void app;
	});

	it("picks up a new session while running", async () => {
		const dir = tempDir();
		writeState(dir, []);
		const store = new DashboardStore({ dir, reap: false, pollMs: 50 });
		const out = new FakeOut();
		const input = new FakeIn();
		const screen = new Screen({ out, input });
		const running = new App({
			dir,
			store,
			theme,
			screen,
			// Keep discovery (and the host) out of this timing test: it is about
			// the snapshot interval, not chat tabs.
			chat: { enabled: false, host: "manual" },
			ttlMs: 60_000,
			intervalMs: 200,
			tickMs: 50,
		}).run();

		await new Promise((r) => setTimeout(r, 60));
		assert.ok(out.text.includes("No agent sessions"));

		writeState(dir, [snapshot({ sessionKey: "late000001", name: "late-agent" })]);
		const deadline = Date.now() + 3_000;
		while (!out.text.includes("late-agent") && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(out.text.includes("late-agent"), "the new session should appear without a restart");

		input.emit("data", Buffer.from("q"));
		await running;
	});

	it("removes a session that closes cleanly after the grace window", () => {
		const dir = tempDir();
		const closed = (endedAt: number) =>
			snapshot({
				sessionKey: "gone000001",
				name: "closing-agent",
				status: "ended",
				endedAt: new Date(endedAt).toISOString(),
				updatedAt: new Date(endedAt).toISOString(),
			});

		writeState(dir, [closed(Date.now() - 1_000)]);
		const store = new DashboardStore({ dir, reap: false, endedGraceMs: 30_000 });
		const app = new App({ dir, store, theme, ttlMs: 60_000, intervalMs: 1_000 });
		assert.ok(frame(app).join("\n").includes("CLOSED"), "a just-closed agent is shown as closed");

		// The same session, now long past the grace window.
		writeState(dir, [closed(Date.now() - 120_000)]);
		app.reload();
		assert.ok(!frame(app).join("\n").includes("closing-agent"), "it should fade out after the grace window");
	});

	it("repaints a key in the same turn and coalesces a burst into one frame", async () => {
		const { store } = makeApp();
		const out = new FakeOut();
		const screen = new Screen({ out, input: new FakeIn() });
		const app = new App({
			dir: store.dir,
			store,
			theme,
			screen,
			ttlMs: 60_000,
			intervalMs: 60_000,
			tickMs: 60_000, // no timer can be responsible for the repaint in this test
			chat: { enabled: false, host: "manual" },
		});

		let renders = 0;
		const paint = screen.render.bind(screen);
		screen.render = (lines: string[]): void => {
			renders += 1;
			paint(lines);
		};

		// Two keys arriving in one input chunk must produce one frame, painted as a
		// microtask rather than left for the next tick.
		app.handleKey({ name: "char", ch: "/" });
		app.handleKey({ name: "char", ch: "x" });
		await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
		assert.equal(renders, 1, "both keys are painted by a single frame");
		assert.ok(out.text.includes("filter: x"), "the typed filter is on screen");

		// A later keystroke gets its own immediate frame, still without a tick.
		app.handleKey({ name: "char", ch: "y" });
		await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
		assert.equal(renders, 2);
		assert.ok(out.text.includes("filter: xy"));
	});
});

describe("swarm pages", () => {
	const NAMED = swarm({
		swarmKey: "swnamed001",
		ownerSessionKey: "orch000001",
		label: "review pass",
		status: "running",
		count: 2,
		members: [{ name: "scraper", sessionKey: "child0000a" }, { name: "ghost" }],
	});
	const FINISHED = swarm({
		swarmKey: "swdone0001",
		ownerSessionKey: "orch000001",
		label: "shipped group",
		status: "done",
		count: 1,
	});

	function makeSwarmApp() {
		return makeApp([ORCH, CHILD, OTHER], [NAMED, FINISHED]).app;
	}

	it("lists declared swarms with their live member rows", () => {
		const app = makeSwarmApp();
		press(app, { name: "char", ch: "3" });
		const text = frame(app).join("\n");
		assert.ok(text.includes("review pass"), text.slice(0, 400));
		assert.ok(text.includes("2 swarms"));
		assert.ok(text.includes("scraper"), "the linked member should be named");
		assert.ok(text.includes("ghost"), "an unlinked member is still listed");
		assert.ok(text.includes("all statuses"), text.slice(0, 200));
	});

	it("filters by status with f and clears it with escape", () => {
		const app = makeSwarmApp();
		press(app, { name: "char", ch: "3" });
		press(app, { name: "char", ch: "f" });
		assert.equal(app.swarmFilter, "running");
		let text = frame(app).join("\n");
		assert.ok(text.includes("review pass"));
		assert.ok(!text.includes("shipped group"));
		assert.ok(text.includes("filter: running"));

		press(app, { name: "char", ch: "f" }); // planned — nothing matches
		text = frame(app).join("\n");
		assert.ok(text.includes("No swarm is"), text.slice(0, 300));

		press(app, { name: "esc" });
		assert.equal(app.swarmFilter, "all");
		assert.ok(frame(app).join("\n").includes("shipped group"));
	});

	it("opens a swarm's members on enter and comes back on escape", () => {
		const app = makeSwarmApp();
		press(app, { name: "char", ch: "3" });
		press(app, { name: "enter" });
		let text = frame(app).join("\n");
		assert.ok(text.includes("swarm · review pass"), text.slice(0, 300));
		assert.ok(text.includes("linked to a live session"));
		assert.ok(text.includes("linked by key"), "the detail page says how the member was matched");
		assert.ok(text.includes("no live session for this member"), "and is honest about the ones it cannot match");

		press(app, { name: "esc" });
		text = frame(app).join("\n");
		assert.ok(text.includes("2 swarms"), "escape returns to the index");
	});

	it("moves between swarms on the detail page", () => {
		const app = makeSwarmApp();
		press(app, { name: "char", ch: "3" });
		press(app, { name: "enter" });
		press(app, { name: "down" });
		const text = frame(app).join("\n");
		assert.ok(text.includes("swarm · shipped group"), text.slice(0, 300));
	});

	it("opens the owning session with o", () => {
		const app = makeSwarmApp();
		press(app, { name: "char", ch: "3" });
		press(app, { name: "char", ch: "o" });
		assert.ok(frame(app).join("\n").includes("detail · orchestrator"));
	});
});
