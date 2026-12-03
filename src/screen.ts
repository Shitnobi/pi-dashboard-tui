/**
 * Terminal driver: alternate screen, raw input, resize handling, and a
 * line-diffing renderer.
 *
 * Full redraws flicker; writing every line every frame is wasteful over ssh.
 * `render()` therefore keeps the previous frame and only rewrites rows whose
 * content actually changed, then leaves the cursor on the last row.
 */
import { StringDecoder } from "node:string_decoder";
import { decodeKeys, type Key } from "./keys.ts";
import { truncateToWidth, visibleWidth } from "./text.ts";

export interface WritableLike {
	write(chunk: string): unknown;
	isTTY?: boolean;
	columns?: number;
	rows?: number;
}

export interface ReadableLike {
	on(event: string, cb: (...args: any[]) => void): unknown;
	removeListener?(event: string, cb: (...args: any[]) => void): unknown;
	setRawMode?(mode: boolean): unknown;
	resume?(): unknown;
	pause?(): unknown;
	isTTY?: boolean;
}

export interface ScreenOptions {
	out?: WritableLike;
	input?: ReadableLike;
	altScreen?: boolean;
	hideCursor?: boolean;
}

export class Screen {
	private readonly out: WritableLike;
	private readonly input: ReadableLike;
	private readonly altScreen: boolean;
	private readonly hideCursor: boolean;
	private readonly decoder = new StringDecoder("utf8");

	private prev: string[] = [];
	private prevSize = { cols: 0, rows: 0 };
	private started = false;
	private pending = "";
	private escTimer: ReturnType<typeof setTimeout> | undefined;
	private keyHandlers: Array<(key: Key) => void> = [];
	private resizeHandlers: Array<() => void> = [];
	private readonly onData = (chunk: Buffer | string): void => {
		const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		this.pending += text;
		const { keys, rest } = decodeKeys(this.pending);
		this.pending = rest;
		for (const key of keys) for (const h of this.keyHandlers) h(key);
		// A lone ESC may be the start of a sequence: give it a moment to complete.
		if (this.pending === "\u001b") {
			if (this.escTimer) clearTimeout(this.escTimer);
			this.escTimer = setTimeout(() => {
				this.escTimer = undefined;
				if (this.pending === "\u001b") {
					this.pending = "";
					for (const h of this.keyHandlers) h({ name: "esc" });
				}
			}, 40);
		}
	};
	private readonly onResize = (): void => {
		for (const h of this.resizeHandlers) h();
	};

	constructor(opts: ScreenOptions = {}) {
		this.out = opts.out ?? process.stdout;
		this.input = opts.input ?? process.stdin;
		this.altScreen = opts.altScreen ?? true;
		this.hideCursor = opts.hideCursor ?? true;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		try {
			this.input.setRawMode?.(true);
		} catch {
			/* not a tty: still render, keys just will not arrive */
		}
		this.input.resume?.();
		this.input.on("data", this.onData);
		this.input.on("end", this.onResize);
		process.on("SIGWINCH", this.onResize);
		let seq = "\u001b[?25l"; // hide cursor
		if (this.altScreen) seq = `\u001b[?1049h${seq}`;
		seq += "\u001b[2J\u001b[H";
		this.write(seq);
		this.prev = [];
		this.prevSize = { cols: 0, rows: 0 };
	}

	stop(): void {
		if (!this.started) return;
		this.started = false;
		if (this.escTimer) clearTimeout(this.escTimer);
		this.escTimer = undefined;
		try {
			this.input.removeListener?.("data", this.onData);
		} catch {
			/* ignore */
		}
		try {
			this.input.setRawMode?.(false);
		} catch {
			/* ignore */
		}
		try {
			this.input.pause?.();
		} catch {
			/* ignore */
		}
		process.removeListener("SIGWINCH", this.onResize);
		let seq = "\u001b[0m";
		if (this.hideCursor) seq += "\u001b[?25h";
		if (this.altScreen) seq += "\u001b[?1049l";
		this.write(seq);
	}

	onKey(handler: (key: Key) => void): () => void {
		this.keyHandlers.push(handler);
		return () => {
			this.keyHandlers = this.keyHandlers.filter((h) => h !== handler);
		};
	}

	onResizeEvent(handler: () => void): () => void {
		this.resizeHandlers.push(handler);
		return () => {
			this.resizeHandlers = this.resizeHandlers.filter((h) => h !== handler);
		};
	}

	size(): { cols: number; rows: number } {
		const cols = Number(this.out.columns) || Number(process.env.COLUMNS) || 100;
		const rows = Number(this.out.rows) || Number(process.env.LINES) || 30;
		return { cols: Math.max(40, cols), rows: Math.max(10, rows) };
	}

	/** Draw a frame. Rows beyond `lines.length` are cleared. */
	render(lines: string[]): void {
		const { cols, rows } = this.size();

		if (this.prevSize.cols !== cols || this.prevSize.rows !== rows) {
			this.prev = [];
			this.prevSize = { cols, rows };
			this.write("\u001b[2J");
		}

		const frame: string[] = [];
		for (let i = 0; i < rows; i++) {
			frame.push(truncateToWidth(lines[i] ?? "", cols, ""));
		}

		let buf = "";
		for (let i = 0; i < rows; i++) {
			if (frame[i] === this.prev[i]) continue;
			buf += `\u001b[${i + 1};1H\u001b[0m${frame[i]}\u001b[K`;
		}
		if (buf) {
			buf += `\u001b[${rows};1H`;
			this.write(buf);
		}
		this.prev = frame;
	}

	/** Force the next render to redraw everything (after e.g. a theme change). */
	invalidate(): void {
		this.prev = [];
		this.write("\u001b[2J");
	}

	/** Write raw output (used by stop/start and by tests). */
	write(chunk: string): void {
		try {
			this.out.write(chunk);
		} catch {
			/* terminal gone: nothing sensible to do */
		}
	}
}

export interface FrameSink {
	lines: string[];
	cols: number;
	rows: number;
}

/** Collapse a frame into plain text, for `--once --plain` and tests. */
export function frameToPlain(lines: string[], cols: number): string {
	return lines
		.map((line) => {
			const clipped = truncateToWidth(line, cols, "");
			const pad = Math.max(0, cols - visibleWidth(clipped));
			return clipped + " ".repeat(pad);
		})
		.join("\n");
}
