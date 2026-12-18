import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseArgs } from "../src/cli.ts";
import { tempDir } from "./helpers.ts";

const ENV = { PI_DASHBOARD_DIR: "/state/dash", PI_DASHBOARD_TTL_MS: "9000", HOME: "/home/x" } as NodeJS.ProcessEnv;

describe("parseArgs", () => {
	it("uses the environment for defaults", () => {
		const { options, action, errors } = parseArgs([], ENV);
		assert.equal(action, "run");
		assert.deepEqual(errors, []);
		assert.equal(options.dir, "/state/dash");
		assert.equal(options.ttlMs, 9000);
		assert.equal(options.keepAwake, true);
		assert.equal(options.color, true);
		assert.equal(options.sort, "spawn");
	});

	it("parses space-separated and inline values", () => {
		const a = parseArgs(["--dir", "/tmp/d", "--ttl", "3000"], ENV).options;
		assert.equal(a.dir, "/tmp/d");
		assert.equal(a.ttlMs, 3000);
		const b = parseArgs(["--dir=/tmp/e", "--interval=250", "--sort=busy"], ENV).options;
		assert.equal(b.dir, "/tmp/e");
		assert.equal(b.intervalMs, 250);
		assert.equal(b.sort, "busy");
	});

	it("accepts the short dir flag", () => {
		assert.equal(parseArgs(["-d", "/tmp/short"], ENV).options.dir, "/tmp/short");
	});

	it("handles boolean flags", () => {
		const { options } = parseArgs(["--once", "--plain", "--no-color", "--mono", "--no-keepawake", "--read-only"], ENV);
		assert.equal(options.once, true);
		assert.equal(options.plain, true);
		assert.equal(options.color, false);
		assert.equal(options.palette, "mono");
		assert.equal(options.keepAwake, false);
		assert.equal(options.readOnly, true);
	});

	it("parses --restart-host", () => {
		assert.equal(parseArgs([], ENV).options.restartHost, false);
		assert.equal(parseArgs(["--restart-host"], ENV).options.restartHost, true);
	});

	it("sets the filter directly", () => {
		assert.equal(parseArgs(["--filter", "scraper"], ENV).options.filter, "scraper");
	});

	it("recognises help and version", () => {
		assert.equal(parseArgs(["--help"], ENV).action, "help");
		assert.equal(parseArgs(["-h"], ENV).action, "help");
		assert.equal(parseArgs(["--version"], ENV).action, "version");
		assert.equal(parseArgs(["-v"], ENV).action, "version");
	});

	it("rejects unknown flags and bad values", () => {
		assert.deepEqual(parseArgs(["--nope"], ENV).errors, ["unknown option “--nope”"]);
		assert.equal(parseArgs(["--sort", "nonsense"], ENV).errors.length, 1);
		assert.equal(parseArgs(["--ttl", "0"], ENV).errors.length, 1);
		assert.equal(parseArgs(["--interval", "50"], ENV).errors.length, 1);
		assert.equal(parseArgs(["--dir"], ENV).errors.length, 1);
		assert.equal(parseArgs(["--dir", "--once"], ENV).errors.length, 1);
	});

	it("keeps defaults when an invalid value is rejected", () => {
		const { options } = parseArgs(["--ttl", "abc"], ENV);
		assert.equal(options.ttlMs, 9000);
	});
});

function configFile(values: unknown): string {
	const file = path.join(tempDir(), "config.json");
	fs.writeFileSync(file, JSON.stringify(values));
	return file;
}

describe("parseArgs config layering", () => {
	it("uses the config file when nothing else says otherwise", () => {
		const file = configFile({ sort: "busy", palette: "mono", color: false, keepAwake: false, readOnly: true });
		const { options, config } = parseArgs([], { HOME: "/home/x", PI_DASHBOARD_CONFIG: file });
		assert.equal(config.path, file);
		assert.equal(config.ok, true);
		assert.equal(options.sort, "busy");
		assert.equal(options.palette, "mono");
		assert.equal(options.color, false);
		assert.equal(options.keepAwake, false);
		assert.equal(options.readOnly, true);
	});

	it("lets the environment beat the file", () => {
		const file = configFile({ ttlMs: 4000, intervalMs: 5000, dir: "/from/config" });
		const env = {
			HOME: "/home/x",
			PI_DASHBOARD_CONFIG: file,
			PI_DASHBOARD_DIR: "/from/env",
			PI_DASHBOARD_TTL_MS: "7000",
		} as NodeJS.ProcessEnv;
		const { options } = parseArgs([], env);
		assert.equal(options.dir, "/from/env");
		assert.equal(options.ttlMs, 7000);
		assert.equal(options.intervalMs, 5000, "no env value, so the file wins");
	});

	it("lets flags beat everything", () => {
		const file = configFile({ dir: "/from/config", sort: "busy", ttlMs: 4000 });
		const env = { HOME: "/home/x", PI_DASHBOARD_CONFIG: file, PI_DASHBOARD_DIR: "/from/env" } as NodeJS.ProcessEnv;
		const { options } = parseArgs(["--dir", "/from/flag", "--sort", "name", "--ttl", "9000"], env);
		assert.equal(options.dir, "/from/flag");
		assert.equal(options.sort, "name");
		assert.equal(options.ttlMs, 9000);
	});

	it("ignores the file with --no-config", () => {
		const file = configFile({ sort: "busy", color: false });
		const { options, config } = parseArgs(["--no-config"], { HOME: "/home/x", PI_DASHBOARD_CONFIG: file });
		assert.equal(options.sort, "spawn");
		assert.equal(options.color, true);
		assert.deepEqual(config.values, {});
	});

	it("loads an explicit --config path", () => {
		const file = configFile({ sort: "name" });
		const { options, config } = parseArgs(["--config", file], { HOME: "/home/x" });
		assert.equal(config.path, file);
		assert.equal(options.sort, "name");
	});

	it("surfaces a corrupt file without failing the run", () => {
		const file = path.join(tempDir(), "config.json");
		fs.writeFileSync(file, "nope");
		const { options, errors, config } = parseArgs([], { HOME: "/home/x", PI_DASHBOARD_CONFIG: file });
		assert.deepEqual(errors, []);
		assert.equal(config.ok, false);
		assert.match(config.warnings[0]!, /not valid JSON/);
		assert.equal(options.sort, "spawn", "bad file → defaults");
	});

	it("parses --palette and rejects unknown palettes", () => {
		assert.equal(parseArgs(["--palette", "mono"], ENV).options.palette, "mono");
		assert.equal(parseArgs(["--palette", "neon"], ENV).errors.length, 1);
	});

	it("recognises --doctor", () => {
		assert.equal(parseArgs(["--doctor"], ENV).action, "doctor");
	});

	it("parses --page and rejects unknown pages", () => {
		assert.equal(parseArgs(["--page", "swarms"], ENV).options.page, "swarms");
		assert.equal(parseArgs(["--page=settings"], ENV).options.page, "settings");
		const bad = parseArgs(["--page", "metrics"], ENV);
		assert.equal(bad.options.page, undefined);
		assert.match(bad.errors[0]!, /unknown page/);
		assert.match(bad.errors[0]!, /agents/);
	});
});
