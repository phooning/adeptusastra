import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AstropathConfig } from "../src/config.ts";
import { Astropath } from "../src/discord/astropath.ts";
import { formatLog } from "../src/log.ts";
import { attachmentText, FakeInteraction } from "./support/fake-interaction.ts";
import {
	completion,
	DONE,
	delta,
	event,
	finish,
	openStream,
	type Script,
	startRelay,
} from "./support/mock-relay.ts";

const KEY = "test-key-do-not-leak";

function build(baseUrl: string, overrides: Partial<AstropathConfig> = {}) {
	const logs: string[] = [];
	const config: AstropathConfig = {
		inference: {
			baseUrl,
			model: "test-model",
			apiKey: KEY,
			maxTokens: 100,
			temperature: 0.7,
		},
		timeoutMs: 5000,
		relayName: "MOCK",
		updateIntervalMs: 20,
		...overrides,
	};
	const astropath = new Astropath(config, (name, fields) =>
		logs.push(formatLog(name, fields)),
	);
	return { astropath, logs };
}

/** Run one command against a scripted relay and check the shared invariants. */
async function run(
	script: Script,
	overrides: Partial<AstropathConfig> = {},
	health = 200,
) {
	await using relay = await startRelay(script, health);
	const { astropath, logs } = build(relay.url, overrides);
	const interaction = new FakeInteraction();
	await astropath.handle(interaction);

	const editCount = interaction.edits.length;
	await sleep(50);
	assert.equal(interaction.edits.length, editCount, "edited after delivery");
	assert.equal(astropath.busy, false, "permit not released");
	assert.ok(interaction.maxEditsInFlight <= 1, "overlapping edits");
	assert.equal(interaction.replies.length, 1);
	assert.doesNotMatch(logs.join("\n"), new RegExp(`${KEY}|seL4|PONDERING`));
	return { interaction, logs, relay, final: interaction.final };
}

test("streams reasoning and answer, then replaces telemetry with the answer", async () => {
	const { interaction, logs, relay, final } = await run(
		completion({
			reasoning: Array(20).fill("PONDERING "),
			answer: ["Hello, ", "**world** 🌍", ...Array(20).fill(".")],
			cadenceMs: 5,
			firstDelayMs: 50,
		}),
	);

	assert.equal(
		interaction.replies[0]?.content,
		"⟐ ESTABLISHING ASTROPATHIC COMMUNION...",
	);
	const [request] = relay.requests;
	assert.equal(request?.authorization, `Bearer ${KEY}`);
	assert.deepEqual(request?.body, {
		model: "test-model",
		messages: [{ role: "user", content: "Explain seL4." }],
		temperature: 0.7,
		max_tokens: 100,
		stream: true,
		stream_options: { include_usage: true },
		timings_per_token: true,
	});

	const telemetry = interaction.telemetry.join("\n");
	assert.match(telemetry, /AWAITING PSYCHIC TRANSMISSION/);
	assert.match(telemetry, /DECIPHERING PSYCHIC SIGNAL/);
	assert.match(telemetry, /ASTROPATHIC TRANSMISSION IN PROGRESS/);
	assert.doesNotMatch(JSON.stringify(interaction.edits), /PONDERING/);

	assert.equal(final.content, `Hello, **world** 🌍${".".repeat(20)}`);
	assert.deepEqual(final.allowedMentions, { parse: [] });
	assert.match(
		logs.join("\n"),
		/request_completed request_id=1234 outcome=COMPLETED .*finish_reason=stop prompt_tokens=35 tokens=43 rate=43.67/,
	);
});

test("attaches a long answer", async () => {
	const { final } = await run(
		completion({ answer: Array(500).fill("帝皇 word ") }),
	);
	assert.equal(final.content, null);
	assert.equal(attachmentText(final), "帝皇 word ".repeat(500));
});

test("slow Discord edits do not throttle inference or outlive the answer", async () => {
	await using relay = await startRelay(
		completion({ answer: Array(50).fill("x"), cadenceMs: 2 }),
	);
	const { astropath, logs } = build(relay.url);
	const interaction = new FakeInteraction();
	interaction.onEdit = async (message) => {
		if (message.content?.startsWith("**⟐")) await sleep(600);
	};
	await astropath.handle(interaction);

	const elapsed = Number(
		/request_completed.* elapsed_ms=([\d.]+)/.exec(logs.join("\n"))?.[1],
	);
	assert.ok(elapsed > 0);
	assert.equal(interaction.telemetry.length, 1);
	assert.equal(interaction.maxEditsInFlight, 1);
	assert.equal(interaction.final.content, "x".repeat(50));
	// The stream finished while the first edit was still pending.
	const firstAnswer = Number(
		/first_answer_delta.* elapsed_ms=([\d.]+)/.exec(logs.join("\n"))?.[1],
	);
	const answerMs = Number(/ answer_ms=([\d.]+)/.exec(logs.join("\n"))?.[1]);
	assert.ok(firstAnswer + answerMs < 550, `took ${firstAnswer + answerMs}ms`);
});

test("telemetry edit failures do not affect the answer", async () => {
	await using relay = await startRelay(
		completion({ answer: Array(50).fill("x"), cadenceMs: 3 }),
	);
	const { astropath, logs } = build(relay.url);
	const interaction = new FakeInteraction();
	interaction.onEdit = async (message) => {
		if (message.content?.startsWith("**⟐")) throw new Error("rate limited");
	};
	await astropath.handle(interaction);
	assert.equal(interaction.edits.length, 1);
	assert.equal(interaction.final.content, "x".repeat(50));
	assert.match(logs.join("\n"), /telemetry_edit_failed/);
});

test("a failed final delivery is attempted once and releases the permit", async () => {
	await using relay = await startRelay(completion({ answer: ["Hi"] }));
	const { astropath, logs } = build(relay.url, { updateIntervalMs: 60_000 });
	const interaction = new FakeInteraction();
	let attempts = 0;
	interaction.onEdit = async () => {
		attempts++;
		throw new Error("Unknown Webhook");
	};
	await astropath.handle(interaction);
	assert.equal(attempts, 1);
	assert.equal(astropath.busy, false);
	assert.match(logs.join("\n"), /delivery_failed/);
});

test("an expired interaction spends no inference", async () => {
	await using relay = await startRelay(completion({ answer: ["Hi"] }));
	const { astropath } = build(relay.url);
	const interaction = new FakeInteraction();
	interaction.onReply = async () => {
		throw new Error("Unknown interaction");
	};
	await astropath.handle(interaction);
	assert.equal(relay.requests.length, 0);
	assert.equal(interaction.edits.length, 0);
	assert.equal(astropath.busy, false);
});

test("reports offline when nothing is listening or the model is loading", async () => {
	const relay = await startRelay(() => {});
	await relay[Symbol.asyncDispose]();
	const { astropath } = build(relay.url);
	const interaction = new FakeInteraction();
	await astropath.handle(interaction);
	assert.equal(
		interaction.final.content,
		"ASTROPATH COMMUNICATIONS RELAY OFFLINE",
	);

	const loading = await run(() => {}, {}, 503);
	assert.equal(loading.final.content, "ASTROPATH COMMUNICATIONS RELAY OFFLINE");
	assert.equal(loading.relay.requests.length, 0);
});

test("classifies HTTP errors", async () => {
	for (const [status, pattern] of [
		[401, /CORRUPTED\n.*credentials.*401/],
		[400, /CORRUPTED\n.*rejected the request.*400/],
		[500, /CORRUPTED\n.*rejected the request.*500/],
		[503, /^ASTROPATH COMMUNICATIONS RELAY OFFLINE$/],
	] as const) {
		const { final } = await run((response) => {
			response
				.writeHead(status, { "Content-Type": "application/json" })
				.end('{"error":{"message":"private detail"}}');
		});
		assert.match(final.content ?? "", pattern);
		assert.doesNotMatch(final.content ?? "", /private/);
	}
});

test("rejects a success response that is not a stream", async () => {
	const { final } = await run((response) => {
		response
			.writeHead(200, { "Content-Type": "application/json" })
			.end('{"choices":[]}');
	});
	assert.match(final.content ?? "", /malformed/);
});

test("preserves the partial answer when a stream breaks", async () => {
	const endings: [string, Script, RegExp][] = [
		["reset", (response) => void response.destroy(), /disconnected/],
		["missing [DONE]", (response) => void response.end(), /disconnected/],
		[
			"finish reason but no [DONE]",
			(response) => void response.end(finish("stop")),
			/disconnected/,
		],
		["[DONE] only", (response) => void response.end(DONE), /malformed/],
		[
			"bad JSON",
			(response) => void response.write("data: {oops\n\n"),
			/malformed/,
		],
		[
			"error event",
			(response) =>
				void response.end(event({ error: { code: 500, message: "private" } })),
			/reported an error.*500/,
		],
		[
			"tool call",
			(response) => void response.write(delta({ tool_calls: [{ index: 0 }] })),
			/tool call/,
		],
	];
	for (const [name, end, pattern] of endings) {
		const { final } = await run(async (response, request) => {
			openStream(response);
			response.write(delta({ content: "Partial answer" }, 1));
			await sleep(10);
			await end(response, request);
		});
		assert.match(
			final.content ?? "",
			/^⚠ ASTROPATH TRANSMISSION CORRUPTED/,
			name,
		);
		assert.match(final.content ?? "", pattern, name);
		assert.match(final.content ?? "", /\n\nPartial answer$/, name);
		assert.doesNotMatch(final.content ?? "", /private/, name);
	}
});

test("reports an exhausted budget with and without an answer", async () => {
	const during = await run(
		completion({ reasoning: ["PONDERING"], reason: "length" }),
	);
	assert.match(during.final.content ?? "", /INCOMPLETE\n.*before an answer/);

	const after = await run(completion({ answer: ["Part"], reason: "length" }));
	assert.match(after.final.content ?? "", /^⚠.*INCOMPLETE[\s\S]*Part$/);
});

test("times out a stalled stream and closes the connection", async () => {
	await using relay = await startRelay((response) => {
		openStream(response);
		response.write(delta({ content: "Part" }));
	});
	const { astropath } = build(relay.url, { timeoutMs: 100 });
	const interaction = new FakeInteraction();
	await astropath.handle(interaction);
	await relay.aborted;
	assert.match(interaction.final.content ?? "", /CONTACT LOST[\s\S]*Part$/);
	assert.equal(astropath.busy, false);
});

test("times out a relay that never sends headers", async () => {
	const { final } = await run(() => {}, { timeoutMs: 100 });
	assert.match(final.content ?? "", /^ASTROPATHIC CONTACT LOST/);
});

test("rejects a concurrent command, then accepts the next", async () => {
	await using relay = await startRelay(
		completion({ answer: ["Hi"], firstDelayMs: 50 }),
	);
	const { astropath } = build(relay.url);
	const first = new FakeInteraction();
	const second = new FakeInteraction();
	const running = astropath.handle(first);
	await astropath.handle(second);
	assert.equal(second.replies[0]?.content, "ASTROPATHIC CHOIR OCCUPIED");
	assert.ok(second.replies[0]?.flags, "not ephemeral");
	assert.equal(second.edits.length, 0);
	await running;

	const third = new FakeInteraction();
	await astropath.handle(third);
	assert.equal(third.final.content, "Hi");
	assert.equal(relay.requests.length, 2);
});

test("shutdown cancels inference, reports it, and refuses new work", async () => {
	const connected = Promise.withResolvers<void>();
	await using relay = await startRelay((response) => {
		openStream(response);
		connected.resolve();
	});
	const { astropath } = build(relay.url);
	const interaction = new FakeInteraction();
	const running = astropath.handle(interaction);
	await connected.promise;
	await astropath.shutdown();
	await running;
	await relay.aborted;
	assert.match(interaction.final.content ?? "", /CANCELLED/);

	const late = new FakeInteraction();
	await astropath.handle(late);
	assert.equal(late.replies[0]?.content, "ASTROPATHIC CHOIR OCCUPIED");
	assert.equal(relay.requests.length, 1);
});
