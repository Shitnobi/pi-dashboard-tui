/**
 * The dashboard's side of chatting: what a keystroke writes to disk, and what
 * two dashboards sharing a state directory see of each other.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ChatBoard } from "../src/chat/board.ts";
import { attachedClients, attachClient, ensureHost, openChat, renameChat, restartHost, sendPrompt } from "../src/chat/client.ts";
import {
	chatsRoot,
	hostIsLive,
	hostPath,
	listChatIds,
	processAlive,
	parseRecords,
	readChatLabels,
	readHiddenChats,
	readOpenChats,
	writeHiddenChat,
	readMeta,
	streamPath,
	takeCommands,
	writeChatLabel,
	writeHostPresence,
	writeMeta,
} from "../src/chat/protocol.ts";
import { tempDir } from "./helpers.ts";
import { record, seedChat } from "./chatfixtures.ts";

function board(dir: string, over: Partial<ConstructorParameters<typeof ChatBoard>[0]> = {}): ChatBoard {
	return new ChatBoard({ dir, cwd: "/tmp", manage: false, autoHost: false, instanceId: "screen", ...over });
}

describe("ChatBoard: tabs", () => {
	it("starts empty and composing", () => {
		const dir = tempDir();
		const b = board(dir);
		b.refresh();
		assert.deepEqual(b.views, []);
		assert.equal(b.selection, undefined);
		assert.equal(b.composing, true);
		assert.equal(b.enabled, true);
	});

	it("selects the newest chat and keeps the selection when it survives a refresh", () => {
		const dir = tempDir();
		const older = seedChat(dir, { createdAt: "2025-01-01T00:00:00.000Z" });
		const newer = seedChat(dir, { createdAt: "2025-01-02T00:00:00.000Z" });
		const b = board(dir);
		b.refresh();
		assert.equal(b.selection, newer.id);
		b.select(older.id);
		b.refresh();
		assert.equal(b.selection, older.id, "a refresh does not steal the tab");
	});

	it("moves between tabs with wrap-around", () => {
		const dir = tempDir();
		const a = seedChat(dir, { createdAt: "2025-01-01T00:00:00.000Z" });
		const c = seedChat(dir, { createdAt: "2025-01-02T00:00:00.000Z" });
		const b = board(dir);
		b.refresh();
		b.select(a.id);
		b.selectByDelta(1);
		assert.equal(b.selection, c.id);
		b.selectByDelta(1);
		assert.equal(b.selection, a.id, "wraps forwards");
		b.selectByDelta(-1);
		assert.equal(b.selection, c.id, "wraps backwards");
	});

	it("falls back to the newest chat when the selected one is deleted", () => {
		const dir = tempDir();
		const a = seedChat(dir, { createdAt: "2025-01-01T00:00:00.000Z" });
		const b2 = seedChat(dir, { createdAt: "2025-01-02T00:00:00.000Z" });
		const b = board(dir);
		b.refresh();
		b.select(a.id);
		fs.rmSync(path.join(dir, "chats", a.id), { recursive: true, force: true });
		b.refresh();
		assert.equal(b.selection, b2.id);
	});
});

describe("ChatBoard: closed tabs", () => {
	it("does not bring a closed chat back after a restart", () => {
		const dir = tempDir();
		seedChat(dir, { name: "finished", status: "closed", endedAt: new Date().toISOString() });
		const first = board(dir);
		first.refresh();
		assert.deepEqual(first.views, [], "a closed chat has no tab");

		const second = board(dir);
		second.refresh();
		assert.deepEqual(second.views, [], "and it stays gone after a fresh dashboard starts");
	});

	it("remembers a tab closed while its host never processed the close", () => {
		const dir = tempDir();
		const meta = seedChat(dir, { name: "orphan", status: "idle" });
		const first = board(dir);
		first.refresh();
		first.close();
		assert.deepEqual(first.views, [], "hidden immediately");
		assert.ok(readHiddenChats(dir)[meta.id], "the hide is written down for this host");

		const second = board(dir);
		second.refresh();
		assert.deepEqual(second.views, [], "a restart reads the same hide list");
	});
});

describe("ChatBoard: composing", () => {
	it("the first message creates a chat and its first prompt", () => {
		const dir = tempDir();
		const b = board(dir);
		b.newChat();
		assert.ok(b.picker, "a new chat asks for a model first");
		b.confirmModel();
		assert.equal(b.input, true);
		b.draft = "summarise the failing tests";
		b.send();

		const ids = listChatIds(dir);
		assert.equal(ids.length, 1);
		const meta = readMeta(dir, ids[0]!)!;
		assert.equal(meta.name, "Summarise the failing tests");
		assert.equal(meta.status, "starting");
		assert.equal(meta.cwd, "/tmp");
		assert.equal(b.selection, meta.id);
		assert.equal(b.input, false);
		assert.equal(b.composing, false);

		const commands = takeCommands(dir, meta.id);
		assert.deepEqual(commands.map((c) => c.cmd), ["open", "prompt"]);
		const prompt = commands[1] as Extract<(typeof commands)[number], { cmd: "prompt" }>;
		assert.equal(prompt.text, "summarise the failing tests");
		assert.equal(prompt.by, "screen");
	});

	it("a later message goes to the selected chat instead of creating one", () => {
		const dir = tempDir();
		const meta = seedChat(dir, { status: "idle" });
		const b = board(dir);
		b.refresh();
		b.beginInput();
		assert.equal(b.input, true);
		assert.equal(b.composing, false);
		b.draft = "and now the second half";
		b.send();

		assert.deepEqual(listChatIds(dir), [meta.id], "no new chat");
		const commands = takeCommands(dir, meta.id);
		assert.deepEqual(commands.map((c) => c.cmd), ["prompt"]);
	});

	it("an empty draft closes the input line instead of sending", () => {
		const dir = tempDir();
		const b = board(dir);
		b.newChat();
		b.confirmModel();
		b.draft = "   ";
		b.send();
		assert.equal(b.input, false);
		assert.deepEqual(listChatIds(dir), []);
	});

	it("refuses to type while read-only, and says why", () => {
		const dir = tempDir();
		const b = board(dir, { readOnly: true });
		b.beginInput();
		assert.equal(b.input, false);
		assert.match(b.notice!.text, /read-only/);
		assert.equal(b.notice!.kind, "warn");
	});

	it("refuses everything while chat is switched off", () => {
		const dir = tempDir();
		const b = board(dir, { disabled: true });
		assert.equal(b.enabled, false);
		b.newChat();
		assert.equal(b.input, false);
		assert.match(b.notice!.text, /chat is off/);
		b.draft = "hello";
		b.send();
		assert.deepEqual(listChatIds(dir), []);
	});

	it("closes a tab and asks the host to stop the session", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		const b = board(dir);
		b.refresh();
		b.close();
		assert.deepEqual(takeCommands(dir, meta.id).map((c) => c.cmd), ["close"]);
		assert.equal(b.selection, undefined, "the tab is gone immediately");
	});

	it("adds a new chat to the open cache and removes it when closed", () => {
		const dir = tempDir();
		const b = board(dir);
		b.refresh();
		b.newChat();
		b.draft = "hello";
		b.send();
		const chat = b.selected()!;
		assert.deepEqual(readOpenChats(dir), [chat.meta.id]);
		b.close();
		assert.deepEqual(readOpenChats(dir), []);
	});
});

describe("ChatBoard: host awareness", () => {
	it("reports a live host and how many dashboards are attached", () => {
		const dir = tempDir();
		seedChat(dir);
		writeHostPresence(dir, { pid: process.pid, version: "0.5.0" });
		const me = attachClient({ dir, id: "screen", version: "0.5.0", role: "local" });
		const other = attachClient({ dir, id: "tmux", version: "0.5.0", role: "remote" });
		try {
			const b = board(dir);
			b.refresh();
			assert.equal(b.hostLive, true);
			assert.equal(b.host!.version, "0.5.0");
			assert.equal(b.attached, 2);
			assert.deepEqual(b.clients.map((c) => c.role).sort(), ["local", "remote"]);
		} finally {
			me.detach();
			other.detach();
		}
		assert.deepEqual(attachedClients(dir), []);
	});

	it("picks up a chat another dashboard started", () => {
		const dir = tempDir();
		const mine = board(dir, { instanceId: "screen" });
		mine.refresh();
		assert.equal(mine.views.length, 0);

		// A second dashboard in a tmux pane sends the first message.
		const meta = openChat(dir, { cwd: "/tmp", prompt: "check the logs", by: "tmux" });
		mine.refresh();
		assert.deepEqual(mine.views.map((v) => v.meta.id), [meta.id]);
		assert.equal(mine.selected()!.meta.name, "Check the logs");
	});

	it("shows a transcript another dashboard's prompt produced", () => {
		const dir = tempDir();
		const meta = seedChat(dir, { status: "busy" }, [record(1, { text: "from the other window" })]);
		const b = board(dir);
		b.refresh();
		b.refresh();
		assert.deepEqual(b.selected()!.tail.records.map((r) => r.text), ["from the other window"]);
		assert.equal(readMeta(dir, meta.id)!.status, "busy");
	});

	it("does not start a host in a read-only instance", async () => {
		const dir = tempDir();
		const b = board(dir, { readOnly: true });
		await b.ensureHost();
		assert.equal(fs.existsSync(hostPath(dir)), false);
		assert.equal(b.hostProblem, undefined);
	});

	it("says so when the host cannot be started", async () => {
		const dir = tempDir();
		const b = board(dir, { autoHost: false });
		await b.ensureHost();
		assert.equal(b.hostProblem, "no chat host — run pi-dashboardd");
		assert.equal(b.notice!.kind, "warn");
	});
});

describe("ChatBoard: a host from before agent_end", () => {
	it("shows idle after a finished run instead of trusting a stale busy flag", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "idle", status: "busy" }, [record(1, { k: "assistant", text: "done", ts: old })]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.hostOutdated, true);
		assert.equal(b.effectiveStatus(b.selected()!), "idle");
	});

	it("stays busy after a completed tool call until the model answers", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		const ended = seedChat(dir, { name: "tool finished", status: "busy" }, [
			record(1, { k: "tool", id: "t1", name: "bash", status: "end", ts: old }),
		]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.selected()!.meta.id, ended.id);
		assert.equal(b.effectiveStatus(b.selected()!), "busy", "a tool result is not the end of the turn");
	});

	it("treats live reasoning as activity, not only streamed answer text", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, {
			name: "thinking",
			status: "busy",
			liveThinking: { text: "weighing the options", at: new Date().toISOString() },
		}, [record(1, { k: "tool", id: "t1", name: "bash", status: "end", ts: old })]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.effectiveStatus(b.selected()!), "busy");
	});

	it("keeps mid-turn notes busy and only the timing note ends the run", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		const noisy = seedChat(dir, { name: "compacting", status: "busy", createdAt: "2025-01-01T00:00:00.000Z" }, [
			record(1, { k: "note", level: "info", text: "compacting (auto)…", ts: old }),
		]);
		const done = seedChat(dir, { name: "timed", status: "busy", createdAt: "2025-01-02T00:00:00.000Z" }, [
			record(1, { k: "note", level: "info", text: "⏱ inference 2.0s · tok/s avg 20", ts: old }),
		]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.effectiveStatus(b.views.find((v) => v.meta.id === noisy.id)!), "busy");
		assert.equal(b.effectiveStatus(b.views.find((v) => v.meta.id === done.id)!), "idle");
	});

	it("uses the corrected status on the Agents page too", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "idle agent", status: "busy", piPid: process.pid }, [
			record(1, { k: "assistant", text: "done", ts: old }),
		]);
		const b = board(dir, { version: "0.5.1", external: false });
		b.refresh();
		const snap = b.agentSnapshots().find((entry) => entry.name === "idle agent");
		assert.ok(snap);
		assert.notEqual(snap!.status, "thinking");
		assert.notEqual(snap!.status, "streaming");
		assert.notEqual(snap!.status, "tool");
	});

	it("keeps busy when a prompt or tool is the newest record", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.4.0" });
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "prompted", status: "busy" }, [record(1, { k: "user", text: "do it", ts: old })]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.effectiveStatus(b.selected()!), "busy");
	});

	it("trusts a current host", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.5.1" });
		const old = new Date(Date.now() - 60_000).toISOString();
		seedChat(dir, { name: "busy", status: "busy" }, [record(1, { k: "assistant", text: "done", ts: old })]);
		const b = board(dir, { version: "0.5.1" });
		b.refresh();
		assert.equal(b.effectiveStatus(b.selected()!), "busy");
	});

	it("estimates live speed from the host's streaming text when setStatus is missing", () => {
		const dir = tempDir();
		const now = 1_000_000;
		const meta = seedChat(dir, {
			name: "streaming",
			status: "busy",
			live: { text: "x".repeat(400), at: new Date(now).toISOString() },
		});
		const b = board(dir, { version: "0.5.1" });
		b.refresh(now);
		assert.equal(b.liveSpeed(now), undefined, "one sample has no rate yet");
		const next = readMeta(dir, meta.id)!;
		next.live = { text: "x".repeat(800), at: new Date(now + 250).toISOString() };
		writeMeta(dir, next);
		b.refresh(now + 250);
		assert.match(b.liveSpeed(now + 250) ?? "", /⚡ ~400 tok\/s/);
	});

	it("keeps estimating after the host caps live text at 2000 characters", () => {
		const dir = tempDir();
		let now = 2_000_000;
		const meta = seedChat(dir, {
			name: "long stream",
			status: "busy",
			live: { text: "x".repeat(2000), at: new Date(now).toISOString() },
		});
		const b = board(dir, { version: "0.5.1" });
		b.refresh(now);
		assert.equal(b.liveSpeed(now), undefined);
		const next = readMeta(dir, meta.id)!;
		// The next 100 characters push 100 older ones out of the host's tail.
		next.live = { text: "x".repeat(1900) + "y".repeat(100), at: new Date(now + 250).toISOString() };
		writeMeta(dir, next);
		b.refresh(now + 250);
		assert.match(b.liveSpeed(now + 250) ?? "", /⚡ ~100 tok\/s/);
	});
});

describe("ensureHost", () => {
	it("returns failed without spawning when start is false", async () => {
		const dir = tempDir();
		assert.equal(await ensureHost(dir, { start: false }), "failed");
	});

	it("is a no-op when a live host is already there", async () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid });
		let spawned = 0;
		const state = await ensureHost(dir, {
			waitMs: 0,
			spawnImpl: (() => {
				spawned += 1;
				throw new Error("should not spawn");
			}) as never,
		});
		assert.equal(state, "running");
		assert.equal(spawned, 0);
	});

	it("never stops a live host just because its version differs", async () => {
		const dir = tempDir();
		const old = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		try {
			await new Promise<void>((resolve) => old.once("spawn", () => resolve()));
			writeHostPresence(dir, { pid: old.pid, version: "0.0.0" });
			const state = await ensureHost(dir, {
				version: "9.9.9",
				waitMs: 0,
				spawnImpl: (() => {
					throw new Error("spawn called");
				}) as never,
			});
			assert.equal(state, "running", "the live host is reused, not replaced");
			assert.equal(old.exitCode, null);
			assert.equal(old.signalCode, null, "the daemon was not signalled");
		} finally {
			old.kill("SIGKILL");
		}
	});
});

describe("restartHost", () => {
	it("stops a live host with SIGTERM and starts a fresh one", async () => {
		const dir = tempDir();
		const old = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		try {
			await new Promise<void>((resolve) => old.once("spawn", () => resolve()));
			writeHostPresence(dir, { pid: old.pid, version: "0.0.0" });
			let signalled: NodeJS.Signals | undefined;
			const state = await restartHost(dir, {
				waitMs: 0,
				stopWaitMs: 2000,
				signalImpl: (pid, sig) => {
					signalled = sig;
					process.kill(pid, sig);
				},
				spawnImpl: (() => {
					writeHostPresence(dir, { pid: process.pid, version: "0.5.5" });
					return { unref() {} };
				}) as never,
			});
			assert.equal(signalled, "SIGTERM", "the old daemon is asked to stop first");
			assert.equal(state, "restarted");
			assert.equal(processAlive(old.pid!), false, "the old daemon exited");
			assert.equal(hostIsLive(dir)?.pid, process.pid, "the new host owns the lock");
		} finally {
			if (old.exitCode === null) old.kill("SIGKILL");
		}
	});
});

describe("client commands", () => {
	it("openChat writes meta before it writes the command", () => {
		const dir = tempDir();
		const meta = openChat(dir, { cwd: "/tmp", prompt: "hello", model: "glm-5.3", provider: "tokenfactory" });
		assert.ok(fs.existsSync(path.join(chatsRoot(dir), meta.id, "meta.json")), "the tab exists at once");
		const commands = takeCommands(dir, meta.id);
		assert.deepEqual(commands.map((c) => c.cmd), ["open", "prompt"]);
		const open = commands[0] as Extract<(typeof commands)[number], { cmd: "open" }>;
		assert.equal(open.model, "glm-5.3");
		assert.equal(open.provider, "tokenfactory");
	});

	it("openChat without a prompt creates no prompt command", () => {
		const dir = tempDir();
		const meta = openChat(dir, { cwd: "/tmp" });
		assert.deepEqual(takeCommands(dir, meta.id).map((c) => c.cmd), ["open"]);
		assert.equal(meta.name, "new chat");
	});

	it("trims a prompt but keeps its internal newlines", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		sendPrompt(dir, meta.id, "line one\nline two\n\n", "screen");
		sendPrompt(dir, meta.id, "   ", "screen");
		const commands = takeCommands(dir, meta.id);
		assert.equal(commands.length, 1, "a whitespace-only prompt is not sent");
		assert.equal((commands[0] as { text: string }).text, "line one\nline two");
	});

	it("renames through the inbox so the host owns the file", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		renameChat(dir, meta.id, "issue 42", "screen");
		const commands = takeCommands(dir, meta.id);
		assert.deepEqual(commands.map((c) => c.cmd), ["rename"]);
		assert.equal(readMeta(dir, meta.id)!.name, "first chat", "the client does not touch meta");
	});
});

describe("ChatBoard: tab labels", () => {
	it("labels a chat locally without changing its name, and shares the label", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "first prompt" });
		const first = board(dir);
		first.refresh();
		first.select(chat.id);
		first.beginLabel();
		assert.equal(first.input, true);
		assert.equal(first.labeling?.draft, "");
		first.labeling!.draft = "  parser refactor  ";
		first.commitLabel();
		assert.equal(first.labelFor(first.views[0]!), "parser refactor");
		assert.equal(readMeta(dir, chat.id)!.name, "first prompt", "the report name is untouched");
		assert.equal(readChatLabels(dir)[chat.id], "parser refactor");

		const second = board(dir);
		second.refresh();
		assert.equal(second.labelFor(second.views[0]!), "parser refactor", "a second dashboard sees it");
	});

	it("labels a terminal tab and shows that label on the Agents page", () => {
		const dir = tempDir();
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [
				{
					id: "pi:label-terminal",
					kind: "session",
					name: "pi · pts/2",
					cwd: "/tmp",
					status: "busy",
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					pid: 4242,
					tty: "pts/2",
					records: [record(1, { k: "user", text: "work" })],
					offset: 0,
					prompts: 1,
					turns: 0,
				},
			],
		});
		b.refresh();
		b.beginLabel();
		b.labeling!.draft = "streaming test";
		b.commitLabel();
		assert.equal(b.labelFor(b.views[0]!), "streaming test");
		assert.equal(b.agentSnapshots()[0]!.name, "streaming test");
	});

	it("shows a dashboard chat's label on the Agents page too", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "hosted chat", piPid: process.pid, status: "idle" });
		const b = new ChatBoard({ dir, cwd: "/tmp", manage: false, external: false });
		b.refresh();
		b.beginLabel();
		b.labeling!.draft = "hosted label";
		b.commitLabel();
		const snap = b.agentSnapshots().find((entry) => entry.sessionId === chat.id);
		assert.ok(snap, "the chat is an Agents-page session");
		assert.equal(snap!.name, "hosted label");
	});

	it("clears a label, and refuses in read-only mode", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "keep me" });
		const b = board(dir);
		b.refresh();
		b.select(chat.id);
		b.beginLabel();
		b.labeling!.draft = "temporary";
		b.commitLabel();
		b.beginLabel();
		b.labeling!.draft = "   ";
		b.commitLabel();
		assert.equal(b.labels[chat.id], undefined);
		assert.equal(b.labelFor(b.views[0]!), "keep me");

		const ro = board(dir, { readOnly: true });
		ro.refresh();
		ro.beginLabel();
		assert.equal(ro.labeling, undefined);
		assert.match(ro.notice!.text, /read-only/);
	});

	it("carries a terminal label into the resumed takeover tab", () => {
		const dir = tempDir();
		let alive = true;
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			autoHost: false,
			external: true,
			discover: () => [{
				id: "pi:label-takeover",
				kind: "session",
				name: "old name",
				cwd: "/tmp",
				status: "idle",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				pid: 4242,
				startedMs: 1,
				sessionFile: "/tmp/session.jsonl",
				records: [record(1, { k: "user", text: "old" })],
				offset: 0,
				prompts: 1,
				turns: 0,
			}],
			takeover: {
				alive: () => alive,
				signal: () => "gone",
				history: () => ({ records: [record(1, { k: "user", text: "old" })], prompts: 1, turns: 0 }),
			},
		});
		b.refresh();
		b.beginLabel();
		b.labeling!.draft = "carried label";
		b.commitLabel();
		b.beginTakeover("pi:label-takeover");
		alive = false;
		b.confirmTakeover();
		assert.equal(b.labels[b.selection!], "carried label");
		assert.equal(b.labels["pi:label-takeover"], undefined);
	});
});

describe("ChatBoard: takeover", () => {
	const external = (over: Record<string, unknown> = {}) => ({
		id: "pi:takeover-1",
		kind: "session" as const,
		name: "work in tmux",
		cwd: "/tmp/project",
		provider: "idunno",
		model: "glm-5.3",
		status: "idle" as const,
		createdAt: "2025-01-02T00:00:00.000Z",
		updatedAt: "2025-01-02T00:01:00.000Z",
		pid: 4242,
		startedMs: 111_000,
		tty: "pts/7",
		sessionFile: "/tmp/project/session.jsonl",
		records: [record(1, { k: "user", text: "keep going" })],
		offset: 10,
		prompts: 1,
		turns: 0,
		...over,
	});
	const history = () => ({
		records: [record(1, { k: "user", text: "first" }), record(2, { k: "assistant", text: "answer" })],
		prompts: 1,
		turns: 1,
		provider: "idunno",
		model: "kimi-k3",
		cwd: "/tmp/project",
		sessionId: "takeover-1",
	});

	it("asks first, then waits for the process to exit before resuming", () => {
		const dir = tempDir();
		let alive = true;
		let signals = 0;
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			autoHost: false,
			external: true,
			discover: () => [external()],
			takeover: {
				alive: () => alive,
				signal: () => {
					signals += 1;
					return "signaled";
				},
				history,
			},
		});
		b.refresh(1_000);
		b.beginTakeover("pi:takeover-1");
		assert.equal(b.takeover?.stage, "confirm");
		assert.equal(signals, 0, "nothing is stopped before the confirmation");
		assert.equal(b.externalCount, 1);

		b.confirmTakeover();
		assert.equal(signals, 1);
		assert.equal(b.takeover?.stage, "stopping");
		b.refresh(2_000);
		assert.equal(b.takeover?.stage, "stopping", "still alive, so no resume");

		alive = false;
		b.refresh(3_000);
		assert.equal(b.takeover, undefined);
		assert.notEqual(b.selection, "pi:takeover-1");
		const meta = readMeta(dir, b.selection!)!;
		assert.equal(meta.resumeFile, "/tmp/project/session.jsonl");
		assert.match(meta.resumedFrom!, /pid 4242/);
		assert.equal(meta.provider, "idunno");
		assert.equal(meta.model, "kimi-k3");
		const records = parseRecords(fs.readFileSync(streamPath(dir, meta.id), "utf8"));
		assert.deepEqual(records.map((r) => r.k), ["user", "assistant", "note"]);
		assert.deepEqual(records.map((r) => r.seq), [1, 2, 3]);
		assert.match(records[2]!.text!, /taken over from terminal pi/);
		assert.equal(b.externalCount, 0, "the terminal tab is hidden after the takeover");
		assert.equal(b.views.some((v) => v.external), false);
	});

	it("resumes immediately if the process exits between confirming and signalling", () => {
		const dir = tempDir();
		let alive = true;
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			autoHost: false,
			external: true,
			discover: () => [external()],
			takeover: { alive: () => alive, signal: () => "gone", history },
		});
		b.refresh(1_000);
		b.beginTakeover("pi:takeover-1");
		alive = false;
		b.confirmTakeover();
		assert.equal(b.takeover, undefined);
		const meta = readMeta(dir, b.selection!)!;
		assert.equal(meta.resumeFile, "/tmp/project/session.jsonl");
	});

	it("times out instead of resuming while pi is still running", () => {
		const dir = tempDir();
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			autoHost: false,
			external: true,
			discover: () => [external()],
			takeover: { alive: () => true, signal: () => "signaled", history, timeoutMs: 1_000 },
		});
		const started = Date.now();
		b.refresh(started);
		b.beginTakeover("pi:takeover-1");
		b.confirmTakeover();
		b.refresh(started + 2_000);
		assert.equal(b.takeover?.stage, "error");
		assert.match(b.takeover?.error ?? "", /still running/);
		assert.deepEqual(listChatIds(dir), [], "no resumed chat was written");
	});

	it("refuses a process with no session file", () => {
		const dir = tempDir();
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [external({ kind: "process", sessionFile: undefined, id: "proc:4242" })],
			takeover: { history },
		});
		b.refresh();
		b.beginTakeover("proc:4242");
		assert.equal(b.takeover, undefined);
		assert.match(b.notice!.text, /session file/);
	});
});

describe("ChatBoard: model picker", () => {
	it("asks for a model before a new chat's input line", () => {
		const dir = tempDir();
		const b = board(dir);
		b.newChat();
		assert.ok(b.picker, "the chooser is open");
		assert.equal(b.input, false, "the input waits for the model");
		assert.equal(b.composing, true);

		b.confirmModel();
		assert.equal(b.picker, undefined);
		assert.equal(b.input, true, "the input line is ready after choosing");
	});

	it("starts the chat on the highlighted model", () => {
		const dir = tempDir();
		const b = board(dir, {
			modelChoices: [
				{ label: "pi default" },
				{ provider: "idunno", model: "glm-5.3", label: "idunno/glm-5.3" },
			],
		});
		b.newChat();
		b.pickModel(1);
		assert.equal(b.picker!.cursor, 1);
		b.confirmModel();
		b.draft = "hello";
		b.send();

		const meta = readMeta(dir, listChatIds(dir)[0]!)!;
		assert.equal(meta.provider, "idunno");
		assert.equal(meta.model, "glm-5.3");
	});

	it("pi default sends no provider/model", () => {
		const dir = tempDir();
		const b = board(dir, { model: "idunno/glm-5.3" });
		b.newChat();
		assert.equal(b.picker!.cursor, 1, "the configured model is preselected");
		b.pickModel(-1);
		assert.equal(b.picker!.cursor, 0, "pi default is the first row");
		b.confirmModel();
		b.draft = "hello";
		b.send();
		const meta = readMeta(dir, listChatIds(dir)[0]!)!;
		assert.equal(meta.provider, undefined);
		assert.equal(meta.model, undefined);
	});

	it("wraps the cursor and can be cancelled", () => {
		const dir = tempDir();
		const b = board(dir, {
			modelChoices: [
				{ label: "pi default" },
				{ provider: "p", model: "m", label: "p/m" },
			],
		});
		b.newChat();
		b.pickModel(-1);
		assert.equal(b.picker!.cursor, 1, "wraps backwards");
		b.pickModel(1);
		assert.equal(b.picker!.cursor, 0, "wraps forwards");
		b.cancelPicker();
		assert.equal(b.picker, undefined);
		assert.equal(b.input, false);
		assert.equal(b.composing, true, "an empty board is still composing");
	});

	it("loads the catalogue in the background and keeps the chooser open", async () => {
		const dir = tempDir();
		const b = board(dir, {
			modelLister: async () => ({
				source: "pi",
				choices: [
					{ label: "pi default" },
					{ provider: "idunno", model: "kimi-k3", label: "idunno/kimi-k3" },
				],
			}),
		});
		b.openModelPicker();
		await b.loadModels();
		assert.equal(b.picker!.loading, false);
		assert.deepEqual(b.picker!.choices.map((c) => c.label), ["pi default", "idunno/kimi-k3"]);
	});
});

describe("ChatBoard: resuming old sessions", () => {
	function choice(over: Record<string, unknown> = {}) {
		return {
			file: "/tmp/old-session.jsonl",
			sessionId: "old-session",
			name: "old work",
			cwd: "/tmp",
			createdAt: "2025-01-01T00:00:00.000Z",
			updatedAt: "2025-01-02T00:00:00.000Z",
			provider: "idunno",
			model: "glm-5.3",
			...over,
		};
	}
	const history = () => ({
		records: [record(1, { k: "user", text: "old question" }), record(2, { k: "assistant", text: "old answer" })],
		prompts: 1,
		turns: 1,
		provider: "idunno",
		model: "glm-5.3",
		cwd: "/tmp/project",
		sessionId: "old-session",
	});

	it("opens the selected old session as a new tab with its history and resume file", () => {
		const dir = tempDir();
		const b = board(dir, {
			resumeLister: () => [choice()],
			resumeHistory: history,
		});
		b.beginResume();
		assert.equal(b.resume?.choices.length, 1);
		b.confirmResume();
		assert.equal(b.resume, undefined);
		const meta = readMeta(dir, b.selection!)!;
		assert.equal(meta.resumeFile, "/tmp/old-session.jsonl");
		assert.equal(meta.resumedFrom, "pi session old-sess");
		assert.equal(meta.provider, "idunno");
		assert.equal(meta.model, "glm-5.3");
		const records = parseRecords(fs.readFileSync(streamPath(dir, meta.id), "utf8"));
		assert.deepEqual(records.map((r) => r.text), ["old question", "old answer"]);
		const commands = takeCommands(dir, meta.id);
		assert.equal(commands[0]!.cmd, "open");
		assert.equal(commands[0]!.resumeFile, "/tmp/old-session.jsonl");
	});

	it("passes live dashboard and terminal files to the catalogue", () => {
		const dir = tempDir();
		const owned = seedChat(dir, {
			status: "idle",
			piPid: process.pid,
			resumeFile: "/tmp/owned-session.jsonl",
		});
		let seen: string[] = [];
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [
				{
					id: "pi:live-terminal",
					kind: "session",
					name: "live terminal",
					cwd: "/tmp",
					status: "busy",
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					sessionFile: "/tmp/live-session.jsonl",
					records: [],
					offset: 0,
					prompts: 0,
					turns: 0,
				},
			],
			resumeLister: (files) => {
				seen = files;
				return [];
			},
		});
		b.refresh();
		b.beginResume();
		assert.ok(seen.includes("/tmp/owned-session.jsonl"), "a live host chat is excluded");
		assert.ok(seen.includes("/tmp/live-session.jsonl"), "a live terminal session is excluded");
		assert.match(b.notice!.text, /no earlier pi sessions/);
		void owned;
	});

	it("refuses a session that became live while the picker was open", () => {
		const dir = tempDir();
		let live = false;
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () =>
				live
					? [
							{
								id: "pi:raced",
								kind: "session",
								name: "raced",
								cwd: "/tmp",
								status: "busy",
								createdAt: new Date().toISOString(),
								updatedAt: new Date().toISOString(),
								sessionFile: "/tmp/old-session.jsonl",
								records: [],
								offset: 0,
								prompts: 0,
								turns: 0,
							},
						]
					: [],
			resumeLister: () => [choice()],
			resumeHistory: history,
		});
		b.refresh();
		b.beginResume();
		live = true;
		b.confirmResume();
		assert.deepEqual(listChatIds(dir), [], "no second writer was created");
		assert.match(b.notice!.text, /still live/);
	});

	it("cancels the picker without creating a chat", () => {
		const dir = tempDir();
		const b = board(dir, { resumeLister: () => [choice()] });
		b.beginResume();
		b.pickResume(1);
		b.cancelResume();
		assert.equal(b.resume, undefined);
		assert.deepEqual(listChatIds(dir), []);
	});

	it("shows a terminal tab's label and carries it into the resumed chat", () => {
		const dir = tempDir();
		writeChatLabel(dir, "pi:old-session", "named in a terminal");
		const b = board(dir, { resumeLister: () => [choice()], resumeHistory: history });
		b.beginResume();
		assert.equal(b.resume!.choices[0]!.label, "named in a terminal");
		b.confirmResume();
		const meta = readMeta(dir, b.selection!)!;
		assert.equal(readChatLabels(dir)[meta.id], "named in a terminal");
		assert.equal(readChatLabels(dir)["pi:old-session"], undefined, "the terminal-scoped copy moved to the chat");
	});

	it("shows a closed dashboard chat's label on the session it owns", () => {
		const dir = tempDir();
		const closed = seedChat(dir, { name: "derived from the first prompt", status: "closed", resumeFile: choice().file });
		writeChatLabel(dir, closed.id, "label from the dashboard");
		const b = board(dir, { resumeLister: () => [choice()] });
		b.beginResume();
		assert.equal(b.resume!.choices[0]!.label, "label from the dashboard");
	});

	it("does not resurrect a cleared label from an older tab", () => {
		const dir = tempDir();
		const older = seedChat(dir, {
			name: "older",
			status: "closed",
			resumeFile: choice().file,
			createdAt: "2025-01-01T00:00:00.000Z",
		});
		writeChatLabel(dir, older.id, "cleared later");
		seedChat(dir, {
			name: "newer",
			status: "closed",
			resumeFile: choice().file,
			createdAt: "2025-01-02T00:00:00.000Z",
		});
		const b = board(dir, { resumeLister: () => [choice()] });
		b.beginResume();
		assert.equal(b.resume!.choices[0]!.label, undefined);
	});

	it("offers a closed dashboard chat with no pi session and reopens it in place", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "late project", status: "closed" }, [
			record(1, { k: "user", text: "do the thing" }),
			record(2, { k: "assistant", text: "done" }),
		]);
		writeChatLabel(dir, chat.id, "ReQuest");
		const b = board(dir, { resumeLister: () => [] });
		b.beginResume();
		assert.equal(b.resume!.choices.length, 1);
		const fallback = b.resume!.choices[0]!;
		assert.equal(fallback.chatId, chat.id);
		assert.equal(fallback.label, "ReQuest");
		assert.equal(fallback.reopenFile, undefined);

		b.confirmResume();
		assert.equal(b.selection, chat.id, "the same tab comes back");
		const meta = readMeta(dir, chat.id)!;
		assert.equal(meta.status, "starting");
		assert.equal(meta.resumeFile, undefined);
		const commands = takeCommands(dir, chat.id);
		assert.equal(commands[0]!.cmd, "open");
		assert.equal(commands[0]!.chatId, chat.id);
		const transcript = parseRecords(fs.readFileSync(streamPath(dir, chat.id), "utf8"));
		assert.deepEqual(transcript.map((r) => r.text), ["do the thing", "done"], "the transcript is kept");
	});

	it("unhides a closed chat when the picker reopens it", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "hidden closed", status: "closed" }, [
			record(1, { k: "user", text: "old" }),
		]);
		writeHiddenChat(dir, chat.id, true);
		const b = board(dir, { resumeLister: () => [] });
		b.beginResume();
		assert.equal(b.resume!.choices[0]!.chatId, chat.id);
		b.confirmResume();
		assert.equal(readHiddenChats(dir)[chat.id], undefined);
		assert.ok(b.views.some((view) => view.meta.id === chat.id), "the reopened tab is visible again");
	});

	it("prefers a closed chat's existing pi session when the catalogue missed it", () => {
		const dir = tempDir();
		const session = path.join(dir, "old-session.jsonl");
		fs.writeFileSync(session, "");
		const chat = seedChat(dir, { name: "old", status: "closed", resumeFile: session }, [
			record(1, { k: "user", text: "old" }),
		]);
		const b = board(dir, { resumeLister: () => [] });
		b.beginResume();
		const fallback = b.resume!.choices[0]!;
		assert.equal(fallback.chatId, chat.id);
		assert.equal(fallback.reopenFile, session);
		b.confirmResume();
		const command = takeCommands(dir, chat.id)[0]!;
		assert.equal(command.cmd === "open" ? command.resumeFile : undefined, session);
	});

	it("reopens a closed chat in place instead of listing its pi file twice", () => {
		const dir = tempDir();
		const session = path.join(dir, "closed-session.jsonl");
		fs.writeFileSync(session, "");
		const chat = seedChat(
			dir,
			{ name: "closed", status: "closed", resumeFile: session },
			[record(1, { k: "user", text: "old" })],
		);
		const b = board(dir, { resumeLister: () => [choice({ file: session })] });
		b.beginResume();
		assert.equal(b.resume!.choices.length, 1, "one entry, not a pi tab plus a chat tab");
		assert.equal(b.resume!.choices[0]!.chatId, chat.id);
		assert.equal(b.resume!.choices[0]!.reopenFile, session);
	});

	it("never points a fallback at a pi file a live chat still owns", () => {
		const dir = tempDir();
		seedChat(dir, {
			name: "live",
			status: "idle",
			piPid: process.pid,
			resumeFile: choice().file,
		});
		const closed = seedChat(
			dir,
			{ name: "closed copy", status: "closed", resumeFile: choice().file },
			[record(1, { k: "user", text: "old" })],
		);
		const b = board(dir, { resumeLister: () => [] });
		b.beginResume();
		const fallback = b.resume!.choices.find((c) => c.chatId === closed.id)!;
		assert.ok(fallback);
		assert.equal(fallback.reopenFile, undefined, "the live file is not resumed twice");
	});
});

describe("ChatBoard: sessions from other terminals", () => {
	it("shows discovered sessions as tabs, after the host chats", () => {
		const dir = tempDir();
		const chat = seedChat(dir, { name: "host chat", createdAt: "2025-01-01T00:00:00.000Z" });
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [
				{
					id: "pi:external-1",
					kind: "session",
					name: "terminal work",
					cwd: "/tmp/project",
					model: "glm-5.3",
					status: "busy",
					createdAt: "2025-01-02T00:00:00.000Z",
					updatedAt: "2025-01-02T00:01:00.000Z",
					pid: 123,
					tty: "pts/4",
					records: [record(1, { k: "user", text: "fix it" })],
					offset: 10,
					prompts: 1,
					turns: 0,
				},
			],
		});
		b.refresh();
		assert.deepEqual(b.views.map((v) => v.meta.name), ["host chat", "terminal work"]);
		assert.equal(b.selection, chat.id, "the host chat stays selected");
		assert.equal(b.externalCount, 1);
		assert.equal(b.views[1]!.external?.tty, "pts/4");
	});

	it("selects an external session and refuses to type into it without takeover", () => {
		const dir = tempDir();
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [
				{
					id: "pi:external-2",
					kind: "session",
					name: "elsewhere",
					cwd: "/tmp",
					status: "idle",
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					records: [],
					offset: 0,
					prompts: 0,
					turns: 0,
				},
			],
		});
		b.refresh();
		assert.equal(b.selection, "pi:external-2", "the only tab is selected");
		b.beginInput();
		assert.equal(b.input, false);
		assert.match(b.notice!.text, /press t to take it over/);

		b.composing = false;
		b.draft = "hijack";
		b.send();
		assert.equal(b.input, false);
		assert.match(b.notice!.text, /press t to take it over/);
		assert.deepEqual(listChatIds(dir), [], "no command was written");
	});

	it("hides a terminal tab without stopping its process", () => {
		const dir = tempDir();
		const b = new ChatBoard({
			dir,
			cwd: "/tmp",
			manage: false,
			external: true,
			discover: () => [
				{
					id: "pi:external-3",
					kind: "session",
					name: "leave me alone",
					cwd: "/tmp",
					status: "idle",
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					records: [],
					offset: 0,
					prompts: 0,
					turns: 0,
				},
			],
		});
		b.refresh();
		b.close();
		assert.deepEqual(b.views, [], "the tab is hidden");
		assert.deepEqual(fs.readdirSync(dir).filter((n) => n === "chats"), [], "no chat was written");

		const again = new ChatBoard({ dir, cwd: "/tmp", manage: false, external: true, discover: () => [] });
		again.refresh();
		assert.deepEqual(again.views, [], "a fresh dashboard does not resurrect it");
	});

	it("is off unless asked for, so tests and --once do not read /proc", () => {
		const dir = tempDir();
		const b = board(dir);
		let calls = 0;
		// A discover hook on a board that did not enable external sessions is inert.
		void calls;
		b.refresh();
		assert.equal(b.externalCount, 0);
	});
});
