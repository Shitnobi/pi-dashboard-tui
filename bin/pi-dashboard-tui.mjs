#!/usr/bin/env node
/**
 * Thin launcher: Node runs the TypeScript sources directly (type stripping is on
 * by default from 22.18), so there is no build step between `git clone` and a
 * working dashboard.
 */

// The shell wrapper checks this too, but a direct `node bin/pi-dashboard-tui.mjs`
// with an old node should get an explanation instead of ERR_UNKNOWN_FILE_EXTENSION.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
const supported = major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
if (!supported) {
	console.error(
		`pi-dashboard-tui: node ${process.versions.node} is too old; it runs TypeScript directly and needs >= 22.18.`,
	);
	console.error("Use ./pi-dashboard (it finds pi's runtime), or set PI_DASHBOARD_NODE to a newer node.");
	process.exit(127);
}

const { main } = await import("../src/index.ts");

const result = await main(process.argv.slice(2)).catch((err) => {
	console.error("pi-dashboard-tui:", err instanceof Error ? err.stack ?? err.message : err);
	return { exitCode: 1 };
});

process.exitCode = result.exitCode;
