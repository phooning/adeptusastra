import assert from "node:assert/strict";
import { test } from "node:test";
import { InferenceError } from "../src/inference/client.ts";
import { Transmission } from "../src/inference/transmission.ts";

const reasoning = (text: string) => ({
	choices: [{ delta: { reasoning_content: text }, finish_reason: null }],
});
const content = (text: string) => ({
	choices: [{ delta: { content: text }, finish_reason: null }],
});
const finish = (reason: string) => ({
	choices: [{ delta: {}, finish_reason: reason }],
});

function setup(maxAnswerChars?: number) {
	const clock = { ms: 1000 };
	const transmission = new Transmission(() => clock.ms, maxAnswerChars);
	return { clock, transmission };
}

test("follows reasoning into an answer, keeping only the answer", () => {
	const { clock, transmission } = setup();
	const phase = () => transmission.snapshot().phase;

	assert.equal(phase(), "CONNECTING");
	transmission.relayReady();
	assert.equal(phase(), "AWAITING_INFERENCE");
	transmission.accept({
		choices: [{ delta: { content: null }, finish_reason: null }],
	});
	assert.equal(phase(), "AWAITING_INFERENCE");

	clock.ms += 100;
	transmission.accept(reasoning("SECRET"));
	assert.equal(phase(), "REASONING");
	clock.ms += 400;
	transmission.accept(content("  Hello\n"));
	assert.equal(phase(), "DECODING");
	clock.ms += 250;
	transmission.accept(content("🌍 "));
	transmission.accept(finish("stop"));

	const result = transmission.finish();
	assert.equal(result.outcome, "COMPLETED");
	assert.equal(result.answer, "  Hello\n🌍 ");
	assert.equal(result.firstDeltaMs, 100);
	assert.equal(result.firstAnswerMs, 500);
	assert.equal(result.reasoningMs, 400);
	assert.equal(result.answerMs, 250);
	assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test("decodes directly when the model does not reason", () => {
	const { transmission } = setup();
	transmission.relayReady();
	transmission.accept(content("Hi"));
	assert.equal(transmission.snapshot().phase, "DECODING");
	transmission.accept(finish("stop"));
	const result = transmission.finish();
	assert.equal(result.outcome, "COMPLETED");
	assert.equal(result.reasoningMs, undefined);
});

test("reports truncation with and without a partial answer", () => {
	const during = setup().transmission;
	during.accept(reasoning("hmm"));
	during.accept(finish("length"));
	assert.equal(during.finish().outcome, "TRUNCATED");
	assert.equal(during.finish().answer, "");

	const after = setup().transmission;
	after.accept(content("Part"));
	after.accept(finish("length"));
	assert.equal(after.finish().outcome, "TRUNCATED");
	assert.equal(after.finish().answer, "Part");
});

test("does not accept an empty completion or substitute reasoning", () => {
	const { transmission } = setup();
	transmission.accept(reasoning("the answer is 4"));
	transmission.accept(content("\n"));
	transmission.accept(finish("stop"));
	const result = transmission.finish();
	assert.equal(result.outcome, "FAILED");
	assert.equal(result.failure?.kind, "empty");
});

test("replaces cumulative token counts instead of summing them", () => {
	const { transmission } = setup();
	assert.equal(transmission.snapshot().tokens, undefined);

	transmission.accept({ timings: { predicted_n: 1, predicted_per_second: 0 } });
	assert.equal(transmission.snapshot().tokens, 1);
	assert.equal(transmission.snapshot().tokensPerSecond, undefined);

	transmission.accept({
		timings: { predicted_n: 5, predicted_per_second: 41.5 },
	});
	transmission.accept(content("no timings here"));
	assert.equal(transmission.snapshot().tokens, 5);
	assert.equal(transmission.snapshot().tokensPerSecond, 41.5);

	transmission.accept({
		choices: [],
		usage: { completion_tokens: 7, prompt_tokens: 35 },
		timings: { predicted_n: 6 },
	});
	assert.equal(transmission.finish().tokens, 7);
	assert.equal(transmission.finish().promptTokens, 35);
});

test("leaves token metrics undefined when missing or malformed", () => {
	const { transmission } = setup();
	transmission.accept({
		...content("Hi"),
		timings: { predicted_n: "9", predicted_per_second: null },
		usage: null,
	});
	transmission.accept(finish("stop"));
	const result = transmission.finish();
	assert.equal(result.outcome, "COMPLETED");
	assert.equal(result.tokens, undefined);
	assert.equal(result.tokensPerSecond, undefined);
});

test("rejects tool calls, by delta and by finish reason", () => {
	const { transmission } = setup();
	assert.throws(
		() => transmission.accept({ choices: [{ delta: { tool_calls: [{}] } }] }),
		{ kind: "unsupported" },
	);
	transmission.accept(finish("tool_calls"));
	assert.equal(transmission.finish().failure?.kind, "unsupported");
});

test("fails when the stream ends without a known finish reason", () => {
	const none = setup().transmission;
	none.accept(content("Hi"));
	assert.equal(none.finish().outcome, "FAILED");
	none.accept(finish("mystery"));
	assert.equal(none.finish().failure?.kind, "protocol");
});

test("maps errors to outcomes and preserves the partial answer", () => {
	for (const [kind, outcome] of [
		["offline", "OFFLINE"],
		["timeout", "TIMED_OUT"],
		["cancelled", "CANCELLED"],
		["disconnected", "FAILED"],
		["protocol", "FAILED"],
	] as const) {
		const { transmission } = setup();
		transmission.accept(content("Part"));
		const result = transmission.finish(new InferenceError(kind, "x"));
		assert.equal(result.outcome, outcome);
		assert.equal(result.answer, "Part");
	}
});

test("bounds the accumulated answer", () => {
	const { transmission } = setup(10);
	transmission.accept(content("12345678"));
	assert.throws(() => transmission.accept(content("9012")), {
		kind: "overflow",
	});
	assert.equal(transmission.finish().answer, "12345678");
});
