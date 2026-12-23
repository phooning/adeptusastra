import assert from "node:assert/strict";
import { test } from "node:test";
import { finalMessage } from "../src/discord/messages.ts";
import { type FailureKind, InferenceError } from "../src/inference/client.ts";
import { Transmission } from "../src/inference/transmission.ts";
import { attachmentText } from "./support/fake-interaction.ts";

function message(answer: string, ending: "stop" | "length" | FailureKind) {
	const transmission = new Transmission();
	transmission.accept({ choices: [{ delta: { content: answer } }] });
	if (ending === "stop" || ending === "length") {
		transmission.accept({ choices: [{ finish_reason: ending }] });
		return finalMessage(transmission.finish(), 8192);
	}
	return finalMessage(
		transmission.finish(new InferenceError(ending, "x")),
		8192,
	);
}

test("shows answers up to 2000 characters directly, unmodified", () => {
	const answer = `  # Hi @everyone\n${"x".repeat(1983)}`;
	assert.equal(answer.length, 2000);
	assert.deepEqual(message(answer, "stop"), {
		content: answer,
		allowedMentions: { parse: [] },
	});
});

test("attaches longer answers in full and clears the status text", () => {
	const answer = `${"⟐ 帝皇\n".repeat(400)}\n`;
	const result = message(answer, "stop");
	assert.equal(result.content, null);
	assert.deepEqual(result.allowedMentions, { parse: [] });
	assert.equal(result.files?.[0]?.name, "transmission.md");
	assert.equal(attachmentText(result), answer);
});

test("offline is exactly the established wording", () => {
	assert.equal(
		message("", "offline").content,
		"ASTROPATH COMMUNICATIONS RELAY OFFLINE",
	);
});

test("labels a partial answer, inline or attached", () => {
	const short = message("Part", "length");
	assert.match(short.content ?? "", /^⚠ ASTROPATH TRANSMISSION INCOMPLETE/);
	assert.match(short.content ?? "", /\n\nPart$/);

	// Fits alone, but not together with the warning.
	const long = message("x".repeat(1990), "disconnected");
	assert.match(long.content ?? "", /CORRUPTED[\s\S]*attached\.$/);
	assert.equal(attachmentText(long).length, 1990);
});

test("explains each failure without an answer", () => {
	for (const [ending, pattern] of [
		["length", /INCOMPLETE\n.*before an answer was produced/],
		["timeout", /^ASTROPATHIC CONTACT LOST/],
		["cancelled", /CANCELLED/],
		["auth", /CORRUPTED\n.*credentials/],
		["rejected", /CORRUPTED\n.*rejected the request/],
		["protocol", /CORRUPTED\n.*malformed/],
		["unsupported", /CORRUPTED\n.*tool call/],
	] as const) {
		assert.match(message("", ending).content ?? "", pattern);
	}
});
