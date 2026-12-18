/**
 * Entry point: wire the CLI, the store, the theme, the screen and the app
 * together, then get out of the way.
 *
 * `--once` deliberately builds the same frame the interactive loop would, so a
 * screenshot in a bug report always matches what the user saw.
 */
import { App } from "./app.ts";
import { parseArgs, USAGE } from "./cli.ts";
import { runDoctor } from "./doctor.ts";
import { KeepAwake } from "./keepawake.ts";
import { Screen, frameToPlain } from "./screen.ts";
import { DashboardStore } from "./store.ts";
import { colorEnabled, createTheme } from "./theme.ts";
import { stripAnsi } from "./text.ts";
import { VERSION } from "./version.ts";
import { DEFAULT_ENDED_GRACE_MS } from "./protocol.ts";
import { pathToFileURL } from "node:url";

export interface RunResult {
	exitCode: number;
	keepAwake?: string;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<RunResult> {
	const parsed = parseArgs(argv);
	if (parsed.action === "help") {
		process.stdout.write(USAGE);
		return { exitCode: 0 };
	}
	if (parsed.action === "version") {
		process.stdout.write(`pi-dashboard-tui ${VERSION}\n`);
		return { exitCode: 0 };
	}
	if (parsed.errors.length > 0) {
		for (const err of parsed.errors) process.stderr.write(`pi-dashboard-tui: ${err}\n`);
		process.stderr.write(`\n${USAGE}`);
		return { exitCode: 2 };
	}

	const opts = parsed.options;
	const color = opts.color && colorEnabled({ isTTY: Boolean(process.stdout.isTTY) }) && !opts.plain;

	if (parsed.action === "doctor") {
		const report = runDoctor({
			dir: opts.dir,
			ttlMs: opts.ttlMs,
			config: parsed.config,
			color,
			keepAwake: { enabled: opts.keepAwake, method: "not started (doctor)" },
		});
		process.stdout.write(`${report.lines.join("\n")}\n`);
		return { exitCode: report.ok ? 0 : 1 };
	}

	const theme = createTheme({ color, palette: opts.palette });

	const chat = {
		enabled: opts.chat,
		host: opts.chatHost,
		restartHost: opts.restartHost,
		cwd: opts.chatCwd,
		model: opts.chatModel,
		role: opts.chatRole,
	};

	const store = new DashboardStore({
		dir: opts.dir,
		ttlMs: opts.ttlMs,
		endedGraceMs: DEFAULT_ENDED_GRACE_MS,
		reap: !opts.readOnly,
	});

	if (opts.once) {
		const app = new App({
			dir: opts.dir,
			store,
			theme,
			color,
			config: parsed.config,
			ttlMs: opts.ttlMs,
			intervalMs: opts.intervalMs,
			sort: opts.sort,
			filter: opts.filter,
			readOnly: opts.readOnly,
			chat,
		});
		if (opts.page) app.setPage(opts.page);
		const width = Number(process.stdout.columns) || Number(process.env.COLUMNS) || 110;
		const height = Number(process.stdout.rows) || Number(process.env.LINES) || 40;
		const frame = app.renderFrame(width, height);
		const text = color
			? frame.lines.join("\n")
			: frameToPlain(
					frame.lines.map((l) => stripAnsi(l)),
					width,
				);
		process.stdout.write(`${text}\n`);
		return { exitCode: 0 };
	}

	if (!process.stdout.isTTY || !process.stdin.isTTY) {
		process.stderr.write(
			"pi-dashboard-tui: not a terminal.\nRun it from an interactive shell, or use --once for a single frame.\n",
		);
		return { exitCode: 1 };
	}

	const screen = new Screen({ altScreen: true, hideCursor: true });
	const keepAwake = new KeepAwake({ enabled: opts.keepAwake });
	const status = await keepAwake.start();

	const app = new App({
		dir: opts.dir,
		store,
		theme,
		color,
		config: parsed.config,
		screen,
		keepAwake,
		ttlMs: opts.ttlMs,
		intervalMs: opts.intervalMs,
		sort: opts.sort,
		filter: opts.filter,
		readOnly: opts.readOnly,
		chat,
	});

	if (opts.page) app.setPage(opts.page);

	await app.run();
	if (status.active) {
		process.stderr.write(`pi-dashboard-tui: released keep-awake (${status.method})\n`);
	}
	return { exitCode: 0, keepAwake: status.method };
}

export { App } from "./app.ts";
export { parseArgs, USAGE } from "./cli.ts";
export { runDoctor } from "./doctor.ts";
export {
	EDITABLE_FIELDS,
	configPath,
	cycleField,
	loadConfig,
	saveConfig,
	validateConfig,
	type ConfigField,
	type ConfigValues,
	type LoadedConfig,
} from "./config.ts";
export { DashboardStore, buildFleet } from "./store.ts";
export { Screen } from "./screen.ts";
export { KeepAwake } from "./keepawake.ts";
export { createTheme, plainTheme } from "./theme.ts";
export { computeLayout, renderAgentCard } from "./layout.ts";
export * from "./protocol.ts";
export type { Page, Dashboard } from "./pages/types.ts";

// When executed directly (`node src/index.ts`) rather than imported by the bin
// launcher or the tests, run the CLI.
const invokedPath = process.argv[1];
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
	const result = await main();
	process.exitCode = result.exitCode;
}
