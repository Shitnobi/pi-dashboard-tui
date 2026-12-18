/**
 * The Chat page: one tab per conversation, the transcript below it, and an input
 * line at the bottom.
 *
 * The page renders; the ChatBoard does the talking (see src/chat/board.ts). That
 * split matters for tests: the page can be rendered against a fake board without
 * a state directory, and the board can be exercised without a terminal.
 */
import { foldTools } from "../chat/read.ts";
import type { ChatBoard } from "../chat/board.ts";
import type { ChatTail, ChatView } from "../chat/read.ts";
import { LABEL_MAX, type ChatMeta } from "../chat/protocol.ts";
import { QWEN4_THINK_STATUS_KEY } from "../chat/thinking.ts";
import { formatTokenCount } from "../tokenspeed.ts";
import type { Key } from "../keys.ts";
import { isTextInput } from "../keys.ts";
import { charWidth, padToWidth, stripAnsi, truncateToWidth, visibleWidth, wrapText } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

const LABEL_WIDTH = 9;
/** How many dots the busy indicator cycles through. */
const PROGRESS_DOTS = 5;
const TAB_MARK = { busy: "●", idle: "○", starting: "◌", error: "✗", aborted: "■", closed: "·" } as const;

function progressDots(tick: number): string {
	const count = 1 + (((tick % PROGRESS_DOTS) + PROGRESS_DOTS) % PROGRESS_DOTS);
	// Fill the unused slots so the status line does not shift right as the
	// animation grows. The dots occupy a fixed-width column.
	return ".".repeat(count).padEnd(PROGRESS_DOTS, " ");
}

function statusMark(status: ChatMeta["status"]): string {
	return TAB_MARK[status] ?? "○";
}

/** Colour a transcript row by role. */
function label(role: string, style: "accent" | "ok" | "dim" | "warn" | "err" | "busy" | "muted", t: Dashboard["theme"]) {
	return t.style(style, padToWidth(role, LABEL_WIDTH));
}

function blocks(text: string): string[] {
	// Preserve paragraph breaks, collapse runs of blank lines, keep code readable.
	return text
		.replace(/\r/g, "")
		.split("\n")
		.map((line) => line.replace(/\t/g, "  "))
		.reduce<string[]>((acc, line) => {
			if (line.trim() === "") {
				if (acc.length > 0 && acc[acc.length - 1]!.trim() !== "") acc.push("");
				return acc;
			}
			acc.push(line);
			return acc;
		}, []);
}

function wrapBlocks(text: string, width: number): string[] {
	const out: string[] = [];
	for (const block of blocks(text)) {
		if (block === "") {
			out.push("");
			continue;
		}
		for (const line of wrapText(block, width)) out.push(line);
	}
	return out;
}

interface TranscriptCacheEntry {
	width: number;
	theme: Dashboard["theme"];
	lines: string[];
}

/**
 * Wrapped transcript lines are expensive to build (wrapping thousands of
 * records), but they only depend on the tail, the width and the theme. Keep the
 * last result per tail object: typing, scrolling, and live-text updates then
 * reuse it instead of re-wrapping the conversation on every frame.
 */
const transcriptCache = new WeakMap<ChatTail, TranscriptCacheEntry>();

function cachedTranscriptLines(view: ChatView, width: number, t: Dashboard["theme"]): string[] {
	const cached = transcriptCache.get(view.tail);
	if (cached && cached.width === width && cached.theme === t) return cached.lines;
	const lines = transcriptLines(view, width, t);
	transcriptCache.set(view.tail, { width, theme: t, lines });
	return lines;
}

/** One chat, folded into display lines at the current width. */
export function transcriptLines(view: ChatView, width: number, t: Dashboard["theme"]): string[] {
	const lines: string[] = [];
	const indent = " ".repeat(LABEL_WIDTH);
	const body = Math.max(20, width - LABEL_WIDTH);
	const push = (text: string, style?: Parameters<Dashboard["theme"]["style"]>[0]): void => {
		for (const line of wrapBlocks(text, body)) {
			if (line === "") lines.push("");
			else lines.push(indent + (style ? t.style(style, line) : line));
		}
	};
	// Reasoning is a first-class part of the transcript, not a preview: wrap all
	// of it under its own label, even when the assistant produced no text (a
	// thinking block followed directly by a tool call).
	const pushThinking = (thinking: string): void => {
		const wrapped = wrapBlocks(thinking.trim(), body);
		if (wrapped.length === 0) return;
		lines.push(label("✎ think", "dim", t) + t.style("dim", wrapped[0] ?? ""));
		for (const line of wrapped.slice(1)) lines.push(line === "" ? "" : indent + t.style("dim", line));
	};

	// Tools are folded into one two-line row each, so a long shell command does
	// not scroll the conversation away.
	const tools = foldTools(view.tail.records);
	const toolById = new Map(tools.map((tool) => [tool.id, tool]));
	const seenTools = new Set<string>();
	let haveUser = false;

	for (const record of view.tail.records) {
		switch (record.k) {
			case "user": {
				haveUser = true;
				lines.push("");
				const text = (record.text ?? "").trim();
				const wrapped = wrapBlocks(text, body);
				lines.push(label("▸ you", "accent", t) + (wrapped[0] ?? ""));
				for (const line of wrapped.slice(1)) lines.push(line === "" ? "" : indent + line);
				continue;
			}
			case "assistant": {
				const text = (record.text ?? "").trim();
				const thinking = (record.thinking ?? "").trim();
				if (!text && !thinking) continue;
				if (thinking) pushThinking(thinking);
				if (!text) continue;
				const wrapped = wrapBlocks(text, body);
				lines.push(label("● pi", "ok", t) + (wrapped[0] ?? ""));
				for (const line of wrapped.slice(1)) lines.push(line === "" ? "" : indent + line);
				continue;
			}
			case "tool": {
				if (!record.id) continue;
				const tool = toolById.get(record.id);
				if (record.status === "start" || !seenTools.has(record.id)) {
					if (seenTools.has(record.id)) continue;
					seenTools.add(record.id);
					lines.push(
						label(`⚙ ${tool?.name ?? record.name ?? "tool"}`, "busy", t) +
							t.style("muted", truncateToWidth(tool?.args ?? record.args ?? "", body - 4)),
					);
					if (tool && tool.result) {
						const mark = tool.status === "error" ? t.style("err", "✗") : t.style("ok", "✓");
						const took = tool.durationMs !== undefined ? ` · ${formatMs(tool.durationMs)}` : "";
						lines.push(`${indent}${mark}${t.style("dim", took)} ${t.style("dim", truncateToWidth(tool.result, body - 4))}`);
					}
				}
				continue;
			}
			case "note": {
				// The host's per-prompt inference summary is worth more than the
				// usual dim note: it is the answer to "how did that run go?".
				const summary = (record.text ?? "").startsWith("⏱");
				const style = summary
					? "accent"
					: record.level === "error"
						? "err"
						: record.level === "warn"
							? "warn"
							: "dim";
				push(record.text ?? "", style);
				continue;
			}
			default:
				continue;
		}
	}

	if (!haveUser && lines.length === 0) {
		lines.push(t.style("dim", "  no messages yet — press enter and type"));
	}
	return lines;
}

function formatMs(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.round(ms / 60_000)}m`;
}

function tabsStrip(board: ChatBoard, width: number, t: Dashboard["theme"]): string {
	const parts: string[] = [];
	for (const view of board.views) {
		const active = view.meta.id === board.selection;
		const status = board.effectiveStatus(view);
		// A square marks a session that belongs to another terminal: it is
		// viewable here but not driven from here.
		const mark = view.external ? "▣" : statusMark(status);
		const text = `${mark} ${truncateToWidth(board.labelFor(view), 22, "…")}`;
		if (status === "busy") {
			// Orange is the "working" colour everywhere else in the dashboard, so a
			// busy chat is visible without having to read its glyph. The selected
			// tab keeps the reverse video that marks the cursor.
			parts.push(
				active
					? t.paint(` ${text} `, { ...t.codes.busy, reverse: true })
					: t.style("busy", ` ${text} `),
			);
		} else {
			parts.push(active ? t.style("selected", ` ${text} `) : t.style("dim", ` ${text} `));
		}
	}
	const plus = board.composing ? t.style("selected", " + ") : t.style("dim", " + ");
	parts.push(plus);
	const strip = parts.join(t.style("box", "│"));
	return truncateToWidth(strip, width, "");
}

/** Compact context-window occupancy for the chat status line. */
function contextStatus(meta: ChatMeta): { text: string; style: "muted" | "warn" | "err" } | undefined {
	const usage = meta.contextUsage;
	if (!usage) return undefined;
	const limit = formatTokenCount(usage.contextWindow);
	if (!limit) return undefined;
	let text: string;
	if (usage.percent !== null) {
		text = `ctx ${Math.round(usage.percent)}%/${limit}`;
	} else if (usage.tokens !== null) {
		const used = formatTokenCount(usage.tokens) ?? String(usage.tokens);
		text = `ctx ${used}/${limit}`;
	} else {
		// pi reports unknown occupancy after compaction until the next response.
		text = `ctx ?/${limit}`;
	}
	const style = usage.percent !== null && usage.percent > 90 ? "err" : usage.percent !== null && usage.percent > 70 ? "warn" : "muted";
	return { text, style };
}

/** One line that answers "what am I actually attached to?". */
function statusStrip(
	board: ChatBoard,
	view: ChatView | undefined,
	width: number,
	t: Dashboard["theme"],
	tick: number,
): string {
	const bits: string[] = [];
	if (board.hostLive) bits.push(t.style("ok", `host ${board.host?.pid ?? "?"}`));
	else if (board.readOnly) bits.push(t.style("warn", "no host (read-only display)"));
	else bits.push(t.style("warn", "no host"));
	if (board.hostOutdated) {
		bits.push(t.style("warn", `old host v${board.host?.version ?? "?"}`));
	}
	if (view) {
		const meta = view.meta;
		const status = board.effectiveStatus(view);
		const state =
			status === "busy"
				? t.style("busy", `working ${progressDots(tick)}`)
				: status === "error"
					? t.style("err", meta.lastError ? `error: ${truncateToWidth(meta.lastError, 40, "…")}` : "error")
					: t.style("dim", status);
		bits.push(state);
		const queued = (view.meta.pending?.steering.length ?? 0) + (view.meta.pending?.followUp.length ?? 0);
		if (queued > 0) bits.push(t.style("warn", `${queued} queued`));
		const context = contextStatus(meta);
		if (context) bits.push(t.style(context.style, context.text));
		if (view.external) {
			bits.push(t.style("accent", view.external.kind === "process" ? "terminal pi" : "terminal session"));
			if (view.external.tty) bits.push(t.style("dim", view.external.tty));
			if (view.external.pid) bits.push(t.style("dim", `pid ${view.external.pid}`));
		}
		const speed = meta.extensionStatuses?.["tokens-per-second"] ?? board.liveSpeed();
		if (speed) {
			// Already shaped by the plugin ("⚡ 273 tok/s · 38 tok in 0.1s"). Strip
			// colour defensively for metas written by older hosts.
			bits.push(t.style("accent", truncateToWidth(stripAnsi(speed), 38, "…")));
		}
		const qwenThinking = meta.extensionStatuses?.[QWEN4_THINK_STATUS_KEY];
		if (qwenThinking) {
			bits.push(t.style("accent", truncateToWidth(stripAnsi(qwenThinking), 32, "…")));
		}
		if (meta.model) bits.push(t.style("muted", meta.model));
		if (meta.prompts > 0) bits.push(t.style("dim", `${meta.prompts} prompt${meta.prompts === 1 ? "" : "s"}`));
		if (view.orphaned) bits.push(t.style("err", "orphaned — host gone"));
	}
	if (board.attached > 1) bits.push(t.style("accent", `${board.attached} dashboards`));
	if (view) bits.push(t.style("dim", truncateToWidth(view.meta.cwd, Math.max(12, Math.floor(width / 3)), "…")));
	return truncateToWidth(padToWidth(` ${bits.join(t.style("dim", " · "))}`, width), width, "");
}

function modelPickerLines(
	board: ChatBoard,
	width: number,
	height: number,
	t: Dashboard["theme"],
): { lines: string[]; focus: number } {
	const picker = board.picker!;
	const switching = picker.mode === "switch";
	const lines: string[] = [
		"",
		t.style("header", switching ? "  Switch this chat to which model?" : "  Start a new chat on which model?"),
		"",
	];
	if (picker.loading) {
		lines.push(t.style("dim", "  asking pi for its model catalogue…"));
		lines.push("");
	}

	// Keep the cursor visible in a short terminal; no hardcoded full list.
	const rows = Math.max(3, height - 9);
	const count = picker.choices.length;
	const start = Math.max(0, Math.min(picker.cursor - Math.floor(rows / 2), Math.max(0, count - rows)));
	let focus = lines.length;
	for (let i = start; i < Math.min(count, start + rows); i++) {
		const choice = picker.choices[i]!;
		const active = i === picker.cursor;
		if (active) focus = lines.length;
		const marker = active ? t.style("accent", "▸") : " ";
		const label = active ? t.style("selected", ` ${choice.label} `) : t.style("value", choice.label);
		const hint = choice.hint ? ` ${t.style("dim", choice.hint)}` : "";
		lines.push(truncateToWidth(`  ${marker} ${label}${hint}`, width, ""));
	}
	if (count > rows) {
		lines.push(t.style("dim", `  ${picker.cursor + 1}/${count}`));
	}
	lines.push("", t.style("dim", switching ? "  ↑ ↓ choose · enter switch · esc cancel" : "  ↑ ↓ choose · enter start · esc cancel"));
	if (picker.error) lines.push(t.style("warn", truncateToWidth(`  ${picker.error}`, width, "")));
	return { lines, focus };
}

function pluginsLines(
	board: ChatBoard,
	width: number,
	height: number,
	t: Dashboard["theme"],
): { lines: string[]; focus: number } {
	const picker = board.pluginsPicker!;
	const views = board.views;
	const lines: string[] = [
		"",
		t.style("header", "  Plugins in open chat sessions"),
		"",
	];

	const chatBudget = Math.max(3, Math.min(views.length || 1, Math.max(3, Math.floor((height - 10) / 2))));
	const count = views.length;
	const start = Math.max(0, Math.min(picker.cursor - Math.floor(chatBudget / 2), Math.max(0, count - chatBudget)));
	let focus = lines.length;
	for (let i = start; i < Math.min(count, start + chatBudget); i++) {
		const view = views[i]!;
		const active = i === picker.cursor;
		if (active) focus = lines.length;
		const status = board.effectiveStatus(view);
		const mark = view.external ? "▣" : statusMark(status);
		const name = board.labelFor(view);
		const loaded = view.meta.extensions?.length;
		const pluginCount = view.external
			? "terminal"
			: loaded !== undefined
				? `${loaded} plugin${loaded === 1 ? "" : "s"}`
				: "no plugin data";
		const model = view.external ? "terminal session" : (view.meta.model ?? view.meta.id);
		const row = `${active ? t.style("accent", "▸") : " "} ${mark} ${truncateToWidth(name, 26, "…")} ${t.style("dim", truncateToWidth(model, 28, "…"))} ${t.style("dim", `· ${pluginCount}`)}`;
		lines.push(truncateToWidth(`  ${row}`, width, ""));
	}
	if (count > chatBudget) lines.push(t.style("dim", `  ${picker.cursor + 1}/${count} chats`));

	const selected = views[picker.cursor];
	if (selected) {
		const selectedName = board.labelFor(selected);
		lines.push(
			"",
			truncateToWidth(
				t.style("box", `  ── plugins in “${truncateToWidth(selectedName, 34, "…")}” ──`),
				width,
				"",
			),
		);
		const exts = selected.meta.extensions ?? [];
		if (selected.external) {
			lines.push(t.style("dim", "  terminal session — plugin list is not reported here (take it over to inspect it)"));
		} else if (exts.length === 0) {
			lines.push(t.style("warn", "  no plugin list reported yet — restart this chat after updating the host"));
		} else {
			const entries = exts.map((ext) =>
				ext.commands && ext.commands.length > 0 ? `${ext.name} (${ext.commands.join(", ")})` : ext.name,
			);
			const wrapped = wrapText(entries.join(" · "), Math.max(20, width - 4));
			const budget = Math.max(2, height - lines.length - 4);
			for (const line of wrapped.slice(0, budget)) {
				lines.push(t.style("value", truncateToWidth(`  ${line}`, width, "…")));
			}
			if (wrapped.length > budget) {
				lines.push(t.style("dim", `  +${wrapped.length - budget} more plugin lines`));
			}
		}
		const statusEntries = Object.entries(selected.meta.extensionStatuses ?? {});
		if (!selected.external && statusEntries.length > 0) {
			const wrapped = wrapText(
				`status: ${statusEntries.map(([key, value]) => `${key}=${stripAnsi(value)}`).join(" · ")}`,
				Math.max(20, width - 4),
			);
			const budget = Math.max(1, height - lines.length - 2);
			for (const line of wrapped.slice(0, budget)) {
				lines.push(t.style("dim", truncateToWidth(`  ${line}`, width, "…")));
			}
			if (wrapped.length > budget) lines.push(t.style("dim", `  +${wrapped.length - budget} more status lines`));
		}
	}
	lines.push("", t.style("dim", "  ↑ ↓ choose chat · enter select · p/esc close"));
	return { lines, focus };
}

function thinkingPickerLines(
	board: ChatBoard,
	width: number,
	height: number,
	t: Dashboard["theme"],
): { lines: string[]; focus: number } {
	const picker = board.thinkingPicker!;
	const view = board.views.find((entry) => entry.meta.id === picker.chatId);
	const current = view ? board.thinkingFor(view) : "default";
	const name = view ? board.labelFor(view) : picker.chatId;
	const lines: string[] = [
		"",
		t.style("header", "  Qwen4 thinking for “" + truncateToWidth(name, Math.max(10, width - 28), "…") + "”?"),
		"",
	];
	const rows = Math.max(3, height - 8);
	const count = picker.choices.length;
	const start = Math.max(0, Math.min(picker.cursor - Math.floor(rows / 2), Math.max(0, count - rows)));
	let focus = lines.length;
	for (let i = start; i < Math.min(count, start + rows); i++) {
		const choice = picker.choices[i]!;
		const active = i === picker.cursor;
		if (active) focus = lines.length;
		const marker = active ? t.style("accent", "▸") : " ";
		const label = active ? t.style("selected", ` ${choice.label} `) : t.style("value", choice.label);
		const currentMark = choice.value === current ? ` ${t.style("ok", "● current")}` : "";
		lines.push(truncateToWidth(`  ${marker} ${label} ${t.style("dim", choice.hint)}${currentMark}`, width, ""));
	}
	if (count > rows) lines.push(t.style("dim", `  ${picker.cursor + 1}/${count}`));
	lines.push("", t.style("dim", "  ↑ ↓ choose · enter apply · esc cancel"));
	return { lines, focus };
}

function resumeLines(board: ChatBoard, width: number, height: number, t: Dashboard["theme"]): { lines: string[]; focus: number } {
	const picker = board.resume!;
	const lines: string[] = ["", t.style("header", "  Resume which old pi session?"), ""];
	const rows = Math.max(3, height - 8);
	const count = picker.choices.length;
	const start = Math.max(0, Math.min(picker.cursor - Math.floor(rows / 2), Math.max(0, count - rows)));
	let focus = lines.length;
	for (let i = start; i < Math.min(count, start + rows); i++) {
		const choice = picker.choices[i]!;
		const active = i === picker.cursor;
		if (active) focus = lines.length;
		const marker = active ? t.style("accent", "▸") : " ";
		const shown = choice.label ?? choice.name;
		const name = active ? t.style("selected", ` ${shown} `) : t.style("value", shown);
		const when = new Date(choice.updatedAt);
		const date = Number.isFinite(when.getTime()) ? when.toISOString().slice(0, 16).replace("T", " ") : "?";
		const hint = [date, choice.model, choice.cwd].filter(Boolean).join(" · ");
		lines.push(truncateToWidth(`  ${marker} ${name} ${t.style("dim", hint)}`, width, ""));
	}
	if (count > rows) lines.push(t.style("dim", `  ${picker.cursor + 1}/${count}`));
	lines.push("", t.style("dim", "  ↑ ↓ choose · enter resume · esc cancel"));
	return { lines, focus };
}

function takeoverLines(board: ChatBoard, width: number, t: Dashboard["theme"]): { lines: string[]; focus: number } {
	const pending = board.takeover!;
	const wrap = (text: string, style: Parameters<typeof t.style>[0]): string[] =>
		wrapText(text, Math.max(20, width - 4)).map((line) => t.style(style, `  ${line}`));
	const bits: string[] = [`pid ${pending.target.pid}`];
	if (pending.target.tty) bits.push(pending.target.tty);
	bits.push(truncateToWidth(pending.target.sessionFile, Math.max(20, width - 8), "…"));

	const lines = ["", ...wrap("Take over this terminal session?", "title"), ""];
	lines.push(`  ${t.style("header", pending.target.name)}`, t.style("dim", `  ${bits.join(" · ")}`), "");
	if (pending.stage === "confirm") {
		lines.push(
			...wrap(
				"This stops the pi process in its terminal, waits for it to save and exit, then resumes the same session file here. The terminal returns to its shell; the conversation is kept in pi's session file and can also be opened later with pi -r.",
				"warn",
			),
			"",
			...wrap("Only one process may write a session, so the stop comes first. Nothing is deleted.", "dim"),
		);
	} else if (pending.stage === "stopping") {
		lines.push(...wrap("pi is shutting down… waiting for the process to exit before resuming the session.", "accent"));
		lines.push("", ...wrap("The terminal may briefly restore its screen. Do not start another pi on this session yet.", "dim"));
	} else {
		lines.push(...wrap(pending.error ?? "takeover failed", "err"));
		lines.push("", ...wrap("The session file is untouched. You can still resume it with pi -r.", "dim"));
	}
	return { lines, focus: 0 };
}

/** A wrapped input row: the text shown and its span in the draft. */
interface InputRow {
	text: string;
	start: number;
	end: number;
}

/**
 * Hard-wrap the draft at the input box's content width, preserving spaces and
 * remembering where every row starts and ends. The offsets are what let the
 * caret stay put when the draft grows around it.
 */
function wrapInputRows(text: string, width: number): InputRow[] {
	const max = Math.max(1, width);
	const rows: InputRow[] = [];
	let row = "";
	let used = 0;
	let start = 0;
	const push = (end: number, next: number) => {
		rows.push({ text: row, start, end });
		row = "";
		used = 0;
		start = next;
	};
	let index = 0;
	for (const ch of text) {
		const here = index;
		index += ch.length;
		if (ch === "\r") continue;
		if (ch === "\n") {
			push(here, index);
			continue;
		}
		const w = charWidth(ch.codePointAt(0) ?? 0);
		if (row && used + w > max) {
			// Prefer a word boundary. Keep the space at the end of the row so
			// joining the rows back together loses no characters.
			const space = row.lastIndexOf(" ");
			if (space > 0) {
				const carry = row.slice(space + 1);
				const cut = start + space + 1;
				rows.push({ text: row.slice(0, space + 1), start, end: cut });
				row = carry;
				used = visibleWidth(carry);
				start = cut;
			}
			// A single word longer than the box still has to be hard-broken.
			if (row && used + w > max) push(here, here);
		}
		row += ch;
		used += w;
	}
	rows.push({ text: row, start, end: index });
	return rows.length > 0 ? rows : [{ text: "", start: 0, end: 0 }];
}

/** Clamp a caret to a draft; `undefined` means "after the last character". */
function caretIndex(text: string, caret: number | undefined): number {
	if (caret === undefined || !Number.isFinite(caret)) return text.length;
	return Math.max(0, Math.min(Math.trunc(caret), text.length));
}

function previousBoundary(text: string, index: number): number {
	if (index <= 0) return 0;
	const low = text.charCodeAt(index - 1);
	if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
		const high = text.charCodeAt(index - 2);
		if (high >= 0xd800 && high <= 0xdbff) return index - 2;
	}
	return index - 1;
}

function nextBoundary(text: string, index: number): number {
	if (index >= text.length) return text.length;
	const high = text.charCodeAt(index);
	if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
		const low = text.charCodeAt(index + 1);
		if (low >= 0xdc00 && low <= 0xdfff) return index + 2;
	}
	return index + 1;
}

function caretRow(rows: InputRow[], caret: number): number {
	let row = 0;
	for (let i = 0; i < rows.length; i++) {
		if (rows[i]!.start <= caret) row = i;
		else break;
	}
	return row;
}

function columnAt(text: string, row: InputRow, caret: number): number {
	return visibleWidth(text.slice(row.start, Math.max(row.start, Math.min(caret, row.end))));
}

/** The code-unit index on `row` nearest the requested visual column. */
function indexAtColumn(text: string, row: InputRow, column: number): number {
	if (column <= 0) return row.start;
	let used = 0;
	let index = row.start;
	for (const ch of text.slice(row.start, row.end)) {
		const w = charWidth(ch.codePointAt(0) ?? 0);
		if (used + w > column) return index;
		used += w;
		index += ch.length;
		if (used >= column) return index;
	}
	return row.end;
}

/**
 * Apply one editing keystroke to a text field. The caret moves by code point,
 * so a prompt can be edited in the middle instead of deleting back to it.
 * Returns undefined for keys the field does not consume.
 */
function editTextKey(
	text: string,
	caret: number | undefined,
	key: Key,
	width: number,
	pageRows: number,
	maxLength = Number.POSITIVE_INFINITY,
): { text: string; caret: number } | undefined {
	const pos = caretIndex(text, caret);
	const set = (next: string, at: number): { text: string; caret: number } => ({ text: next, caret: Math.max(0, Math.min(at, next.length)) });

	switch (key.name) {
		case "left":
			return set(text, previousBoundary(text, pos));
		case "right":
			return set(text, nextBoundary(text, pos));
		case "home":
			return set(text, 0);
		case "end":
			return set(text, text.length);
		case "up":
		case "down":
		case "pgup":
		case "pgdn": {
			const rows = wrapInputRows(text, width);
			const at = caretRow(rows, pos);
			// On a field that fits on one line there is no page to move through:
			// treat page up/down as home/end instead of doing nothing.
			if (rows.length === 1) {
				if (key.name === "pgup") return set(text, 0);
				if (key.name === "pgdn") return set(text, text.length);
				return set(text, pos);
			}
			let target = at;
			if (key.name === "up") target = Math.max(0, at - 1);
			else if (key.name === "down") target = Math.min(rows.length - 1, at + 1);
			else if (key.name === "pgup") target = Math.max(0, at - pageRows);
			else target = Math.min(rows.length - 1, at + pageRows);
			if (target === at) return set(text, pos);
			return set(text, indexAtColumn(text, rows[target]!, columnAt(text, rows[at]!, pos)));
		}
		case "backspace": {
			if (pos === 0) return set(text, 0);
			const start = previousBoundary(text, pos);
			return set(text.slice(0, start) + text.slice(pos), start);
		}
		case "delete": {
			if (pos >= text.length) return set(text, pos);
			return set(text.slice(0, pos) + text.slice(nextBoundary(text, pos)), pos);
		}
		default:
			break;
	}

	if (key.ctrl && key.ch === "a") return set(text, 0);
	if (key.ctrl && key.ch === "e") return set(text, text.length);
	if (key.ctrl && key.ch === "u") return set("", 0);
	if (key.ctrl && key.ch === "w") {
		const before = text.slice(0, pos).replace(/\s*\S+\s*$/, "");
		return set(before + text.slice(pos), before.length);
	}

	const inserted = isTextInput(key);
	if (inserted) {
		const room = Math.max(0, maxLength - text.length);
		const add = inserted.slice(0, room);
		if (!add) return set(text, pos);
		return set(text.slice(0, pos) + add + text.slice(pos), pos + add.length);
	}
	return undefined;
}

/** Prompts pi has accepted but not delivered, shown above the draft. */
function pendingPromptLines(
	view: ChatView | undefined,
	width: number,
	t: Dashboard["theme"],
	maxRows = 4,
): string[] {
	const pending = view?.meta.pending;
	if (!pending || maxRows <= 0) return [];
	const items = [
		...pending.steering.map((text) => ({ text, label: "steer" })),
		...pending.followUp.map((text) => ({ text, label: "after" })),
	];
	if (items.length === 0) return [];
	const reserve = items.length > maxRows ? 1 : 0;
	const shown = items.slice(0, Math.max(0, maxRows - reserve));
	const out = shown.map((item) =>
		truncateToWidth(
			` ${t.style("accent", "⏳")} ${t.style("label", `${item.label} ›`)} ${t.style("dim", item.text.replace(/\s+/g, " ").trim())}`,
			width,
			"…",
		),
	);
	if (items.length > shown.length) out.push(t.style("dim", `   +${items.length - shown.length} more queued`));
	return out;
}

/** Content width of the prompt box, shared by the renderer and the key handler. */
function inputContentWidth(width: number, composing: boolean, editing: boolean): number {
	const first = ` ${composing ? "✎ new › " : "› "}`;
	return Math.max(1, width - visibleWidth(first) - (editing ? 1 : 0));
}

function inputLines(
	board: ChatBoard,
	view: ChatView | undefined,
	width: number,
	t: Dashboard["theme"],
	maxRows = Number.POSITIVE_INFINITY,
): string[] {
	if (board.labeling) {
		const draft = board.labeling.draft;
		const at = caretIndex(draft, board.labeling.caret);
		const cursor = board.input ? t.style("accent", "▏") : "";
		return [
			t.style("box", "─".repeat(width)),
			truncateToWidth(
				` ${t.style("accent", "label › ")}${t.style("value", draft.slice(0, at))}${cursor}${t.style("value", draft.slice(at))}${t.style("dim", " · enter save · esc cancel")}`,
				width,
				"",
			),
		];
	}
	if (board.thinkingPicker) {
		const chosen = board.thinkingPicker.choices[board.thinkingPicker.cursor]?.label ?? "default";
		return [
			t.style("box", "─".repeat(width)),
			truncateToWidth(
				` ${t.style("accent", "✎ thinking › ")}${t.style("value", chosen)}${t.style("dim", " · ↑↓ enter esc")}`,
				width,
				"",
			),
		];
	}
	if (board.takeover) {
		const stage = board.takeover.stage;
		const hint =
			stage === "confirm"
				? "y take over · esc cancel"
				: stage === "stopping"
					? "waiting for pi to exit…"
					: "esc dismiss";
		const label = stage === "confirm" ? "◇ take over? " : stage === "stopping" ? "◌ stopping pi " : "✗ ";
		return [
			t.style("box", "─".repeat(width)),
			truncateToWidth(` ${t.style("accent", label)}${t.style("dim", hint)}`, width, ""),
		];
	}
	if (board.resume) {
		const choice = board.resume.choices[board.resume.cursor];
		const chosen = choice?.label ?? choice?.name ?? "old session";
		return [
			t.style("box", "─".repeat(width)),
			truncateToWidth(
				` ${t.style("accent", "↺ ")}${t.style("dim", `resume: ${chosen}`)}${t.style("dim", " · ↑↓ enter esc")}`,
				width,
				"",
			),
		];
	}
	if (board.picker) {
		const chosen = board.picker.choices[board.picker.cursor]?.label ?? "pi default";
		const text = board.picker.loading ? "loading models…" : `model: ${chosen}`;
		return [
			t.style("box", "─".repeat(width)),
			truncateToWidth(` ${t.style("accent", "◇ ")}${t.style("dim", text)}${t.style("dim", " · ↑↓ enter esc")}`, width, ""),
		];
	}
	const prompt = board.composing ? t.style("accent", "✎ new › ") : t.style("accent", "› ");
	const external = view?.external !== undefined;
	if (board.readOnly || external) {
		const text = board.readOnly
			? t.style("dim", "read-only — this instance cannot drive chats")
			: t.style("dim", "press t to take over — this pi session runs in another terminal");
		const pending = pendingPromptLines(
			view,
			width,
			t,
			Number.isFinite(maxRows) ? Math.max(0, Math.min(4, maxRows - 1)) : 4,
		);
		return [
			t.style("box", "─".repeat(width)),
			...pending,
			truncateToWidth(` ${prompt}${text}`, width, ""),
		];
	}

	const cursor = board.input ? t.style("accent", "▏") : "";
	const first = ` ${prompt}`;
	const indent = " ".repeat(visibleWidth(first));
	// Reserve the cursor column on every wrapped row. Otherwise a prompt that
	// exactly fills the line would push the cursor one column past the frame.
	const contentWidth = inputContentWidth(width, board.composing, board.input);
	const allRows = wrapInputRows(board.draft, contentWidth);
	const caret = caretIndex(board.draft, board.draftCaret);
	const focused = caretRow(allRows, caret);
	// The queue and the draft share the footer budget. Leave the draft at least
	// one row so the caret never disappears behind a long pending queue.
	const pending = pendingPromptLines(
		view,
		width,
		t,
		Number.isFinite(maxRows) ? Math.max(0, Math.min(4, maxRows - 1)) : 4,
	);
	const rowBudget = Number.isFinite(maxRows) ? Math.max(1, maxRows - pending.length) : allRows.length;
	// A footer taller than the terminal cannot be shown at all. Normally the end
	// is the useful window, but keep the caret visible when it has moved up.
	const limit = Number.isFinite(maxRows) ? rowBudget : allRows.length;
	let start = Math.max(0, allRows.length - limit);
	if (focused < start) start = Math.max(0, focused - limit + 1);
	else if (focused > start + limit - 1) start = focused - limit + 1;
	const rows = allRows.slice(start, start + limit);
	const out = [t.style("box", "─".repeat(width)), ...pending];
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		const prefix = start + i === 0 ? first : indent;
		let body = t.style("value", row.text);
		if (board.input && start + i === focused) {
			const local = Math.max(0, Math.min(caret - row.start, row.text.length));
			body = t.style("value", row.text.slice(0, local)) + cursor + t.style("value", row.text.slice(local));
		}
		out.push(truncateToWidth(prefix + body, width, ""));
	}
	// The key hints live in the app's footer bar, which owns its own row; this is
	// only the input box, so the two do not say the same thing twice.
	return out;
}

export const chatPage: Page = {
	id: "chat",
	title: "chat",
	tab: true,
	shortcut: "c",
	hint: "c",
	footer: [
		["↵", "send"],
		["n", "new"],
		["R", "resume"],
		["m", "model"],
		["T", "think"],
		["p", "plugins"],
		["t", "take"],
		["a", "abort"],
		["x", "close"],
		["f", "follow"],
	],
	help: [
		{ keys: "← → / [ ]", description: "previous / next chat tab" },
		{ keys: "enter, i", description: "type into the selected chat" },
		{
			keys: "alt+enter",
			description: "in the input line: queue the draft as a follow-up instead of steering the running turn",
		},
		{ keys: "n", description: "start a new chat: choose a model, then type (the first message names it)" },
		{ keys: "R", description: "resume an earlier pi session from pi's own session directory" },
		{ keys: "m", description: "switch the selected chat's live session to another model" },
		{ keys: "T", description: "set this Qwen4 chat's thinking level (stored per chat session)" },
		{ keys: "p", description: "inspect the plugins/extensions loaded in each open chat session" },
		{ keys: "↑ ↓", description: "in the model/thinking chooser: choose, enter to apply" },
		{ keys: "l", description: "set a short label for the selected chat tab (works for ▣ tabs too)" },
		{ keys: "t", description: "take over a ▣ terminal session: stop its pi, resume the session here" },
		{ keys: "a", description: "abort the running turn" },
		{ keys: "x", description: "close the tab and stop its process" },
		{ keys: "f", description: "follow the newest line (scrolling up turns it off)" },
		{ keys: "↑ / pgup", description: "scroll back: 100 older transcript lines load at the top when you reach it" },
		{ keys: "← → / home / end", description: "in the input line: move the caret instead of deleting back to it" },
		{ keys: "↑ ↓ / pgup / pgdn", description: "in the input line: move between wrapped rows of the draft" },
		{ keys: "esc", description: "leave the input line, then leave the page" },
	],

	render(app: Dashboard): PageRender {
		const t = app.theme;
		const board = app.chatBoard;
		const width = app.width;
		const view = board.selected();
		const header = [tabsStrip(board, width, t), statusStrip(board, view, width, t, app.tick)];

		if (board.pluginsPicker) {
			const picker = pluginsLines(board, width, app.bodyHeight, t);
			return {
				lines: picker.lines,
				header,
				footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
				subtitle: "chat · plugins",
				focus: picker.focus,
			};
		}

		if (board.thinkingPicker) {
			const picker = thinkingPickerLines(board, width, app.bodyHeight, t);
			return {
				lines: picker.lines,
				header,
				footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
				subtitle: "chat · thinking",
				focus: picker.focus,
			};
		}

		if (board.takeover) {
			const takeover = takeoverLines(board, width, t);
			return {
				lines: takeover.lines,
				header,
				footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
				subtitle: "chat · take over",
				focus: takeover.focus,
			};
		}

		if (board.resume) {
			const picker = resumeLines(board, width, app.bodyHeight, t);
			return {
				lines: picker.lines,
				header,
				footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
				subtitle: "chat · resume",
				focus: picker.focus,
			};
		}

		if (board.picker) {
			const picker = modelPickerLines(board, width, app.bodyHeight, t);
			return {
				lines: picker.lines,
				header,
				footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
				subtitle: board.picker.mode === "switch" ? "chat · model" : "chat · new",
				focus: picker.focus,
			};
		}

		if (!view) {
			// Wrapped, not hardcoded: an empty dashboard is the first thing a new
			// user sees, and it has to survive a narrow terminal.
			const hint = (text: string, style: Parameters<typeof t.style>[0]) =>
				wrapText(text, Math.max(10, width - 4)).map((line) => t.style(style, `  ${line}`));
			const lines: string[] = ["", ...hint("No chats yet.", "title"), ""];
			lines.push(...hint("Press n (or enter), pick a model, then type a message: it starts a real pi session under the chat host, and it keeps running when this dashboard closes.", "dim"));
			lines.push(...hint("Press R to resume an earlier pi session from disk.", "dim"));
			lines.push("");
			if (board.hostProblem) lines.push(...hint(board.hostProblem, "warn"));
			else if (board.hostLive) lines.push(...hint(`host pid ${board.host?.pid} is ready.`, "dim"));
			else lines.push(...hint("the host starts with the first message.", "dim"));
			if (board.notice) lines.push("", ...hint(board.notice.text, "muted"));
			return { lines, header, footer: inputLines(board, undefined, width, t, Math.max(1, app.bodyHeight - 3)) };
		}

		const base = cachedTranscriptLines(view, width, t);
		const liveThinking = view.meta.liveThinking?.text?.trim();
		const liveText = view.meta.live?.text;
		const notice = board.notice && Date.now() - board.notice.at < 6000 ? board.notice : undefined;
		let lines = base;
		if (liveThinking || liveText || view.meta.status === "closed" || notice) {
			// The cache belongs to the tail: never mutate the cached array.
			lines = base.slice();
			if (liveThinking) {
				const live = wrapBlocks(liveThinking, width - LABEL_WIDTH);
				lines.push(label("✎ think", "dim", t) + t.style("dim", live[0] ?? ""));
				for (const line of live.slice(1)) {
					lines.push(line === "" ? "" : " ".repeat(LABEL_WIDTH) + t.style("dim", line));
				}
			}
			if (liveText) {
				const live = wrapBlocks(liveText.replace(/\s+$/, ""), width - LABEL_WIDTH);
				lines.push(label("● pi", "ok", t) + (live[0] ?? ""));
				for (const line of live.slice(1)) lines.push(" ".repeat(LABEL_WIDTH) + line);
				lines.push(" ".repeat(LABEL_WIDTH) + t.style("accent", "▏"));
			}
			if (view.meta.status === "closed") {
				lines.push("", t.style("dim", view.meta.endedAt ? `  this chat ended ${view.meta.endedAt}` : "  this chat ended"));
			}
			if (notice) {
				const style = notice.kind === "error" ? "err" : notice.kind === "warn" ? "warn" : "dim";
				lines.push("", t.style(style, `  ${notice.text}`));
			}
		}

		return {
			lines,
			header,
			footer: inputLines(board, view, width, t, Math.max(1, app.bodyHeight - 3)),
			subtitle: `chat · ${board.labelFor(view)}`,
			focus: board.follow ? Math.max(0, lines.length - 1) : undefined,
		};
	},

	handleKey(key: Key, app: Dashboard): boolean {
		const board = app.chatBoard;
		const ch = key.name === "char" && !key.ctrl && !key.alt ? key.ch : undefined;

		// The plugin inspector owns the keyboard while it is open.
		if (board.pluginsPicker) {
			if (key.ctrl) return false;
			switch (key.name) {
				case "up":
					board.pickPlugins(-1);
					return true;
				case "down":
					board.pickPlugins(1);
					return true;
				case "pgup":
					board.pickPlugins(-5);
					return true;
				case "pgdn":
					board.pickPlugins(5);
					return true;
				case "enter":
					board.confirmPlugins();
					return true;
				case "esc":
					board.cancelPlugins();
					return true;
				default:
					break;
			}
			if (ch === "p" || ch === "q") board.cancelPlugins();
			else if (ch === "j") board.pickPlugins(1);
			else if (ch === "k") board.pickPlugins(-1);
			return true;
		}

		// The Qwen4 thinking chooser owns the keyboard while it is open.
		if (board.thinkingPicker) {
			if (key.ctrl) return false;
			switch (key.name) {
				case "up":
					board.pickThinkingLevel(-1);
					return true;
				case "down":
					board.pickThinkingLevel(1);
					return true;
				case "pgup":
					board.pickThinkingLevel(-5);
					return true;
				case "pgdn":
					board.pickThinkingLevel(5);
					return true;
				case "enter":
					board.confirmThinkingLevel();
					return true;
				case "esc":
					board.cancelThinkingLevel();
					return true;
				default:
					break;
			}
			if (ch === "j") board.pickThinkingLevel(1);
			else if (ch === "k") board.pickThinkingLevel(-1);
			return true;
		}

		// A takeover owns the keyboard: confirming stops a process, so it must
		// never be a single stray key.
		if (board.takeover) {
			if (key.ctrl) return false;
			const stage = board.takeover.stage;
			if (stage === "confirm") {
				if (key.name === "enter" || ch === "y") board.confirmTakeover();
				else if (key.name === "esc" || ch === "n") board.cancelTakeover();
				return true;
			}
			if (stage === "error") {
				if (key.name === "esc" || key.name === "enter" || ch === "n") board.cancelTakeover();
				return true;
			}
			// Stopping: no keys until the process is gone (or the timeout fires).
			return true;
		}

		// The old-session picker owns the keyboard while it is open.
		if (board.resume) {
			if (key.ctrl) return false;
			switch (key.name) {
				case "up":
					board.pickResume(-1);
					return true;
				case "down":
					board.pickResume(1);
					return true;
				case "pgup":
					board.pickResume(-5);
					return true;
				case "pgdn":
					board.pickResume(5);
					return true;
				case "enter":
					board.confirmResume();
					return true;
				case "esc":
					board.cancelResume();
					return true;
				default:
					break;
			}
			if (ch === "j") board.pickResume(1);
			else if (ch === "k") board.pickResume(-1);
			return true;
		}

		// The model chooser owns the keyboard while it is open. Ctrl keys still
		// fall through, so ctrl+c quits even in the middle of choosing.
		if (board.picker) {
			if (key.ctrl) return false;
			switch (key.name) {
				case "up":
					board.pickModel(-1);
					return true;
				case "down":
					board.pickModel(1);
					return true;
				case "pgup":
					board.pickModel(-5);
					return true;
				case "pgdn":
					board.pickModel(5);
					return true;
				case "enter":
					board.confirmModel();
					return true;
				case "esc":
					board.cancelPicker();
					return true;
				default:
					break;
			}
			if (ch === "j") board.pickModel(1);
			else if (ch === "k") board.pickModel(-1);
			return true;
		}

		// Scrolling is the App's job; the page only has to stop following and
		// to page older history in when the viewport reaches the top of what
		// is loaded. The transcript is opened at its end (the newest lines), so
		// scrolling up is what asks for more.
		if (key.name === "up" || key.name === "down" || key.name === "pgup" || key.name === "pgdn") {
			board.follow = false;
			const view = board.selected();
			if ((key.name === "up" || key.name === "pgup") && view && app.scrollTop <= 0) {
				const step = key.name === "pgup" ? Math.max(1, app.bodyHeight - 1) : 1;
				const before = cachedTranscriptLines(view, app.width, app.theme).length;
				if (board.loadEarlier() > 0) {
					const after = cachedTranscriptLines(view, app.width, app.theme).length;
					app.scrollBy(after - before - step);
					return true;
				}
			}
			return false;
		}
		if (key.name === "end" || ch === "G") {
			board.follow = true;
			return false;
		}

		switch (key.name) {
			case "left":
				board.selectByDelta(-1);
				return true;
			case "right":
				board.selectByDelta(1);
				return true;
			case "enter":
				board.beginInput();
				return true;
			case "esc":
				if (board.input) {
					board.endInput();
					return true;
				}
				return false;
			default:
				break;
		}

		if (!ch) return false;
		switch (ch) {
			case "[":
				board.selectByDelta(-1);
				return true;
			case "]":
				board.selectByDelta(1);
				return true;
			case "i":
				board.beginInput();
				return true;
			case "n":
				board.newChat();
				return true;
			case "R":
				board.beginResume();
				return true;
			case "l":
				board.beginLabel();
				return true;
			case "m":
				board.beginChangeModel();
				return true;
			case "T":
				board.beginThinkingLevel();
				return true;
			case "p":
				board.beginPlugins();
				return true;
			case "t":
				board.beginTakeover();
				return true;
			case "a":
				board.abort();
				return true;
			case "x":
				board.close();
				return true;
			case "f":
				board.follow = !board.follow;
				board.note(board.follow ? "following the newest line" : "not following new lines");
				return true;
			default:
				return false;
		}
	},

	handleInputKey(key: Key, app: Dashboard): boolean {
		const board = app.chatBoard;
		// Quit has to keep working while typing.
		if (key.ctrl && (key.ch === "c" || key.ch === "d")) return false;
		if (board.labeling) {
			if (key.name === "enter") {
				board.commitLabel();
				return true;
			}
			if (key.name === "esc") {
				board.cancelLabel();
				return true;
			}
			// A label is one line: horizontal movement is useful, and page keys
			// cannot reveal anything that is not already on that line.
			const edit = editTextKey(
				board.labeling.draft,
				board.labeling.caret,
				key,
				Number.MAX_SAFE_INTEGER,
				1,
				LABEL_MAX,
			);
			if (edit) {
				board.labeling.draft = edit.text;
				board.labeling.caret = edit.caret;
			}
			return true;
		}
		if (key.name === "enter") {
			// Enter steers a running turn and starts one when idle; Alt+Enter is
			// the queued follow-up, mirroring pi's own TUI key meanings.
			board.send(key.alt ? "followUp" : undefined);
			return true;
		}
		if (key.name === "esc") {
			board.endInput();
			return true;
		}
		const edit = editTextKey(
			board.draft,
			board.draftCaret,
			key,
			inputContentWidth(app.width, board.composing, true),
			Math.max(1, app.bodyHeight - 3),
		);
		if (edit) {
			board.draft = edit.text;
			board.draftCaret = edit.caret;
		}
		return true;
	},
};

