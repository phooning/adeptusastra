import type { Phase, Snapshot } from "../inference/transmission.ts";

const BAR_WIDTH = 20;

const HEADINGS: Record<Phase, string> = {
	CONNECTING: "ESTABLISHING ASTROPATHIC COMMUNION",
	AWAITING_INFERENCE: "AWAITING PSYCHIC TRANSMISSION",
	REASONING: "DECIPHERING PSYCHIC SIGNAL",
	DECODING: "ASTROPATHIC TRANSMISSION IN PROGRESS",
};

export interface TelemetryLabels {
	relayName: string;
	model: string;
	maxTokens: number;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function renderTelemetry(
	snapshot: Snapshot,
	{ relayName, model, maxTokens }: TelemetryLabels,
): string {
	const { phase, tokens, tokensPerSecond, firstDeltaMs, firstAnswerMs } =
		snapshot;

	const rows: [string, string][] = [
		["RELAY", relayName],
		["MODEL", model],
		["PHASE", phase.replaceAll("_", " ")],
		["TOKENS", `${tokens ?? "unavailable"} / ${maxTokens}`],
		[
			"RATE",
			tokensPerSecond === undefined
				? "unavailable"
				: `${tokensPerSecond.toFixed(1)} tok/s`,
		],
		["ELAPSED", seconds(snapshot.elapsedMs)],
	];
	if (firstDeltaMs !== undefined) rows.push(["SIGNAL", seconds(firstDeltaMs)]);
	if (firstAnswerMs !== undefined) {
		rows.push(["ANSWER", seconds(firstAnswerMs)]);
	}

	const lines = rows.map(([label, value]) => label.padEnd(11) + value);
	if (tokens !== undefined) {
		// Share of the generation budget spent, not progress through the answer.
		const used = Math.min(tokens / maxTokens, 1);
		const filled = Math.floor(used * BAR_WIDTH);
		lines.push(
			"",
			`${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)} ${(used * 100).toFixed(1)}% OF BUDGET`,
		);
	}

	return `**⟐ ${HEADINGS[phase]}**\n\`\`\`\n${lines.join("\n")}\n\`\`\``;
}

const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Publishes the latest state on a fixed interval. State is sampled only when an
 * edit is about to be sent, so there is no backlog, and a tick that finds an
 * edit still in flight is skipped.
 */
export class TelemetryPublisher {
	#render: () => string;
	#edit: (content: string) => Promise<unknown>;
	#onError: (error: unknown) => void;
	#intervalMs: number;
	#timer: NodeJS.Timeout | undefined;
	#inFlight: Promise<void> | undefined;
	#last: string | undefined;
	#failures = 0;
	#edits = 0;

	constructor(options: {
		intervalMs: number;
		render: () => string;
		edit: (content: string) => Promise<unknown>;
		onError: (error: unknown) => void;
	}) {
		this.#intervalMs = options.intervalMs;
		this.#render = options.render;
		this.#edit = options.edit;
		this.#onError = options.onError;
	}

	/** Edits attempted so far. */
	get edits(): number {
		return this.#edits;
	}

	start(): void {
		this.#timer ??= setInterval(() => this.#tick(), this.#intervalMs);
	}

	/**
	 * Resolves once no telemetry edit can reach Discord any more, so the final
	 * answer cannot be overwritten. The wait is bounded by the REST timeout.
	 */
	async stop(): Promise<void> {
		clearInterval(this.#timer);
		await this.#inFlight;
	}

	#tick(): void {
		if (this.#inFlight) return;
		const content = this.#render();
		if (content === this.#last) return;
		this.#last = content;
		this.#edits++;
		this.#inFlight = this.#send(content).finally(() => {
			this.#inFlight = undefined;
		});
	}

	async #send(content: string): Promise<void> {
		try {
			await this.#edit(content);
			this.#failures = 0;
		} catch (error) {
			this.#onError(error);
			if (++this.#failures >= MAX_CONSECUTIVE_FAILURES) {
				clearInterval(this.#timer);
			}
		}
	}
}
