import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
	CONFIG_VERSION,
	EDITABLE_FIELDS,
	compactConfig,
	configPath,
	cycleField,
	loadConfig,
	sameConfig,
	saveConfig,
	serializeConfig,
	validateConfig,
} from "../src/config.ts";
import { tempDir } from "./helpers.ts";

const ENV = { HOME: "/home/x" } as NodeJS.ProcessEnv;

describe("configPath", () => {
	it("prefers PI_DASHBOARD_CONFIG", () => {
		assert.equal(configPath({ ...ENV, PI_DASHBOARD_CONFIG: "/tmp/c.json" }), "/tmp/c.json");
	});

	it("honours XDG_CONFIG_HOME", () => {
		assert.equal(configPath({ ...ENV, XDG_CONFIG_HOME: "/xdg" }), "/xdg/pi-dashboard/config.json");
	});

	it("falls back to ~/.config", () => {
		assert.equal(configPath(ENV), "/home/x/.config/pi-dashboard/config.json");
	});
});

describe("validateConfig", () => {
	it("keeps every known key of the right type", () => {
		const { values, warnings } = validateConfig({
			version: CONFIG_VERSION,
			dir: "/state",
			ttlMs: 9000,
			intervalMs: 750,
			sort: "busy",
			palette: "mono",
			color: false,
			keepAwake: false,
			readOnly: true,
		});
		assert.deepEqual(warnings, []);
		assert.deepEqual(values, {
			dir: "/state",
			ttlMs: 9000,
			intervalMs: 750,
			sort: "busy",
			palette: "mono",
			color: false,
			keepAwake: false,
			readOnly: true,
		});
	});

	it("drops bad values but keeps the good ones", () => {
		const { values, warnings } = validateConfig({ sort: "nonsense", palette: "mono", color: "yes" });
		assert.deepEqual(values, { palette: "mono" });
		assert.equal(warnings.length, 2);
		assert.match(warnings[0]!, /sort must be one of/);
		assert.match(warnings[1]!, /color must be true or false/);
	});

	it("warns on unknown keys and a future version", () => {
		const { values, warnings } = validateConfig({ version: 99, mood: "happy" });
		assert.deepEqual(values, {});
		assert.equal(warnings.length, 2);
	});

	it("rejects non-objects without throwing", () => {
		for (const bad of [null, [], "x", 7]) {
			const { values, warnings } = validateConfig(bad);
			assert.deepEqual(values, {});
			assert.equal(warnings.length, 1);
		}
	});

	it("enforces floors for durations", () => {
		assert.equal(validateConfig({ ttlMs: 500 }).warnings.length, 1);
		assert.equal(validateConfig({ intervalMs: 50 }).warnings.length, 1);
		assert.equal(validateConfig({ ttlMs: 1000 }).values.ttlMs, 1000);
	});
});

describe("loadConfig / saveConfig", () => {
	it("treats a missing file as an empty, silent config", () => {
		const loaded = loadConfig(path.join(tempDir(), "nope", "config.json"));
		assert.equal(loaded.exists, false);
		assert.deepEqual(loaded.warnings, []);
		assert.deepEqual(loaded.values, {});
	});

	it("round-trips through disk", () => {
		const file = path.join(tempDir(), "cfg", "config.json");
		saveConfig({ sort: "name", palette: "mono", ttlMs: 5000 }, file);
		const loaded = loadConfig(file);
		assert.equal(loaded.exists, true);
		assert.equal(loaded.ok, true);
		assert.deepEqual(loaded.values, { sort: "name", palette: "mono", ttlMs: 5000 });
		assert.equal(fs.existsSync(file), true);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ["config.json"], "no temp file left behind");
	});

	it("reports a corrupt file instead of throwing", () => {
		const file = path.join(tempDir(), "config.json");
		fs.writeFileSync(file, "{ not json");
		const loaded = loadConfig(file);
		assert.equal(loaded.ok, false);
		assert.equal(loaded.exists, true);
		assert.match(loaded.warnings[0]!, /not valid JSON/);
	});

	it("re-adds the version on save and omits unset keys", () => {
		const text = serializeConfig({ sort: "busy" });
		assert.match(text, new RegExp(`"version": ${CONFIG_VERSION}`));
		assert.doesNotMatch(text, /ttlMs|palette/);
		assert.equal(JSON.parse(text).sort, "busy");
	});
});

describe("editable fields", () => {
	it("covers the display settings but not dir/readOnly", () => {
		const keys = EDITABLE_FIELDS.map((f) => f.key);
		assert.deepEqual(keys, ["sort", "palette", "color", "keepAwake", "ttlMs", "intervalMs", "chatEnabled", "chatHost"]);
		for (const fileOnly of ["dir", "readOnly", "chatCwd", "chatModel", "chatRole"]) {
			assert.ok(!keys.includes(fileOnly as never), `${fileOnly} stays in the file`);
		}
	});

	it("marks only the restart-shaped fields as next-run", () => {
		assert.deepEqual(
			EDITABLE_FIELDS.filter((f) => f.nextRun).map((f) => f.key),
			["ttlMs", "intervalMs"],
		);
	});

	it("cycles enums with wrap-around", () => {
		const sort = EDITABLE_FIELDS.find((f) => f.key === "sort")!;
		assert.equal(cycleField(sort, "spawn", 1), "busy");
		assert.equal(cycleField(sort, "name", 1), "spawn");
		assert.equal(cycleField(sort, "spawn", -1), "name");
		assert.equal(cycleField(sort, undefined, 1), "busy", "unset starts from the default");
	});

	it("toggles booleans in both directions", () => {
		const color = EDITABLE_FIELDS.find((f) => f.key === "color")!;
		assert.equal(cycleField(color, true, 1), false);
		assert.equal(cycleField(color, false, -1), true);
		assert.equal(cycleField(color, undefined, 1), false);
	});

	it("steps numbers and clamps at the minimum", () => {
		const ttl = EDITABLE_FIELDS.find((f) => f.key === "ttlMs")!;
		assert.equal(cycleField(ttl, 12_000, 1), 13_000);
		assert.equal(cycleField(ttl, 12_000, -1), 11_000);
		assert.equal(cycleField(ttl, 1000, -1), 1000);
		assert.equal(cycleField(ttl, undefined, -1), 11_000);
	});

	it("formats unset values as the default", () => {
		for (const field of EDITABLE_FIELDS) assert.match(field.format(undefined), /\(default\)/);
	});
});

describe("compactConfig / sameConfig", () => {
	it("drops undefined keys", () => {
		assert.deepEqual(compactConfig({ sort: "busy", color: undefined }), { sort: "busy" });
	});

	it("compares by value, ignoring key order and undefined", () => {
		assert.equal(sameConfig({ sort: "busy" }, { sort: "busy" }), true);
		assert.equal(sameConfig({ sort: "busy", color: undefined }, { sort: "busy" }), true);
		assert.equal(sameConfig({ sort: "busy" }, { sort: "name" }), false);
		assert.equal(sameConfig({}, {}), true);
	});
});
