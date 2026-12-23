import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	renderTelemetry,
	TelemetryPublisher,
} from "../src/discord/telemetry.ts";
import type { Snapshot } from "../src/inference/transmission.ts";

const labels = {
	relayName: "MAJESTIC",
	model: "qwen4-uncensored",
	maxTokens: 8192,
};
const snapshot: Snapshot = {
	phase: "DECODING",
	elapsedMs: 29_400,
	firstDeltaMs: 480,
	firstAnswerMs: 12_100,
	tokens: 1284,
	tokensPerSecond: 43.67,
};

test("renders authoritative telemetry", () => {
	assert.equal(
		renderTelemetry(snapshot, labels),
		`**⟐ ASTROPATHIC TRANSMISSION IN PROGRESS**
\`\`\`
RELAY      MAJESTIC
MODEL      qwen4-uncensored
PHASE      DECODING
TOKENS     1284 / 8192
RATE       43.7 tok/s
ELAPSED    29.4s
SIGNAL     0.5s
ANSWER     12.1s

███░░░░░░░░░░░░░░░░░ 15.7% OF BUDGET
\`\`\``,
	);
});

test("marks token metrics unavailable rather than inventing them", () => {
	const text = renderTelemetry(
		{
			phase: "AWAITING_INFERENCE",
			elapsedMs: 3000,
			firstDeltaMs: undefined,
			firstAnswerMs: undefined,
			tokens: undefined,
			tokensPerSecond: undefined,
		},
		labels,
	);
	assert.match(text, /AWAITING PSYCHIC TRANSMISSION/);
	assert.match(text, /TOKENS {5}unavailable \/ 8192/);
	assert.match(text, /RATE {7}unavailable/);
	assert.doesNotMatch(text, /[█░%]|SIGNAL|ANSWER/);
});

test("clamps the bar if the server overshoots the budget", () => {
	const text = renderTelemetry({ ...snapshot, tokens: 9000 }, labels);
	assert.match(text, /█{20} 100\.0%/);
});

function publisher(
	t: TestContext,
	edit: (content: string) => Promise<unknown>,
) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const state = { value: 0, errors: 0 };
	const instance = new TelemetryPublisher({
		intervalMs: 3000,
		render: () => `state ${state.value}`,
		edit,
		onError: () => state.errors++,
	});
	instance.start();
	const tick = async (ms: number) => {
		t.mock.timers.tick(ms);
		await new Promise(setImmediate);
	};
	return { instance, state, tick };
}

test("coalesces changes to one edit per interval and skips duplicates", async (t) => {
	const sent: string[] = [];
	const { instance, state, tick } = publisher(t, async (text) =>
		sent.push(text),
	);
	for (state.value = 1; state.value < 100; state.value++);
	await tick(2999);
	assert.deepEqual(sent, []);
	await tick(1);
	assert.deepEqual(sent, ["state 100"]);
	await tick(3000); // unchanged
	assert.equal(sent.length, 1);
	state.value++;
	await tick(3000);
	assert.deepEqual(sent, ["state 100", "state 101"]);
	assert.equal(instance.edits, 2);
	await instance.stop();
});

test("keeps one edit in flight, builds no backlog, and stop() waits for it", async (t) => {
	const sent: string[] = [];
	const gate = Promise.withResolvers<void>();
	const { instance, state, tick } = publisher(t, (text) => {
		sent.push(text);
		return gate.promise;
	});
	for (let i = 0; i < 5; i++) {
		state.value++;
		await tick(3000);
	}
	assert.deepEqual(sent, ["state 1"]);

	let stopped = false;
	const stopping = instance.stop().then(() => {
		stopped = true;
	});
	await tick(9000);
	assert.equal(stopped, false);
	gate.resolve();
	await stopping;

	state.value++;
	await tick(9000);
	assert.equal(sent.length, 1);
});

test("survives edit failures and gives up after three in a row", async (t) => {
	let calls = 0;
	const { instance, state, tick } = publisher(t, async () => {
		if (++calls !== 2) throw new Error("Discord unavailable");
	});
	for (let i = 0; i < 10; i++) {
		state.value++;
		await tick(3000);
	}
	assert.equal(calls, 5); // fail, ok, fail, fail, fail
	assert.equal(state.errors, 4);
	await instance.stop();
});
