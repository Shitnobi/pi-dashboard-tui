import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { runDoctor } from "../src/doctor.ts";
import { loadConfig } from "../src/config.ts";
import { snapshot, swarm, tempDir, writeJson, writeState } from "./helpers.ts";

const HOST = "test-host";

function config(values = {}) {
	const file = path.join(tempDir(), "config.json");
	fs.writeFileSync(file, JSON.stringify({ version: 1, ...values }));
	return loadConfig(file);
}

function missingConfig() {
	return loadConfig(path.join(tempDir(), "absent", "config.json"));
}

/** A state dir whose events log exists, as the reporter would leave it. */
function healthyDir() {
	const dir = tempDir();
	writeState(dir, [snapshot({ host: HOST, name: "orchestrator" })], [swarm({})], [
		{ v: 1, ts: new Date().toISOString(), sessionKey: "aaaa000001", name: "a", kind: "tool", text: "bash(npm test)" },
	]);
	return dir;
}

function report(input: Parameters<typeof runDoctor>[0]) {
	const out = runDoctor(input);
	const byName = new Map(out.checks.map((c) => [c.name, c]));
	return { ...out, byName, text: out.lines.join("\n") };
}

describe("runDoctor", () => {
	it("fails when the state directory is missing", () => {
		const dir = path.join(tempDir(), "nope");
		const out = report({ dir, ttlMs: 12_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: "/nonexistent" }, host: HOST });
		assert.equal(out.ok, false);
		assert.equal(out.byName.get("state dir")!.verdict, "error");
		assert.match(out.text, /does not exist/);
		assert.match(out.text, /verdict: the dashboard cannot work/);
	});

	it("passes a healthy state directory", () => {
		const env = { HOME: tempDir() };
		// Pretend the reporter is installed so the only remaining signal is ok.
		const settingsDir = path.join(env.HOME, ".pi", "agent");
		fs.mkdirSync(settingsDir, { recursive: true });
		writeJson(env.HOME, ".pi/agent", "settings.json", { packages: [{ source: "/opt/pi-dashboard" }] });

		const out = report({ dir: healthyDir(), ttlMs: 60_000, config: config({ sort: "busy" }), color: false, keepAwake: { enabled: true, method: "systemd-inhibit" }, env, host: HOST });
		assert.equal(out.ok, true);
		assert.equal(out.byName.get("state dir")!.verdict, "ok");
		assert.equal(out.byName.get("snapshots")!.verdict, "ok");
		assert.equal(out.byName.get("protocol")!.verdict, "ok");
		assert.equal(out.byName.get("events")!.verdict, "ok");
		assert.equal(out.byName.get("reporter")!.verdict, "ok");
		assert.match(out.text, /verdict: healthy/);
	});

	it("warns when no session is publishing", () => {
		const out = report({ dir: tempDir(), ttlMs: 12_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.ok, true);
		assert.equal(out.byName.get("snapshots")!.verdict, "warn");
		assert.equal(out.byName.get("reporter")!.verdict, "warn");
		assert.match(out.text, /usable, with warnings/);
	});

	it("warns when the newest heartbeat is older than the ttl", () => {
		const dir = tempDir();
		const old = new Date(Date.now() - 60_000).toISOString();
		writeState(dir, [snapshot({ host: HOST, updatedAt: old })]);
		const out = report({ dir, ttlMs: 12_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("snapshots")!.verdict, "warn");
		assert.match(out.byName.get("snapshots")!.detail, /NO SIGNAL/);
	});

	it("fails on a protocol mismatch", () => {
		const dir = tempDir();
		writeJson(dir, "agents", "future.json", { ...snapshot({ host: HOST }), v: 99 });
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.ok, false);
		assert.equal(out.byName.get("protocol")!.verdict, "error");
		assert.match(out.byName.get("protocol")!.detail, /1×v99/);
		assert.match(out.text, /upgrade the extension or the TUI/);
	});

	it("treats an unparseable snapshot as a warning, not a failure", () => {
		const dir = tempDir();
		writeJson(dir, "agents", "broken.json", { ...snapshot({ host: HOST }) });
		fs.writeFileSync(path.join(dir, "agents", "broken.json"), "{ half-written");
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("json")!.verdict, "warn");
		assert.equal(out.ok, true);
	});

	it("reports snapshots from another host as heartbeat-only", () => {
		const dir = tempDir();
		writeState(dir, [snapshot({ host: "elsewhere" })]);
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("host")!.verdict, "warn");
		assert.match(out.byName.get("host")!.detail, /another host/);
	});

	it("warns about a config file it cannot parse", () => {
		const file = path.join(tempDir(), "config.json");
		fs.writeFileSync(file, "{{{");
		const out = report({ dir: tempDir(), ttlMs: 12_000, config: loadConfig(file), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("config")!.verdict, "warn");
		assert.match(out.byName.get("config")!.detail, /not valid JSON/);
	});

	it("flags an uninstalled reporter with the install command", () => {
		const env = { HOME: tempDir() };
		fs.mkdirSync(path.join(env.HOME, ".pi", "agent"), { recursive: true });
		writeJson(env.HOME, ".pi/agent", "settings.json", { packages: [] });
		const out = report({ dir: tempDir(), ttlMs: 12_000, config: missingConfig(), color: false, keepAwake: undefined, env, host: HOST });
		assert.equal(out.byName.get("reporter")!.verdict, "warn");
		assert.match(out.byName.get("reporter")!.detail, /pi install/);
	});

	it("names the reporter version it found", () => {
		const env = { HOME: tempDir() };
		const source = path.join(tempDir(), "pi-dashboard");
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "pi-dashboard", version: "1.4.2" }));
		fs.mkdirSync(path.join(env.HOME, ".pi", "agent"), { recursive: true });
		writeJson(env.HOME, ".pi/agent", "settings.json", { packages: [{ source }] });
		const out = report({ dir: healthyDir(), ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env, host: HOST });
		assert.equal(out.byName.get("reporter")!.verdict, "ok");
		assert.match(out.byName.get("reporter")!.detail, /v1\.4\.2/);
	});

	it("warns when a host's clock puts snapshots in the future", () => {
		const dir = tempDir();
		const future = new Date(Date.now() + 90_000).toISOString();
		writeState(dir, [snapshot({ host: HOST, updatedAt: future })]);
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("clock")!.verdict, "warn");
		assert.match(out.byName.get("clock")!.detail, /in the future/);
		assert.match(out.byName.get("clock")!.detail, /never look stale/);
	});

	it("confirms the clock when timestamps agree", () => {
		const out = report({ dir: healthyDir(), ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("clock")!.verdict, "ok");
	});

	it("warns when the state dir lives on a network filesystem", () => {
		const dir = healthyDir();
		const mounts = ["/dev/sda1 / ext4 rw 0 0", "nas:/export /home nfs4 rw 0 0", `nas:/dash ${dir} cifs rw 0 0`].join("\n");
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST, mounts });
		assert.equal(out.byName.get("filesystem")!.verdict, "warn");
		assert.match(out.byName.get("filesystem")!.detail, /cifs/);
	});

	it("picks the longest mount that contains the state dir", () => {
		const dir = healthyDir();
		const mounts = ["/dev/sda1 / ext4 rw 0 0", `nas:/export ${dir} nfs4 rw 0 0`].join("\n");
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST, mounts });
		assert.equal(out.byName.get("filesystem")!.verdict, "warn");
		assert.ok(out.byName.get("filesystem")!.detail.includes(dir));
	});

	it("reports a single reporter version as healthy", () => {
		const dir = tempDir();
		writeState(dir, [snapshot({ host: HOST, reporterVersion: "0.2.0" }), snapshot({ sessionKey: "second0001", host: HOST, reporterVersion: "0.2.0" })]);
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("versions")!.verdict, "ok");
		assert.match(out.byName.get("versions")!.detail, /2 snapshot\(s\).*v0\.2\.0/);
	});

	it("warns when two reporter versions publish into one fleet", () => {
		const dir = tempDir();
		writeState(dir, [
			snapshot({ host: HOST, reporterVersion: "0.2.0" }),
			snapshot({ sessionKey: "older00001", host: HOST, reporterVersion: "0.1.0" }),
			snapshot({ sessionKey: "older00002", host: HOST, reporterVersion: "0.1.0" }),
		]);
		const out = report({ dir, ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("versions")!.verdict, "warn");
		assert.match(out.byName.get("versions")!.detail, /v0\.2\.0 \(1\).*v0\.1\.0 \(2\)/);
		assert.match(out.byName.get("versions")!.detail, /missing fields/);
	});

	it("stays quiet when no snapshot declares a reporter version", () => {
		const out = report({ dir: healthyDir(), ttlMs: 60_000, config: missingConfig(), color: false, keepAwake: undefined, env: { HOME: tempDir() }, host: HOST });
		assert.equal(out.byName.get("versions"), undefined);
	});
});
