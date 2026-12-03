/**
 * The model catalogue: the table pi prints, the always-available fallbacks,
 * and a failed CLI that must not stop a chat from starting.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fallbackChoices, listModels, parseModelTable } from "../src/chat/models.ts";

describe("model catalogue", () => {
	it("parses pi's table, including the thinking hint", () => {
		const choices = parseModelTable(
			[
				"provider  model                 context  max-out  thinking  images",
				"idunno    glm-5.3               128K     16.4K    yes       no    ",
				"idunno    kimi-k3               128K     16.4K    no        no    ",
				"ollama    qwen3-coder:30b       262.1K   32.8K    no        yes   ",
			].join("\n"),
		);
		assert.deepEqual(choices.map((c) => c.label), ["idunno/glm-5.3", "idunno/kimi-k3", "ollama/qwen3-coder:30b"]);
		assert.equal(choices[0]!.hint, "thinking");
		assert.equal(choices[1]!.hint, undefined);
	});

	it("always offers pi default and the configured model", () => {
		const choices = fallbackChoices("idunno/glm-5.3", { HOME: "/nonexistent" });
		assert.deepEqual(choices.map((c) => c.label), ["pi default", "idunno/glm-5.3"]);
		assert.equal(choices[1]!.hint, "configured");
	});

	it("resolves with fallbacks and an error when the CLI cannot run", async () => {
		const catalog = await listModels({ command: "/definitely/not/pi", timeoutMs: 2000, configured: "p/m" });
		assert.equal(catalog.source, "fallback");
		assert.deepEqual(catalog.choices.map((c) => c.label), ["pi default", "p/m"]);
		assert.match(catalog.error ?? "", /models:/);
	});
});
