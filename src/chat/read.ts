/**
 * Reading chats: an incremental tail of `stream.jsonl` plus the derived view
 * the pages render.
 *
 * The transcript is append-only, so a reader only ever has to look at the bytes
 * that arrived since last time. That keeps a 500-line conversation as cheap to
 * watch as an idle one, and it means two dashboards polling the same file do not
 * fight over it.
 */
import fs from "node:fs";
import path from "node:path";
import {
	type ChatMeta,
	type ChatRecord,
	listChatIds,
	parseRecordsWithOffsets,
	processAlive,
	readMeta,
	streamPath,
} from "./protocol.ts";

export interface ChatTail {
	/** Bytes of the file that have been consumed, always a line boundary. */
	offset: number;
	/**
	 * Byte offset of the first loaded record. Anything before it is still on disk
	 * and is paged in by `loadEarlier()` only when the user scrolls up.
	 */
	start: number;
	records: ChatRecord[];
	/** The writer skipped a seq: the tail is not the whole conversation. */
	gap: boolean;
	/** Complete records exist before `start` and can still be loaded. */
	hasEarlier: boolean;
}

export interface ChatView {
	meta: ChatMeta;
	tail: ChatTail;
	/** The host daemon that owns this chat is gone but the status is not closed. */
	orphaned: boolean;
	/** Records belonging to a run that has finished. */
	ended: boolean;
	/**
	 * A pi session running outside the chat host (its own terminal). It is watched
	 * in place; typing requires an explicit takeover, which creates a new chat.
	 */
	external?: {
		kind: "session" | "process";
		pid?: number;
		tty?: string;
		startedMs?: number;
		sessionFile?: string;
	};
}

/** How many transcript lines a chat opens with, and pages in at a time. */
export const TAIL_LINES = 100;
/**
 * Keep the in-memory tail bounded while a chat streams. Without this every
 * appended record stayed in memory forever and the page re-wrapped the whole
 * conversation on every frame, which is what made typing and scrolling lag on
 * long chats. Older records stay on disk and page back in on scroll.
 */
export const MAX_TAIL_RECORDS = 600;
/** Hard ceiling for a manually paged-back window (scrollback is still bounded). */
export const MAX_LOADED_RECORDS = 1000;

const EMPTY_TAIL: ChatTail = { offset: 0, start: 0, records: [], gap: false, hasEarlier: false };

/** Read one 64 KiB window at a time; a line can be large, so grow backwards. */
const READ_CHUNK = 64 * 1024;

interface TailSlice {
	/** Absolute byte offset of the first line in `text`. */
	start: number;
	/** Absolute byte offset just past the last complete line in `text`. */
	offset: number;
	text: string;
}

/**
 * Read the last `maxLines` complete lines before `end`.
 *
 * Seeking from the end is what makes opening a 500-line conversation cost the
 * same as opening a 5-line one: the beginning is never read until the user asks
 * for it. A trailing half-written line is left for the next poll.
 */
function tailSlice(file: string, end: number, maxLines: number): TailSlice | undefined {
	if (end <= 0) return undefined;
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch {
		return undefined;
	}
	try {
		let position = end;
		const chunks: Buffer[] = [];
		let newlines = 0;
		// One extra newline gives the boundary before the first line we keep.
		while (position > 0 && newlines < maxLines + 1) {
			const length = Math.min(READ_CHUNK, position);
			position -= length;
			const buf = Buffer.alloc(length);
			const read = fs.readSync(fd, buf, 0, length, position);
			if (read <= 0) {
				position += length;
				break;
			}
			const chunk = buf.subarray(0, read);
			chunks.unshift(chunk);
			for (let i = chunk.length - 1; i >= 0; i--) if (chunk[i] === 0x0a) newlines++;
		}
		const base = position;
		const all = Buffer.concat(chunks);
		const lastNl = all.lastIndexOf(0x0a);
		// Nothing complete yet: leave the bytes unconsumed so the next poll can
		// parse the whole line once the writer finishes it.
		if (lastNl < 0) return { start: 0, offset: base, text: "" };
		const completeEnd = lastNl + 1;
		let startLocal = 0;
		let after = 0;
		for (let i = completeEnd - 2; i >= 0; i--) {
			if (all[i] !== 0x0a) continue;
			after++;
			if (after === maxLines) {
				startLocal = i + 1;
				break;
			}
		}
		return {
			start: base + startLocal,
			offset: base + completeEnd,
			text: all.subarray(startLocal, completeEnd).toString("utf8"),
		};
	} finally {
		fs.closeSync(fd);
	}
}

export class ChatReader {
	private readonly tails = new Map<string, ChatTail>();
	/** Byte offset of each record in `records`, kept in lockstep with the tail. */
	private readonly offsets = new Map<string, number[]>();
	private readonly tailLines: number;

	constructor(tailLines = TAIL_LINES) {
		this.tailLines = Math.max(1, Math.floor(tailLines));
	}

	/** First sight of a chat: only its newest lines, never the whole transcript. */
	private seed(dir: string, id: string): ChatTail {
		const file = streamPath(dir, id);
		let size: number;
		try {
			size = fs.statSync(file).size;
		} catch {
			this.offsets.set(id, []);
			return EMPTY_TAIL;
		}
		const slice = tailSlice(file, size, this.tailLines);
		if (!slice) {
			this.offsets.set(id, []);
			return EMPTY_TAIL;
		}
		const parsed = parseRecordsWithOffsets(slice.text, slice.start);
		this.offsets.set(
			id,
			parsed.map((entry) => entry.offset),
		);
		return {
			start: slice.start,
			offset: slice.offset,
			records: parsed.map((entry) => entry.record),
			gap: slice.start > 0,
			hasEarlier: slice.start > 0,
		};
	}

	/** Read whatever was appended since the last call. */
	refresh(dir: string, id: string): ChatTail {
		const known = this.tails.get(id);
		if (!known) {
			const seeded = this.seed(dir, id);
			this.tails.set(id, seeded);
			return seeded;
		}
		const prev = known;
		const file = streamPath(dir, id);
		let size: number;
		try {
			size = fs.statSync(file).size;
		} catch {
			this.offsets.set(id, []);
			this.tails.set(id, EMPTY_TAIL);
			return EMPTY_TAIL;
		}

		// Truncated or replaced (a chat re-created with the same id): start over.
		if (size < prev.offset) {
			this.tails.delete(id);
			this.offsets.delete(id);
			return this.refresh(dir, id);
		}
		if (size === prev.offset) return prev;

		let chunk = "";
		try {
			const handle = fs.openSync(file, "r");
			try {
				const buf = Buffer.alloc(size - prev.offset);
				const read = fs.readSync(handle, buf, 0, buf.length, prev.offset);
				chunk = buf.subarray(0, read).toString("utf8");
			} finally {
				fs.closeSync(handle);
			}
		} catch {
			return prev;
		}

		// Only consume complete lines. A partial line stays unread until the
		// writer finishes it, which costs one poll and avoids a mangled record.
		const cut = chunk.lastIndexOf("\n");
		if (cut < 0) return prev;
		const complete = chunk.slice(0, cut + 1);
		const parsed = parseRecordsWithOffsets(complete, prev.offset);
		const records = parsed.map((entry) => entry.record);

		let gap = prev.gap;
		let lastSeq = prev.records.length > 0 ? prev.records[prev.records.length - 1]!.seq : 0;
		for (const record of records) {
			if (typeof record.seq === "number") {
				if (lastSeq > 0 && record.seq > lastSeq + 1) gap = true;
				lastSeq = Math.max(lastSeq, record.seq);
			}
		}

		let allRecords = prev.records.concat(records);
		let allOffsets = (this.offsets.get(id) ?? []).concat(
			parsed.map((entry) => entry.offset),
		);
		let start = prev.start;
		let hasEarlier = prev.hasEarlier;
		if (allRecords.length > MAX_TAIL_RECORDS) {
			const drop = allRecords.length - MAX_TAIL_RECORDS;
			allRecords = allRecords.slice(drop);
			allOffsets = allOffsets.slice(drop);
			// Move `start` to the first record still in memory so loadEarlier()
			// reads the dropped ones from disk instead of re-adding duplicates.
			start = allOffsets[0] ?? prev.offset;
			hasEarlier = start > 0;
		}
		this.offsets.set(id, allOffsets);
		const next: ChatTail = {
			offset: prev.offset + Buffer.byteLength(complete, "utf8"),
			start,
			records: allRecords,
			gap,
			hasEarlier,
		};
		this.tails.set(id, next);
		return next;
	}

	/**
	 * Page in the lines just before the loaded window. Called only when the user
	 * scrolls past the top, so opening a chat never touches the old transcript.
	 */
	loadEarlier(dir: string, id: string, lines = this.tailLines): ChatTail | undefined {
		const prev = this.tails.get(id);
		if (!prev || prev.start <= 0) return undefined;
		if (prev.records.length >= MAX_LOADED_RECORDS) {
			// Keep scrollback bounded too: stop offering more depth than the window.
			this.tails.set(id, { ...prev, hasEarlier: false });
			return undefined;
		}
		const slice = tailSlice(streamPath(dir, id), prev.start, Math.max(1, Math.floor(lines)));
		if (!slice || slice.start >= prev.start) {
			// No boundary to move to (or a truncated file): stop offering history.
			this.tails.set(id, { ...prev, hasEarlier: false });
			return undefined;
		}
		const parsed = parseRecordsWithOffsets(slice.text, slice.start);
		const earlier = parsed.map((entry) => entry.record);
		const prevOffsets = this.offsets.get(id) ?? [];
		this.offsets.set(
			id,
			parsed.map((entry) => entry.offset).concat(prevOffsets),
		);
		const next: ChatTail = {
			start: slice.start,
			offset: prev.offset,
			records: earlier.concat(prev.records),
			gap: true,
			hasEarlier: slice.start > 0,
		};
		this.tails.set(id, next);
		return next;
	}

	/** One chat, or undefined when its meta is unreadable. */
	view(dir: string, id: string): ChatView | undefined {
		const meta = readMeta(dir, id);
		if (!meta) return undefined;
		const tail = this.refresh(dir, id);
		return {
			meta,
			tail,
			orphaned: meta.status !== "closed" && !processAlive(meta.hostPid),
			ended: meta.status === "closed",
		};
	}

	/** Every chat, oldest first (tab order is creation order). */
	views(dir: string): ChatView[] {
		const out: ChatView[] = [];
		for (const id of listChatIds(dir)) {
			const view = this.view(dir, id);
			if (view) out.push(view);
		}
		return out.sort((a, b) => Date.parse(a.meta.createdAt) - Date.parse(b.meta.createdAt));
	}

	/** Forget a closed chat's tail (the tab is gone). */
	forget(id: string): void {
		this.tails.delete(id);
		this.offsets.delete(id);
	}

	clear(): void {
		this.tails.clear();
		this.offsets.clear();
	}
}

/**
 * A short tab label from a prompt. The user's first line is normally a better
 * name than anything a model would invent, and it costs no tokens.
 */
export function deriveChatName(text: string, max = 28): string {
	const firstLine = (text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim();
	let name = firstLine
		.replace(/^[-*•\d.)\s]+/, "")
		.replace(/^(?:ok|okay|alright|hey|hi|hello)\b[,:.]?\s+/i, "")
		.replace(/^(?:so|now|next|and)\b[,:]?\s+/i, "")
		.replace(/^(?:please|can you|could you|would you|i want you to|i'd like you to)\s+/i, "")
		.replace(/\s+/g, " ")
		.replace(/[.。!?]+$/, "")
		.trim();
	if (!name) name = "new chat";
	if (name.length > max) {
		const cut = name.slice(0, max);
		const space = cut.lastIndexOf(" ");
		name = `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
	}
	return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The most recent assistant paragraph, for a one-line peek in the tab strip. */
export function lastAssistantText(records: ChatRecord[], max = 120): string | undefined {
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i]!;
		if (record.k !== "assistant" || !record.text) continue;
		const flat = record.text.replace(/\s+/g, " ").trim();
		if (!flat) continue;
		return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
	}
	return undefined;
}

/**
 * Group records into turns: a user prompt followed by everything it caused.
 * Used by the transcript renderer and by the tests.
 */
export interface Turn {
	user?: ChatRecord;
	items: ChatRecord[];
}

export function foldTurns(records: ChatRecord[]): Turn[] {
	const turns: Turn[] = [];
	let current: Turn | undefined;
	for (const record of records) {
		if (record.k === "user") {
			current = { user: record, items: [] };
			turns.push(current);
			continue;
		}
		if (record.k === "meta") continue;
		if (!current) {
			current = { items: [] };
			turns.push(current);
		}
		current.items.push(record);
	}
	return turns;
}

/** Tool calls by id, paired start → end, for a single transcript row each. */
export interface ToolCall {
	id: string;
	name: string;
	args?: string;
	status: "running" | "ok" | "error";
	result?: string;
	durationMs?: number;
}

export function foldTools(records: ChatRecord[]): ToolCall[] {
	const calls = new Map<string, ToolCall>();
	const order: string[] = [];
	for (const record of records) {
		if (record.k !== "tool" || !record.id) continue;
		const existing = calls.get(record.id);
		if (record.status === "start" || !existing) {
			if (!existing) order.push(record.id);
			calls.set(record.id, {
				id: record.id,
				name: record.name ?? "tool",
				args: record.args,
				status: "running",
				result: existing?.result,
				durationMs: existing?.durationMs,
			});
			continue;
		}
		calls.set(record.id, {
			...existing,
			status: record.isError ? "error" : "ok",
			result: record.result ?? existing.result,
			durationMs: record.durationMs ?? existing.durationMs,
		});
	}
	return order.map((id) => calls.get(id)!).filter(Boolean);
}

/** Chat directories that no longer have a readable meta, so they can be swept. */
export function staleChatDirs(dir: string): Array<{ id: string; dir: string }> {
	const out: Array<{ id: string; dir: string }> = [];
	for (const id of listChatIds(dir)) {
		if (!readMeta(dir, id)) out.push({ id, dir: path.join(dir, "chats", id) });
	}
	return out;
}
