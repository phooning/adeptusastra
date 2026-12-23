import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export interface MockRelay extends AsyncDisposable {
	url: string;
	/** Completion requests received. */
	requests: {
		authorization: string | undefined;
		body: Record<string, unknown>;
	}[];
	/** Resolves when a client drops a completion before the server ended it. */
	aborted: Promise<void>;
}

export type Script = (
	response: ServerResponse,
	request: IncomingMessage,
) => Promise<void> | void;

/** Local stand-in for llama.cpp, speaking the format captured from b13002. */
export async function startRelay(
	script: Script,
	health = 200,
): Promise<MockRelay> {
	const requests: MockRelay["requests"] = [];
	const aborted = Promise.withResolvers<void>();

	const server = createServer(async (request, response) => {
		if (request.url === "/health") {
			response.writeHead(health).end("{}");
			return;
		}
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.writeHead(404).end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push({
			authorization: request.headers.authorization,
			body: JSON.parse(body),
		});
		response.on("close", () => {
			if (!response.writableFinished) aborted.resolve();
		});
		await script(response, request);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		aborted: aborted.promise,
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			server.close();
			await once(server, "close");
		},
	};
}

export const event = (payload: unknown) =>
	`data: ${JSON.stringify(payload)}\n\n`;
export const DONE = "data: [DONE]\n\n";

export function delta(fields: object, tokens?: number, perSecond = 40): string {
	return event({
		choices: [{ finish_reason: null, index: 0, delta: fields }],
		...(tokens === undefined
			? {}
			: { timings: { predicted_n: tokens, predicted_per_second: perSecond } }),
	});
}

export const finish = (reason: string) =>
	event({ choices: [{ finish_reason: reason, index: 0, delta: {} }] });

export const usage = (completionTokens: number) =>
	event({
		choices: [],
		usage: { completion_tokens: completionTokens, prompt_tokens: 35 },
		timings: { predicted_n: completionTokens, predicted_per_second: 43.67 },
	});

export function openStream(response: ServerResponse): void {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.write(delta({ role: "assistant", content: null }));
}

/** Reasoning, then answer, then a clean ending, at a fixed token cadence. */
export function completion(options: {
	reasoning?: string[];
	answer?: string[];
	reason?: string;
	cadenceMs?: number;
	firstDelayMs?: number;
}): Script {
	const { reasoning = [], answer = [], reason = "stop" } = options;
	return async (response) => {
		if (options.firstDelayMs) await sleep(options.firstDelayMs);
		openStream(response);
		let tokens = 0;
		const deltas = [
			...reasoning.map((text) => ({ reasoning_content: text })),
			...answer.map((text) => ({ content: text })),
		];
		for (const fields of deltas) {
			if (options.cadenceMs) await sleep(options.cadenceMs);
			response.write(delta(fields, ++tokens));
		}
		response.write(finish(reason));
		response.write(usage(tokens + 1));
		response.end(DONE);
	};
}
