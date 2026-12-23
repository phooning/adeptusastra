import {
	type CompletionChunk,
	type FailureKind,
	InferenceError,
} from "./client.ts";

export type Phase =
	"CONNECTING" | "AWAITING_INFERENCE" | "REASONING" | "DECODING";

export type Outcome =
	"COMPLETED" | "TRUNCATED" | "OFFLINE" | "TIMED_OUT" | "FAILED" | "CANCELLED";

export interface Snapshot {
	phase: Phase;
	elapsedMs: number;
	/** Time to the first reasoning or answer delta. */
	firstDeltaMs: number | undefined;
	firstAnswerMs: number | undefined;
	/** Server-reported cumulative count, reasoning included. */
	tokens: number | undefined;
	tokensPerSecond: number | undefined;
}

export interface TransmissionResult extends Snapshot {
	outcome: Outcome;
	/** Complete for COMPLETED, otherwise whatever arrived. May be empty. */
	answer: string;
	failure: InferenceError | undefined;
	finishReason: string | undefined;
	promptTokens: number | undefined;
	reasoningMs: number | undefined;
	answerMs: number | undefined;
}

/**
 * At most 6 MB as UTF-8, so an answer always fits in one Discord attachment
 * (default limit 20 MiB). Far beyond any realistic token budget.
 */
const MAX_ANSWER_CHARS = 2_000_000;

const OUTCOMES: Partial<Record<FailureKind, Outcome>> = {
	offline: "OFFLINE",
	timeout: "TIMED_OUT",
	cancelled: "CANCELLED",
};

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

/** Accumulates one streamed completion and tracks its lifecycle. */
export class Transmission {
	#now: () => number;
	#maxAnswerChars: number;
	#startedAt: number;
	#phase: Phase = "CONNECTING";
	#answer = "";
	#firstDeltaMs: number | undefined;
	#firstReasoningMs: number | undefined;
	#firstAnswerMs: number | undefined;
	#finishReason: string | undefined;
	#promptTokens: number | undefined;
	#tokens: number | undefined;
	#tokensPerSecond: number | undefined;

	constructor(
		now: () => number = () => performance.now(),
		maxAnswerChars = MAX_ANSWER_CHARS,
	) {
		this.#now = now;
		this.#maxAnswerChars = maxAnswerChars;
		this.#startedAt = now();
	}

	#elapsed(): number {
		return this.#now() - this.#startedAt;
	}

	/** The relay answered its health check; inference has been requested. */
	relayReady(): void {
		if (this.#phase === "CONNECTING") this.#phase = "AWAITING_INFERENCE";
	}

	accept(chunk: CompletionChunk): void {
		// Both sources are cumulative totals: replace, never sum.
		this.#tokens =
			count(chunk.usage?.completion_tokens) ??
			count(chunk.timings?.predicted_n) ??
			this.#tokens;
		this.#promptTokens =
			count(chunk.usage?.prompt_tokens) ?? this.#promptTokens;
		// llama.cpp reports 0 for the first token, before a rate exists.
		this.#tokensPerSecond =
			count(chunk.timings?.predicted_per_second) || this.#tokensPerSecond;

		const choice = chunk.choices?.[0];
		if (!choice) return;
		const { delta } = choice;

		if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
			throw new InferenceError("unsupported", "Model requested a tool call");
		}

		// Reasoning is only evidence of a phase; its text is dropped here.
		if (typeof delta?.reasoning_content === "string") {
			if (delta.reasoning_content) this.#onReasoning();
		}
		if (typeof delta?.content === "string" && delta.content) {
			this.#onAnswer(delta.content);
		}
		if (typeof choice.finish_reason === "string") {
			this.#finishReason = choice.finish_reason;
		}
	}

	#onReasoning(): void {
		const elapsed = this.#elapsed();
		this.#firstDeltaMs ??= elapsed;
		this.#firstReasoningMs ??= elapsed;
		if (this.#phase !== "DECODING") this.#phase = "REASONING";
	}

	#onAnswer(text: string): void {
		const elapsed = this.#elapsed();
		this.#firstDeltaMs ??= elapsed;
		this.#firstAnswerMs ??= elapsed;
		this.#phase = "DECODING";

		if (this.#answer.length + text.length > this.#maxAnswerChars) {
			throw new InferenceError("overflow", "Answer exceeds the size limit");
		}
		this.#answer += text;
	}

	snapshot(): Snapshot {
		return {
			phase: this.#phase,
			elapsedMs: this.#elapsed(),
			firstDeltaMs: this.#firstDeltaMs,
			firstAnswerMs: this.#firstAnswerMs,
			tokens: this.#tokens,
			tokensPerSecond: this.#tokensPerSecond,
		};
	}

	/** Classify the ending. Pass the error if the stream did not end cleanly. */
	finish(error?: InferenceError): TransmissionResult {
		const failure = error ?? this.#checkCompletion();
		const snapshot = this.snapshot();
		const { elapsedMs, firstAnswerMs } = snapshot;

		return {
			...snapshot,
			outcome: failure
				? (OUTCOMES[failure.kind] ?? "FAILED")
				: this.#finishReason === "length"
					? "TRUNCATED"
					: "COMPLETED",
			answer: this.#answer,
			failure,
			finishReason: this.#finishReason,
			promptTokens: this.#promptTokens,
			reasoningMs:
				this.#firstReasoningMs === undefined
					? undefined
					: Math.max(0, (firstAnswerMs ?? elapsedMs) - this.#firstReasoningMs),
			answerMs:
				firstAnswerMs === undefined ? undefined : elapsedMs - firstAnswerMs,
		};
	}

	#checkCompletion(): InferenceError | undefined {
		switch (this.#finishReason) {
			case "length":
				return undefined;
			case "stop":
				return this.#answer.trim()
					? undefined
					: new InferenceError("empty", "Completed without an answer");
			case "tool_calls":
				return new InferenceError("unsupported", "Model requested a tool call");
			case undefined:
				return new InferenceError("protocol", "No finish reason received");
			default:
				return new InferenceError("protocol", "Unknown finish reason");
		}
	}
}
