/**
 * Terminal text helpers.
 *
 * Width is measured in terminal columns, not UTF-16 code units: ANSI escapes
 * take no space, and East Asian wide characters / most emoji take two. Every
 * line the TUI draws goes through `truncateToWidth`, so a stray emoji in an
 * agent summary can never shift a card border.
 */

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

/** Zero-width code points (combining marks, variation selectors, ZWJ). */
function isZeroWidth(code: number): boolean {
	return (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x200b && code <= 0x200f) ||
		code === 0xfe0f ||
		code === 0xfe0e ||
		(code >= 0x1ab0 && code <= 0x1aff) ||
		(code >= 0x20d0 && code <= 0x20ff)
	);
}

/** Approximate wcwidth: 2 columns for East Asian wide and emoji blocks. */
export function charWidth(code: number): number {
	if (isZeroWidth(code)) return 0;
	if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
	if (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2e80 && code <= 0x303e) ||
		(code >= 0x3041 && code <= 0x33ff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xa000 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1f64f) ||
		(code >= 0x1f900 && code <= 0x1f9ff) ||
		(code >= 0x1f680 && code <= 0x1f6ff) ||
		(code >= 0x1f1e6 && code <= 0x1f1ff) ||
		(code >= 0x20000 && code <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

export function visibleWidth(text: string): number {
	let width = 0;
	for (const ch of stripAnsi(text)) width += charWidth(ch.codePointAt(0) ?? 0);
	return width;
}

/**
 * Cut styled text to `width` columns. ANSI sequences are preserved (and a reset
 * is appended when the text carried styling) so a truncated coloured string
 * cannot bleed into the rest of the line.
 */
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;

	const ellipsisWidth = visibleWidth(ellipsis);
	const budget = Math.max(0, width - ellipsisWidth);

	let out = "";
	let used = 0;
	let sawAnsi = false;
	let i = 0;

	while (i < text.length) {
		const ch = text[i];

		if (ch === "\u001b") {
			const rest = text.slice(i);
			const match = rest.match(/^\u001b\[[0-9;?]*[ -/]*[@-~]/);
			if (match) {
				out += match[0];
				sawAnsi = true;
				i += match[0].length;
				continue;
			}
			i += 1;
			continue;
		}

		const code = text.codePointAt(i) ?? 0;
		const chFull = String.fromCodePoint(code);
		const w = charWidth(code);
		if (used + w > budget) break;
		out += chFull;
		used += w;
		i += chFull.length;
	}

	if (sawAnsi) out += "\u001b[0m";
	return out + ellipsis;
}

/** Pad with spaces to exactly `width` visible columns (truncating if needed). */
export function padToWidth(text: string, width: number, align: "left" | "right" | "center" = "left"): string {
	const clipped = truncateToWidth(text, width, "");
	const gap = Math.max(0, width - visibleWidth(clipped));
	if (gap === 0) return clipped;
	if (align === "right") return " ".repeat(gap) + clipped;
	if (align === "center") {
		const left = Math.floor(gap / 2);
		return " ".repeat(left) + clipped + " ".repeat(gap - left);
	}
	return clipped + " ".repeat(gap);
}

/** Greedy word wrap into lines of at most `width` visible columns. */
export function wrapText(text: string, width: number): string[] {
	if (width <= 0) return [];
	const words = stripAnsi(text).split(/\s+/).filter(Boolean);
	const lines: string[] = [];
	let line = "";

	for (const word of words) {
		if (word.length > width) {
			// Hard-break a word that cannot fit on any line.
			if (line) {
				lines.push(line);
				line = "";
			}
			let rest = word;
			while (rest.length > width) {
				lines.push(rest.slice(0, width));
				rest = rest.slice(width);
			}
			line = rest;
			continue;
		}
		const candidate = line ? `${line} ${word}` : word;
		if (visibleWidth(candidate) <= width) {
			line = candidate;
		} else {
			lines.push(line);
			line = word;
		}
	}
	if (line) lines.push(line);
	return lines;
}

/** Wrap and clamp to exactly `lines` lines, ellipsizing the last one. */
export function wrapClamped(text: string, width: number, lines: number): string[] {
	const all = wrapText(text, width);
	if (all.length <= lines) return all;
	const kept = all.slice(0, lines);
	const last = kept[lines - 1] ?? "";
	const remaining = all.slice(lines).join(" ");
	kept[lines - 1] = truncateToWidth(`${last} ${remaining}`.trim(), width);
	return kept;
}

/** Short relative age: 4s, 3m, 2h, 5d. */
export function formatAge(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.floor(h / 24)}d`;
}

export function formatClock(date: Date): string {
	const hh = date.getHours().toString().padStart(2, "0");
	const mm = date.getMinutes().toString().padStart(2, "0");
	const ss = date.getSeconds().toString().padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

export function formatBytes(n: number): string {
	if (n < 1024) return `${n}B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
	return `${(n / 1024 / 1024).toFixed(1)}M`;
}

/** Repeat a box-drawing character to an exact width. */
export function rule(width: number, left: string, mid: string, right: string, fill = "─"): string {
	if (width <= 0) return "";
	if (width === 1) return mid;
	return left + fill.repeat(Math.max(0, width - 2)) + right;
}
