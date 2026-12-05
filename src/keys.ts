/**
 * Keyboard decoding for a raw-mode terminal.
 *
 * Terminals send escape sequences, not keys, and the exact sequence differs
 * between xterm, kitty, tmux and Windows Terminal. This handles the common CSI
 * and SS3 forms, modifiers on arrows (ESC [ 1 ; 5 A), and falls back to a plain
 * `char` key so paste and unicode input still arrive as text.
 */

export type KeyName =
	| "up"
	| "down"
	| "left"
	| "right"
	| "home"
	| "end"
	| "pgup"
	| "pgdn"
	| "insert"
	| "delete"
	| "tab"
	| "enter"
	| "esc"
	| "backspace"
	| "space"
	| "char"
	| "unknown";

export interface Key {
	name: KeyName;
	/** Printable character for `char`/`space`, or the raw byte for control keys. */
	ch?: string;
	ctrl?: boolean;
	alt?: boolean;
	shift?: boolean;
}

const ARROWS: Record<string, KeyName> = {
	A: "up",
	B: "down",
	C: "right",
	D: "left",
	H: "home",
	F: "end",
};

const TILDE: Record<string, KeyName> = {
	"1": "home",
	"2": "insert",
	"3": "delete",
	"4": "end",
	"5": "pgup",
	"6": "pgdn",
	"7": "home",
	"8": "end",
};

/** ESC [ ... final byte */
function decodeCsi(params: string, final: string): Key | null {
	if (final === "Z") return { name: "tab", shift: true };
	if (final in ARROWS) {
		const parts = params.split(";");
		const mod = Number.parseInt(parts[1] ?? "1", 10);
		return {
			name: ARROWS[final],
			shift: mod === 2 || mod === 4 || mod === 6 || mod === 8,
			alt: mod === 3 || mod === 4 || mod === 7 || mod === 8,
			ctrl: mod === 5 || mod === 6 || mod === 7 || mod === 8,
		};
	}
	if (final === "~") {
		const name = TILDE[params.split(";")[0] ?? ""];
		if (name) return { name };
	}
	return null;
}

export interface DecodeResult {
	keys: Key[];
	/** Bytes left over that could not be parsed (partial sequence). */
	rest: string;
}

/**
 * Decode one input chunk. Incomplete trailing escape sequences are returned in
 * `rest` so the caller can prepend them to the next chunk.
 */
export function decodeKeys(input: string): DecodeResult {
	const keys: Key[] = [];
	let i = 0;

	while (i < input.length) {
		const ch = input[i];

		// --- escape sequences -------------------------------------------------
		if (ch === "\u001b") {
			const rest = input.slice(i);
			if (rest.length === 1) {
				keys.push({ name: "esc" });
				i += 1;
				continue;
			}

			const csi = rest.match(/^\u001b\[([0-9;]*)([A-Za-z~])/);
			if (csi) {
				const key = decodeCsi(csi[1], csi[2]);
				keys.push(key ?? { name: "unknown" });
				i += csi[0].length;
				continue;
			}

			const ss3 = rest.match(/^\u001bO([A-Za-z])/);
			if (ss3) {
				const name = ARROWS[ss3[1]];
				keys.push(name ? { name } : { name: "unknown" });
				i += ss3[0].length;
				continue;
			}

			// A partial sequence we cannot classify yet: ask for more bytes.
			if (rest.length < 8 && /^\u001b(\[?[0-9;]*)?$/.test(rest)) {
				return { keys, rest };
			}

			// Alt+<char>
			if (rest.length >= 2 && rest[1] !== undefined) {
				const next = rest[1];
				if (next === "\u001b") {
					keys.push({ name: "esc" });
					i += 1;
					continue;
				}
				// Alt+Enter (ESC CR) is a key of its own: the chat page queues the
				// draft as a follow-up with it, so keep it out of the char path.
				if (next === "\r" || next === "\n") {
					keys.push({ name: "enter", alt: true });
					i += 2;
					continue;
				}
				keys.push({ name: "char", ch: next, alt: true });
				i += 2;
				continue;
			}

			keys.push({ name: "esc" });
			i += 1;
			continue;
		}

		// --- control keys -----------------------------------------------------
		if (ch === "\r" || ch === "\n") {
			keys.push({ name: "enter" });
			i += 1;
			continue;
		}
		if (ch === "\t") {
			keys.push({ name: "tab" });
			i += 1;
			continue;
		}
		if (ch === "\u007f" || ch === "\b") {
			keys.push({ name: "backspace" });
			i += 1;
			continue;
		}
		const code = ch.codePointAt(0) ?? 0;
		if (code > 0 && code < 32) {
			keys.push({
				name: "char",
				ch: String.fromCharCode(code + 96),
				ctrl: true,
			});
			i += 1;
			continue;
		}
		if (ch === " ") {
			keys.push({ name: "space", ch: " " });
			i += 1;
			continue;
		}

		// --- printable --------------------------------------------------------
		const full = String.fromCodePoint(code);
		keys.push({ name: "char", ch: full });
		i += full.length;
	}

	return { keys, rest: "" };
}

/** Human-readable key name, for the help page and status hints. */
export function keyLabel(key: Key): string {
	const mods = [key.ctrl ? "ctrl" : "", key.alt ? "alt" : "", key.shift ? "shift" : ""]
		.filter(Boolean)
		.join("+");
	const base =
		key.name === "char" || key.name === "space"
			? (key.ch ?? "?")
			: key.name;
	return mods ? `${mods}+${base}` : base;
}

export function isQuit(key: Key): boolean {
	if (key.ctrl && (key.ch === "c" || key.ch === "d")) return true;
	return !key.ctrl && !key.alt && key.name === "char" && (key.ch === "q" || key.ch === "Q");
}

export function isTextInput(key: Key): string | null {
	if (key.ctrl || key.alt) return null;
	if (key.name === "space") return " ";
	if (key.name === "char" && key.ch) return key.ch;
	return null;
}
