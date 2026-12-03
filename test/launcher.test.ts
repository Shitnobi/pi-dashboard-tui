/**
 * The ./pi-dashboard shell wrapper: it has to find a node that the caller's
 * PATH may not know about (pi's own runtime is only on pi's PATH), prefer that
 * newer node over an old one on PATH, keep working when it is reached through a
 * symlink, and explain a too-old node instead of failing on a .ts import.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { tempDir } from "./helpers.ts";
import { VERSION } from "../src/version.ts";

const launcher = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pi-dashboard");
const NO_NODE_PATH = "/usr/games:/snap/bin:/bin";

const run = (file: string, env: NodeJS.ProcessEnv): string =>
	execFileSync("bash", [file, "--version"], { encoding: "utf8", env, stdio: "pipe" }).trim();

/** A node that reports an old version and refuses to run anything else. */
function fakeOldNode(version = "18.19.1"): string {
	const dir = tempDir("pi-dash-old-node-");
	const file = path.join(dir, "node");
	fs.writeFileSync(
		file,
		`#!/usr/bin/env bash\nif [ "$1" = "-v" ]; then echo v${version}; exit 0; fi\necho "fake old node ran" >&2\nexit 2\n`,
	);
	fs.chmodSync(file, 0o755);
	return file;
}

describe("./pi-dashboard launcher", () => {
	it("starts the dashboard when node is not on PATH", () => {
		const out = run(launcher, { ...process.env, PATH: NO_NODE_PATH, PI_DASHBOARD_NODE: process.execPath });
		assert.equal(out, `pi-dashboard-tui ${VERSION}`);
	});

	it("still works when it is reached through a symlink on PATH", () => {
		const dir = tempDir("pi-dash-link-");
		const link = path.join(dir, "pi-dashboard");
		fs.symlinkSync(launcher, link);
		try {
			const out = run(link, { ...process.env, PATH: NO_NODE_PATH, PI_DASHBOARD_NODE: process.execPath });
			assert.equal(out, `pi-dashboard-tui ${VERSION}`);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prefers pi's runtime over an old node on PATH", () => {
		const home = tempDir("pi-dash-home-");
		const old = fakeOldNode();
		const piBin = path.join(home, ".local", "lib", "pi-node", "bin");
		fs.mkdirSync(piBin, { recursive: true });
		fs.symlinkSync(process.execPath, path.join(piBin, "node"));

		const out = run(launcher, {
			...process.env,
			HOME: home,
			PATH: `${path.dirname(old)}:/usr/bin:/bin`,
			PI_DASHBOARD_NODE: "",
		});
		assert.equal(out, `pi-dashboard-tui ${VERSION}`);
	});

	it("explains an explicitly chosen old node instead of failing on .ts", () => {
		const old = fakeOldNode();
		assert.throws(
			() =>
				run(launcher, {
					PATH: NO_NODE_PATH,
					HOME: path.join(tempDir("pi-dash-nohome-"), "home"),
					PI_DASHBOARD_NODE: old,
				}),
			(err: NodeJS.ErrnoException & { status?: number; stderr?: Buffer | string }) => {
				assert.equal(err.status, 127);
				const stderr = String(err.stderr);
				assert.match(stderr, /cannot find node/);
				assert.match(stderr, /v18\.19\.1/);
				assert.match(stderr, /22\.18/);
				assert.match(stderr, /PI_DASHBOARD_NODE/);
				return true;
			},
		);
	});
});
