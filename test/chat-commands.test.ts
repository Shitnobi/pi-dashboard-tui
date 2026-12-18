/**
 * Slash-command routing: the table that keeps pi's TUI-only commands out of the
 * model's input, plus the tiny extension that gives `/reload` a real handler.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	formatSessionStats,
	harnessCommandsPath,
	parseSlashCommand,
	routeSlashCommand,
} from "../src/chat/commands.ts";
import harnessCommands from "../src/chat/harness-commands.ts";
import fs from "node:fs";

describe("parseSlashCommand", () => {
	it("splits a name from its arguments and ignores trailing space", () => {
		assert.deepEqual(parseSlashCommand("/compact keep the parser  "), {
			name: "compact",
			args: "keep the parser",
			raw: "/compact keep the parser",
		});
		assert.deepEqual(parseSlashCommand("/reload"), { name: "reload", args: "", raw: "/reload" });
		assert.deepEqual(parseSlashCommand("/Model idunno/glm-5.3"), {
			name: "model",
			args: "idunno/glm-5.3",
			raw: "/Model idunno/glm-5.3",
		});
	});

	it("ignores ordinary text and a bare slash", () => {
		assert.equal(parseSlashCommand("please reload"), undefined);
		assert.equal(parseSlashCommand("/"), undefined);
		assert.equal(parseSlashCommand("/   "), undefined);
	});
});

describe("routeSlashCommand", () => {
	it("routes /reload to the harness extension command", () => {
		const route = routeSlashCommand("/reload");
		assert.equal(route?.kind, "harness");
		if (route?.kind !== "harness") return;
		assert.equal(route.name, "reload");
		assert.equal(route.raw, "/reload");
		// Extension command lookup is case-sensitive; the route sends the canonical name.
		const shouty = routeSlashCommand("/RELOAD");
		assert.equal(shouty?.kind === "harness" ? shouty.raw : undefined, "/reload");
	});

	it("maps the RPC-backed built-ins", () => {
		assert.deepEqual(routeSlashCommand("/compact"), {
			kind: "rpc",
			command: { type: "compact" },
			note: "compacting…",
		});
		assert.deepEqual(routeSlashCommand("/compact focus on tests"), {
			kind: "rpc",
			command: { type: "compact", customInstructions: "focus on tests" },
			note: "compacting with custom instructions…",
		});
		assert.equal(routeSlashCommand("/new")?.kind, "rpc");
		assert.equal(routeSlashCommand("/session")?.kind, "rpc");
		assert.equal(routeSlashCommand("/clone")?.kind, "rpc");
		assert.equal(routeSlashCommand("/export /tmp/session.html")?.kind, "rpc");
		const model = routeSlashCommand("/model idunno/kimi-k3");
		assert.deepEqual(model?.kind === "rpc" ? model.command : undefined, {
			type: "set_model",
			provider: "idunno",
			modelId: "kimi-k3",
		});
	});

	it("turns /quit into a tab close and /name into a session rename", () => {
		assert.equal(routeSlashCommand("/quit")?.kind, "close");
		const name = routeSlashCommand("/name  parser   work ");
		assert.deepEqual(name?.kind === "rpc" ? name.command : undefined, {
			type: "set_session_name",
			name: "parser work",
		});
	});

	it("explains commands that only exist in pi's terminal UI", () => {
		for (const name of ["settings", "hotkeys", "login", "tree", "share", "copy"]) {
			const route = routeSlashCommand(`/${name}`);
			assert.equal(route?.kind, "note", name);
			if (route?.kind !== "note") continue;
			assert.equal(route.level, "warn");
			assert.match(route.text, /terminal UI/);
		}
	});

	it("answers bad arguments with usage instead of sending them to the model", () => {
		for (const [text, example] of [
			["/reload now", "/reload"],
			["/new thing", "/new"],
			["/session all", "/session"],
			["/quit now", "/quit"],
			["/name", "/name <session name>"],
			["/model nonsense", "/model provider/model"],
		] as const) {
			const route = routeSlashCommand(text);
			assert.equal(route?.kind, "note", text);
			if (route?.kind !== "note") continue;
			assert.equal(route.level, "warn");
			assert.ok(route.text.includes(example), `${text} → ${route.text}`);
		}
		assert.equal(routeSlashCommand("/model")?.kind, "note");
	});

	it("routes the Qwen4 thinking command to the extension, not the model", () => {
		const level = routeSlashCommand("/qwen4-think xhigh");
		assert.deepEqual(level, {
			kind: "harness",
			name: "qwen4-think",
			raw: "/qwen4-think xhigh",
			note: "setting qwen4 thinking to xhigh…",
		});
		const status = routeSlashCommand("/qwen4-think");
		assert.equal(status?.kind === "harness" ? status.raw : undefined, "/qwen4-think status");
		const bad = routeSlashCommand("/qwen4-think bogus");
		assert.equal(bad?.kind, "note");
	});

	it("leaves unknown slash text to pi", () => {
		assert.equal(routeSlashCommand("/my-template hello"), undefined);
		assert.equal(routeSlashCommand("/skill:kb-use"), undefined);
		assert.equal(routeSlashCommand("plain text"), undefined);
	});
});

describe("formatSessionStats", () => {
	it("summarises the RPC stats in one line", () => {
		const line = formatSessionStats({
			userMessages: 1,
			assistantMessages: 2,
			toolCalls: 3,
			tokens: { total: 4567 },
			cost: 0.0123,
			sessionId: "abcdef1234567890",
		});
		assert.equal(line, "1 prompt · 2 replies · 3 tool calls · 4567 tokens · $0.0123 · session abcdef12");
	});

	it("does not pretend to know when the payload is empty", () => {
		assert.equal(formatSessionStats(undefined), "no session stats");
	});
});

describe("the bundled harness extension", () => {
	it("ships beside the commands module", () => {
		assert.ok(fs.existsSync(harnessCommandsPath()), harnessCommandsPath());
	});

	it("registers /reload and calls ctx.reload()", async () => {
		const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
		const handlers = new Map<string, (event: any, ctx: any) => Promise<void> | void>();
		const pi = {
			registerCommand(name: string, definition: { handler: (args: string, ctx: any) => Promise<void> | void }) {
				commands.set(name, definition);
			},
			on(name: string, handler: (event: any, ctx: any) => Promise<void> | void) {
				handlers.set(name, handler);
			},
		};
		harnessCommands(pi as never);

		const reload = commands.get("reload");
		assert.ok(reload, "reload must be registered as an extension command");
		let reloaded = 0;
		let idle = true;
		const warnings: string[] = [];
		const ctx = {
			reload: async () => void (reloaded += 1),
			isIdle: () => idle,
			ui: { notify: (message: string, type?: string) => void warnings.push(`${type ?? "info"}:${message}`) },
		};
		await reload!.handler("", ctx);
		assert.equal(reloaded, 1);

		// Reloading while a turn streams would disturb the run; the shim says so.
		idle = false;
		await reload!.handler("", ctx);
		assert.equal(reloaded, 1);
		assert.match(warnings[0] ?? "", /^warning:wait for the current response/);

		const start = handlers.get("session_start");
		assert.ok(start);
		const notes: string[] = [];
		start!({ reason: "reload" }, { ui: { notify: (message: string) => void notes.push(message) } });
		assert.match(notes[0] ?? "", /reloaded extensions/);
		notes.length = 0;
		start!({ reason: "startup" }, { ui: { notify: (message: string) => void notes.push(message) } });
		assert.equal(notes.length, 0, "only a reload reports completion");
	});
});
