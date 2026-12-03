/**
 * User configuration: the small set of choices worth remembering between runs.
 *
 * Precedence, lowest to highest: built-in defaults → this file → environment
 * variables → command-line flags. The file is deliberately forgiving: unknown
 * keys are ignored, a wrong type is dropped with a warning, and a corrupt file
 * is reported rather than thrown, because a dashboard that refuses to start
 * because of its own settings file is worse than one that starts with defaults.
 *
 * Path: $PI_DASHBOARD_CONFIG, else $XDG_CONFIG_HOME/pi-dashboard/config.json,
 * else ~/.config/pi-dashboard/config.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_INTERVAL_MS, DEFAULT_TTL_MS } from "./protocol.ts";

export type Palette = "default" | "mono";
export type ConfigSort = "spawn" | "busy" | "name";
export type ChatHost = "auto" | "manual";

/** Every key that may appear in config.json. All are optional. */
export interface ConfigValues {
	dir?: string;
	ttlMs?: number;
	intervalMs?: number;
	sort?: ConfigSort;
	palette?: Palette;
	color?: boolean;
	keepAwake?: boolean;
	readOnly?: boolean;
	/** Chat tabs: off for a tile-only dashboard. */
	chatEnabled?: boolean;
	/** Start the chat host automatically (default) or leave it to the user. */
	chatHost?: ChatHost;
	/** Working directory for chats started from this dashboard. */
	chatCwd?: string;
	/** "provider/model" for new chats; unset means pi's default. */
	chatModel?: string;
	/** Free text shown next to this instance ("screen", "tmux"). */
	chatRole?: string;
}

export interface LoadedConfig {
	path: string;
	/** The file exists on disk (whether or not it parsed). */
	exists: boolean;
	/** True when a file was present and parsed cleanly. */
	ok: boolean;
	values: ConfigValues;
	/** Human-readable problems: bad values, unreadable or corrupt files. */
	warnings: string[];
}

export const CONFIG_VERSION = 1;

export const SORT_MODES: ConfigSort[] = ["spawn", "busy", "name"];
export const PALETTES: Palette[] = ["default", "mono"];
export const CHAT_HOSTS: ChatHost[] = ["auto", "manual"];

/** Where this run should look for config.json. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_DASHBOARD_CONFIG) return path.resolve(env.PI_DASHBOARD_CONFIG);
	const base = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
	return path.join(base, "pi-dashboard", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Turn arbitrary parsed JSON into the known keys. Never throws: bad values are
 * dropped and described in `warnings`, so one typo cannot cost the user every
 * other setting.
 */
export function validateConfig(raw: unknown): { values: ConfigValues; warnings: string[] } {
	const values: ConfigValues = {};
	const warnings: string[] = [];
	if (!isRecord(raw)) {
		warnings.push("config: top level is not a JSON object, ignoring it");
		return { values, warnings };
	}

	const known = new Set([
		"version",
		"dir",
		"ttlMs",
		"intervalMs",
		"sort",
		"palette",
		"color",
		"keepAwake",
		"readOnly",
		"chatEnabled",
		"chatHost",
		"chatCwd",
		"chatModel",
		"chatRole",
	]);
	for (const key of Object.keys(raw)) {
		if (!known.has(key)) warnings.push(`config: unknown key “${key}” ignored`);
	}

	if (raw.version !== undefined && raw.version !== CONFIG_VERSION) {
		warnings.push(`config: version ${String(raw.version)} is not ${CONFIG_VERSION}, reading what it can`);
	}

	if (raw.dir !== undefined) {
		if (typeof raw.dir === "string" && raw.dir.trim() !== "") values.dir = raw.dir;
		else warnings.push("config: dir must be a non-empty string");
	}

	for (const key of ["ttlMs", "intervalMs"] as const) {
		const value = raw[key];
		if (value === undefined) continue;
		const floor = key === "ttlMs" ? 1000 : 100;
		if (typeof value === "number" && Number.isFinite(value) && value >= floor) values[key] = Math.round(value);
		else warnings.push(`config: ${key} must be a number >= ${floor}`);
	}

	if (raw.sort !== undefined) {
		if (typeof raw.sort === "string" && (SORT_MODES as string[]).includes(raw.sort)) values.sort = raw.sort as ConfigSort;
		else warnings.push(`config: sort must be one of ${SORT_MODES.join(", ")}`);
	}

	if (raw.palette !== undefined) {
		if (typeof raw.palette === "string" && (PALETTES as string[]).includes(raw.palette)) {
			values.palette = raw.palette as Palette;
		} else warnings.push(`config: palette must be one of ${PALETTES.join(", ")}`);
	}

	for (const key of ["color", "keepAwake", "readOnly", "chatEnabled"] as const) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value === "boolean") values[key] = value;
		else warnings.push(`config: ${key} must be true or false`);
	}

	if (raw.chatHost !== undefined) {
		if (typeof raw.chatHost === "string" && (CHAT_HOSTS as string[]).includes(raw.chatHost)) {
			values.chatHost = raw.chatHost as ChatHost;
		} else warnings.push(`config: chatHost must be one of ${CHAT_HOSTS.join(", ")}`);
	}

	for (const key of ["chatCwd", "chatModel", "chatRole"] as const) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value === "string" && value.trim() !== "") values[key] = value.trim();
		else warnings.push(`config: ${key} must be a non-empty string`);
	}

	return { values, warnings };
}

/**
 * Read the config file. Missing file is normal and silent; anything else is
 * reported through `warnings` so `--doctor` and the Settings page can show it.
 */
export function loadConfig(file: string = configPath()): LoadedConfig {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err: any) {
		const exists = err?.code !== "ENOENT";
		return {
			path: file,
			exists,
			ok: false,
			values: {},
			warnings: exists ? [`config: cannot read ${file} (${err?.code ?? "error"})`] : [],
		};
	}

	try {
		const parsed = JSON.parse(text);
		const { values, warnings } = validateConfig(parsed);
		return { path: file, exists: true, ok: warnings.length === 0, values, warnings };
	} catch (err: any) {
		return {
			path: file,
			exists: true,
			ok: false,
			values: {},
			warnings: [`config: ${file} is not valid JSON (${err?.message ?? "parse error"})`],
		};
	}
}

/** Serialise only the keys that are actually set, so the file stays readable. */
export function serializeConfig(values: ConfigValues): string {
	const out: Record<string, unknown> = { version: CONFIG_VERSION };
	if (values.dir !== undefined) out.dir = values.dir;
	if (values.sort !== undefined) out.sort = values.sort;
	if (values.palette !== undefined) out.palette = values.palette;
	if (values.color !== undefined) out.color = values.color;
	if (values.keepAwake !== undefined) out.keepAwake = values.keepAwake;
	if (values.ttlMs !== undefined) out.ttlMs = values.ttlMs;
	if (values.intervalMs !== undefined) out.intervalMs = values.intervalMs;
	if (values.readOnly !== undefined) out.readOnly = values.readOnly;
	if (values.chatEnabled !== undefined) out.chatEnabled = values.chatEnabled;
	if (values.chatHost !== undefined) out.chatHost = values.chatHost;
	if (values.chatCwd !== undefined) out.chatCwd = values.chatCwd;
	if (values.chatModel !== undefined) out.chatModel = values.chatModel;
	if (values.chatRole !== undefined) out.chatRole = values.chatRole;
	return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * Write atomically: a temp file in the same directory, then rename. A crash or
 * a full disk leaves the previous file intact instead of a truncated one.
 */
export function saveConfig(values: ConfigValues, file: string = configPath()): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = path.join(dir, `.config.json.${process.pid}.tmp`);
	fs.writeFileSync(tmp, serializeConfig(values), { mode: 0o644 });
	try {
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* the temp file is already gone */
		}
		throw err;
	}
}

/** Deep-ish equality for the flat value bag (used for "unsaved changes"). */
export function sameConfig(a: ConfigValues, b: ConfigValues): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof ConfigValues>);
	for (const key of keys) if (a[key] !== b[key]) return false;
	return true;
}

/** One-paragraph description of the file, for `--help` and the docs. */
export function describeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return configPath(env);
}

// ---- editable fields -------------------------------------------------------

/**
 * The settings the UI is allowed to edit. `dir` and `readOnly` are on purpose
 * not here: moving the dashboard to another state directory mid-session (or
 * turning deletion on) is a restart-shaped decision, not a display option.
 */
export interface ConfigField {
	key: keyof ConfigValues;
	label: string;
	kind: "enum" | "boolean" | "number";
	options?: string[];
	step?: number;
	min?: number;
	/** The change is written to disk but only takes effect on the next run. */
	nextRun?: boolean;
	/** Human-readable value, with `undefined` meaning "not set, using the default". */
	format(value: unknown): string;
}

function formatDuration(ms: number): string {
	if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
	return `${ms}ms`;
}

export const EDITABLE_FIELDS: ConfigField[] = [
	{
		key: "sort",
		label: "sort order",
		kind: "enum",
		options: SORT_MODES,
		format: (v) => (v === undefined ? "spawn (default)" : String(v)),
	},
	{
		key: "palette",
		label: "palette",
		kind: "enum",
		options: PALETTES,
		format: (v) => (v === undefined ? "default (default)" : String(v)),
	},
	{
		key: "color",
		label: "colour",
		kind: "boolean",
		format: (v) => (v === undefined ? "on (default)" : v ? "on" : "off"),
	},
	{
		key: "keepAwake",
		label: "keep-awake",
		kind: "boolean",
		format: (v) => (v === undefined ? "on (default)" : v ? "on" : "off"),
	},
	{
		key: "ttlMs",
		label: "heartbeat ttl",
		kind: "number",
		step: 1000,
		min: 1000,
		nextRun: true,
		format: (v) => (v === undefined ? `${formatDuration(DEFAULT_TTL_MS)} (default)` : formatDuration(Number(v))),
	},
	{
		key: "intervalMs",
		label: "refresh interval",
		kind: "number",
		step: 500,
		min: 100,
		nextRun: true,
		format: (v) => (v === undefined ? `${formatDuration(DEFAULT_INTERVAL_MS)} (default)` : formatDuration(Number(v))),
	},
	{
		key: "chatEnabled",
		label: "chat tabs",
		kind: "boolean",
		format: (v) => (v === undefined ? "on (default)" : v ? "on" : "off"),
	},
	{
		key: "chatHost",
		label: "chat host",
		kind: "enum",
		options: CHAT_HOSTS,
		format: (v) => (v === undefined ? "auto (default)" : String(v)),
	},
];

function defaultFor(field: ConfigField): unknown {
	switch (field.key) {
		case "sort":
			return "spawn";
		case "palette":
			return "default";
		case "color":
			return true;
		case "keepAwake":
			return true;
		case "chatEnabled":
			return true;
		case "chatHost":
			return "auto";
		case "ttlMs":
			return DEFAULT_TTL_MS;
		case "intervalMs":
			return DEFAULT_INTERVAL_MS;
		default:
			return undefined;
	}
}

/**
 * Next value for one field. `delta` is +1/-1 (arrows, Enter, or +/-). Enum
 * fields wrap; numbers clamp at `min` and step by `step`; booleans toggle.
 */
export function cycleField(field: ConfigField, current: unknown, delta: number): unknown {
	const base = current ?? defaultFor(field);
	if (field.kind === "boolean") return !base;
	if (field.kind === "enum") {
		const options = field.options ?? [];
		const index = Math.max(0, options.indexOf(String(base)));
		return options[(index + (delta >= 0 ? 1 : options.length - 1)) % options.length];
	}
	const step = field.step ?? 1000;
	const min = field.min ?? 0;
	const next = Number(base) + (delta >= 0 ? step : -step);
	return Math.max(min, Math.round(next));
}

/** Drop `undefined` keys so "unset" really means "fall back to the default". */
export function compactConfig(values: ConfigValues): ConfigValues {
	const out: ConfigValues = {};
	for (const key of Object.keys(values) as Array<keyof ConfigValues>) {
		const value = values[key];
		if (value !== undefined) (out as any)[key] = value;
	}
	return out;
}
