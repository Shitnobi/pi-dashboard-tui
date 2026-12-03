/**
 * Slash commands the dashboard chat needs from pi's terminal UI.
 *
 * pi's built-in slash commands (`/reload`, `/quit`, …) are implemented by the
 * interactive TUI and never reach `AgentSession.prompt()`. RPC mode has no such
 * front end, so this tiny extension is loaded into every chat child with
 * `--extension`. It registers the same names as *extension* commands, which RPC
 * `prompt` executes before the model is involved.
 *
 * The host intercepts `/quit` itself (closing the tab is the dashboard meaning),
 * so only `/reload` needs the round trip. A reload re-imports this file, and the
 * `session_start` handler tells the transcript that it finished.
 *
 * The extension API is typed structurally so this file has no dependency on pi's
 * package being installed beside the dashboard; pi provides the real object.
 */

interface HarnessCommandContext {
	reload(): Promise<void>;
	isIdle(): boolean;
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
}

interface HarnessApi {
	registerCommand(
		name: string,
		definition: {
			description?: string;
			handler: (args: string, ctx: HarnessCommandContext) => Promise<void> | void;
		},
	): void;
	on(
		event: "session_start",
		handler: (event: { reason?: string }, ctx: HarnessCommandContext) => Promise<void> | void,
	): void;
}

export default function harnessCommands(pi: HarnessApi): void {
	pi.registerCommand("reload", {
		description: "Reload extensions, skills, prompts and themes (dashboard chat)",
		handler: async (_args, ctx) => {
			// Match pi's TUI: reloading resources while a turn is streaming is not
			// safe, so say so instead of interrupting the run.
			if (!ctx.isIdle()) {
				ctx.ui.notify("wait for the current response to finish before reloading", "warning");
				return;
			}
			await ctx.reload();
		},
	});

	// `session_start` is emitted to the *new* extension instance after a reload,
	// so this is the honest completion signal. The host turns `notify` into a
	// transcript note.
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "reload") return;
		ctx.ui.notify("reloaded extensions, skills, prompts and themes", "info");
	});
}
