import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeKeys, isQuit, isTextInput, keyLabel } from "../src/keys.ts";

function names(input: string): string[] {
	return decodeKeys(input).keys.map((k) => k.name);
}

describe("decodeKeys", () => {
	it("decodes arrows in CSI form", () => {
		assert.deepEqual(names("\u001b[A\u001b[B\u001b[C\u001b[D"), ["up", "down", "right", "left"]);
	});

	it("decodes arrows in SS3 form", () => {
		assert.deepEqual(names("\u001bOA\u001bOB"), ["up", "down"]);
	});

	it("decodes arrow modifiers", () => {
		const [key] = decodeKeys("\u001b[1;5A").keys;
		assert.equal(key?.name, "up");
		assert.equal(key?.ctrl, true);
	});

	it("decodes home/end/pgup/pgdn/delete", () => {
		assert.deepEqual(names("\u001b[H\u001b[F\u001b[5~\u001b[6~\u001b[3~"), [
			"home",
			"end",
			"pgup",
			"pgdn",
			"delete",
		]);
	});

	it("decodes shift-tab", () => {
		const [key] = decodeKeys("\u001b[Z").keys;
		assert.equal(key?.name, "tab");
		assert.equal(key?.shift, true);
	});

	it("decodes control keys", () => {
		const [ctrlC] = decodeKeys("\u0003").keys;
		assert.equal(ctrlC?.ctrl, true);
		assert.equal(ctrlC?.ch, "c");
		assert.equal(decodeKeys("\r").keys[0]?.name, "enter");
		assert.equal(decodeKeys("\t").keys[0]?.name, "tab");
		assert.equal(decodeKeys("\u007f").keys[0]?.name, "backspace");
	});

	it("decodes printable characters and unicode", () => {
		assert.equal(decodeKeys("q").keys[0]?.ch, "q");
		assert.equal(decodeKeys("é").keys[0]?.ch, "é");
		assert.equal(decodeKeys(" ").keys[0]?.name, "space");
	});

	it("returns a partial escape sequence as rest", () => {
		const { keys, rest } = decodeKeys("\u001b[1;");
		assert.equal(keys.length, 0);
		assert.equal(rest, "\u001b[1;");
	});

	it("treats a lone ESC as escape", () => {
		assert.deepEqual(names("\u001b"), ["esc"]);
	});

	it("decodes alt+char", () => {
		const [key] = decodeKeys("\u001bx").keys;
		assert.equal(key?.alt, true);
		assert.equal(key?.ch, "x");
	});

	it("decodes alt+enter as its own key", () => {
		const [key] = decodeKeys("\u001b\r").keys;
		assert.equal(key?.name, "enter");
		assert.equal(key?.alt, true);
	});

	it("ignores unknown CSI sequences without hanging", () => {
		assert.deepEqual(names("\u001b[99~"), ["unknown"]);
	});
});

describe("key predicates", () => {
	it("recognises quit keys", () => {
		assert.equal(isQuit({ name: "char", ch: "q" }), true);
		assert.equal(isQuit({ name: "char", ch: "Q" }), true);
		assert.equal(isQuit({ name: "char", ch: "c", ctrl: true }), true);
		assert.equal(isQuit({ name: "char", ch: "x" }), false);
	});

	it("only treats plain characters as text input", () => {
		assert.equal(isTextInput({ name: "char", ch: "a" }), "a");
		assert.equal(isTextInput({ name: "space" }), " ");
		assert.equal(isTextInput({ name: "char", ch: "c", ctrl: true }), null);
		assert.equal(isTextInput({ name: "up" }), null);
	});

	it("labels keys for the help page", () => {
		assert.equal(keyLabel({ name: "char", ch: "c", ctrl: true }), "ctrl+c");
		assert.equal(keyLabel({ name: "up" }), "up");
	});
});
