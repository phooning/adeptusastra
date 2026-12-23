/**
 * Compares a blocking request with the full /astropath path. Discord is
 * simulated: nothing is sent to it.
 *
 *   pnpm qualify          against LLAMA_URL
 *   pnpm qualify --mock   against a local mock relay
 */
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { type AstropathConfig, loadConfig } from "../src/config.ts";
import { Astropath } from "../src/discord/astropath.ts";
import type { LogFields } from "../src/log.ts";
import { FakeInteraction } from "../tests/support/fake-interaction.ts";
import { completion, startRelay } from "../tests/support/mock-relay.ts";

const EDIT_LATENCY_MS = 200;
const PROMPT = "What is seL4? Answer in two sentences.";

async function blocking({ inference }: AstropathConfig) {
	const startedAt = performance.now();
	const response = await fetch(`${inference.baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(inference.apiKey
				? { Authorization: `Bearer ${inference.apiKey}` }
				: {}),
		},
		body: JSON.stringify({
			model: inference.model,
			messages: [{ role: "user", content: PROMPT }],
			temperature: inference.temperature,
			max_tokens: inference.maxTokens,
			stream: false,
		}),
	});
	const data = (await response.json()) as {
		usage?: { completion_tokens?: number };
		timings?: { predicted_per_second?: number };
	};
	return {
		run: "blocking",
		status: response.status,
		tokens: data.usage?.completion_tokens,
		rate: data.timings?.predicted_per_second,
		elapsed_ms: performance.now() - startedAt,
	};
}

/** Time to drain the same stream with no parsing, telemetry or Discord. */
async function drain({ inference }: AstropathConfig) {
	const startedAt = performance.now();
	const response = await fetch(`${inference.baseUrl}/v1/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	let bytes = 0;
	for await (const chunk of response.body ?? []) bytes += chunk.length;
	return { run: "drain", bytes, elapsed_ms: performance.now() - startedAt };
}

async function streaming(config: AstropathConfig) {
	const events = new Map<string, LogFields>();
	const astropath = new Astropath(config, (event, fields = {}) =>
		events.set(event, fields),
	);
	const interaction = new FakeInteraction(PROMPT);
	interaction.onReply = async () => void (await sleep(EDIT_LATENCY_MS));
	interaction.onEdit = async () => void (await sleep(EDIT_LATENCY_MS));

	globalThis.gc?.();
	const heapBefore = process.memoryUsage().heapUsed;
	let peak = heapBefore;
	const sampler = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage().heapUsed);
	}, 20);
	await astropath.handle(interaction);
	clearInterval(sampler);

	const done =
		events.get("request_completed") ?? events.get("request_failed") ?? {};
	return {
		run: "streaming",
		outcome: done.outcome,
		tokens: done.tokens,
		rate: done.rate,
		ack_ms: events.get("acknowledged")?.elapsed_ms,
		first_delta_ms: done.first_delta_ms,
		first_answer_ms: events.get("first_answer_delta")?.elapsed_ms,
		elapsed_ms: done.elapsed_ms,
		edits: done.telemetry_edits,
		heap_growth_mb: (peak - heapBefore) / 2 ** 20,
	};
}

function report(...rows: object[]): void {
	for (const row of rows) {
		console.log(
			Object.entries(row)
				.map(([key, value]) => {
					const text = typeof value === "number" ? value.toFixed(1) : value;
					return `${key}=${text}`;
				})
				.join(" "),
		);
	}
}

const MOCKS = {
	"paced: 1222 tokens, 5 ms apart": { tokens: 1222, cadenceMs: 5 },
	"unpaced: 100000 tokens": { tokens: 100_000, cadenceMs: 0 },
};

async function serveMock(): Promise<void> {
	let { tokens, cadenceMs } = MOCKS["paced: 1222 tokens, 5 ms apart"];
	const relay = await startRelay((response, request) =>
		completion({ answer: Array(tokens).fill(" word"), cadenceMs })(
			response,
			request,
		),
	);
	parentPort?.on("message", (next) => {
		({ tokens, cadenceMs } = next);
		parentPort?.postMessage("ready");
	});
	parentPort?.postMessage(relay.url);
}

if (!isMainThread) {
	await serveMock();
} else if (process.argv.includes("--mock")) {
	// The relay runs in its own thread, so its heap and CPU are not counted.
	const worker = new Worker(new URL(import.meta.url));
	const next = () =>
		new Promise<string>((resolve) => worker.once("message", resolve));
	const config: AstropathConfig = {
		inference: {
			baseUrl: await next(),
			model: "mock",
			apiKey: undefined,
			maxTokens: 100_000,
			temperature: 0,
		},
		timeoutMs: 120_000,
		relayName: "MOCK",
		updateIntervalMs: 1000,
	};
	for (const [name, scenario] of Object.entries(MOCKS)) {
		worker.postMessage(scenario);
		await next();
		console.log(`\n${name}`);
		report(await drain(config), await streaming(config));
	}
	await worker.terminate();
} else {
	const config = loadConfig(process.env);
	config.inference.temperature = 0; // comparable output between runs
	for (let round = 1; round <= 2; round++) {
		console.log(`\nround ${round}`);
		report(await blocking(config), await streaming(config));
	}
}
