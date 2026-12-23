import type { InferenceConfig } from "../config.ts";
import { readSse, SseOverflowError } from "./sse.ts";

export type FailureKind =
	| "offline" // unreachable, or still loading the model
	| "auth"
	| "rejected" // other non-2xx response
	| "server" // error event inside the stream
	| "protocol" // response we could not interpret
	| "disconnected" // stream ended before [DONE]
	| "unsupported" // tool calls
	| "overflow" // answer exceeded the memory bound
	| "empty" // completed without an answer
	| "timeout"
	| "cancelled"
	| "internal";

/** Messages are written here or by the runtime, never copied from the server. */
export class InferenceError extends Error {
	readonly kind: FailureKind;
	readonly status: number | undefined;

	constructor(kind: FailureKind, message: string, status?: number) {
		super(message);
		this.name = "InferenceError";
		this.kind = kind;
		this.status = status;
	}
}

/** The parts of a chat.completion.chunk we use. Nothing in it is trusted. */
export interface CompletionChunk {
	choices?:
		| {
				delta?: {
					content?: unknown;
					reasoning_content?: unknown;
					tool_calls?: unknown;
				} | null;
				finish_reason?: unknown;
		  }[]
		| null;
	usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
	timings?: {
		predicted_n?: unknown;
		predicted_per_second?: unknown;
	} | null;
}

const HEALTH_TIMEOUT_MS = 3000;

function causeCode(error: unknown): string | undefined {
	const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
	return typeof cause?.code === "string" ? cause.code : undefined;
}

/** Map a fetch or body-read rejection. An abort always wins over its symptoms. */
function transportError(
	error: unknown,
	signal: AbortSignal,
	kind: "offline" | "disconnected",
): InferenceError {
	if (signal.aborted) {
		return signal.reason instanceof InferenceError
			? signal.reason
			: new InferenceError("cancelled", "Request aborted");
	}
	if (error instanceof InferenceError) return error;
	if (error instanceof SseOverflowError) {
		return new InferenceError("protocol", error.message);
	}
	const code = causeCode(error);
	if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") {
		return new InferenceError("timeout", code);
	}
	return new InferenceError(kind, code ?? "Connection failed");
}

/** Resolves when the relay is up and its model is loaded; otherwise throws. */
export async function checkHealth(
	config: InferenceConfig,
	signal: AbortSignal,
): Promise<void> {
	let response: Response;
	try {
		response = await fetch(`${config.baseUrl}/health`, {
			signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
		});
	} catch (error) {
		throw transportError(error, signal, "offline");
	}
	await response.body?.cancel().catch(() => {});
	if (!response.ok) {
		throw new InferenceError("offline", "Health check failed", response.status);
	}
}

function httpError(status: number): InferenceError {
	const kind =
		status === 401 || status === 403
			? "auth"
			: status === 502 || status === 503 || status === 504
				? "offline"
				: "rejected";
	return new InferenceError(kind, `Inference HTTP ${status}`, status);
}

function parseChunk(data: string): CompletionChunk {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		throw new InferenceError("protocol", "Malformed JSON in stream");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new InferenceError("protocol", "Unexpected event payload");
	}
	if ("error" in value && value.error) {
		const { code } = value.error as { code?: unknown };
		throw new InferenceError(
			"server",
			"Relay reported an error mid-stream",
			typeof code === "number" ? code : undefined,
		);
	}
	if ("choices" in value && value.choices && !Array.isArray(value.choices)) {
		throw new InferenceError("protocol", "Unexpected choices payload");
	}
	return value as CompletionChunk;
}

/**
 * Stream one completion. Returns only after `[DONE]`; every other ending
 * throws an InferenceError. Requests are never retried.
 */
export async function* streamCompletion(
	config: InferenceConfig,
	prompt: string,
	signal: AbortSignal,
	onConnected: (status: number) => void = () => {},
): AsyncGenerator<CompletionChunk> {
	let response: Response;
	try {
		response = await fetch(`${config.baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
			},
			signal,
			body: JSON.stringify({
				model: config.model,
				messages: [{ role: "user", content: prompt }],
				temperature: config.temperature,
				max_tokens: config.maxTokens,
				stream: true,
				stream_options: { include_usage: true },
				timings_per_token: true,
			}),
		});
	} catch (error) {
		throw transportError(error, signal, "offline");
	}

	const isStream = response.headers
		.get("content-type")
		?.startsWith("text/event-stream");
	if (!response.ok || !isStream || !response.body) {
		await response.body?.cancel().catch(() => {});
		throw response.ok
			? new InferenceError("protocol", "Response is not an event stream")
			: httpError(response.status);
	}
	onConnected(response.status);

	try {
		for await (const { event, data } of readSse(response.body)) {
			if (data === "[DONE]") return;
			if (event === "error") {
				throw new InferenceError(
					"server",
					"Relay reported an error mid-stream",
				);
			}
			yield parseChunk(data);
		}
	} catch (error) {
		throw transportError(error, signal, "disconnected");
	}
	throw transportError(undefined, signal, "disconnected");
}
