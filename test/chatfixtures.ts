/**
 * Fixtures for the chat tests. Like helpers.ts, this is not a test file itself
 * (node --test only picks up *.test.ts).
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	CHAT_FORMAT_VERSION,
	type ChatMeta,
	type ChatRecord,
	appendRecord,
	ensureChatDir,
	newChatId,
	writeMeta,
} from "../src/chat/protocol.ts";

export function chatMeta(over: Partial<ChatMeta> = {}): ChatMeta {
	const now = new Date().toISOString();
	const base: ChatMeta = {
		v: CHAT_FORMAT_VERSION,
		id: newChatId(),
		name: "first chat",
		cwd: process.cwd(),
		status: "idle",
		statusSince: now,
		createdAt: now,
		updatedAt: now,
		host: os.hostname(),
		// Our own pid, so the view does not call the chat orphaned.
		hostPid: process.pid,
		turns: 0,
		prompts: 0,
		seq: 0,
	};
	return { ...base, ...over };
}

export function record(seq: number, over: Partial<ChatRecord> = {}): ChatRecord {
	return {
		v: CHAT_FORMAT_VERSION,
		seq,
		ts: new Date().toISOString(),
		k: "user",
		text: `message ${seq}`,
		...over,
	};
}

/** Create a chat directory with meta and, optionally, transcript records. */
export function seedChat(dir: string, over: Partial<ChatMeta> = {}, records: ChatRecord[] = []): ChatMeta {
	const meta = chatMeta(over);
	ensureChatDir(dir, meta.id);
	writeMeta(dir, { ...meta, seq: records.length });
	for (const entry of records) appendRecord(dir, meta.id, entry);
	return meta;
}

/** A `child_process.spawn()` result that a test can drive by hand. */
export class FakeChild extends EventEmitter {
	readonly stdin: { writable: boolean; lines: string[]; write(text: string): void; end(): void };
	readonly stdout: EventEmitter & { setEncoding(enc: string): void };
	readonly stderr: EventEmitter & { setEncoding(enc: string): void };
	readonly pid = Math.floor(Math.random() * 10_000) + 1000;
	killed = false;
	signal: string | undefined;
	args: string[];
	cwd: string | undefined;

	constructor(args: string[] = [], cwd?: string) {
		super();
		this.args = args;
		this.cwd = cwd;
		const lines: string[] = [];
		this.stdin = {
			writable: true,
			lines,
			write: (text: string) => {
				lines.push(text);
			},
			end: () => {
				this.stdin.writable = false;
			},
		};
		const encode = function (this: EventEmitter): void {
			void this;
		};
		this.stdout = Object.assign(new EventEmitter(), { setEncoding: encode });
		this.stderr = Object.assign(new EventEmitter(), { setEncoding: encode });
	}

	/** Feed one JSON event, the way pi's RPC mode writes it. */
	event(value: unknown): void {
		this.stdout.emit("data", `${JSON.stringify(value)}\n`);
	}
	/** Feed raw text (a partial line, two lines at once, junk). */
	raw(text: string): void {
		this.stdout.emit("data", text);
	}
	kill(signal: string): void {
		this.killed = true;
		this.signal = signal;
		setImmediate(() => this.emit("exit", null, signal));
	}
	/** Everything the host wrote to the child's stdin, parsed. */
	get commands(): Array<Record<string, any>> {
		return this.stdin.lines
			.join("")
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line));
	}
}

export function seedTranscript(dir: string, id: string, records: ChatRecord[]): void {
	fs.mkdirSync(path.join(dir, "chats", id), { recursive: true });
	fs.appendFileSync(
		path.join(dir, "chats", id, "stream.jsonl"),
		records.map((r) => `${JSON.stringify(r)}\n`).join(""),
	);
}
