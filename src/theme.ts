/**
 * Colour handling.
 *
 * The TUI only ever emits 256-colour SGR sequences (plus bold/dim/reverse), which
 * every modern terminal understands, including over ssh. Set NO_COLOR=1,
 * `--no-color`, or TERM=dumb to get plain text.
 */

export type StyleName =
	| "title"
	| "accent"
	| "dim"
	| "muted"
	| "label"
	| "value"
	| "ok"
	| "warn"
	| "err"
	| "busy"
	| "idle"
	| "box"
	| "boxFocus"
	| "header"
	| "footer"
	| "badgeBusy"
	| "badgeIdle"
	| "badgeWait"
	| "badgeErr"
	| "badgeStale"
	| "badgeEnd"
	| "selected"
	| "swarm"
	| "child";

type Attrs = { fg?: number; bg?: number; bold?: boolean; dim?: boolean; reverse?: boolean };

export interface Theme {
	readonly color: boolean;
	readonly name: string;
	style(name: StyleName, text: string): string;
	paint(text: string, attrs: Attrs): string;
	codes: Record<StyleName, Attrs>;
}

const DEFAULT_CODES: Record<StyleName, Attrs> = {
	title: { fg: 111, bold: true },
	accent: { fg: 75 },
	dim: { fg: 242 },
	muted: { fg: 246 },
	label: { fg: 245 },
	value: { fg: 252 },
	ok: { fg: 114 },
	warn: { fg: 221 },
	err: { fg: 203, bold: true },
	busy: { fg: 214 },
	idle: { fg: 245 },
	box: { fg: 239 },
	boxFocus: { fg: 75 },
	header: { fg: 252, bold: true },
	footer: { fg: 244 },
	badgeBusy: { fg: 232, bg: 214, bold: true },
	badgeIdle: { fg: 237, bg: 249, bold: true },
	badgeWait: { fg: 232, bg: 116, bold: true },
	badgeErr: { fg: 231, bg: 160, bold: true },
	badgeStale: { fg: 231, bg: 95, bold: true },
	badgeEnd: { fg: 236, bg: 245 },
	selected: { reverse: true },
	swarm: { fg: 141 },
	child: { fg: 180 },
};

const MONO_CODES: Record<StyleName, Attrs> = Object.fromEntries(
	Object.entries(DEFAULT_CODES).map(([k, v]) => [k, { bold: v.bold, dim: v.dim, reverse: v.reverse }]),
) as Record<StyleName, Attrs>;

export function colorEnabled(opts: {
	force?: boolean;
	noColor?: boolean;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
}): boolean {
	const env = opts.env ?? process.env;
	if (opts.noColor) return false;
	if (env.NO_COLOR && env.NO_COLOR !== "") return false;
	if (env.TERM === "dumb") return false;
	if (opts.force) return true;
	if (env.FORCE_COLOR === "1" || env.FORCE_COLOR === "true") return true;
	if (env.FORCE_COLOR === "0") return false;
	return Boolean(opts.isTTY);
}

export function createTheme(opts: {
	color: boolean;
	name?: string;
	palette?: "default" | "mono";
}): Theme {
	const color = opts.color;
	const name = opts.palette ?? opts.name ?? "default";
	const codes = name === "mono" ? MONO_CODES : DEFAULT_CODES;

	const paint = (text: string, attrs: Attrs): string => {
		if (!color || text.length === 0) return text;
		const parts: string[] = [];
		if (attrs.bold) parts.push("1");
		if (attrs.dim) parts.push("2");
		if (attrs.reverse) parts.push("7");
		if (attrs.fg !== undefined) parts.push(`38;5;${attrs.fg}`);
		if (attrs.bg !== undefined) parts.push(`48;5;${attrs.bg}`);
		if (parts.length === 0) return text;
		return `\u001b[${parts.join(";")}m${text}\u001b[0m`;
	};

	return {
		color,
		name,
		paint,
		codes,
		style(styleName: StyleName, text: string): string {
			return paint(text, codes[styleName]);
		},
	};
}

/** A theme that never emits colour: used by tests and by `--plain`. */
export function plainTheme(): Theme {
	return createTheme({ color: false });
}
