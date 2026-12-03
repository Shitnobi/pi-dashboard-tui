/**
 * Settings / diagnostics page.
 *
 * Two halves. The top half is an *editor*: the six settings that are safe to
 * change from a running dashboard, persisted to ~/.config/pi-dashboard/config.json
 * (or $PI_DASHBOARD_CONFIG / --config). The bottom half is the diagnosis it
 * always had: exactly what this run resolved, which is usually the fastest way
 * to answer "why is my dashboard empty?".
 *
 * Only display-shaped settings are editable here. `dir` and `readOnly` live in
 * the file but are restart-shaped decisions, so the page documents them without
 * offering a key that would silently re-point the reader mid-scroll.
 */
import { EDITABLE_FIELDS } from "../config.ts";
import type { Key } from "../keys.ts";
import { formatAge } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";
function row(theme: Dashboard["theme"], label: string, value: string, width: number): string {
	const pad = label.padEnd(21);
	const avail = Math.max(0, width - 24);
	return `  ${theme.style("label", pad)}${value.length > avail ? `${value.slice(0, Math.max(0, avail - 1))}…` : value}`;
}

/** Keys shown in the frame footer while this page is open. */
export const SETTINGS_FOOTER: Array<[string, string]> = [
	["↑↓", "row"],
	["←→", "change"],
	["↵", "cycle"],
	["⌫", "unset"],
	["w", "save"],
	["x", "revert"],
	["R", "reread"],
	["1-5", "pages"],
	["q", "quit"],
];

const EDIT_KEYS = SETTINGS_FOOTER.slice(0, 7)
	.map(([k, v]) => `${k} ${v}`)
	.join(" · ");

export const settingsPage: Page = {
	id: "settings",
	title: "Settings",
	tab: true,
	shortcut: "4",
	hint: "config",
	footer: SETTINGS_FOOTER,
	help: [
		{ keys: "↑ ↓", description: "move between editable settings" },
		{ keys: "← →", description: "change the value (enums cycle, numbers step, toggles flip)" },
		{ keys: "↵ / space", description: "cycle the value forward" },
		{ keys: "⌫", description: "unset the setting so the default (or the environment) wins" },
		{ keys: "w", description: "write the settings file" },
		{ keys: "x", description: "revert unsaved edits" },
		{ keys: "R", description: "re-read the settings file from disk" },
	],
	handleKey(key: Key, app: Dashboard): boolean {
		const index = app.configCursor;
		const last = EDITABLE_FIELDS.length - 1;
		if (key.name === "up") {
			app.selectConfigRow(index === 0 ? last : index - 1);
			return true;
		}
		if (key.name === "down") {
			app.selectConfigRow(index === last ? 0 : index + 1);
			return true;
		}
		if (key.name === "left") {
			app.changeConfig(-1);
			return true;
		}
		if (key.name === "right") {
			app.changeConfig(1);
			return true;
		}
		if (key.name === "enter" || key.name === "space") {
			app.changeConfig(1);
			return true;
		}
		if (key.name === "backspace") {
			app.clearConfigField();
			return true;
		}
		if (key.name === "char" && !key.ctrl && !key.alt) {
			switch (key.ch) {
				case "w":
					app.saveConfigDraft();
					return true;
				case "x":
					app.revertConfigDraft();
					return true;
				case "R":
					app.reloadConfigDraft();
					return true;
				case "+":
				case "=":
					app.changeConfig(1);
					return true;
				case "-":
				case "_":
					app.changeConfig(-1);
					return true;
				case "s":
				case "p":
					// Global "sort" and "pause" would change state behind the editor's
					// back, leaving the rows and the run disagreeing. Swallow them;
					// every other global key still works.
					return true;
				default:
					break;
			}
		}
		return false;
	},
	render(app: Dashboard): PageRender {
		const t = app.theme;
		const f = app.fleet;
		const oldest = f.agents.reduce((acc, a) => Math.max(acc, a.heartbeatAgeMs), 0);
		const width = app.width;

		const state = app.configDirty ? t.style("warn", "unsaved changes") : t.style("dim", "saved");
		const savedCount = Object.keys(app.configSaved).length;

		const lines: string[] = [
			"",
			t.style("header", "  Configuration"),
			row(t, "file", app.configPath || t.style("dim", "(none)"), width),
			row(t, "status", `${savedCount === 0 ? t.style("dim", "no file yet · all defaults") : t.style("ok", `${savedCount} setting(s)`) } · ${state}`, width),
			row(t, "keys", t.style("dim", EDIT_KEYS), width),
			"",
		];

		for (const [i, field] of EDITABLE_FIELDS.entries()) {
			const selected = i === app.configCursor;
			const marker = selected ? t.style("accent", "▸") : t.style("dim", " ");
			const label = selected ? t.style("value", field.label.padEnd(20)) : t.style("label", field.label.padEnd(20));
			const value = field.format(app.configDraft[field.key]);
			const painted = selected ? t.style("accent", value) : t.style("muted", value);
			const tag = field.nextRun ? t.style("dim", "  next run") : "";
			lines.push(`  ${marker} ${label}${painted}${tag}`);
		}
		lines.push(`    ${t.style("dim", "dir and readOnly are file-only (restart-shaped); see --help for the keys.")}`);

		const warnings = app.configWarnings;
		if (warnings.length > 0) {
			lines.push("");
			lines.push(t.style("header", "  Config problems"));
			for (const warning of warnings) lines.push(`  ${t.style("warn", warning)}`);
		}

		const env = (name: string): string => process.env[name] ?? t.style("dim", "(not set)");

		lines.push(
			"",
			t.style("header", "  Source"),
			row(t, "state directory", t.style("accent", app.dir), width),
			row(t, "managers / sessions", `${f.groups.length} / ${f.liveCount}`, width),
			row(t, "busy / idle", `${f.busyCount} / ${f.idleCount}`, width),
			row(t, "no-signal", f.staleCount ? t.style("warn", String(f.staleCount)) : "0", width),
			row(t, "oldest heartbeat", f.agents.length ? `${formatAge(oldest)} ago` : "—", width),
			row(t, "last reload", f.loadedAt ? `${formatAge(Date.now() - f.loadedAt)} ago` : "—", width),
			"",
			t.style("header", "  This run"),
			row(t, "theme", `${t.name}${t.color ? "" : " (no colour)"}`, width),
			row(t, "width available", `${width} columns`, width),
			row(t, "sort order", app.sort, width),
			row(t, "filter", app.filter || t.style("dim", "none"), width),
			row(t, "paused", app.paused ? t.style("warn", "yes") : "no", width),
			row(t, "heartbeat ttl", `${Math.round(app.ttlMs / 1000)}s`, width),
			row(t, "publisher interval", `${app.intervalMs}ms`, width),
			row(t, "read-only", app.readOnly ? t.style("warn", "yes (never deletes snapshots)") : "no", width),
			"",
			t.style("header", "  Keep awake"),
			row(t, "status", app.keepAwake.active ? t.style("ok", "active") : t.style("dim", "inactive"), width),
			row(t, "method", app.keepAwake.method, width),
			row(t, "detail", t.style("dim", app.keepAwake.detail), width),
			"",
			t.style("header", "  Environment"),
			row(t, "PI_DASHBOARD_DIR", env("PI_DASHBOARD_DIR"), width),
			row(t, "PI_DASHBOARD_CONFIG", env("PI_DASHBOARD_CONFIG"), width),
			row(t, "PI_DASHBOARD_TTL_MS", env("PI_DASHBOARD_TTL_MS"), width),
			row(t, "NO_COLOR", env("NO_COLOR"), width),
		);

		return { lines, focus: 6 + app.configCursor };
	},
};
