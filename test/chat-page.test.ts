/**
 * The Chat page: tab strip, transcript, input line, and the frame invariants it
 * has to respect at small terminal sizes.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App } from "../src/app.ts";
import { ChatBoard } from "../src/chat/board.ts";
import { chatPage, transcriptLines } from "../src/pages/chat.ts";
import { PAGES, TAB_PAGES, pageById, pageByShortcut } from "../src/pages/index.ts";
import type { Key } from "../src/keys.ts";
import { DashboardStore } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { tempDir, writeState, snapshot } from "./helpers.ts";
import { record, seedChat } from "./chatfixtures.ts";
import { appendRecord, readMeta, takeCommands, writeHostPresence, writeMeta } from "../src/chat/protocol.ts";

const theme = createTheme({ color: false });

function app(dir: string, over: Partial<ConstructorParameters<typeof App>[0]> = {}): App {
	const a = new App({
		dir,
		store: new DashboardStore({ dir, reap: false }),
		theme,
		color: false,
		ttlMs: 60_000,
		intervalMs: 1_000,
		chat: { enabled: true, host: "manual" },
		...over,
	});
	a.setPage("chat");
	return a;
}

function lines(a: App, width = 100, height = 30): string[] {
	return a.renderFrame(width, height).lines.map((l) => stripAnsi(l));
}

function press(a: App, key: Key | string): void {
	a.handleKey(typeof key === "string" ? { name: "char", ch: key } : key);
}

describe("chat page registration", () => {
	it("is the first tab, with a shortcut and a footer", () => {
		assert.equal(TAB_PAGES[0]!.id, "chat");
		assert.equal(pageByShortcut(PAGES, "c")?.id, "chat");
		assert.ok(pageById(PAGES, "chat"));
		assert.ok(chatPage.footer && chatPage.footer.length > 0);
		assert.ok(chatPage.help && chatPage.help.length > 0);
	});
});

describe("chat page: empty state", () => {
	it("says how a chat starts instead of showing an empty box", () => {
		const dir = tempDir();
		writeState(dir);
		const text = lines(app(dir)).join("\n");
		assert.match(text, /No chats yet/);
		assert.match(text, /real pi/);
		assert.match(text, /starts with the first message/);
	});

	it("keeps the frame exactly the requested size, borders closed", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir);
		for (const [w, h] of [
			[60, 20],
			[80, 24],
			[120, 40],
		] as const) {
			const frame = a.renderFrame(w, h).lines;
			assert.equal(frame.length, h);
			for (const line of frame) assert.ok(visibleWidth(line) <= w, `w=${w}: ${stripAnsi(line)}`);
			assert.ok(a.renderFrame(w, h).width === w);
		}
	});
});

describe("chat page: a conversation", () => {
	function seeded(width = 100) {
		const dir = tempDir();
		writeState(dir);
		const meta = seedChat(
			dir,
			{ name: "fix the launcher", model: "glm-5.3", status: "idle", prompts: 2, turns: 1 },
			[
				record(1, { k: "user", text: "why does the launcher fail?" }),
				record(2, { k: "assistant", text: "Because PATH has no node in a login shell." }),
				record(3, { k: "tool", id: "t1", name: "bash", args: "npm test", status: "start" }),
				record(4, { k: "tool", id: "t1", name: "bash", status: "end", result: "219 passing" }),
				record(5, { k: "note", level: "warn", text: "compacting…" }),
			],
		);
		const a = app(dir);
		a.chatBoard.refresh();
		return { dir, meta, a, text: lines(a, width, 30) };
	}

	it("shows the tab, the transcript and the input line", () => {
		const { a, text } = seeded();
		const body = text.join("\n");
		assert.match(body, /fix the launcher/, "the tab is named");
		assert.match(body, /why does the launcher fail\?/);
		assert.match(body, /Because PATH has no node/);
		assert.match(body, /bash/, "the tool call is shown");
		assert.match(body, /219 passing/);
		assert.match(body, /compacting/);
		assert.match(body, /glm-5\.3/, "the status line names the model");
		assert.ok(body.includes("›"), "there is an input line");
		assert.ok(
			text.some((line) => line.includes("follow")),
			"the footer lists the keys",
		);
		assert.equal(a.chatBoard.hostLive, false);
	});

	it("draws a working chat's tab in the busy orange", () => {
		const dir = tempDir();
		writeState(dir);
		const busy = seedChat(dir, { name: "busy chat", status: "busy" });
		const idle = seedChat(dir, { name: "idle chat", status: "idle" });
		const color = createTheme({ color: true });
		const a = new App({
			dir,
			store: new DashboardStore({ dir, reap: false }),
			theme: color,
			color: true,
			ttlMs: 60_000,
			intervalMs: 1_000,
			chat: { enabled: true, host: "manual" },
		});
		a.setPage("chat");
		a.chatBoard.refresh();
		// Select the idle chat so the busy one exercises the non-selected style.
		a.chatBoard.selection = idle.id;
		const tab = a
			.renderFrame(120, 30)
			.lines.find((line) => stripAnsi(line).includes("busy chat") && stripAnsi(line).includes("idle chat"));
		assert.ok(tab, "the busy tab is on the strip");
		assert.ok(tab.includes("\u001b[38;5;214m ● busy chat \u001b[0m"), "busy tabs use the 256-colour orange");

		// Selecting the busy tab keeps the cursor's reverse video on top of orange.
		a.chatBoard.selection = busy.id;
		const selected = a
			.renderFrame(120, 30)
			.lines.find((line) => stripAnsi(line).includes("busy chat") && stripAnsi(line).includes("idle chat"));
		assert.ok(selected?.includes("\u001b[7;38;5;214m ● busy chat \u001b[0m"), "selected busy tabs stay orange");
	});

	it("labels the speakers so a long transcript stays readable", () => {
		const { text } = seeded();
		const body = text.join("\n");
		assert.match(body, /▸ you/);
		assert.match(body, /● pi/);
	});

	it("draws the input line only while typing", () => {
		const { a } = seeded();
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, true);
		press(a, "h");
		press(a, "i");
		const body = lines(a).join("\n");
		assert.match(body, /› hi/, "the draft and the cursor are visible");
		assert.equal(lines(a).filter((l) => /› hi/.test(l)).length, 1, "the input line is not duplicated");
	});

	it("shows queued mid-inference prompts above the input, not in the transcript", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(
			dir,
			{
				name: "queued",
				status: "busy",
				pending: {
					steering: ["check the launcher"],
					followUp: ["then summarise"],
					updatedAt: new Date().toISOString(),
				},
			},
			[record(1, { k: "user", text: "start" }), record(2, { k: "assistant", text: "working" })],
		);
		const a = app(dir);
		a.chatBoard.refresh();
		const text = lines(a, 100, 30);
		const joined = text.join("\n");
		assert.match(joined, /⏳ steer › check the launcher/);
		assert.match(joined, /⏳ after › then summarise/);
		assert.match(joined, /2 queued/);
		const steer = text.findIndex((line) => line.includes("⏳ steer"));
		const input = text.findIndex((line) => line.trimStart().startsWith("›"));
		assert.ok(steer >= 0 && steer < input, "the queue sits above the draft");
		assert.equal(
			text.filter((line) => line.includes("check the launcher")).length,
			1,
			"it is not also a transcript record",
		);
		for (const [w, h] of [[60, 14], [80, 20]] as const) {
			const frame = a.renderFrame(w, h);
			assert.equal(frame.lines.length, h);
			for (const line of frame.lines) assert.ok(visibleWidth(line) <= w);
			assert.ok(frame.lines.some((line) => stripAnsi(line).includes("steer")), `queued line fits at ${w}x${h}`);
		}
	});

	it("moves the caret with the arrows instead of deleting text", () => {
		const { a } = seeded();
		press(a, { name: "enter" });
		for (const ch of "abc") press(a, ch);
		press(a, { name: "left" });
		press(a, "X");
		assert.equal(a.chatBoard.draft, "abXc", "the character is inserted at the caret");
		assert.match(lines(a).join("\n"), /abX▏c/, "the caret is drawn where it is, not only at the end");

		press(a, { name: "left" });
		press(a, { name: "backspace" });
		assert.equal(a.chatBoard.draft, "aXc", "backspace deletes behind the caret");
		press(a, { name: "home" });
		press(a, { name: "delete" });
		assert.equal(a.chatBoard.draft, "Xc", "delete removes at the caret");
		press(a, { name: "end" });
		press(a, "Z");
		assert.equal(a.chatBoard.draft, "XcZ");
	});

	it("navigates a wrapped draft with ↑↓ and pgup/pgdn without changing it", () => {
		const { a } = seeded();
		a.renderFrame(40, 24);
		press(a, { name: "enter" });
		a.chatBoard.draft = "one two three four five six seven eight nine ten eleven twelve";
		a.chatBoard.draftCaret = undefined;
		const draft = a.chatBoard.draft;

		press(a, { name: "pgup" });
		assert.equal(a.chatBoard.draft, draft, "page up never edits the draft");
		assert.ok((a.chatBoard.draftCaret ?? draft.length) < draft.length, "the caret moved up");
		const upper = a.chatBoard.draftCaret;

		press(a, { name: "down" });
		assert.equal(a.chatBoard.draft, draft);
		assert.ok((a.chatBoard.draftCaret ?? 0) > (upper ?? 0), "the caret moved down a wrapped row");

		press(a, { name: "pgdn" });
		assert.equal(a.chatBoard.draft, draft);
		assert.equal(a.chatBoard.draftCaret, draft.length, "page down reaches the end of the draft");
	});

	it("grows the input box by a row per wrapped line, keeping the whole draft", () => {
		const { a } = seeded();
		const before = a.renderFrame(60, 24);
		press(a, { name: "enter" });
		const oneRow = a.renderFrame(60, 24);
		assert.equal(before.lines.length, 24);
		a.chatBoard.draft = `${"a".repeat(40)} ${"b".repeat(40)} ${"c".repeat(40)} ${"d".repeat(40)} tailmark`;
		const grown = a.renderFrame(60, 24);
		const text = grown.lines.map((line) => stripAnsi(line)).join("\n");
		// Removing the row prefixes and the hard-wrap boundary must recover the
		// whole draft: every character is on screen, not truncated.
		const compact = text.replace(/\s+/g, "");
		assert.ok(compact.includes(a.chatBoard.draft.replace(/\s+/g, "")), "the whole draft is visible");
		assert.ok(text.includes("tailmark"), "the last word is not split");
		assert.ok(grown.height === 24 && grown.lines.length === 24, "the frame still exactly fills the terminal");
		assert.ok(a.bodyHeight < 24 - 3 - 2 - 2, "the transcript gives rows back to the input box");
		assert.ok(text.includes("› aaaa"), "the first wrapped row carries the prompt marker");
		assert.ok(oneRow.lines.length === 24);
	});

	it("stays pinned to the end of the transcript as the input box grows", () => {
		const dir = tempDir();
		writeState(dir);
		const records = Array.from({ length: 40 }, (_, i) =>
			record(i + 1, { k: "assistant", text: `transcript line ${String(i).padStart(2, "0")}` }),
		);
		seedChat(dir, { name: "long transcript" }, records);
		const a = app(dir);
		a.chatBoard.refresh();
		a.chatBoard.follow = false;
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.follow, true, "typing re-anchors the transcript at its end");
		a.chatBoard.draft = `${"x".repeat(140)} tailmark`;
		const text = lines(a, 60, 20).join("\n");
		assert.match(text, /transcript line 39/, "the newest transcript line is still visible");
		assert.ok(text.replace(/\s+/g, "").includes(a.chatBoard.draft.replace(/\s+/g, "")), "the end of the draft is visible");
	});

	it("wraps long paragraphs instead of truncating them", () => {
		const dir = tempDir();
		writeState(dir);
		const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
		seedChat(dir, { name: "long" }, [record(1, { k: "assistant", text: long })]);
		const a = app(dir);
		a.chatBoard.refresh();
		const body = lines(a, 80, 40).join("\n");
		assert.match(body, /word0/);
		assert.match(body, /word39/, "the end of the paragraph survives");
	});

	it("marks a chat whose host died instead of pretending it is idle", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { status: "busy", hostPid: 0 });
		const a = app(dir);
		a.chatBoard.refresh();
		assert.match(lines(a).join("\n"), /orphaned/);
	});

	it("opens at the newest lines instead of the beginning", () => {
		const dir = tempDir();
		writeState(dir);
		const records = Array.from({ length: 250 }, (_, i) =>
			record(i + 1, { k: "user", text: i === 0 ? "first-line" : i === 249 ? "last-line" : `row ${i + 1}` }),
		);
		seedChat(dir, { name: "long chat" }, records);
		const a = app(dir);
		a.chatBoard.refresh();
		const body = lines(a, 100, 30).join("\n");
		assert.match(body, /last-line/, "the newest record is on screen");
		assert.doesNotMatch(body, /first-line/, "the beginning is not loaded");
	});

	it("loads 100 older lines only after scrolling to the top", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(
			dir,
			{ name: "long chat" },
			Array.from({ length: 250 }, (_, i) => record(i + 1, { k: "user", text: `row ${i + 1}` })),
		);
		const a = app(dir);
		a.chatBoard.refresh();
		a.renderFrame(100, 30);
		assert.equal(a.chatBoard.selected()!.tail.records.length, 100);

		// Walk up to the top of the loaded window: nothing older is read yet.
		for (let i = 0; i < 2000 && a.scrollTop > 0; i++) press(a, { name: "up" });
		assert.equal(a.scrollTop, 0);
		assert.equal(a.chatBoard.selected()!.tail.records.length, 100, "no eager loading");

		press(a, { name: "up" });
		assert.equal(a.chatBoard.selected()!.tail.records.length, 200, "one page of older lines loads");
		assert.ok(a.scrollTop > 0, "the viewport stays where the user was reading");
	});

	it("follows a new line even after the user scrolled up", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, { name: "live" }, [record(1, { k: "assistant", text: "hello" })]);
		const a = app(dir);
		a.chatBoard.refresh();
		a.chatBoard.follow = false;
		appendRecord(dir, chat.id, record(2, { k: "assistant", text: "another line" }));
		a.chatBoard.refresh();
		assert.equal(a.chatBoard.follow, true, "new history re-enables following");
	});

	it("animates a progress bar with 1-5 dots while the selected chat is busy", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "working", status: "busy" }, [record(1, { k: "user", text: "do it" })]);
		const a = app(dir);
		a.chatBoard.refresh();
		for (let tick = 0; tick < 7; tick++) {
			a.tick = tick;
			const body = lines(a, 100, 30).join("\n");
			const dots = 1 + (tick % 5);
			assert.ok(body.includes(`working ${'.'.repeat(dots)}`), `tick ${tick} has ${dots} dots`);
		}
	});

	it("says when the running host is too old to know this build", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "old host", status: "idle" }, [record(1, { k: "user", text: "hello" })]);
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const a = app(dir);
		a.chatBoard.refresh();
		const text = lines(a, 120, 30).join("\n");
		assert.match(text, /old host v0\.4\.0/);
	});

	it("estimates a live speed when the old host cannot forward setStatus", () => {
		const dir = tempDir();
		writeState(dir);
		const start = 3_000_000;
		const realNow = Date.now;
		let now = start;
		Date.now = () => now;
		try {
			const meta = seedChat(dir, {
				name: "streaming",
				status: "busy",
				live: { text: "x".repeat(400), at: new Date(start).toISOString() },
			});
			writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
			const a = app(dir);
			a.chatBoard.refresh(start);
			assert.doesNotMatch(lines(a, 100, 30).join("\n"), /tok\/s/, "one sample has no rate yet");

			const next = readMeta(dir, meta.id)!;
			next.live = { text: "x".repeat(800), at: new Date(start + 250).toISOString() };
			writeMeta(dir, next);
			a.chatBoard.refresh(start + 250);
			now = start + 250;
			const text = lines(a, 100, 30).join("\n");
			assert.match(text, /⚡ ~400 tok\/s/);
			assert.match(text, /working \.+/, "the live stream still means working");
		} finally {
			Date.now = realNow;
		}
	});

	it("keeps a busy tab orange between tool calls on an old host", () => {
		const dir = tempDir();
		writeState(dir);
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "tool gap", status: "busy" }, [
			record(1, { k: "tool", id: "t1", name: "bash", status: "end", ts: old }),
		]);
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const a = new App({
			dir,
			store: new DashboardStore({ dir, reap: false }),
			theme: createTheme({ color: true }),
			color: true,
			ttlMs: 60_000,
			intervalMs: 1_000,
			chat: { enabled: true, host: "manual" },
		});
		a.setPage("chat");
		a.chatBoard.refresh();
		const tab = a.renderFrame(120, 30).lines.find((line) => stripAnsi(line).includes("● tool gap"));
		assert.ok(tab, "the busy tab is on the strip");
		assert.ok(tab!.includes("38;5;214"), "the working tab stays orange while the model reads the tool result");
		assert.match(stripAnsi(tab!), /● tool gap/);
	});

	it("keeps the Agents tile busy during the same tool gap", () => {
		const dir = tempDir();
		writeState(dir);
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "tool gap agent", status: "busy", piPid: process.pid }, [
			record(1, { k: "tool", id: "t1", name: "bash", status: "end", ts: old }),
		]);
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const a = app(dir);
		a.chatBoard.refresh();
		a.reload();
		a.setPage("agents");
		const body = lines(a, 140, 40).join("\n");
		assert.match(body, /tool gap agent/);
		assert.match(body, /BUSY/);
		assert.doesNotMatch(body, /IDLE/);
	});

	it("does not believe an old host's stale busy flag after the run ended", () => {
		const dir = tempDir();
		writeState(dir);
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "really idle", status: "busy" }, [
			record(1, { k: "assistant", text: "finished", ts: old }),
		]);
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const a = app(dir);
		a.chatBoard.refresh();
		const text = lines(a, 100, 30).join("\n");
		assert.doesNotMatch(text, /working \.+/);
		assert.match(text, /○ really idle/, "the tab mark says idle");
	});

	it("reserves the dot column so the status line does not shift", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "working", status: "busy" }, [record(1, { k: "user", text: "do it" })]);
		const a = app(dir);
		a.chatBoard.refresh();
		let column: number | undefined;
		for (let tick = 0; tick < 7; tick++) {
			a.tick = tick;
			const status = lines(a, 100, 30).find((line) => /working \.+/.test(line))!;
			const after = status.indexOf(" · ", status.indexOf("working"));
			assert.ok(after > 0, `tick ${tick} has a separator`);
			if (column === undefined) column = after;
			assert.equal(after, column, `tick ${tick} keeps the following text in one column`);
		}
	});

	it("shows the full thinking trace, even when the assistant wrote no text", () => {
		const dir = tempDir();
		writeState(dir);
		const thought =
			"first I read the store then I check the layout then I inspect the renderer " +
			"then I compare the widths then I verify the wrapping then I check the footer " +
			"then I run the tests then I write the summary";
		seedChat(dir, {}, [
			record(1, { k: "assistant", thinking: "look before calling the tool", text: undefined }),
			record(2, { k: "tool", id: "t1", name: "read", args: "src/layout.ts", status: "start" }),
			record(3, { k: "assistant", text: "The fix is in layout.", thinking: thought }),
		]);
		const a = app(dir);
		a.chatBoard.refresh();
		const rows = transcriptLines(a.chatBoard.selected()!, 80, theme).join("\n");
		assert.match(rows, /look before calling the tool/, "a thinking-only turn is not dropped");
		assert.match(rows, /The fix is in layout/);
		for (const phrase of ["first I read", "then I run the tests", "then I write the summary"]) {
			assert.ok(rows.includes(phrase), `full trace contains: ${phrase}`);
		}
	});

	it("renders thinking while it is still streaming", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, {
			status: "busy",
			liveThinking: { text: "weighing the alternatives before answering", at: new Date().toISOString() },
			live: { text: "partial answer", at: new Date().toISOString() },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		const body = lines(a).join("\n");
		assert.match(body, /weighing the alternatives before answering/);
		assert.match(body, /partial answer/);
	});

	it("folds tool calls into one row each", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, {}, [
			record(1, { k: "tool", id: "t1", name: "bash", args: "npm test", status: "start" }),
			record(2, { k: "tool", id: "t1", name: "bash", status: "end", result: "ok", durationMs: 1500 }),
		]);
		const a = app(dir);
		a.chatBoard.refresh();
		const view = a.chatBoard.selected()!;
		const rows = transcriptLines(view, 80, theme).join("\n");
		assert.equal(rows.match(/bash/g)?.length, 1, "one row, not two");
		assert.match(rows, /1\.5s/);
	});
});

describe("chat page: keys", () => {
	function two() {
		const dir = tempDir();
		writeState(dir);
		const a1 = seedChat(dir, { name: "first", createdAt: "2025-01-01T00:00:00.000Z" });
		const a2 = seedChat(dir, { name: "second", createdAt: "2025-01-02T00:00:00.000Z" });
		const a = app(dir);
		a.chatBoard.refresh();
		a.chatBoard.select(a1.id);
		return { dir, a, first: a1, second: a2 };
	}

	it("moves between tabs with the arrow keys and brackets", () => {
		const { a, first, second } = two();
		press(a, { name: "right" });
		assert.equal(a.chatBoard.selection, second.id);
		press(a, { name: "right" });
		assert.equal(a.chatBoard.selection, first.id, "wraps");
		press(a, "]");
		assert.equal(a.chatBoard.selection, second.id);
		press(a, "[" );
		assert.equal(a.chatBoard.selection, first.id);
	});

	it("turns following off when the user scrolls up", () => {
		const { a } = two();
		assert.equal(a.chatBoard.follow, true);
		press(a, { name: "up" });
		assert.equal(a.chatBoard.follow, false);
		press(a, "f");
		assert.equal(a.chatBoard.follow, true);
	});

	it("survives every key without throwing", () => {
		const { a } = two();
		const names: Key[] = [
			"up",
			"down",
			"left",
			"right",
			"pgup",
			"pgdn",
			"enter",
			"esc",
			"tab",
			"backspace",
			"delete",
			"home",
			"end",
		].map((name) => ({ name }) as Key);
		const chars: Key[] = ["a", "b", "n", "i", "f", "x", "1", "?", "/"].map((ch) => ({ name: "char", ch }));
		for (const key of [...names, ...chars, { name: "char", ch: "c", ctrl: true } as Key]) {
			assert.doesNotThrow(() => press(a, key), JSON.stringify(key));
			const frame = a.renderFrame(80, 24).lines;
			assert.equal(frame.length, 24);
		}
	});

	it("escape leaves the input line first, then the page", () => {
		const { a } = two();
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, true);
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.input, false);
		assert.equal(a.currentPageId, "chat", "still on the chat page");
		press(a, { name: "esc" });
		assert.equal(a.currentPageId, "agents");
	});

	it("switching pages closes the input line", () => {
		const { a } = two();
		press(a, { name: "enter" });
		a.setPage("agents");
		assert.equal(a.currentPageId, "agents");
		assert.equal(a.chatBoard.input, false, "the app ends input when the page changes");

		// And a digit pressed while typing is a character, not a page switch.
		press(a, "c");
		press(a, { name: "enter" });
		press(a, "2");
		assert.equal(a.currentPageId, "chat");
		assert.equal(a.chatBoard.draft, "2", "digits belong to the draft while typing");
	});

	it("c goes to the chat page from anywhere", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir);
		a.setPage("agents");
		press(a, "c");
		assert.equal(a.currentPageId, "chat");
	});

	it("does not let a chat key leak into the global bindings", () => {
		const { a } = two();
		press(a, "n");
		assert.equal(a.chatBoard.composing, true);
		assert.equal(a.paused, false, "p is not pressed, but the page consumed the key");
		assert.equal(a.currentPageId, "chat");
	});
});

describe("chat page: disabled and read-only", () => {
	it("explains that chat is off and refuses to type", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, { chat: { enabled: false, host: "manual" } });
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, false);
		assert.match(lines(a).join("\n"), /chat is off/);
	});

	it("a read-only dashboard can read a chat but not type into it", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "from elsewhere" }, [record(1, { k: "user", text: "hello" })]);
		const a = app(dir, { readOnly: true });
		a.chatBoard.refresh();
		assert.match(lines(a).join("\n"), /from elsewhere/, "the tab is readable");
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, false);
		assert.match(lines(a).join("\n"), /read-only/);
	});
});

describe("two dashboards on one state directory", () => {
	it("see the same tabs, and say how many are attached", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "shared", createdAt: "2025-01-01T00:00:00.000Z" });
		const local = app(dir);
		const remote = app(dir);
		// Both boards announce themselves the way App.run() would.
		const one = new ChatBoard({ dir, manage: true, autoHost: false, instanceId: "screen", role: "screen", cwd: dir, version: "0.5.0" });
		const two2 = new ChatBoard({ dir, manage: true, autoHost: false, instanceId: "tmux", role: "tmux", cwd: dir, version: "0.5.0" });
		one.start();
		two2.start();
		try {
			local.chatBoard.refresh();
			remote.chatBoard.refresh();
			assert.deepEqual(
				local.chatBoard.views.map((v) => v.meta.id),
				remote.chatBoard.views.map((v) => v.meta.id),
			);
			assert.equal(local.chatBoard.attached, 2);
			assert.match(lines(local).join("\n"), /2 dashboards/);
		} finally {
			one.stop();
			two2.stop();
		}
	});
});

describe("chat page: labels", () => {
	it("labels the selected tab from the input line", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, { name: "original name" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "l");
		assert.equal(a.chatBoard.input, true);
		for (const ch of "build parser") press(a, ch);
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, false);
		assert.equal(a.chatBoard.labels[chat.id], "build parser");
		const body = lines(a).join("\n");
		assert.match(body, /build parser/);
		assert.doesNotMatch(body, /original name/);
	});

	it("edits a label in the middle instead of deleting back to it", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, { name: "original name" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "l");
		for (const ch of "abc") press(a, ch);
		press(a, { name: "left" });
		press(a, "X");
		press(a, { name: "home" });
		press(a, { name: "pgdn" });
		press(a, "Z");
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.labels[chat.id], "abXcZ", "page down jumps to the end of a one-line label");
	});

	it("cancels a label edit without changing the tab", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, { name: "original name" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "l");
		press(a, "x");
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.labeling, undefined);
		assert.equal(a.chatBoard.input, false);
		assert.equal(a.chatBoard.labels[chat.id], undefined);
		assert.match(lines(a).join("\n"), /original name/);
	});
	it("shows a chat tab's label on the Agents page, not the reporter's name", () => {
		const dir = tempDir();
		writeState(dir, [
			snapshot({
				pid: 4242,
				name: "reporter name",
				sessionKey: "aaaa000001",
				sessionFile: "/sessions/labelled.jsonl",
				status: "idle",
			}),
		]);
		seedChat(dir, { name: "chat name", piPid: 4242, status: "idle" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "l");
		for (const ch of "readable tab") press(a, ch);
		press(a, { name: "enter" });
		a.reload();
		a.setPage("agents");
		const body = lines(a).join("\n");
		assert.match(body, /readable tab/);
		assert.doesNotMatch(body, /reporter name/);
	});
});

describe("chat page: resuming an old session", () => {
	it("lists old sessions and cancels with escape", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				resumeLister: () => [
					{
						file: "/tmp/old.jsonl",
						sessionId: "old",
						name: "fix the launcher",
						cwd: "/tmp/project",
						createdAt: "2025-01-01T00:00:00.000Z",
						updatedAt: "2025-01-02T03:04:00.000Z",
						provider: "idunno",
						model: "glm-5.3",
					},
				],
			},
		});
		press(a, "R");
		let text = lines(a, 100, 30).join("\n");
		assert.match(text, /Resume which old pi session/);
		assert.match(text, /fix the launcher/);
		assert.match(text, /2025-01-02 03:04/);

		press(a, { name: "esc" });
		assert.equal(a.chatBoard.resume, undefined);
		text = lines(a, 100, 30).join("\n");
		assert.doesNotMatch(text, /Resume which old pi session/);
	});

	it("shows the dashboard's label for an old session it already named", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				resumeLister: () => [
					{
						file: "/tmp/labelled.jsonl",
						sessionId: "labelled",
						name: "first prompt",
						label: "dashboard name",
						cwd: "/tmp/project",
						createdAt: "2025-01-01T00:00:00.000Z",
						updatedAt: "2025-01-02T03:04:00.000Z",
					},
				],
			},
		});
		press(a, "R");
		const text = lines(a, 100, 30).join("\n");
		assert.match(text, /dashboard name/);
		assert.doesNotMatch(text, /first prompt/);
		assert.match(text, /resume: dashboard name/, "the footer names the same session");
	});
});

describe("chat page: extension status", () => {
	it("shows the tokens-per-second plugin's live and final speed", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, {
			name: "speed test",
			status: "busy",
			extensionStatuses: { "tokens-per-second": "⚡ ~275 tok/s" },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		assert.match(lines(a, 140).join("\n"), /⚡ ~275 tok\/s/);

		// A newer status must change the chat fingerprint, or the live number
		// would sit in meta while the screen stayed stale.
		const fingerprint = (a as any).chatFingerprint();
		writeMeta(dir, {
			...chat,
			status: "busy",
			extensionStatuses: { "tokens-per-second": "⚡ 273 tok/s · 38 tok in 0.1s" },
		});
		a.chatBoard.refresh();
		assert.notEqual((a as any).chatFingerprint(), fingerprint);
		assert.match(lines(a, 140).join("\n"), /⚡ 273 tok\/s/);
	});
});

describe("chat page: plugin inspector", () => {
	it("lists each open chat's loaded plugins and navigates between chats", () => {
		const dir = tempDir();
		writeState(dir);
		const first = seedChat(dir, {
			name: "first chat",
			status: "idle",
			createdAt: "2025-01-01T00:00:00.000Z",
			extensions: [
				{ name: "pi-knowledge", commands: ["kb", "kb-render"], scope: "user" },
				{ name: "pi-memory", commands: ["memory"], scope: "user" },
			],
			extensionStatuses: { "qwen4-think": "qwen4-think: low" },
		});
		const second = seedChat(dir, {
			name: "second chat",
			status: "idle",
			createdAt: "2025-01-02T00:00:00.000Z",
			extensions: [{ name: "pi-shepherd", commands: ["shepherd"] }],
		});
		const a = app(dir);
		a.chatBoard.refresh();
		assert.equal(a.chatBoard.selection, second.id, "newest chat starts selected");
		press(a, "p");
		assert.ok(a.chatBoard.pluginsPicker);
		let body = lines(a, 120, 40).join("\n");
		assert.match(body, /Plugins in open chat sessions/);
		assert.match(body, /first chat/);
		assert.match(body, /second chat/);
		assert.match(body, /pi-shepherd \(shepherd\)/);

		press(a, { name: "up" });
		body = lines(a, 120, 40).join("\n");
		assert.match(body, /pi-knowledge \(kb, kb-render\)/);
		assert.match(body, /pi-memory \(memory\)/);
		assert.match(body, /status: qwen4-think=qwen4-think: low/);
		assert.doesNotMatch(body, /pi-shepherd/);

		press(a, { name: "enter" });
		assert.equal(a.chatBoard.pluginsPicker, undefined);
		assert.equal(a.chatBoard.selection, first.id, "enter selects the inspected chat");
	});

	it("explains when a chat has not reported its plugin list yet and closes with escape", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "old host chat", status: "idle" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "p");
		assert.match(lines(a).join("\n"), /no plugin list reported yet/);
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.pluginsPicker, undefined);
		assert.equal(a.currentPageId, "chat");
	});
});

describe("chat page: model chooser", () => {
	it("appears when a new chat is started, before the input line", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				modelChoices: [
					{ label: "pi default", hint: "idunno/glm-5.3" },
					{ provider: "idunno", model: "glm-5.3", label: "idunno/glm-5.3" },
				],
			},
		});
		press(a, "n");
		const body = lines(a).join("\n");
		assert.match(body, /which model/);
		assert.match(body, /pi default/);
		assert.match(body, /idunno\/glm-5\.3/, "the choices are listed");
		assert.equal(a.chatBoard.input, false, "typing waits");

		press(a, { name: "down" });
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, true, "enter starts the input line");
		press(a, "h");
		press(a, "i");
		assert.match(lines(a).join("\n"), /› hi/);
	});

	it("switches the selected chat's model from its tab", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, { name: "switch me", provider: "idunno", model: "glm-5.3" });
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				modelChoices: [
					{ provider: "idunno", model: "glm-5.3", label: "idunno/glm-5.3" },
					{ provider: "idunno", model: "kimi-k3", label: "idunno/kimi-k3" },
				],
			},
		});
		a.chatBoard.refresh();
		press(a, "m");
		assert.equal(a.chatBoard.picker?.mode, "switch");
		assert.match(lines(a).join("\n"), /Switch this chat to which model/);
		assert.equal(a.chatBoard.input, false, "the input line is not opened");

		press(a, { name: "down" });
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.picker, undefined);
		const [command] = takeCommands(dir, chat.id);
		assert.equal(command?.cmd, "model");
		assert.equal((command as any)?.provider, "idunno");
		assert.equal((command as any)?.model, "kimi-k3");
	});

	it("refuses to switch a terminal session's model before takeover", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				external: true,
				modelChoices: [{ provider: "idunno", model: "glm-5.3", label: "idunno/glm-5.3" }],
				discover: () => [
					{
						id: "pi:model-terminal",
						kind: "session",
						name: "terminal",
						cwd: "/tmp",
						status: "idle",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						pid: 4321,
						tty: "pts/3",
						records: [record(1, { k: "user", text: "hi" })],
						offset: 0,
						prompts: 1,
						turns: 0,
					},
				],
			},
		});
		a.chatBoard.refresh();
		press(a, "m");
		assert.equal(a.chatBoard.picker, undefined);
		assert.match(lines(a).join("\n"), /another terminal/);
	});

	it("cancels on escape without starting a chat", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, { chat: { enabled: true, host: "manual", modelChoices: [{ label: "pi default" }] } });
		press(a, "n");
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.picker, undefined);
		assert.equal(a.chatBoard.input, false);
		assert.equal(a.currentPageId, "chat", "escape closed the chooser, not the page");
	});
});

describe("chat page: sessions from other terminals", () => {
	it("lists them with a distinct mark and points at takeover", () => {
		const dir = tempDir();
		writeState(dir);
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				external: true,
				discover: () => [
					{
						id: "pi:elsewhere",
						kind: "session",
						name: "other terminal",
						cwd: "/work/project",
						provider: "idunno",
						model: "kimi-k3",
						status: "busy",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						pid: 4321,
						tty: "pts/5",
						records: [record(1, { k: "user", text: "from the terminal" }), record(2, { k: "assistant", text: "acknowledged" })],
						offset: 20,
						prompts: 1,
						turns: 1,
					},
				],
			},
		});
		a.chatBoard.refresh();
		const body = lines(a).join("\n");
		assert.match(body, /▣ other terminal/, "the external tab is marked");
		assert.match(body, /terminal session/);
		assert.match(body, /pts\/5/);
		assert.match(body, /kimi-k3/);
		assert.match(body, /from the terminal/);
		assert.match(body, /acknowledged/);
		assert.match(body, /press t to take over/);
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.input, false, "enter cannot type into it");
	});

	it("asks before taking over a terminal session", () => {
		const dir = tempDir();
		writeState(dir);
		let signals = 0;
		const a = app(dir, {
			chat: {
				enabled: true,
				host: "manual",
				external: true,
				discover: () => [
					{
						id: "pi:takeover-page",
						kind: "session",
						name: "terminal work",
						cwd: "/work/project",
						status: "idle",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						pid: 4242,
						startedMs: 111,
						tty: "pts/9",
						sessionFile: "/work/project/session.jsonl",
						records: [record(1, { k: "user", text: "from the terminal" })],
						offset: 10,
						prompts: 1,
						turns: 0,
					},
				],
				takeover: {
					alive: () => true,
					signal: () => {
						signals += 1;
						return "signaled";
					},
					history: () => ({
						records: [record(1, { k: "user", text: "first" })],
						prompts: 1,
						turns: 0,
						cwd: "/work/project",
						sessionId: "takeover-page",
					}),
				},
			},
		});
		a.chatBoard.refresh(1_000);
		press(a, "t");
		const body = lines(a).join("\n");
		assert.match(body, /Take over this terminal session/);
		assert.match(body, /stops the pi process/);
		assert.match(body, /y take over/);
		assert.equal(signals, 0, "confirmation is required before stopping anything");
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.takeover, undefined);
		assert.equal(a.currentPageId, "chat", "escape closed the panel, not the page");
	});
});
