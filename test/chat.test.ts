/**
 * The chat on-disk format: meta round-trips, the append-only transcript, the
 * inbox, presence, and the incremental reader.
 *
 * These are the parts two dashboards depend on agreeing about, so they are
 * tested without a process, a terminal, or a state directory of their own.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	CHAT_FORMAT_VERSION,
	appendRecord,
	hostIsLive,
	inboxDir,
	isChatId,
	listChatIds,
	metaPath,
	newChatId,
	newInstanceId,
	parseMeta,
	parseRecords,
	processAlive,
	readClients,
	readHostPresence,
	readMeta,
	streamPath,
	takeCommands,
	writeCommand,
	writeHostPresence,
	writeJsonAtomic,
	writeMeta,
	type ChatMeta,
} from "../src/chat/protocol.ts";
import { ChatReader, deriveChatName, foldTools, foldTurns, lastAssistantText, staleChatDirs, MAX_TAIL_RECORDS, TAIL_LINES } from "../src/chat/read.ts";
import { splitModel } from "../src/chat/board.ts";
import { tempDir } from "./helpers.ts";
import { chatMeta, record, seedChat } from "./chatfixtures.ts";

describe("chat ids", () => {
	it("are short, lowercase hex and unique", () => {
		const ids = new Set(Array.from({ length: 200 }, () => newChatId()));
		assert.equal(ids.size, 200);
		for (const id of ids) {
			assert.equal(id.length, 10);
			assert.ok(isChatId(id), id);
			assert.match(id, /^[0-9a-f]+$/);
		}
	});

	it("reject anything that is not one of ours", () => {
		for (const bad of ["", "abc", "../etc", "ABCDEF0123", "0123456789a"]) {
			assert.equal(isChatId(bad), false, bad);
		}
	});

	it("build instance ids that name the host and the process", () => {
		const id = newInstanceId();
		assert.ok(id.includes(String(process.pid)));
		assert.ok(!/[/\\: ]/.test(id), id);
	});
});

describe("parseMeta", () => {
	it("round-trips a written meta", () => {
		const dir = tempDir();
		const meta = chatMeta({ name: "scraper notes", model: "glm-5.3", provider: "tokenfactory", prompts: 2, turns: 1 });
		writeMeta(dir, meta);
		// parseMeta fills every optional key, so compare what survives JSON.
		assert.deepEqual(JSON.parse(JSON.stringify(readMeta(dir, meta.id))), JSON.parse(JSON.stringify(meta)));
	});

	it("fills in what a newer or half-written file left out", () => {
		const id = newChatId();
		const parsed = parseMeta({ id }, id)!;
		assert.equal(parsed.name, id, "falls back to the id");
		assert.equal(parsed.status, "closed", "an unknown status is not treated as busy");
		assert.equal(parsed.seq, 0);
		assert.equal(parsed.v, CHAT_FORMAT_VERSION);
	});

	it("keeps a status it recognises, including error text", () => {
		const id = newChatId();
		const parsed = parseMeta({ id, status: "busy", lastError: "rate limited", live: { text: "half a sen" } }, id)!;
		assert.equal(parsed.status, "busy");
		assert.equal(parsed.lastError, "rate limited");
		assert.equal(parsed.live?.text, "half a sen");
	});

	it("keeps pi's pending steering and follow-up queues", () => {
		const id = newChatId();
		const parsed = parseMeta(
			{
				id,
				status: "busy",
				pending: {
					steering: ["check the launcher", "  and the path  "],
					followUp: ["then summarise"],
					updatedAt: "2026-12-03T00:00:00.000Z",
				},
			},
			id,
		)!;
		assert.deepEqual(parsed.pending?.steering, ["check the launcher", "and the path"]);
		assert.deepEqual(parsed.pending?.followUp, ["then summarise"]);
		assert.equal(parsed.pending?.updatedAt, "2026-12-03T00:00:00.000Z");
		assert.equal(parseMeta({ id, pending: { steering: [], followUp: [] } }, id)!.pending, undefined);
	});

	it("keeps pi's context usage, including the unknown state after compaction", () => {
		const id = newChatId();
		const parsed = parseMeta(
			{ id, contextUsage: { tokens: 54_000, contextWindow: 128_000, percent: 42.1875 } },
			id,
		)!;
		assert.deepEqual(parsed.contextUsage, { tokens: 54_000, contextWindow: 128_000, percent: 42.1875 });

		const unknown = parseMeta(
			{ id, contextUsage: { tokens: null, contextWindow: 128_000, percent: null } },
			id,
		)!;
		assert.deepEqual(unknown.contextUsage, { tokens: null, contextWindow: 128_000, percent: null });

		assert.equal(
			parseMeta({ id, contextUsage: { tokens: 1, contextWindow: 0, percent: 1 } }, id)!.contextUsage,
			undefined,
			"a window-less reading is dropped rather than rendered",
		);
	});

	it("rejects junk instead of inventing a chat", () => {
		assert.equal(parseMeta(undefined, newChatId()), undefined);
		assert.equal(parseMeta("nope", newChatId()), undefined);
		assert.equal(parseMeta([], newChatId()), undefined);
		assert.equal(parseMeta({}, "not-an-id"), undefined);
	});

	it("returns undefined for a missing or unparsable file", () => {
		const dir = tempDir();
		assert.equal(readMeta(dir, newChatId()), undefined);
		const meta = seedChat(dir);
		fs.writeFileSync(metaPath(dir, meta.id), "{ this is not json");
		assert.equal(readMeta(dir, meta.id), undefined);
	});
});

describe("writeJsonAtomic", () => {
	it("leaves no temp files behind and never a partial file", () => {
		const dir = tempDir();
		const file = path.join(dir, "meta.json");
		for (let i = 0; i < 20; i++) writeJsonAtomic(file, { i });
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { i: 19 });
		assert.deepEqual(fs.readdirSync(dir), ["meta.json"]);
	});

	it("creates the parent directory", () => {
		const dir = tempDir();
		const file = path.join(dir, "deep", "er", "meta.json");
		writeJsonAtomic(file, { ok: true });
		assert.ok(fs.existsSync(file));
	});
});

describe("listChatIds", () => {
	it("returns only chat directories, and nothing when there is no chats root", () => {
		const dir = tempDir();
		assert.deepEqual(listChatIds(dir), []);
		const a = seedChat(dir, { createdAt: "2025-01-01T00:00:01.000Z" });
		const b = seedChat(dir, { createdAt: "2025-01-01T00:00:02.000Z" });
		fs.mkdirSync(path.join(dir, "chats", "not-a-chat"), { recursive: true });
		fs.writeFileSync(path.join(dir, "chats", "stray.json"), "{}");
		assert.deepEqual(listChatIds(dir).sort(), [a.id, b.id].sort());
	});
});

describe("transcript", () => {
	it("appends and parses records in order", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		appendRecord(dir, meta.id, record(1, { text: "hello" }));
		appendRecord(dir, meta.id, record(2, { k: "assistant", text: "hi" }));
		const records = parseRecords(fs.readFileSync(streamPath(dir, meta.id), "utf8"));
		assert.deepEqual(
			records.map((r) => [r.seq, r.k, r.text]),
			[
				[1, "user", "hello"],
				[2, "assistant", "hi"],
			],
		);
	});

	it("drops a half-written final line but keeps everything before it", () => {
		const text = `${JSON.stringify(record(1))}\n{"seq":2,"k":"assis`;
		assert.deepEqual(parseRecords(text).map((r) => r.seq), [1]);
	});

	it("skips unparsable lines in the middle and records it does not recognise", () => {
		const text = `${JSON.stringify(record(1))}\nnot json\n${JSON.stringify(record(3))}\n${JSON.stringify({ seq: 4 })}\n`;
		assert.deepEqual(parseRecords(text).map((r) => r.seq), [1, 3]);
	});
});

describe("inbox", () => {
	it("takes commands in the order they were written and empties the box", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		writeCommand(dir, meta.id, { v: 1, cmd: "prompt", chatId: meta.id, text: "one", by: "screen" });
		writeCommand(dir, meta.id, { v: 1, cmd: "abort", chatId: meta.id, by: "tmux" });
		const first = takeCommands(dir, meta.id);
		assert.deepEqual(first.map((c) => c.cmd), ["prompt", "abort"]);
		assert.deepEqual(takeCommands(dir, meta.id), []);
		assert.deepEqual(fs.readdirSync(inboxDir(dir, meta.id)), []);
	});

	it("names the writer in the filename and strips anything path-shaped", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		const file = writeCommand(dir, meta.id, { v: 1, cmd: "abort", chatId: meta.id, by: "a/b evil id" });
		assert.equal(path.dirname(file), inboxDir(dir, meta.id), "stays inside the chat");
		assert.ok(path.basename(file).endsWith("abevilid.json"), path.basename(file));
	});

	it("throws away a command a writer crashed halfway through", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		fs.writeFileSync(path.join(inboxDir(dir, meta.id), "0000000000001-dead-screen.json"), "{ not json");
		writeCommand(dir, meta.id, { v: 1, cmd: "abort", chatId: meta.id, by: "screen" });
		assert.deepEqual(takeCommands(dir, meta.id).map((c) => c.cmd), ["abort"]);
		assert.equal(fs.readdirSync(inboxDir(dir, meta.id)).length, 0);
	});

	it("is empty for a chat that has no inbox directory", () => {
		const dir = tempDir();
		assert.deepEqual(takeCommands(dir, newChatId()), []);
	});
});

describe("presence", () => {
	it("treats a missing or malformed host file as no host", () => {
		const dir = tempDir();
		assert.equal(readHostPresence(dir), undefined);
		assert.equal(hostIsLive(dir), undefined);
		fs.writeFileSync(path.join(dir, "host.json"), "{");
		assert.equal(hostIsLive(dir), undefined);
	});

	it("reads a host written by a live process", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.5.0", chats: ["a"] });
		const host = hostIsLive(dir)!;
		assert.equal(host.pid, process.pid);
		assert.equal(host.version, "0.5.0");
		assert.deepEqual(host.chats, ["a"]);
	});

	it("does not believe a host whose pid is gone", () => {
		const dir = tempDir();
		// pid 0 is never a process; processAlive has to say no, not throw.
		writeHostPresence(dir, { pid: 0 });
		assert.equal(processAlive(0), false);
		assert.equal(hostIsLive(dir), undefined);
	});

	it("ignores client files from dead processes", () => {
		const dir = tempDir();
		const live = path.join(dir, "clients");
		fs.mkdirSync(live, { recursive: true });
		fs.writeFileSync(
			path.join(live, "me.json"),
			JSON.stringify({ id: "me", pid: process.pid, role: "screen", heartbeat: new Date().toISOString() }),
		);
		fs.writeFileSync(path.join(live, "ghost.json"), JSON.stringify({ id: "ghost", pid: 0 }));
		fs.writeFileSync(path.join(live, "junk.json"), "{");
		assert.deepEqual(readClients(dir).map((c) => c.id), ["me"]);
	});
});

describe("ChatReader", () => {
	it("only reads what was appended since the last poll", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		const reader = new ChatReader();
		assert.deepEqual(reader.refresh(dir, meta.id).records, []);

		appendRecord(dir, meta.id, record(1));
		assert.deepEqual(reader.refresh(dir, meta.id).records.map((r) => r.seq), [1]);

		appendRecord(dir, meta.id, record(2));
		const tail = reader.refresh(dir, meta.id);
		assert.deepEqual(tail.records.map((r) => r.seq), [1, 2], "the earlier record is kept");
		assert.equal(tail.offset, fs.statSync(streamPath(dir, meta.id)).size);
	});

	it("waits for a complete line instead of rendering half a record", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		const reader = new ChatReader();
		const line = JSON.stringify(record(1));
		fs.appendFileSync(streamPath(dir, meta.id), line.slice(0, 10));
		assert.deepEqual(reader.refresh(dir, meta.id).records, []);
		fs.appendFileSync(streamPath(dir, meta.id), `${line.slice(10)}\n`);
		assert.deepEqual(reader.refresh(dir, meta.id).records.map((r) => r.seq), [1]);
	});

	it("starts over when the transcript is truncated", () => {
		const dir = tempDir();
		const meta = seedChat(dir, {}, [record(1), record(2)]);
		const reader = new ChatReader();
		assert.equal(reader.refresh(dir, meta.id).records.length, 2);
		fs.writeFileSync(streamPath(dir, meta.id), `${JSON.stringify(record(1, { text: "rewritten" }))}\n`);
		const tail = reader.refresh(dir, meta.id);
		assert.deepEqual(tail.records.map((r) => r.text), ["rewritten"]);
	});

	it("flags a gap when the writer skipped a seq", () => {
		const dir = tempDir();
		const meta = seedChat(dir, {}, [record(1)]);
		const reader = new ChatReader();
		reader.refresh(dir, meta.id);
		appendRecord(dir, meta.id, record(5));
		assert.equal(reader.refresh(dir, meta.id).gap, true);
	});

	it("opens at the end of a long transcript and pages backwards only when asked", () => {
		const dir = tempDir();
		const records = Array.from({ length: 250 }, (_, i) => record(i + 1, { text: `message ${i + 1}` }));
		const meta = seedChat(dir, {}, records);
		const reader = new ChatReader();

		const tail = reader.refresh(dir, meta.id);
		assert.equal(tail.records.length, TAIL_LINES, "only the newest lines are loaded");
		assert.equal(tail.records[0]!.seq, 151);
		assert.equal(tail.records[tail.records.length - 1]!.seq, 250);
		assert.equal(tail.hasEarlier, true);

		const older = reader.loadEarlier(dir, meta.id)!;
		assert.equal(older.records.length, 200);
		assert.equal(older.records[0]!.seq, 51);
		assert.equal(older.hasEarlier, true);

		const whole = reader.loadEarlier(dir, meta.id)!;
		assert.equal(whole.records.length, 250);
		assert.equal(whole.records[0]!.seq, 1);
		assert.equal(whole.hasEarlier, false);
		assert.equal(reader.loadEarlier(dir, meta.id), undefined, "nothing older to load");
	});

	it("bounds the in-memory tail while a chat streams, and pages dropped records back", () => {
		const dir = tempDir();
		const initial = Array.from({ length: 800 }, (_, i) => record(i + 1, { text: `message ${i + 1}` }));
		const meta = seedChat(dir, {}, initial);
		const reader = new ChatReader();
		const seeded = reader.refresh(dir, meta.id);
		assert.deepEqual(seeded.records.map((r) => r.seq), Array.from({ length: 100 }, (_, i) => 701 + i));

		// Append far more records than the in-memory window allows.
		for (let seq = 801; seq <= 1400; seq++) {
			appendRecord(dir, meta.id, record(seq, { text: `message ${seq}` }));
		}
		const tail = reader.refresh(dir, meta.id);
		assert.equal(tail.records.length, MAX_TAIL_RECORDS, "memory stays bounded");
		assert.equal(tail.records[0]!.seq, 801);
		assert.equal(tail.records[tail.records.length - 1]!.seq, 1400);
		assert.equal(tail.hasEarlier, true);

		const older = reader.loadEarlier(dir, meta.id)!;
		assert.equal(older.records[0]!.seq, 701, "dropped records are read back from disk");
		assert.equal(older.records[older.records.length - 1]!.seq, 1400);
		assert.equal(new Set(older.records.map((r) => r.seq)).size, older.records.length, "no duplicates");
	});

	it("builds a view and notices an orphaned chat", () => {
		const dir = tempDir();
		const meta = seedChat(dir, { status: "busy", hostPid: 0 }, [record(1)]);
		const reader = new ChatReader();
		const view = reader.view(dir, meta.id)!;
		assert.equal(view.orphaned, true, "hostPid 0 is not a live daemon");
		assert.equal(view.ended, false);
		assert.equal(view.tail.records.length, 1);
		assert.equal(reader.view(dir, newChatId()), undefined);
	});

	it("lists chats oldest first and forgets a closed one", () => {
		const dir = tempDir();
		const b = seedChat(dir, { createdAt: "2025-01-02T00:00:00.000Z" });
		const a = seedChat(dir, { createdAt: "2025-01-01T00:00:00.000Z" });
		const reader = new ChatReader();
		assert.deepEqual(reader.views(dir).map((v) => v.meta.id), [a.id, b.id]);
		reader.forget(a.id);
		assert.deepEqual(reader.views(dir).map((v) => v.meta.id), [a.id, b.id], "the files are still there");
	});

	it("finds chat directories that have no readable meta", () => {
		const dir = tempDir();
		const meta = seedChat(dir);
		fs.mkdirSync(path.join(dir, "chats", newChatId()), { recursive: true });
		assert.deepEqual(staleChatDirs(dir).map((s) => s.id), listChatIds(dir).filter((id) => id !== meta.id));
	});
});

describe("deriveChatName", () => {
	it("turns the opening prompt into a tab label", () => {
		assert.equal(deriveChatName("please fix the flaky launcher test"), "Fix the flaky launcher test");
		assert.equal(deriveChatName("  \n\n  hello there\nmore"), "There");
		assert.equal(deriveChatName("1. build the dashboard"), "Build the dashboard");
		assert.equal(deriveChatName(""), "New chat");
		assert.equal(deriveChatName("hi"), "Hi");
	});

	it("truncates on a word boundary", () => {
		const name = deriveChatName("investigate why the reader drops the last line of a transcript when the writer is slow");
		assert.ok(name.length <= 29, name);
		assert.ok(name.endsWith("…"));
		assert.ok(!name.includes("  "));
	});
});

describe("foldTurns / foldTools / lastAssistantText", () => {
	it("groups records under the prompt that caused them", () => {
		const turns = foldTurns([
			record(1, { text: "one" }),
			record(2, { k: "assistant", text: "a" }),
			record(3, { k: "tool", id: "t1", status: "start" }),
			record(4, { text: "two" }),
		]);
		assert.equal(turns.length, 2);
		assert.equal(turns[0]!.user?.text, "one");
		assert.equal(turns[0]!.items.length, 2);
		assert.equal(turns[1]!.items.length, 0);
	});

	it("pairs tool start and end into one call", () => {
		const calls = foldTools([
			record(1, { k: "tool", id: "t1", name: "bash", args: "npm test", status: "start" }),
			record(2, { k: "tool", id: "t1", name: "bash", status: "end", result: "ok", durationMs: 1200 }),
		]);
		assert.equal(calls.length, 1);
		assert.deepEqual([calls[0]!.name, calls[0]!.status, calls[0]!.result], ["bash", "ok", "ok"]);
	});

	it("marks a failed tool and keeps an unfinished one running", () => {
		const calls = foldTools([
			record(1, { k: "tool", id: "a", status: "start" }),
			record(2, { k: "tool", id: "a", status: "end", isError: true }),
			record(3, { k: "tool", id: "b", status: "start" }),
		]);
		assert.deepEqual(calls.map((c) => c.status), ["error", "running"]);
	});

	it("finds the newest assistant paragraph for a peek", () => {
		const text = lastAssistantText([
			record(1, { k: "assistant", text: "first" }),
			record(2, { k: "user" }),
			record(3, { k: "assistant", text: "  second\n\n  point  " }),
		]);
		assert.equal(text, "second point");
		assert.equal(lastAssistantText([]), undefined);
		assert.ok(lastAssistantText([record(1, { k: "assistant", text: "x".repeat(500) })])!.length <= 120);
	});
});

describe("splitModel", () => {
	it("splits provider/model and tolerates either half", () => {
		assert.deepEqual(splitModel("tokenfactory/glm-5.3"), ["tokenfactory", "glm-5.3"]);
		assert.deepEqual(splitModel("glm-5.3"), [undefined, "glm-5.3"]);
		assert.deepEqual(splitModel(""), [undefined, undefined]);
		assert.deepEqual(splitModel(undefined), [undefined, undefined]);
	});
});

describe("host presence helper", () => {
	it("writes a file the reader can use as a lock", () => {
		const dir = tempDir();
		writeHostPresence(dir, { pid: process.pid, version: "0.5.0", chats: [] });
		const raw: ChatMeta = JSON.parse(fs.readFileSync(path.join(dir, "host.json"), "utf8"));
		assert.equal(raw.host, os.hostname());
		assert.ok(isChatId(newChatId()));
	});
});
