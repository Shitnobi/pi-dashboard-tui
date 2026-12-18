/**
 * The host daemon, driven with a fake pi child: commands in, RPC events in,
 * transcript and meta out.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ChatHost, contentText, contentThinking, describeTool, previewText } from "../src/chat/host.ts";
import { harnessCommandsPath } from "../src/chat/commands.ts";
import { sendPrompt, abortChat, closeChat, renameChat, openChat, setChatModel, setChatThinking } from "../src/chat/client.ts";
import {
	hostPath,
	listChatIds,
	metaPath,
	parseRecords,
	readHostPresence,
	readMeta,
	readOpenChats,
	streamPath,
	takeCommands,
	writeHostPresence,
	writeOpenChats,
} from "../src/chat/protocol.ts";
import { tempDir } from "./helpers.ts";
import { FakeChild, record, seedChat } from "./chatfixtures.ts";

/** A host whose pi spawns are fake children the test can talk to. */
function makeHost(dir: string, over: Partial<ConstructorParameters<typeof ChatHost>[0]> = {}) {
	const children: FakeChild[] = [];
	const log: string[] = [];
	const host = new ChatHost({
		dir,
		pollMs: 5,
		idleExitMs: 0,
		spawnImpl: ((_command: string, args: string[], options: { cwd?: string }) => {
			const child = new FakeChild(args, options?.cwd);
			children.push(child);
			return child as never;
		}) as never,
		piCommand: "pi",
		version: "0.5.0",
		log: (line) => log.push(line),
		// Flush streaming text on every delta: the tests have no clock to wait on.
		metaFlushMs: 0,
		...over,
	});
	return { host, children, log };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

function records(dir: string, id: string) {
	try {
		return parseRecords(fs.readFileSync(streamPath(dir, id), "utf8"));
	} catch {
		return [];
	}
}

describe("ChatHost: opening a chat", () => {
	it("spawns pi for an open command and records it", async () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, prompt: "explain the failing test" });
		host.poll();
		await tick();

		assert.equal(children.length, 1);
		const child = children[0]!;
		assert.deepEqual(child.args, ["--mode", "rpc", "--extension", harnessCommandsPath()]);
		assert.equal(child.cwd, dir);

		const after = readMeta(dir, meta.id)!;
		assert.equal(after.hostPid, process.pid);
		assert.equal(after.piPid, child.pid, "the snapshot names the pi child, not just the host");
		assert.equal(after.status, "busy", "the opening prompt is already running");
		assert.equal(after.prompts, 1);

		// The first prompt reached pi's stdin, and the state probes came first.
		assert.deepEqual(child.commands.map((c) => c.type), ["get_state", "get_commands", "prompt"]);
		assert.equal(child.commands[2]!.message, "explain the failing test");

		// And the opening prompt is in the transcript, attributed to the dashboard.
		const transcript = records(dir, meta.id);
		const first = transcript.find((r) => r.k === "user")!;
		assert.equal(first.text, "explain the failing test");
		host.stop("test");
	});

	it("does not duplicate the opening prompt when pi starts its user message", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, prompt: "explain the failing test" });
		host.poll();
		const child = children[0]!;
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "explain the failing test" }] },
		});
		const users = records(dir, meta.id).filter((r) => r.k === "user");
		assert.equal(users.length, 1);
		assert.equal(users[0]!.text, "explain the failing test");
		assert.equal(readMeta(dir, meta.id)!.prompts, 1);
		host.stop("test");
	});

	it("resumes a pi session file instead of starting an empty one", async () => {
		const dir = tempDir();
		const file = path.join(dir, "2025-01-01T00-00-00-000Z_session.jsonl");
		fs.writeFileSync(
			file,
			`${JSON.stringify({ type: "session", version: 3, id: "session", timestamp: "2025-01-01T00:00:00.000Z", cwd: dir })}\n`,
		);
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, {
			cwd: dir,
			name: "resumed work",
			resumeFile: file,
			history: [record(1, { k: "user", text: "old question" }), record(2, { k: "assistant", text: "old answer" })],
			provider: "idunno",
			model: "glm-5.3",
		});
		host.poll();
		await tick();

		assert.equal(children.length, 1);
		assert.deepEqual(children[0]!.args, ["--mode", "rpc", "--session", file, "--extension", harnessCommandsPath()]);
		const after = readMeta(dir, meta.id)!;
		assert.equal(after.resumeFile, file);
		assert.equal(after.seq, 3, "two history records plus the host's start note");
		assert.equal(after.provider, "idunno");
		assert.equal(records(dir, meta.id)[1]!.text, "old answer");
		host.stop("test");
	});

	it("does not silently start empty when the resume file disappeared", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, resumeFile: path.join(dir, "gone.jsonl") });
		host.poll();
		assert.equal(children.length, 0);
		const after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "error");
		assert.match(after.lastError ?? "", /session file is gone/);
		host.stop("test");
	});

	it("learns the model the session actually runs from get_state", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		children[0]!.event({ type: "response", command: "get_state", success: true, data: { model: { id: "glm-5.3", provider: "tokenfactory" }, thinkingLevel: "low", sessionName: "renamed by pi" } });
		const after = readMeta(dir, meta.id)!;
		assert.equal(after.model, "glm-5.3");
		assert.equal(after.provider, "tokenfactory");
		assert.equal(after.thinking, "low");
		assert.equal(after.name, "renamed by pi");
		assert.equal(after.status, "idle", "an opened session with no prompt is ready, not starting");
		host.stop("test");
	});

	it("falls back to the default cwd when the chat's is gone", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir, { defaultCwd: dir });
		const meta = seedChat(dir, { cwd: "/nonexistent/place" });
		host.poll();
		sendPrompt(dir, meta.id, "hello", "screen");
		// The chat was seeded, not opened: the host ignores it until it is opened.
		assert.equal(takeCommands(dir, meta.id).length, 1);
		assert.equal(children.length, 0);

		openByPolling(host, dir, meta.id);
		assert.equal(children.length, 1);
		assert.equal(children[0]!.cwd, dir);
		host.stop("test");
	});
});

/** Write an `open` command for an existing chat and let the host see it. */
function openByPolling(host: ChatHost, dir: string, id: string): void {
	fs.mkdirSync(path.join(dir, "chats", id, "inbox"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, "chats", id, "inbox", `9999999999999-0001-host.json`),
		JSON.stringify({ v: 1, cmd: "open", chatId: id, cwd: "relative" }),
	);
	host.poll();
}

describe("ChatHost: streaming", () => {
	it("gathers text deltas into one assistant record and settles to idle", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		child.event({ type: "agent_start" });
		assert.equal(readMeta(dir, meta.id)!.status, "busy");

		child.event({ type: "message_start", message: { role: "assistant" } });
		for (const delta of ["The test ", "fails because ", "the fixture is shared."]) {
			child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
		}
		const live = readMeta(dir, meta.id)!.live!;
		assert.equal(live.text, "The test fails because the fixture is shared.", "the tab strip can show progress");

		child.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
		child.event({ type: "agent_end" });

		const after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "idle");
		assert.equal(after.turns, 1);
		assert.equal(after.live, undefined, "streaming text is cleared once it is a record");
		const transcript = records(dir, meta.id).filter((r) => r.k === "assistant");
		assert.deepEqual(transcript.map((r) => r.text), ["The test fails because the fixture is shared."]);
		host.stop("test");
	});

	it("streams thinking into meta and records a thinking-only message", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		for (const delta of ["Look at ", "the failing ", "fixture."]) {
			child.event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } });
		}
		const live = readMeta(dir, meta.id)!;
		assert.equal(live.liveThinking?.text, "Look at the failing fixture.", "reasoning is visible while streaming");

		child.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
		child.event({ type: "agent_end" });

		const after = readMeta(dir, meta.id)!;
		assert.equal(after.liveThinking, undefined, "the live trace is cleared once recorded");
		assert.equal(after.status, "idle");
		const transcript = records(dir, meta.id).filter((r) => r.k === "assistant");
		assert.equal(transcript.length, 1);
		assert.equal(transcript[0]!.thinking, "Look at the failing fixture.");
		assert.equal(transcript[0]!.text, undefined);
		host.stop("test");
	});

	it("clears the live thinking copy when text_end writes the record", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "check the parser first" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "the answer" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "the answer" } });

		const after = readMeta(dir, meta.id)!;
		assert.equal(after.liveThinking, undefined, "the trace is in the record and not repeated live");
		const assistant = records(dir, meta.id).find((r) => r.k === "assistant")!;
		assert.equal(assistant.thinking, "check the parser first");
		assert.equal(assistant.text, "the answer");
		host.stop("test");
	});

	it("prints inference duration and speed range after the final response", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, prompt: "explain the failure" });
		host.poll();
		const child = children[0]!;
		for (const [i, text] of ["⚡ ~100 tok/s", "⚡ ~300 tok/s", "⚡ 200 tok/s · 38 tok in 0.2s"].entries()) {
			child.event({
				type: "extension_ui_request",
				id: `speed-${i}`,
				method: "setStatus",
				statusKey: "tokens-per-second",
				statusText: text,
			});
		}
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "the answer" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "the answer" } });
		child.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
		child.event({ type: "agent_end" });

		const transcript = records(dir, meta.id);
		const summary = transcript.find((r) => r.k === "note" && /inference/.test(r.text ?? ""));
		assert.ok(summary, "a summary note follows the run");
		assert.match(summary.text ?? "", /⏱ inference \d+(\.\d+)?s/);
		assert.match(
			summary.text ?? "",
			/tok\/s slowest 100 · highest 300 · avg 200/,
			"min, max and mean come from the plugin's samples",
		);
		const answer = transcript.findIndex((r) => r.k === "assistant" && r.text === "the answer");
		assert.ok(transcript.indexOf(summary) > answer, "the summary comes after the final response");
		host.stop("test");
	});

	it("repeats the final stats line when the session closes", async () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, prompt: "explain the failure" });
		host.poll();
		const child = children[0]!;
		child.event({
			type: "extension_ui_request",
			id: "speed-0",
			method: "setStatus",
			statusKey: "tokens-per-second",
			statusText: "⚡ 200 tok/s · 38 tok in 0.2s",
		});
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "the answer" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "the answer" } });
		child.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
		child.event({ type: "agent_end" });

		// The run completed: exactly one summary note was printed mid-run.
		let transcript = records(dir, meta.id);
		let stats = transcript.filter((r) => r.k === "note" && /inference/.test(r.text ?? ""));
		assert.equal(stats.length, 1, "one summary after the run");

		// Now the pi process exits — the definitive end of the session.
		child.emit("exit", 0, null);
		await tick();

		transcript = records(dir, meta.id);
		const exited = transcript.findIndex((r) => r.k === "note" && /pi exited/.test(r.text ?? ""));
		stats = transcript.filter((r) => r.k === "note" && /inference/.test(r.text ?? ""));
		assert.ok(exited >= 0, "the exit is noted");
		assert.equal(stats.length, 2, "the stats line is repeated at close");
		assert.ok(
			transcript.indexOf(stats[1]!) > exited,
			"the final stats line comes after the exit note (it is the last record)",
		);
		assert.match(stats[1]!.text ?? "", /⏱ inference/);
		host.stop("test");
	});

	it("does not write the same assistant message twice", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } });
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "hello" } });
		child.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
		child.event({ type: "agent_end" });
		assert.deepEqual(records(dir, meta.id).filter((r) => r.k === "assistant").map((r) => r.text), ["hello"]);
		host.stop("test");
	});

	it("keeps the token-speed plugin's live setStatus text in meta", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({
			type: "extension_ui_request",
			id: "status-1",
			method: "setStatus",
			statusKey: "tokens-per-second",
			statusText: "\u001b[38;2;138;190;183m⚡\u001b[39m \u001b[38;2;138;190;183m~275 tok/s\u001b[39m",
		});
		let after = readMeta(dir, meta.id)!;
		assert.equal(
			after.extensionStatuses?.["tokens-per-second"],
			"⚡ ~275 tok/s",
			"the host strips terminal colour and shares the live number",
		);

		child.event({
			type: "extension_ui_request",
			id: "status-2",
			method: "setStatus",
			statusKey: "tokens-per-second",
			statusText: "⚡ 273 tok/s · 38 tok in 0.1s",
		});
		after = readMeta(dir, meta.id)!;
		assert.equal(after.extensionStatuses?.["tokens-per-second"], "⚡ 273 tok/s · 38 tok in 0.1s");

		child.event({
			type: "extension_ui_request",
			id: "status-3",
			method: "setStatus",
			statusKey: "tokens-per-second",
			statusText: undefined,
		});
		after = readMeta(dir, meta.id)!;
		assert.equal(after.extensionStatuses, undefined, "clearing the footer clears the dashboard field");
		host.stop("test");
	});

	it("ignores extension notifications and statuses without a key", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "extension_ui_request", id: "n", method: "notify", message: "hello" });
		child.event({ type: "extension_ui_request", id: "s", method: "setStatus", statusText: "no key" });
		assert.equal(readMeta(dir, meta.id)!.extensionStatuses, undefined);
		host.stop("test");
	});

	it("records a tool call as one row with its duration", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
		child.event({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			isError: false,
			durationMs: 1234,
			result: { content: [{ type: "text", text: "72 passing\n" }], details: {} },
		});
		const calls = records(dir, meta.id).filter((r) => r.k === "tool");
		assert.deepEqual(calls.map((r) => r.status), ["start", "end"]);
		assert.equal(calls[0]!.args, "npm test");
		assert.equal(calls[1]!.result, "72 passing ⏎");
		assert.equal(calls[1]!.durationMs, 1234);
		host.stop("test");
	});

	it("records an error and an abort instead of pretending the turn worked", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "rate limited" } });
		let after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "error");
		assert.equal(after.lastError, "rate limited");

		child.event({ type: "agent_end" });
		after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "error", "agent_end must not turn an error into idle");
		assert.ok(records(dir, meta.id).some((r) => r.k === "note" && /rate limited/.test(r.text ?? "")));

		// A real aborted message sets the status in message_end; agent_end has to
		// preserve it rather than overwriting the tab with idle.
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		child.event({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
		child.event({ type: "agent_end" });
		after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "aborted", "agent_end does not turn an aborted run into idle");
		host.stop("test");
	});

	it("queues a steering prompt above the transcript until pi delivers it", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		sendPrompt(dir, meta.id, "and also check the launcher", "screen");
		host.poll();
		const prompts = child.commands.filter((c) => c.type === "prompt");
		assert.equal(prompts.length, 1);
		assert.equal(prompts[0]!.streamingBehavior, "steer");
		assert.equal(prompts[0]!.message, "and also check the launcher");

		// Accepted by pi but not delivered to the model: pending, not history.
		let after = readMeta(dir, meta.id)!;
		assert.equal(after.prompts, 0);
		assert.equal(records(dir, meta.id).filter((r) => r.k === "user").length, 0);
		child.event({ type: "queue_update", steering: ["and also check the launcher"], followUp: [] });
		after = readMeta(dir, meta.id)!;
		assert.deepEqual(after.pending?.steering, ["and also check the launcher"]);

		// Delivered: the user record appears now, with the original sender.
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "and also check the launcher" }] },
		});
		after = readMeta(dir, meta.id)!;
		assert.equal(after.pending, undefined);
		assert.equal(after.prompts, 1);
		const user = records(dir, meta.id).filter((r) => r.k === "user").at(-1)!;
		assert.equal(user.text, "and also check the launcher");
		assert.equal(user.by, "screen");
		host.stop("test");
	});

	it("does not duplicate an idle prompt when a second prompt is queued first", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, prompt: "first" });
		host.poll();
		const child = children[0]!;
		// Both commands are consumed while pi has not emitted its user message yet.
		sendPrompt(dir, meta.id, "second", "screen");
		host.poll();
		child.event({ type: "queue_update", steering: ["second"], followUp: [] });
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "first" }] },
		});
		let users = records(dir, meta.id).filter((r) => r.k === "user");
		assert.deepEqual(users.map((r) => r.text), ["first"], "the idle prompt is not recorded twice");
		assert.equal(readMeta(dir, meta.id)!.prompts, 1);
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "second" }] },
		});
		users = records(dir, meta.id).filter((r) => r.k === "user");
		assert.deepEqual(users.map((r) => r.text), ["first", "second"]);
		assert.equal(readMeta(dir, meta.id)!.prompts, 2);
		assert.equal(readMeta(dir, meta.id)!.pending, undefined);
		host.stop("test");
	});

	it("removes only one pending entry when identical prompts are queued twice", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		sendPrompt(dir, meta.id, "again", "screen");
		sendPrompt(dir, meta.id, "again", "screen");
		host.poll();
		child.event({ type: "queue_update", steering: ["again", "again"], followUp: [] });
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "again" }] },
		});
		assert.deepEqual(readMeta(dir, meta.id)!.pending?.steering, ["again"], "one duplicate is still queued");
		assert.equal(records(dir, meta.id).filter((r) => r.k === "user").length, 1);
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "again" }] },
		});
		assert.equal(readMeta(dir, meta.id)!.pending, undefined);
		assert.equal(records(dir, meta.id).filter((r) => r.k === "user").length, 2);
		host.stop("test");
	});

	it("queues an explicit follow-up instead of steering", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "agent_start" });
		child.event({ type: "message_start", message: { role: "assistant" } });
		sendPrompt(dir, meta.id, "after that, summarise", "screen", "followUp");
		host.poll();
		const prompts = child.commands.filter((c) => c.type === "prompt");
		assert.equal(prompts.length, 1);
		assert.equal(prompts[0]!.streamingBehavior, "followUp");
		child.event({ type: "queue_update", steering: [], followUp: ["after that, summarise"] });
		assert.deepEqual(readMeta(dir, meta.id)!.pending?.followUp, ["after that, summarise"]);
		child.event({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "after that, summarise" }] },
		});
		assert.equal(readMeta(dir, meta.id)!.pending, undefined);
		assert.equal(readMeta(dir, meta.id)!.prompts, 1);
		assert.equal(records(dir, meta.id).filter((r) => r.k === "user").at(-1)?.text, "after that, summarise");
		host.stop("test");
	});

	it("categorises a prompt sent before the first message event as steering", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		// pi is already working, but no message_start has arrived yet: the host's
		// event-derived streaming flag is still false. The busy status has to win,
		// because pi rejects a during-streaming prompt with no behavior.
		child.event({ type: "agent_start" });
		sendPrompt(dir, meta.id, "typed before the first token", "screen");
		host.poll();
		const prompts = child.commands.filter((c) => c.type === "prompt");
		assert.equal(prompts.length, 1);
		assert.equal(prompts[0]!.streamingBehavior, "steer");
		host.stop("test");
	});

	it("adopts pi's isStreaming when a chat is attached mid-run", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		// No message events at all: pi's own answer says a run is in flight.
		child.event({ type: "response", command: "get_state", success: true, data: { isStreaming: true } });
		sendPrompt(dir, meta.id, "join the run", "screen");
		host.poll();
		const prompts = child.commands.filter((c) => c.type === "prompt");
		assert.equal(prompts.length, 1);
		assert.equal(prompts[0]!.streamingBehavior, "steer");
		host.stop("test");
	});

	it("survives a half-written line and an unparsable one", () => {
		const dir = tempDir();
		const { host, children, log } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.raw('{"type":"agent_st');
		child.raw('{"type":"message_start","message":{"role":"assistant"}}\n');
		child.raw("this is not json\n");
		child.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "still here" } });
		assert.equal(readMeta(dir, meta.id)!.live!.text, "still here");
		assert.ok(log.some((line) => line.includes("unparsable")), log.join("|"));
		host.stop("test");
	});
});

describe("ChatHost: slash commands", () => {
	it("dispatches /reload as a harness command, not a user prompt", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		// pi lists the extension commands it loaded; the bundled shim owns reload.
		child.event({ type: "response", command: "get_commands", success: true, data: { commands: [{ name: "reload" }] } });

		sendPrompt(dir, meta.id, "/reload", "screen");
		host.poll();

		const transcript = records(dir, meta.id);
		assert.equal(transcript.filter((r) => r.k === "user").length, 0, "/reload must not become model input");
		assert.ok(transcript.some((r) => r.k === "note" && /reloading extensions/.test(r.text ?? "")));
		const prompts = child.commands.filter((c) => c.type === "prompt");
		assert.equal(prompts.length, 1, "the raw text is dispatched by pi's extension-command path");
		assert.equal(prompts[0]!.message, "/reload");
		assert.equal(readMeta(dir, meta.id)!.prompts, 0, "a command is not a prompt for the counters");
		host.stop("test");
	});

	it("refuses /reload when the child does not expose the command", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({ type: "response", command: "get_commands", success: true, data: { commands: [{ name: "some-extension" }] } });

		sendPrompt(dir, meta.id, "/reload", "screen");
		host.poll();

		assert.equal(child.commands.filter((c) => c.type === "prompt").length, 0);
		assert.ok(records(dir, meta.id).some((r) => r.k === "note" && r.level === "warn" && /not available/.test(r.text ?? "")));
		host.stop("test");
	});

	it("maps /compact to the RPC command instead of prompting", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		sendPrompt(dir, meta.id, "/compact keep the parser details", "screen");
		host.poll();

		assert.equal(child.commands.filter((c) => c.type === "prompt").length, 0);
		const compact = child.commands.find((c) => c.type === "compact");
		assert.equal(compact?.customInstructions, "keep the parser details");
		assert.equal(readMeta(dir, meta.id)!.prompts, 0);
		host.stop("test");
	});

	it("maps /new, /session and /name to their RPC operations", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		sendPrompt(dir, meta.id, "/new", "screen");
		sendPrompt(dir, meta.id, "/name parser work", "screen");
		host.poll();
		assert.ok(child.commands.some((c) => c.type === "new_session"));
		const renamed = child.commands.find((c) => c.type === "set_session_name");
		assert.equal(renamed?.name, "parser work");

		sendPrompt(dir, meta.id, "/session", "screen");
		host.poll();
		assert.ok(child.commands.some((c) => c.type === "get_session_stats"));
		child.event({
			type: "response",
			command: "get_session_stats",
			success: true,
			data: { userMessages: 3, assistantMessages: 2, toolCalls: 7, tokens: { total: 1234 }, cost: 0.0123, sessionId: "abcdef123456" },
		});
		const note = records(dir, meta.id).find((r) => r.k === "note" && /3 prompts/.test(r.text ?? ""));
		assert.ok(note, "the stats response is shown in the transcript");
		assert.match(note!.text ?? "", /2 replies.*7 tool calls.*1234 tokens.*session abcdef12/);
		assert.equal(child.commands.filter((c) => c.type === "prompt").length, 0);
		host.stop("test");
	});

	it("explains terminal-only commands instead of sending them", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		sendPrompt(dir, meta.id, "/settings", "screen");
		host.poll();
		assert.equal(child.commands.filter((c) => c.type === "prompt").length, 0);
		assert.ok(records(dir, meta.id).some((r) => r.k === "note" && /terminal UI/.test(r.text ?? "")));
		host.stop("test");
	});

	it("still passes unknown slash text through to pi", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		// A prompt template, /skill: command or a user's extension command is not
		// in our table; pi itself decides whether it is a command or model input.
		sendPrompt(dir, meta.id, "/my-template hello", "screen");
		host.poll();
		const prompt = child.commands.find((c) => c.type === "prompt");
		assert.equal(prompt?.message, "/my-template hello");
		assert.ok(records(dir, meta.id).some((r) => r.k === "user" && r.text === "/my-template hello"));
		host.stop("test");
	});

	it("turns extension notifications into transcript notes", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		child.event({ type: "extension_ui_request", id: "n1", method: "notify", message: "reloaded extensions, skills, prompts and themes", notifyType: "info" });
		child.event({ type: "extension_ui_request", id: "n2", method: "notify", message: "could not reload", notifyType: "error" });
		const notes = records(dir, meta.id).filter((r) => r.k === "note");
		assert.ok(notes.some((r) => r.level === "info" && /^reloaded extensions/.test(r.text ?? "")));
		assert.ok(notes.some((r) => r.level === "error" && r.text === "could not reload"));
		host.stop("test");
	});

	it("closes the chat on /quit", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		sendPrompt(dir, meta.id, "/quit", "screen");
		host.poll();
		assert.equal(readMeta(dir, meta.id)!.status, "closed");
		host.stop("test");
	});
});

describe("ChatHost: commands", () => {
	it("records the loaded extensions/plugins and their commands from get_commands", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		child.event({
			type: "response",
			command: "get_commands",
			success: true,
			data: {
				commands: [
					{
						name: "kb",
						source: "extension",
						sourceInfo: {
							path: "/x/pi-knowledge/index.ts",
							source: "../../AI/pi-knowledge",
							scope: "user",
							origin: "package",
						},
					},
					{
						name: "kb-render",
						source: "extension",
						sourceInfo: {
							path: "/x/pi-knowledge/index.ts",
							source: "../../AI/pi-knowledge",
							scope: "user",
							origin: "package",
						},
					},
					{
						name: "speed",
						source: "extension",
						sourceInfo: {
							path: "/x/pi-speed/index.ts",
							source: "../../AI/pi-speed",
							scope: "user",
							origin: "package",
						},
					},
					{ name: "skill:demo", source: "skill", sourceInfo: { path: "/x/demo/SKILL.md" } },
					{
						name: "guards",
						source: "extension",
						sourceInfo: {
							path: "/home/u/.pi/agent/extensions/access-guards.ts",
							source: "auto",
							scope: "user",
							origin: "top-level",
						},
					},
					{
						name: "reload-runtime",
						source: "extension",
						sourceInfo: {
							path: "/home/u/.pi/agent/extensions/dev-reload.ts",
							source: "auto",
							scope: "user",
							origin: "top-level",
						},
					},
				],
				extensions: [
					"/x/pi-knowledge/index.ts",
					"/home/u/.pi/agent/extensions/dev-reload.ts",
					"/x/no-commands/index.ts",
					"/home/u/.pi/agent/extensions/access-guards.ts",
				],
			},
		});
		const after = readMeta(dir, meta.id)!;
		assert.deepEqual(after.extensions?.map((ext) => ext.name), [
			"access-guards",
			"dev-reload",
			"no-commands",
			"pi-knowledge",
			"pi-speed",
		]);
		assert.deepEqual(after.extensions?.find((ext) => ext.name === "access-guards")?.commands, ["guards"]);
		assert.deepEqual(after.extensions?.find((ext) => ext.name === "dev-reload")?.commands, ["reload-runtime"]);
		const kb = after.extensions?.find((ext) => ext.name === "pi-knowledge")!;
		assert.deepEqual(kb.commands, ["kb", "kb-render"]);
		assert.equal(kb.scope, "user");
		assert.equal(kb.origin, "package");
		assert.equal(after.extensions?.find((ext) => ext.name === "no-commands")?.commands, undefined, "extensions with no commands still appear");
		host.stop("test");
	});

	it("aborts through pi rather than killing the child", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		abortChat(dir, meta.id, "tmux");
		host.poll();
		assert.ok(child.commands.some((c) => c.type === "abort"));
		assert.equal(child.killed, false, "the conversation stays alive");
		assert.ok(records(dir, meta.id).some((r) => r.k === "note" && /aborted by tmux/.test(r.text ?? "")));
		host.stop("test");
	});

	it("closes the tab and ends the process after a grace period", async () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;
		closeChat(dir, meta.id, "screen");
		host.poll();
		assert.equal(readMeta(dir, meta.id)!.status, "closed");
		assert.ok(readMeta(dir, meta.id)!.endedAt, "the end is dated");
		host.stop("test");
		assert.equal(child.stdin.writable, false);
	});

	it("switches a live chat's model through pi and follows the response", async () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, provider: "idunno", model: "glm-5.3" });
		host.poll();
		const child = children[0]!;

		setChatModel(dir, meta.id, "idunno", "kimi-k3", "screen");
		host.poll();
		const sent = child.commands.find((c) => c.type === "set_model");
		assert.deepEqual({ provider: sent?.provider, modelId: sent?.modelId }, { provider: "idunno", modelId: "kimi-k3" });

		child.event({
			type: "response",
			command: "set_model",
			success: true,
			data: { provider: "idunno", id: "kimi-k3" },
		});
		await tick();
		const after = readMeta(dir, meta.id)!;
		assert.equal(after.provider, "idunno");
		assert.equal(after.model, "kimi-k3");
		assert.ok(records(dir, meta.id).some((r) => r.k === "note" && /model/.test(r.text ?? "")));
		host.stop("test");
	});

	it("renames a chat that has no live session", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = seedChat(dir);
		renameChat(dir, meta.id, "renamed while asleep", "screen");
		host.poll();
		assert.equal(readMeta(dir, meta.id)!.name, "renamed while asleep");
	});

	it("notes a prompt for a chat it does not own instead of dropping it", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = seedChat(dir, {}, [{ v: 1, seq: 1, ts: new Date().toISOString(), k: "user", text: "hi" }]);
		sendPrompt(dir, meta.id, "are you there?", "screen");
		host.poll();
		const transcript = records(dir, meta.id);
		const last = transcript[transcript.length - 1]!;
		assert.equal(last.k, "note");
		assert.match(last.text!, /no live session/);
	});

	it("says so when pi cannot be spawned", () => {
		const dir = tempDir();
		const { host } = makeHost(dir, {
			spawnImpl: (() => {
				throw new Error("ENOENT: pi");
			}) as never,
		});
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const after = readMeta(dir, meta.id)!;
		assert.equal(after.status, "error");
		assert.match(after.lastError!, /ENOENT/);
		assert.equal(after.endedAt, undefined, "a spawn failure is not the same as a finished chat");
	});
});

describe("ChatHost: lifecycle", () => {
	it("takes the lock and refuses to be the second host", async () => {
		const dir = tempDir();
		// Another pid that is definitely alive: pid 1 belongs to init.
		writeHostPresence(dir, { pid: 1, version: "0.4.0" });
		const { host } = makeHost(dir);
		assert.equal(await host.run(), 0);
		assert.equal(readHostPresence(dir)!.version, "0.4.0", "the first host's lock is untouched");
	});

	it("writes its own lock and clears it on stop", async () => {
		const dir = tempDir();
		const { host } = makeHost(dir, { maxRunMs: 20 });
		const running = host.run();
		// run() takes the lock synchronously before its first await, so read it now
		// instead of racing the 20 ms max-run timer that stops the host.
		const lock = readHostPresence(dir)!;
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.version, "0.5.0");
		assert.ok(await running === 0);
		assert.equal(fs.existsSync(hostPath(dir)), false);
	});

	it("exits when it has been idle long enough", async () => {
		const dir = tempDir();
		const { host } = makeHost(dir, { idleExitMs: 1 });
		host.poll();
		assert.equal(await host.run(), 0);
	});

	it("keeps the lock while it waits and gives it back on stop", async () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const running = host.run();
		await tick();
		await tick();
		assert.equal(readHostPresence(dir)?.pid, process.pid, "still the owner while it has nothing to do");
		host.stop("test");
		assert.equal(await running, 0);
		assert.equal(fs.existsSync(hostPath(dir)), false);
	});

	it("leaves a closed chat alone and reaps one whose host vanished", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const done = seedChat(dir, { status: "closed", endedAt: "2025-01-01T00:00:00.000Z" });
		const ghost = seedChat(dir, { status: "starting", hostPid: 0 });
		const busy = seedChat(dir, { status: "busy", hostPid: 0 });
		host.poll();
		assert.equal(readMeta(dir, done.id)!.endedAt, "2025-01-01T00:00:00.000Z", "a finished chat is not rewritten");
		const after = readMeta(dir, ghost.id)!;
		assert.equal(after.status, "closed", "a spawn that never happened is not left spinning");
		assert.ok(after.endedAt);
		assert.equal(readMeta(dir, busy.id)!.status, "busy", "a crashed host leaves its chat for the reader to flag");
		assert.deepEqual(listChatIds(dir).sort(), [busy.id, done.id, ghost.id].sort(), "nothing is deleted");
	});

	it("caches a chat when opened and drops it when closed", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		assert.deepEqual(readOpenChats(dir), [meta.id], "the cache is written before the host polls");
		host.poll();
		assert.deepEqual(readOpenChats(dir), [meta.id]);
		closeChat(dir, meta.id, "screen");
		assert.deepEqual(readOpenChats(dir), [], "the client removes it immediately");
		host.poll();
		assert.deepEqual(readOpenChats(dir), []);
		host.stop("test");
	});

	it("removes a chat closed with /quit from the cache", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		sendPrompt(dir, meta.id, "/quit", "screen");
		host.poll();
		assert.deepEqual(readOpenChats(dir), []);
		host.stop("test");
	});

	it("reopens cached chats after a graceful shutdown", async () => {
		const dir = tempDir();
		const first = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		first.host.poll();
		assert.equal(first.children.length, 1);
		first.host.stop("signal");
		assert.equal(readMeta(dir, meta.id)!.status, "closed", "shutdown closes the child");
		assert.deepEqual(readOpenChats(dir), [meta.id], "shutdown keeps the open-chat cache");

		const second = makeHost(dir, { maxRunMs: 40 });
		const running = second.host.run();
		assert.equal(second.children.length, 1, "the new host reopens the cached chat");
		const restored = readMeta(dir, meta.id)!;
		assert.equal(restored.status, "starting");
		assert.equal(restored.hostPid, process.pid);
		assert.equal(restored.endedAt, undefined);
		await running;
		assert.deepEqual(readOpenChats(dir), [meta.id], "another shutdown keeps it cached again");
	});

	it("reopens cached chats after an ungraceful kill", async () => {
		const dir = tempDir();
		const first = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		first.host.poll();
		// Simulate a killed host: no stop(), no meta cleanup, cache still present.
		assert.deepEqual(readOpenChats(dir), [meta.id]);
		assert.notEqual(readMeta(dir, meta.id)!.status, "closed");

		const second = makeHost(dir, { maxRunMs: 40 });
		const running = second.host.run();
		assert.equal(second.children.length, 1);
		assert.equal(readMeta(dir, meta.id)!.status, "starting");
		await running;
		first.host.stop("test");
	});

	it("prunes missing chats from the open cache on startup", async () => {
		const dir = tempDir();
		const meta = seedChat(dir, { status: "idle" });
		writeOpenChats(dir, [meta.id, "deadbeef00"]);
		const { host, children } = makeHost(dir, { maxRunMs: 30 });
		const running = host.run();
		assert.equal(children.length, 1);
		await running;
		assert.deepEqual(readOpenChats(dir), [meta.id], "the missing id is dropped, the real chat stays cached");
	});

	it("seeds the open cache from existing chats when the cache file is absent", async () => {
		const dir = tempDir();
		const open = seedChat(dir, { status: "idle" });
		seedChat(dir, { status: "closed", endedAt: new Date().toISOString() });
		const { host, children } = makeHost(dir, { maxRunMs: 30 });
		const running = host.run();
		assert.equal(children.length, 1);
		await running;
		assert.deepEqual(readOpenChats(dir), [open.id]);
	});
});

describe("host text helpers", () => {
	it("flattens pi content blocks", () => {
		assert.equal(contentText("plain"), "plain");
		assert.equal(contentText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "a\nb");
		assert.equal(contentText(undefined), "");
		assert.equal(
			contentThinking([{ type: "thinking", thinking: "look first" }, { type: "text", text: "answer" }]),
			"look first",
		);
		assert.equal(contentThinking("plain"), "");
	});

	it("describes a tool call by its most telling argument", () => {
		assert.equal(describeTool("bash", { command: "npm   test\n" }), "npm test");
		assert.equal(describeTool("read", { file_path: "src/app.ts" }), "src/app.ts");
		assert.equal(describeTool("weird", { a: 1 }), '{"a":1}');
		assert.equal(describeTool("empty", undefined), "");
	});

	it("previews long text on one line", () => {
		assert.equal(previewText("a\n\nb"), "a ⏎ b");
		assert.ok(previewText("x".repeat(1000)).length <= 200);
		assert.equal(previewText("  "), "");
	});
});

describe("ChatHost: context usage", () => {
	it("requests context on open and stores a background response without a note", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, provider: "ollama", model: "qwen4:35b-a3b-nvfp4" });
		host.poll();
		const child = children[0]!;

		child.event({
			type: "response",
			command: "get_state",
			success: true,
			data: {
				model: { id: "qwen4:35b-a3b-nvfp4", provider: "ollama", contextWindow: 128_000 },
				thinkingLevel: "medium",
			},
		});
		const request = child.commands.find((c) => c.type === "get_session_stats");
		assert.ok(request, "get_state triggers a background stats request");
		assert.match(String(request.id), /^context-/);
		assert.deepEqual(readMeta(dir, meta.id)!.contextUsage, {
			tokens: null,
			contextWindow: 128_000,
			percent: null,
		});

		const notesBefore = records(dir, meta.id).filter((r) => r.k === "note").length;
		child.event({
			id: request.id,
			type: "response",
			command: "get_session_stats",
			success: true,
			data: { contextUsage: { tokens: 54_000, contextWindow: 128_000, percent: 42.1875 } },
		});
		assert.deepEqual(readMeta(dir, meta.id)!.contextUsage, {
			tokens: 54_000,
			contextWindow: 128_000,
			percent: 42.1875,
		});
		assert.equal(
			records(dir, meta.id).filter((r) => r.k === "note").length,
			notesBefore,
			"background context polls do not add transcript notes",
		);
		host.stop("test");
	});

	it("refreshes context after a turn and after compaction", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const child = children[0]!;

		child.event({ type: "agent_start" });
		child.event({ type: "agent_end" });
		assert.ok(child.commands.some((c) => c.type === "get_session_stats"));

		const beforeCompaction = child.commands.filter((c) => c.type === "get_session_stats").length;
		child.event({ type: "compaction_end", aborted: false });
		assert.equal(
			child.commands.filter((c) => c.type === "get_session_stats").length,
			beforeCompaction + 1,
			"compaction refreshes the context reading too",
		);
		host.stop("test");
	});
});

describe("meta file", () => {
	it("is written atomically, so a reader never sees half a chat", () => {
		const dir = tempDir();
		const { host } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir });
		host.poll();
		const raw = fs.readFileSync(metaPath(dir, meta.id), "utf8");
		assert.doesNotThrow(() => JSON.parse(raw));
	});
});

describe("ChatHost: Qwen4 thinking", () => {
	it("sends the level to the chat's extension command, not to the model", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, provider: "ollama", model: "qwen4:35b-a3b-nvfp4" });
		host.poll();
		const child = children[0]!;
		child.event({
			type: "response",
			command: "get_commands",
			success: true,
			data: { commands: [{ name: "qwen4-think" }] },
		});

		setChatThinking(dir, meta.id, "xhigh", "screen");
		host.poll();

		const sent = child.commands.find((c) => c.type === "prompt" && c.message === "/qwen4-think xhigh");
		assert.ok(sent, "the extension command reached the chat child");
		assert.equal(
			records(dir, meta.id).filter((r) => r.k === "user").length,
			0,
			"a thinking change is not a user prompt",
		);
		host.stop("test");
	});

	it("refuses when the extension is not loaded in that chat", () => {
		const dir = tempDir();
		const { host, children } = makeHost(dir);
		const meta = openChat(dir, { cwd: dir, provider: "ollama", model: "qwen4:35b-a3b-nvfp4" });
		host.poll();
		const child = children[0]!;
		child.event({ type: "response", command: "get_commands", success: true, data: { commands: [] } });

		setChatThinking(dir, meta.id, "low", "screen");
		host.poll();

		assert.equal(child.commands.some((c) => c.type === "prompt"), false);
		assert.ok(
			records(dir, meta.id).some((r) => r.k === "note" && /not loaded/.test(r.text ?? "")),
			"the user is told why nothing changed",
		);
		host.stop("test");
	});
});
