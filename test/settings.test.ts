import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { App } from "../src/app.ts";
import { EDITABLE_FIELDS, loadConfig, saveConfig } from "../src/config.ts";
import type { Key } from "../src/keys.ts";
import { DashboardStore } from "../src/store.ts";
import { createTheme } from "../src/theme.ts";
import { stripAnsi } from "../src/text.ts";
import { tempDir, writeState } from "./helpers.ts";

const theme = createTheme({ color: false });

function makeApp(values = {}, opts: { path?: string; color?: boolean } = {}) {
	const dir = tempDir();
	writeState(dir);
	const file = opts.path ?? path.join(tempDir(), "config.json");
	if (values && Object.keys(values).length > 0) saveConfig(values, file);
	const config = loadConfig(file);
	const app = new App({
		dir,
		store: new DashboardStore({ dir, reap: false }),
		theme,
		color: opts.color ?? false,
		config,
		ttlMs: 12_000,
		intervalMs: 1_000,
	});
	app.setPage("settings");
	return { app, file };
}

function press(app: App, key: Key | string): void {
	app.handleKey(typeof key === "string" ? { name: "char", ch: key } : key);
}

function body(app: App): string {
	return app
		.renderFrame(110, 60)
		.lines.map((l) => stripAnsi(l))
		.join("\n");
}

describe("Settings page: layout", () => {
	it("lists every editable field and the config path", () => {
		const { app, file } = makeApp({ sort: "busy" });
		const text = body(app);
		assert.match(text, /Configuration file|file\s/);
		assert.ok(text.includes(file), "shows the path");
		for (const label of ["sort order", "palette", "colour", "keep-awake", "heartbeat ttl", "refresh interval"]) {
			assert.ok(text.includes(label), `shows ${label}`);
		}
		assert.match(text, /unsaved changes|saved/);
		assert.doesNotMatch(text, /TODO\(settings\)/);
	});

	it("marks the restart-shaped fields as next run", () => {
		const { app } = makeApp();
		assert.match(body(app), /next run/);
	});

	it("mentions the file-only keys and how to leave", () => {
		const { app } = makeApp();
		assert.match(body(app), /dir and readOnly are file-only/);
		assert.match(body(app), /w save/);
	});

	it("keeps the diagnosis half", () => {
		const { app } = makeApp();
		const text = body(app);
		assert.match(text, /Source/);
		assert.match(text, /state directory/);
		assert.match(text, /Keep awake/);
		assert.match(text, /Environment/);
	});

	it("shows configuration warnings from the loader", () => {
		const file = path.join(tempDir(), "config.json");
		fs.writeFileSync(file, "{ broken");
		const { app } = makeApp({}, { path: file });
		assert.match(body(app), /Config problems/);
		assert.match(body(app), /not valid JSON/);
	});
});

describe("Settings page: editing", () => {
	it("moves the cursor with wrap-around on up/down", () => {
		const { app } = makeApp();
		assert.equal(app.configCursor, 0);
		press(app, { name: "down" });
		assert.equal(app.configCursor, 1);
		press(app, { name: "up" });
		press(app, { name: "up" });
		assert.equal(app.configCursor, EDITABLE_FIELDS.length - 1, "wraps to the last field");
		press(app, { name: "down" });
		assert.equal(app.configCursor, 0, "wraps back to the first");
	});

	it("changes an enum in place and applies it immediately", () => {
		const { app } = makeApp();
		press(app, { name: "right" });
		assert.equal(app.sort, "busy");
		assert.equal(app.configDraft.sort, "busy");
		press(app, { name: "right" });
		assert.equal(app.sort, "name");
		press(app, { name: "left" });
		assert.equal(app.sort, "busy");
		assert.equal(app.configDirty, true);
	});

	it("toggles a boolean with enter", () => {
		const { app } = makeApp({}, { color: true });
		press(app, { name: "down" });
		press(app, { name: "down" });
		assert.equal(app.configField().key, "color");
		press(app, { name: "enter" });
		assert.equal(app.configDraft.color, false);
		assert.equal(app.theme.color, false, "rebuilt without colour");
	});

	it("switches the palette and keeps the colour decision separate", () => {
		const { app } = makeApp({}, { color: true });
		press(app, { name: "down" });
		press(app, { name: "right" });
		assert.equal(app.configField().key, "palette");
		assert.equal(app.configDraft.palette, "mono");
		assert.equal(app.theme.name, "mono");
		assert.equal(app.theme.color, true);
	});

	it("steps a number and clamps at its floor", () => {
		const { app } = makeApp({ ttlMs: 1000 });
		for (let i = 0; i < 4; i++) press(app, { name: "down" });
		assert.equal(app.configField().key, "ttlMs");
		press(app, { name: "left" });
		assert.equal(app.configDraft.ttlMs, 1000);
		press(app, "+");
		assert.equal(app.configDraft.ttlMs, 2000);
	});

	it("unsets a key so the default wins again", () => {
		const { app } = makeApp({ sort: "name" });
		press(app, { name: "backspace" });
		assert.equal(app.configDraft.sort, undefined);
		assert.equal(app.sort, "spawn");
	});

	it("does not leak global sort/pause keys into the editor", () => {
		const { app } = makeApp();
		press(app, "s");
		assert.equal(app.sort, "spawn", "s is not the global sort key on this page");
		press(app, "p");
		assert.equal(app.paused, false, "p is not pause here");
		// …but tab still leaves the page.
		press(app, { name: "tab" });
		assert.equal(body(app).includes("Configuration"), false);
	});

	it("uses up/down for the cursor, leaving pgup/pgdn for scrolling", () => {
		const { app } = makeApp();
		press(app, { name: "down" });
		assert.equal(app.configCursor, 1);
		press(app, { name: "pgdn" });
		assert.equal(app.configCursor, 1, "pgdn scrolls the frame, not the cursor");
	});
});

describe("Settings page: persistence", () => {
	it("writes the draft to disk and clears dirty", () => {
		const { app, file } = makeApp({ sort: "busy" });
		press(app, { name: "right" });
		assert.equal(app.configDirty, true);
		press(app, "w");
		assert.equal(app.configDirty, false);
		const written = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(written.sort, "name");
		assert.equal(written.version, 1);
		assert.equal(app.configWarnings.length, 0);
	});

	it("saves the unset state as an absent key", () => {
		const { app, file } = makeApp({ sort: "name" });
		press(app, { name: "backspace" });
		press(app, "w");
		const written = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal("sort" in written, false);
		assert.equal(app.configDirty, false);
	});

	it("reverts unsaved edits to the file contents", () => {
		const { app } = makeApp({ sort: "name", palette: "mono" });
		press(app, { name: "right" });
		assert.equal(app.configDirty, true);
		press(app, "x");
		assert.equal(app.configDirty, false);
		assert.equal(app.configDraft.sort, "name");
		assert.equal(app.sort, "name");
		assert.equal(app.theme.name, "mono");
	});

	it("re-reads the file, picking up outside edits", () => {
		const { app, file } = makeApp({ sort: "busy" });
		saveConfig({ sort: "name", palette: "mono" }, file);
		press(app, "R");
		assert.equal(app.configDraft.sort, "name");
		assert.equal(app.sort, "name");
		assert.equal(app.theme.name, "mono");
		assert.equal(app.configDirty, false);
	});

	it("refuses to save without a config path", () => {
		const dir = tempDir();
		writeState(dir);
		const app = new App({ dir, store: new DashboardStore({ dir, reap: false }), theme, ttlMs: 1000, intervalMs: 1000 });
		app.setPage("settings");
		press(app, "w");
		assert.match(body(app), /no config path/);
	});
});
