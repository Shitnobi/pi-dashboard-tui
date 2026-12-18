/**
 * Slash-command routing for dashboard chats.
 *
 * A chat is a `pi --mode rpc` child, and RPC `prompt` already dispatches
 * *extension* commands and expands prompt templates and `/skill:` commands. But
 * pi's built-in slash commands (`/reload`, `/compact`, …) live in the
 * interactive TUI: they are not extension commands, so a prompt containing one
 * is ordinary model input. That is how a `/reload` typed in a chat tab ended up
 * as a user message instead of reloading anything.
 *
 * This module names those built-ins and maps each to the RPC operation that
 * does the same thing, to the bundled harness command extension
 * (`harness-commands.ts`), or to a one-line note when the command only makes
 * sense in a terminal. Anything it does not recognise is left alone, so prompt
 * templates, `/skill:` commands and a user's own extension commands keep
 * working exactly as they do in pi.
 */
import { fileURLToPath } from "node:url";
import { isQwen4ThinkingSetting, QWEN4_THINK_COMMAND } from "./thinking.ts";

/** The extension pi loads in every chat child to expose TUI-only commands. */
export const HARNESS_COMMANDS_URL = new URL("./harness-commands.ts", import.meta.url);

export function harnessCommandsPath(): string {
	return fileURLToPath(HARNESS_COMMANDS_URL);
}

export interface SlashCommand {
	/** Lowercased command name, without the leading slash. */
	name: string;
	/** Everything after the first space, trimmed. */
	args: string;
	/** The text as typed, trailing whitespace removed. */
	raw: string;
}

export type SlashRoute =
	/** Send the raw text as a prompt; the bundled extension command runs in pi. */
	| { kind: "harness"; name: string; raw: string; note: string }
	/** Send an RPC command that performs the command's real action. */
	| { kind: "rpc"; command: Record<string, unknown>; note?: string }
	/** Explain why nothing was sent (TUI-only command, usage error). */
	| { kind: "note"; level: "info" | "warn"; text: string }
	/** `/quit`: close the tab and stop the child. */
	| { kind: "close"; note: string };

export function parseSlashCommand(text: string): SlashCommand | undefined {
	const raw = text.replace(/\s+$/, "");
	if (!raw.startsWith("/")) return undefined;
	const space = raw.indexOf(" ");
	const name = (space === -1 ? raw.slice(1) : raw.slice(1, space)).toLowerCase();
	if (!name) return undefined;
	return { name, args: space === -1 ? "" : raw.slice(space + 1).trim(), raw };
}

/** Commands that are a panel or selector in pi's terminal UI. */
const TERMINAL_ONLY: Record<string, string> = {
	settings: "the settings panel",
	"scoped-models": "the model-scoping panel",
	hotkeys: "the keyboard-shortcut list",
	changelog: "the changelog",
	login: "provider login",
	logout: "provider logout",
	fork: "the fork selector",
	tree: "the session-tree browser",
	resume: "the session picker (press R here)",
	import: "the import picker",
	share: "gist sharing",
	copy: "the clipboard",
	debug: "debug output",
};

/**
 * Decide how one submitted line should be handled. `undefined` means "not a
 * command we know": pi gets it as a prompt, which is also how the TUI treats an
 * unknown `/…` line.
 */
export function routeSlashCommand(text: string): SlashRoute | undefined {
	const parsed = parseSlashCommand(text);
	if (!parsed) return undefined;
	const { name, args } = parsed;

	const usage = (example: string, level: "info" | "warn" = "warn"): SlashRoute => ({
		kind: "note",
		level,
		text: `usage: ${example}`,
	});

	switch (name) {
		case "reload":
			if (args) return usage("/reload");
			// `harness-commands.ts` registers this as an extension command, and RPC
			// `prompt` executes extension commands before any model call. Send the
			// canonical spelling: extension command lookup is case-sensitive.
			return { kind: "harness", name, raw: "/reload", note: "reloading extensions, skills, prompts and themes…" };

		case "compact":
			return {
				kind: "rpc",
				command: args ? { type: "compact", customInstructions: args } : { type: "compact" },
				note: args ? "compacting with custom instructions…" : "compacting…",
			};

		case "new":
			if (args) return usage("/new");
			return { kind: "rpc", command: { type: "new_session" }, note: "starting a new pi session…" };

		case "session":
			if (args) return usage("/session");
			return { kind: "rpc", command: { type: "get_session_stats" } };

		case "name": {
			const value = args.replace(/\s+/g, " ").trim();
			if (!value) return usage("/name <session name>");
			const name = value.slice(0, 120);
			return { kind: "rpc", command: { type: "set_session_name", name }, note: `renaming the session to “${name}”…` };
		}

		case "export":
			return {
				kind: "rpc",
				command: args ? { type: "export_html", outputPath: args } : { type: "export_html" },
				note: "exporting the session…",
			};

		case "clone":
			if (args) return usage("/clone");
			return { kind: "rpc", command: { type: "clone" }, note: "cloning the session…" };

		case "quit":
			if (args) return usage("/quit");
			return { kind: "close", note: "closing this chat (/quit)" };

		case QWEN4_THINK_COMMAND: {
			const action = args.toLowerCase();
			if (!action || action === "status") {
				return { kind: "harness", name, raw: "/qwen4-think status", note: "qwen4 thinking status…" };
			}
			if (["list", "enable", "disable", "help"].includes(action)) {
				return { kind: "harness", name, raw: `/qwen4-think ${action}`, note: `qwen4 thinking ${action}…` };
			}
			if (isQwen4ThinkingSetting(action)) {
				return {
					kind: "harness",
					name,
					raw: `/qwen4-think ${action}`,
					note: `setting qwen4 thinking to ${action}…`,
				};
			}
			return usage("/qwen4-think default|off|low|high|xhigh|status");
		}

		case "model": {
			if (!args) {
				return { kind: "note", level: "info", text: "to switch this chat's model press m, or type /model provider/model" };
			}
			const slash = args.indexOf("/");
			if (slash <= 0 || slash === args.length - 1) return usage("/model provider/model");
			return {
				kind: "rpc",
				command: { type: "set_model", provider: args.slice(0, slash), modelId: args.slice(slash + 1) },
			};
		}

		default:
			break;
	}

	const panel = TERMINAL_ONLY[name];
	if (panel) {
		return {
			kind: "note",
			level: "warn",
			text: `/${name} needs pi's terminal UI (${panel}); it is not available in a dashboard chat`,
		};
	}
	return undefined;
}

/** One readable line for the `/session` response. */
export function formatSessionStats(raw: unknown): string {
	const data = (raw ?? {}) as Record<string, any>;
	const count = (value: unknown, one: string, many: string): string | undefined => {
		const n = typeof value === "number" && Number.isFinite(value) ? value : undefined;
		if (n === undefined) return undefined;
		return `${n} ${n === 1 ? one : many}`;
	};
	const tokens = (data.tokens ?? {}) as Record<string, unknown>;
	const parts: string[] = [];
	for (const part of [
		count(data.userMessages, "prompt", "prompts"),
		count(data.assistantMessages, "reply", "replies"),
		count(data.toolCalls, "tool call", "tool calls"),
		count(tokens.total, "token", "tokens"),
		typeof data.cost === "number" && data.cost > 0 ? `$${data.cost.toFixed(4)}` : undefined,
		typeof data.sessionId === "string" && data.sessionId ? `session ${data.sessionId.slice(0, 8)}` : undefined,
	]) {
		if (part) parts.push(part);
	}
	return parts.length > 0 ? parts.join(" · ") : "no session stats";
}
