import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Version of this package, read from package.json so the TUI and npm metadata
 * can never disagree. Falls back to a constant when the file is not shipped
 * (e.g. a single-file bundle).
 */
function readVersion(): string {
	try {
		const url = new URL("../package.json", import.meta.url);
		const pkg = JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as { version?: string };
		return pkg.version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

export const VERSION = readVersion();
