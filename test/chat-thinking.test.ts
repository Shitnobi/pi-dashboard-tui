/** Qwen4 per-chat thinking picker: model detection, status display, and commands. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App } from "../src/app.ts";
import { takeCommands } from "../src/chat/protocol.ts";
import { isQwen4Model, qwen4ThinkingFromStatus } from "../src/chat/thinking.ts";
import type { Key } from "../src/keys.ts";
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

function lines(a: App, width = 120, height = 30): string[] {
	return a.renderFrame(width, height).lines.map((line) => stripAnsi(line));
}

function press(a: App, key: Key | string): void {
	a.handleKey(typeof key === "string" ? { name: "char", ch: key } : key);
}

describe("Qwen4 thinking helpers", () => {
	it("recognises qwen4 tags without matching qwen3.8", () => {
		assert.equal(isQwen4Model("qwen4:35b-a3b-nvfp4"), true);
		assert.equal(isQwen4Model("hf.co/someone/Qwen4-35B-GGUF:latest"), true);
		assert.equal(isQwen4Model("qwen3.8:27b"), false);
		assert.equal(isQwen4Model("glm-5.3"), false);
		assert.equal(isQwen4Model(undefined), false);
	});

	it("reads the extension status line", () => {
		assert.equal(qwen4ThinkingFromStatus("qwen4-think: high"), "high");
		assert.equal(qwen4ThinkingFromStatus("qwen4-think: default"), "default");
		assert.equal(qwen4ThinkingFromStatus("qwen4-think: xhigh"), "xhigh");
		assert.equal(qwen4ThinkingFromStatus(undefined), "default");
		assert.equal(qwen4ThinkingFromStatus("something else"), "default");
	});
});

describe("chat page: Qwen4 thinking picker", () => {
	it("shows the session level and sends a per-chat change", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, {
			name: "qwen session",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
			extensionStatuses: { "qwen4-think": "qwen4-think: high" },
		});
		const a = app(dir);
		a.chatBoard.refresh();

		assert.match(lines(a).join("\n"), /qwen4-think: high/, "the status line exposes the level");
		press(a, "T");
		assert.equal(a.chatBoard.thinkingPicker?.chatId, chat.id);
		const picker = lines(a).join("\n");
		assert.match(picker, /Qwen4 thinking/);
		assert.match(picker, /● current/);
		assert.match(picker, /xhigh/);

		// Current level is high; one row down is xhigh.
		press(a, { name: "down" });
		press(a, { name: "enter" });
		assert.equal(a.chatBoard.thinkingPicker, undefined);
		const [command] = takeCommands(dir, chat.id);
		assert.equal(command?.cmd, "thinking");
		assert.equal((command as any)?.level, "xhigh");
	});

	it("can restore the model default", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, {
			name: "qwen session",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
			extensionStatuses: { "qwen4-think": "qwen4-think: xhigh" },
		});
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "T");
		// Current is xhigh (last row); wrap down to the default row.
		press(a, { name: "down" });
		press(a, { name: "enter" });
		const [command] = takeCommands(dir, chat.id);
		assert.equal(command?.cmd, "thinking");
		assert.equal((command as any)?.level, "default");
	});

	it("refuses non-Qwen4 chats", () => {
		const dir = tempDir();
		writeState(dir);
		seedChat(dir, { name: "glm chat", provider: "idunno", model: "glm-5.3" });
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "T");
		assert.equal(a.chatBoard.thinkingPicker, undefined);
		assert.match(lines(a).join("\n"), /only available for Qwen4/);
	});

	it("cancels with escape without writing a command", () => {
		const dir = tempDir();
		writeState(dir);
		const chat = seedChat(dir, {
			name: "qwen session",
			provider: "ollama",
			model: "qwen4:35b-a3b-nvfp4",
		});
		const a = app(dir);
		a.chatBoard.refresh();
		press(a, "T");
		assert.ok(a.chatBoard.thinkingPicker);
		press(a, { name: "esc" });
		assert.equal(a.chatBoard.thinkingPicker, undefined);
		assert.deepEqual(takeCommands(dir, chat.id), []);
	});
});