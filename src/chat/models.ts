/**
 * Which models a new chat can start on.
 *
 * pi already knows the answer: extensions register providers, `models.json`
 * adds custom ones, and the built-ins ship with the CLI. Rather than
 * re-implementing that registry, ask the CLI once with `--list-models` and
 * cache the result for the life of this dashboard. The agent directory is read
 * directly only for the *default* provider/model, which is a one-line lookup.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { locatePi } from "./locate.ts";

/** One row in the model picker. No provider/model means "whatever pi defaults to". */
export interface ModelChoice {
	provider?: string;
	model?: string;
	/** What the picker shows: "idunno/glm-5.3". */
	label: string;
	/** Right-hand detail: "default", "configured", "thinking", … */
	hint?: string;
}

export interface ModelCatalog {
	choices: ModelChoice[];
	/** Problems worth showing under the list, e.g. "pi --list-models failed". */
	error?: string;
	/** How the list was obtained, for diagnostics. */
	source: "pi" | "fallback";
}

/** The pi agent directory (where settings.json, sessions/ and models.json live). */
export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_CODING_AGENT_DIR?.trim();
	if (explicit) {
		if (explicit === "~") return os.homedir();
		if (explicit.startsWith("~/")) return path.join(os.homedir(), explicit.slice(2));
		return path.resolve(explicit);
	}
	return path.join(env.HOME || os.homedir(), ".pi", "agent");
}

export interface PiDefaults {
	provider?: string;
	model?: string;
}

/** pi's own default provider/model, from settings.json. Never throws. */
export function readPiDefaults(env: NodeJS.ProcessEnv = process.env): PiDefaults {
	try {
		const text = fs.readFileSync(path.join(piAgentDir(env), "settings.json"), "utf8");
		const parsed = JSON.parse(text) as { defaultProvider?: unknown; defaultModel?: unknown };
		const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider.trim() : "";
		const model = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
		return { provider: provider || undefined, model: model || undefined };
	} catch {
		return {};
	}
}

function defaultsHint(env: NodeJS.ProcessEnv): string {
	const { provider, model } = readPiDefaults(env);
	if (provider && model) return `${provider}/${model}`;
	if (model) return model;
	return "pi's configured model";
}

function split(spec: string | undefined): [string | undefined, string | undefined] {
	if (!spec) return [undefined, undefined];
	const trimmed = spec.trim();
	if (!trimmed) return [undefined, undefined];
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return [undefined, trimmed];
	return [trimmed.slice(0, slash), trimmed.slice(slash + 1)];
}

/**
 * The choices that are always available, even before `--list-models` answers:
 * pi's default and, when set, the dashboard's `chatModel` setting.
 */
export function fallbackChoices(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): ModelChoice[] {
	const out: ModelChoice[] = [
		{ label: "pi default", hint: defaultsHint(env) },
	];
	const [provider, model] = split(configured);
	if (model) {
		out.push({
			provider,
			model,
			label: provider ? `${provider}/${model}` : model,
			hint: "configured",
		});
	}
	return out;
}

/** Parse the table printed by `pi --list-models`. */
export function parseModelTable(text: string): ModelChoice[] {
	const out: ModelChoice[] = [];
	const seen = new Set<string>();
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (!line.trim()) continue;
		const parts = line.trim().split(/\s+/);
		if (parts.length < 2) continue;
		if (parts[0] === "provider" && parts[1] === "model") continue;
		const provider = parts[0]!;
		const model = parts[1]!;
		const key = `${provider}/${model}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const thinking = parts[4] === "yes" || parts[3] === "yes";
		out.push({
			provider,
			model,
			label: key,
			hint: thinking ? "thinking" : undefined,
		});
	}
	return out;
}

export interface ListModelsOptions {
	env?: NodeJS.ProcessEnv;
	configured?: string;
	/** Injected for tests; defaults to `locatePi`. */
	command?: string;
	timeoutMs?: number;
	spawnImpl?: typeof spawn;
}

/**
 * Ask pi for its catalogue. Resolves with at least the fallback choices; an
 * unavailable CLI is an `error` on that list, not a rejected promise, because a
 * dashboard that cannot list models can still start a chat on the default.
 */
export function listModels(opts: ListModelsOptions = {}): Promise<ModelCatalog> {
	const env = opts.env ?? process.env;
	const configured = opts.configured;
	const fallback = fallbackChoices(configured, env);
	const command = opts.command ?? locatePi(env).command;
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const run = opts.spawnImpl ?? spawn;

	return new Promise<ModelCatalog>((resolve) => {
		let settled = false;
		let stdout = "";
		let stderr = "";
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (catalog: ModelCatalog): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(catalog);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = run(command, ["--list-models"], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"] });
			// Do not keep the dashboard alive just because the catalogue is slow:
			// quitting while it loads is a perfectly normal thing to do.
			(child as { unref?: () => void }).unref?.();
			(child.stdout as { unref?: () => void } | null)?.unref?.();
			(child.stderr as { unref?: () => void } | null)?.unref?.();
		} catch (err: any) {
			finish({ choices: fallback, source: "fallback", error: `models: ${err?.message ?? "cannot run pi"}` });
			return;
		}

		const timerHandle = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				/* already gone */
			}
			finish({ choices: fallback, source: "fallback", error: `models: pi --list-models timed out after ${Math.round(timeoutMs / 1000)}s` });
		}, timeoutMs);
		timer = timerHandle;
		timerHandle.unref?.();

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.once("error", (err: Error) => {
			finish({ choices: fallback, source: "fallback", error: `models: ${err.message}` });
		});
		child.once("close", (code: number | null) => {
			// pi prints `--list-models` as a table on *stderr* (it is a human-facing
			// dump, not machine output). Accept either stream so a future change
			// to stdout does not silently empty the chooser.
			const outChoices = parseModelTable(stdout);
			const discovered = outChoices.length > 0 ? outChoices : parseModelTable(stderr);
			if (discovered.length === 0) {
				const detail = (stdout.trim() || stderr.trim() || `exit ${code ?? "?"}`).split(/\r?\n/)[0] ?? "no models";
				finish({ choices: fallback, source: "fallback", error: `models: pi --list-models gave no models (${detail})` });
				return;
			}

			// Keep "pi default" first; fold the configured model in as an explicit
			// row only when the catalogue does not already contain it.
			const choices = [...fallback.slice(0, 1), ...discovered];
			const [provider, model] = split(configured);
			if (model) {
				const exists = discovered.some((c) => c.model === model && (!provider || c.provider === provider));
				if (!exists) {
					choices.push({
						provider,
						model,
						label: provider ? `${provider}/${model}` : model,
						hint: "configured",
					});
				} else {
					const match = choices.find((c) => c.model === model && (!provider || c.provider === provider));
					if (match) match.hint = "configured";
				}
			}
			finish({ choices, source: "pi" });
		});
	});
}
