import assert from "node:assert/strict";
import { test } from "node:test";
import { readSse, SseOverflowError, SseParser } from "../src/inference/sse.ts";

const encoder = new TextEncoder();

function bodyOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

async function decode(chunks: Uint8Array[]): Promise<string[]> {
	const data: string[] = [];
	for await (const event of readSse(bodyOf(chunks))) data.push(event.data);
	return data;
}

const parse = (text: string) =>
	[...new SseParser().push(text)].map(({ data }) => data);

test("yields several events from one chunk", () => {
	assert.deepEqual(parse("data: a\n\ndata: b\n\ndata: [DONE]\n\n"), [
		"a",
		"b",
		"[DONE]",
	]);
});

test("decodes identically at every possible byte split", async () => {
	const text =
		': ping\r\n\r\ndata: {"t":"⟐ 帝皇 🚀"}\r\n\r\ndata: one\rdata: two\r\rdata: z\n\n';
	const bytes = encoder.encode(text);
	const expected = ['{"t":"⟐ 帝皇 🚀"}', "one\ntwo", "z"];

	for (let i = 0; i <= bytes.length; i++) {
		assert.deepEqual(
			await decode([bytes.slice(0, i), bytes.slice(i)]),
			expected,
			`split at ${i}`,
		);
	}
	const single = Array.from(bytes, (byte) => Uint8Array.of(byte));
	assert.deepEqual(await decode(single), expected);
});

test("joins multiline data and strips only one leading space", () => {
	assert.deepEqual(parse("data:  a\ndata:b\ndata\n\n"), [" a\nb\n"]);
});

test("ignores comments, heartbeats, empty events and unknown fields", () => {
	assert.deepEqual(
		parse(":\n\n: ping\n\n\n\nid: 1\nretry: 5\n\nevent: x\n\ndata: a\n\n"),
		["a"],
	);
});

test("reports the event name and resets it", () => {
	const events = [
		...new SseParser().push("event: error\ndata: a\n\ndata: b\n\n"),
	];
	assert.deepEqual(events, [
		{ event: "error", data: "a" },
		{ event: "", data: "b" },
	]);
});

test("discards an event left unterminated at end of stream", async () => {
	assert.deepEqual(await decode([encoder.encode("data: a\n\ndata: b\n")]), [
		"a",
	]);
});

test("bounds a line that never ends and an event that never ends", () => {
	const line = new SseParser(100);
	assert.throws(() => {
		for (;;) [...line.push("x".repeat(30))];
	}, SseOverflowError);

	const event = new SseParser(100);
	assert.throws(() => {
		for (;;) [...event.push(`data: ${"x".repeat(30)}\n`)];
	}, SseOverflowError);
});

test("cancels the body when the consumer stops early", async () => {
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		pull: (controller) => controller.enqueue(encoder.encode("data: a\n\n")),
		cancel: () => {
			cancelled = true;
		},
	});
	for await (const _ of readSse(body)) break;
	assert.equal(cancelled, true);
});
