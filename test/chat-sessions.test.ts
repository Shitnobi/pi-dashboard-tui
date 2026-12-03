/**
 * Sessions that belong to other terminals: JSONL folding, process matching,
 * and the degraded modes when /proc is not readable.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import {
	ExternalSessionWatcher,
	isPiCommandLine,
	listResumableSessions,
	processMatches,
	processStartMs,
	readSessionHistory,
	terminatePi,
	ttyName,
} from "../src/chat/sessions.ts";
import { tempDir } from "./helpers.ts";

function agentDirWith(session: { id: string; cwd: string; timestamp: string }, lines: string[]): string {
	const agentDir = tempDir("pi-agent-");
	const dir = path.join(agentDir, "sessions", "--tmp-project--");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${session.timestamp.replace(/[:.]/g, "-")}_${session.id}.jsonl`);
	const header = { type: "session", version: 3, id: session.id, timestamp: session.timestamp, cwd: session.cwd };
	fs.writeFileSync(file, [JSON.stringify(header), ...lines].map((line) => `${line}\n`).join(""));
	return agentDir;
}

function message(role: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: "message",
		id: `m-${Math.random().toString(16).slice(2)}`,
		timestamp: extra.timestamp ?? new Date().toISOString(),
		message: { role, ...extra },
	});
}

describe("pi session JSONL → chat records", () => {
	it("folds user, assistant thinking and a paired tool call", () => {
		const agentDir = agentDirWith({ id: "abcdef12-3456", cwd: "/work/project", timestamp: "2025-01-01T00:00:00.000Z" }, [
			message("user", { content: [{ type: "text", text: "fix the parser" }], timestamp: "2025-01-01T00:00:01.000Z" }),
			message("assistant", {
				content: [
					{ type: "thinking", thinking: "look first" },
					{ type: "text", text: "I will look." },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } },
				],
				provider: "idunno",
				model: "glm-5.3",
				stopReason: "toolUse",
				timestamp: "2025-01-01T00:00:02.000Z",
			}),
			message("toolResult", {
				content: [{ type: "text", text: "2 failing" }],
				toolCallId: "call-1",
				toolName: "bash",
				isError: false,
				timestamp: "2025-01-01T00:00:04.000Z",
			}),
		]);
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({
			agentDir,
			now: Date.parse("2025-01-01T00:01:00.000Z"),
			procs: null,
			maxAgeMs: 365 * 24 * 60 * 60 * 1000,
		});
		assert.equal(sessions.length, 1);
		const session = sessions[0]!;
		assert.equal(session.kind, "session");
		assert.equal(session.name, "Fix the parser");
		assert.equal(session.provider, "idunno");
		assert.equal(session.model, "glm-5.3");
		assert.equal(session.status, "busy", "last record was a tool result");
		assert.equal(session.prompts, 1);
		const kinds = session.records.map((r) => r.k);
		assert.deepEqual(kinds, ["user", "assistant", "tool", "tool"]);
		assert.equal(session.records[1]!.thinking, "look first");
		assert.equal(session.records[2]!.args, "npm test");
		const result = session.records[3]!;
		assert.equal(result.status, "end");
		assert.equal(result.durationMs, 2000, "start 2s, result 4s");
	});

	it("starts from an incremental offset instead of re-reading the file", () => {
		const agentDir = agentDirWith({ id: "abcdef12-3456", cwd: "/tmp", timestamp: "2025-01-01T00:00:00.000Z" }, [
			message("user", { content: [{ type: "text", text: "one" }] }),
			message("assistant", { content: [{ type: "text", text: "two" }], stopReason: "stop" }),
		]);
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({ agentDir, now: Date.now(), procs: null, maxAgeMs: 365 * 24 * 60 * 60 * 1000 });
		const file = sessions[0]!.sessionFile!;
		const before = sessions[0]!.records.length;
		fs.appendFileSync(file, `${message("user", { content: [{ type: "text", text: "three" }] })}\n`);
		const next = watcher.discover({ agentDir, now: Date.now(), procs: null, maxAgeMs: 365 * 24 * 60 * 60 * 1000 });
		assert.equal(next[0]!.records.length, before + 1);
		assert.equal(next[0]!.records.at(-1)!.text, "three");
	});
});

describe("the resumable-session catalogue", () => {
	it("lists newest first, names each from its first prompt, and can exclude live files", () => {
		const agentDir = tempDir("pi-agent-");
		const dir = path.join(agentDir, "sessions", "--tmp-project--");
		fs.mkdirSync(dir, { recursive: true });
		const write = (id: string, timestamp: string, prompt: string, model: string): string => {
			const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
			const header = { type: "session", version: 3, id, timestamp, cwd: "/tmp/project" };
			fs.writeFileSync(
				file,
				[
					JSON.stringify(header),
					message("user", { content: [{ type: "text", text: prompt }] }),
					message("assistant", {
						content: [{ type: "text", text: "done" }],
						provider: "idunno",
						model,
						stopReason: "stop",
					}),
				].join("\n") + "\n",
			);
			return file;
		};
		const older = write("older", "2025-01-01T00:00:00.000Z", "fix the parser", "glm-5.3");
		const newer = write("newer", "2025-02-01T00:00:00.000Z", "resume the launcher", "kimi-k3");
		const oldAt = Date.parse("2025-02-01T00:00:00.000Z");
		fs.utimesSync(older, oldAt / 1000, oldAt / 1000);
		const newAt = Date.parse("2025-03-01T00:00:00.000Z");
		fs.utimesSync(newer, newAt / 1000, newAt / 1000);
		const now = Date.parse("2025-03-02T00:00:00.000Z");

		const list = listResumableSessions({ agentDir, now, maxAgeMs: 3650 * 24 * 60 * 60 * 1000 });
		assert.deepEqual(list.map((entry) => entry.name), ["Resume the launcher", "Fix the parser"]);
		assert.equal(list[0]!.model, "kimi-k3");
		assert.equal(list[1]!.cwd, "/tmp/project");
		assert.equal(list[0]!.sessionId, "newer");

		const filtered = listResumableSessions({
			agentDir,
			now,
			maxAgeMs: 3650 * 24 * 60 * 60 * 1000,
			excludeFiles: [newer],
		});
		assert.deepEqual(filtered.map((entry) => entry.sessionId), ["older"]);
	});

	it("ignores files that are not pi sessions", () => {
		const agentDir = tempDir("pi-agent-");
		const dir = path.join(agentDir, "sessions", "--x--");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "notes.jsonl"), '{"type":"message"}\n');
		assert.deepEqual(listResumableSessions({ agentDir }), []);
	});

	it("does not stop the catalogue at 30 sessions", () => {
		const agentDir = tempDir("pi-agent-");
		const dir = path.join(agentDir, "sessions", "--tmp-project--");
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 35; i++) {
			const timestamp = new Date(Date.parse("2025-01-01T00:00:00.000Z") + i * 60_000).toISOString();
			const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_s${i}.jsonl`);
			fs.writeFileSync(
				file,
				[
					JSON.stringify({ type: "session", version: 3, id: `s${i}`, timestamp, cwd: "/tmp/project" }),
					message("user", { content: [{ type: "text", text: `prompt ${i}` }] }),
				].join("\n") + "\n",
			);
		}
		const list = listResumableSessions({ agentDir });
		assert.equal(list.length, 35, "every past session is offered");
	});
});

describe("resuming a session (takeover)", () => {
	it("folds the whole file, renumbers records, and keeps model changes", () => {
		const agentDir = agentDirWith({ id: "resume-1", cwd: "/work/project", timestamp: "2025-01-01T00:00:00.000Z" }, [
			message("user", { content: [{ type: "text", text: "first" }] }),
			JSON.stringify({
				type: "model_change",
				id: "mc1",
				timestamp: "2025-01-01T00:00:02.000Z",
				provider: "idunno",
				modelId: "kimi-k3",
			}),
			message("assistant", { content: [{ type: "text", text: "one" }], stopReason: "stop" }),
			message("user", { content: [{ type: "text", text: "second" }] }),
			message("assistant", { content: [{ type: "text", text: "two" }], stopReason: "stop" }),
		]);
		const session = new ExternalSessionWatcher().discover({
			agentDir,
			now: Date.now(),
			procs: null,
			maxAgeMs: 365 * 24 * 60 * 60 * 1000,
		})[0]!;
		const history = readSessionHistory(session.sessionFile!)!;
		assert.equal(history.sessionId, "resume-1");
		assert.equal(history.cwd, "/work/project");
		assert.equal(history.provider, "idunno");
		assert.equal(history.model, "kimi-k3");
		assert.equal(history.prompts, 2);
		assert.equal(history.turns, 2);
		assert.deepEqual(history.records.map((r) => r.seq), [1, 2, 3, 4]);
		assert.deepEqual(history.records.map((r) => r.k), ["user", "assistant", "user", "assistant"]);

		const tail = readSessionHistory(session.sessionFile!, 2)!;
		assert.deepEqual(tail.records.map((r) => r.seq), [1, 2], "a display cap stays contiguous");
		assert.equal(tail.records[1]!.text, "two");
	});

	it("keeps more than 4000 records by default", () => {
		const lines = Array.from({ length: 4100 }, (_, i) =>
			message("user", { content: [{ type: "text", text: `message ${i + 1}` }] }),
		);
		const agentDir = agentDirWith(
			{ id: "long-session", cwd: "/tmp/project", timestamp: "2025-01-01T00:00:00.000Z" },
			lines,
		);
		const file = path.join(agentDir, "sessions", "--tmp-project--", "2025-01-01T00-00-00-000Z_long-session.jsonl");
		const history = readSessionHistory(file)!;
		assert.equal(history.records.length, 4100);
		assert.equal(history.records[0]!.text, "message 1");
		assert.equal(history.records.at(-1)!.text, "message 4100");
		assert.equal(history.records.at(-1)!.seq, 4100);
	});

	it("rejects a file that is not a pi session", () => {
		const dir = tempDir();
		const file = path.join(dir, "notes.jsonl");
		fs.writeFileSync(file, '{"type":"message"}\n');
		assert.equal(readSessionHistory(file), undefined);
	});

	it("recognises a live pi process and refuses to signal a missing one", async () => {
		assert.equal(processMatches(99_999_999), false);
		assert.equal(terminatePi(99_999_999), "gone");
		const child = spawn("bash", ["-c", "exec -a pi sleep 30"], { stdio: "ignore" });
		try {
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(processMatches(child.pid!), true, "argv[0] is pi");
			assert.equal(terminatePi(child.pid!), "signaled");
			await new Promise<void>((resolve) => child.once("exit", () => resolve()));
		} finally {
			child.kill("SIGKILL");
		}
	});
});

describe("process matching", () => {
	it("recognises a pi command line", () => {
		assert.equal(isPiCommandLine("pi\0--continue\0"), true);
		assert.equal(isPiCommandLine("node\0/home/me/.local/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js\0"), true);
		assert.equal(isPiCommandLine("node\0/home/me/app/index.js\0"), false);
		assert.equal(isPiCommandLine(""), false);
	});

	it("parses start times and terminal names", () => {
		const stat = "123 (pi) S 1 123 123 34829 123 4194304 1 0 0 0 0 0 0 0 20 0 1 0 500 0 0";
		const start = processStartMs(stat, 1_000_000);
		assert.equal(start, 1_000_000 + (500 * 1000) / 100);
		assert.equal(ttyName(34829), "pts/13");
		assert.equal(ttyName(0), undefined);
	});

	it("prefers the session whose header matches the process start", () => {
		const agentDir = agentDirWith({ id: "fresh", cwd: "/work/project", timestamp: "2025-01-01T00:00:00.000Z" }, [
			message("user", { content: [{ type: "text", text: "fresh chat" }], timestamp: "2025-01-01T00:00:01.000Z" }),
			message("assistant", { content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: "2025-01-01T00:00:02.000Z" }),
		]);
		// An older conversation in the same cwd, also touched recently.
		const olderDir = agentDirWith({ id: "older", cwd: "/work/project", timestamp: "2024-01-01T00:00:00.000Z" }, [
			message("user", { content: [{ type: "text", text: "old chat" }] }),
			message("assistant", { content: [{ type: "text", text: "old" }], stopReason: "stop" }),
		]);
		const sessionsDir = path.join(agentDir, "sessions");
		for (const entry of fs.readdirSync(path.join(olderDir, "sessions"))) {
			fs.cpSync(path.join(olderDir, "sessions", entry), path.join(sessionsDir, `old-${entry}`), { recursive: true });
		}
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({
			agentDir,
			now: Date.parse("2025-01-01T00:01:00.000Z"),
			procs: [{ pid: 4242, startedMs: Date.parse("2025-01-01T00:00:00.500Z"), cwd: "/work/project", tty: "pts/1" }],
			maxAgeMs: 3650 * 24 * 60 * 60 * 1000,
		});
		assert.equal(sessions.length, 1, "one process, one session");
		assert.equal(sessions[0]!.sessionFile?.includes("fresh"), true);
		assert.equal(sessions[0]!.pid, 4242);
	});

	it("does not let a lagging snapshot grey out a busy transcript", () => {
		const agentDir = agentDirWith({ id: "busy-snap", cwd: "/tmp", timestamp: new Date().toISOString() }, [
			message("user", { content: [{ type: "text", text: "run it" }] }),
			message("assistant", {
				content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "sleep 30" } }],
				stopReason: "toolUse",
			}),
			message("toolResult", {
				content: [{ type: "text", text: "still running" }],
				toolCallId: "t1",
				toolName: "bash",
				isError: false,
			}),
		]);
		const file = listResumableSessions({ agentDir })[0]!.file;
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({
			agentDir,
			now: Date.now(),
			procs: null,
			snapshots: [
				{
					status: "idle",
					sessionFile: file,
					pid: process.pid,
					updatedAt: new Date().toISOString(),
				} as never,
			],
		});
		assert.equal(sessions[0]!.status, "busy", "the transcript's in-flight tool wins over a stale snapshot");
	});

	it("shows a terminal process that has no session file yet", () => {
		const agentDir = tempDir("pi-agent-");
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({
			agentDir,
			now: Date.now(),
			procs: [{ pid: 777, startedMs: Date.now() - 1000, cwd: "/tmp", tty: "pts/9" }],
		});
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]!.id, "proc:777");
		assert.equal(sessions[0]!.kind, "process");
		assert.match(sessions[0]!.records[0]!.text ?? "", /pts\/9/);
	});

	it("excludes the dashboard host's own pids and files", () => {
		const agentDir = agentDirWith({ id: "owned", cwd: "/tmp", timestamp: new Date().toISOString() }, [
			message("user", { content: [{ type: "text", text: "host chat" }] }),
			message("assistant", { content: [{ type: "text", text: "ok" }], stopReason: "stop" }),
		]);
		const file = listResumableSessions({ agentDir })[0]!.file;
		const watcher = new ExternalSessionWatcher();
		const now = Date.now();
		const procs = [{ pid: 4242, startedMs: now - 1000, cwd: "/tmp", tty: "pts/1" }];
		const byFile = watcher.discover({ agentDir, now, procs, excludeFiles: [file] });
		assert.equal(byFile.some((entry) => entry.sessionFile === file), false);
		const byPid = watcher.discover({ agentDir: tempDir("pi-agent-"), now, procs, excludePids: [4242] });
		assert.deepEqual(byPid, [], "an excluded host child is not rediscovered as proc:<pid>");
	});

	it("shows a recently written session even when /proc could not pair it", () => {
		const agentDir = agentDirWith({ id: "chainlab", cwd: "/work/chainlab", timestamp: new Date().toISOString() }, [
			message("user", { content: [{ type: "text", text: "build chainlab" }] }),
			message("assistant", {
				content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "cargo test" } }],
				stopReason: "toolUse",
			}),
		]);
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({
			agentDir,
			now: Date.now(),
			// A live process whose cwd is readable but unrelated; pairing fails.
			procs: [{ pid: 999, startedMs: 1, cwd: "/somewhere/else", tty: undefined }],
		});
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]!.id, "pi:chainlab");
		assert.equal(sessions[0]!.name, "Build chainlab");
	});

	it("falls back to recent files when /proc is unavailable", () => {
		const agentDir = agentDirWith({ id: "recent", cwd: "/tmp", timestamp: new Date().toISOString() }, [
			message("user", { content: [{ type: "text", text: "live now" }] }),
			message("assistant", { content: [{ type: "text", text: "yes" }], stopReason: "stop" }),
		]);
		const watcher = new ExternalSessionWatcher();
		const sessions = watcher.discover({ agentDir, now: Date.now(), procs: null });
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]!.id, "pi:recent");
		assert.equal(sessions[0]!.pid, undefined);
	});
});
