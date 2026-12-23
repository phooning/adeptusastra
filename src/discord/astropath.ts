import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { AstropathConfig } from "../config.ts";
import {
	checkHealth,
	InferenceError,
	streamCompletion,
} from "../inference/client.ts";
import {
	Transmission,
	type TransmissionResult,
} from "../inference/transmission.ts";
import { errorFields, type Log } from "../log.ts";
import {
	ACKNOWLEDGEMENT,
	BUSY,
	type FinalMessage,
	finalMessage,
} from "./messages.ts";
import { renderTelemetry, TelemetryPublisher } from "./telemetry.ts";

export const astropathCommand = new SlashCommandBuilder()
	.setName("astropath")
	.setDescription("Transmit an inquiry to the Astropathic relay")
	.addStringOption((option) =>
		option
			.setName("prompt")
			.setDescription("Your transmission")
			.setRequired(true)
			.setMaxLength(4000),
	);

/** The part of ChatInputCommandInteraction this command needs. */
export interface AstropathInteraction {
	id: string;
	options: { getString(name: string, required: true): string };
	reply(message: {
		content: string;
		flags?: MessageFlags.Ephemeral;
		allowedMentions?: { parse: [] };
	}): Promise<unknown>;
	editReply(message: FinalMessage): Promise<unknown>;
}

/** Handles /astropath, one transmission at a time. */
export class Astropath {
	#config: AstropathConfig;
	#log: Log;
	#active: { controller: AbortController; done: Promise<void> } | undefined;
	#closing = false;

	constructor(config: AstropathConfig, log: Log) {
		this.#config = config;
		this.#log = log;
	}

	get busy(): boolean {
		return this.#active !== undefined;
	}

	/** Never rejects. */
	async handle(interaction: AstropathInteraction): Promise<void> {
		if (this.#active || this.#closing) {
			try {
				await interaction.reply({
					content: BUSY,
					flags: MessageFlags.Ephemeral,
				});
			} catch (error) {
				this.#log("busy_reply_failed", {
					request_id: interaction.id,
					...errorFields(error),
				});
			}
			return;
		}

		// The permit is taken synchronously, before anything is awaited.
		const controller = new AbortController();
		const done = this.#transmit(interaction, controller)
			.catch((error) => {
				this.#log("internal_error", {
					request_id: interaction.id,
					...errorFields(error),
				});
			})
			.finally(() => {
				this.#active = undefined;
			});
		this.#active = { controller, done };
		await done;
	}

	/** Refuse new work, cancel the active transmission and await its cleanup. */
	async shutdown(): Promise<void> {
		this.#closing = true;
		this.#active?.controller.abort(
			new InferenceError("cancelled", "Shutting down"),
		);
		await this.#active?.done;
	}

	async #transmit(
		interaction: AstropathInteraction,
		controller: AbortController,
	): Promise<void> {
		const { inference, relayName, timeoutMs, updateIntervalMs } = this.#config;
		const log: Log = (event, fields) =>
			this.#log(event, { request_id: interaction.id, ...fields });

		const transmission = new Transmission();
		const deadline = setTimeout(
			() =>
				controller.abort(new InferenceError("timeout", "Deadline exceeded")),
			timeoutMs,
		);
		const telemetry = new TelemetryPublisher({
			intervalMs: updateIntervalMs,
			render: () =>
				renderTelemetry(transmission.snapshot(), { relayName, ...inference }),
			edit: (content) =>
				interaction.editReply({ content, allowedMentions: { parse: [] } }),
			onError: (error) => log("telemetry_edit_failed", errorFields(error)),
		});

		let result: TransmissionResult;
		try {
			log("request_started", { model: inference.model });
			try {
				await interaction.reply({
					content: ACKNOWLEDGEMENT,
					allowedMentions: { parse: [] },
				});
			} catch (error) {
				// Nowhere to deliver an answer, so do not spend inference on one.
				log("acknowledgement_failed", errorFields(error));
				return;
			}
			log("acknowledged", { elapsed_ms: transmission.snapshot().elapsedMs });

			telemetry.start();
			result = await this.#infer(
				interaction.options.getString("prompt", true),
				transmission,
				controller.signal,
				log,
			);
		} finally {
			clearTimeout(deadline);
			await telemetry.stop();
		}

		this.#logResult(result, telemetry.edits, log);
		try {
			await interaction.editReply(finalMessage(result, inference.maxTokens));
			log("delivered", { elapsed_ms: transmission.snapshot().elapsedMs });
		} catch (error) {
			log("delivery_failed", errorFields(error));
		}
	}

	async #infer(
		prompt: string,
		transmission: Transmission,
		signal: AbortSignal,
		log: Log,
	): Promise<TransmissionResult> {
		const { inference } = this.#config;
		try {
			await checkHealth(inference, signal);
			transmission.relayReady();

			let before = transmission.snapshot();
			const chunks = streamCompletion(inference, prompt, signal, (status) =>
				log("stream_connected", {
					status,
					elapsed_ms: transmission.snapshot().elapsedMs,
				}),
			);
			for await (const chunk of chunks) {
				transmission.accept(chunk);

				const { firstDeltaMs, firstAnswerMs } = before;
				if (firstAnswerMs !== undefined) continue;
				before = transmission.snapshot();
				if (firstDeltaMs === undefined && before.firstDeltaMs !== undefined) {
					log("first_delta", { elapsed_ms: before.firstDeltaMs });
				}
				if (before.firstAnswerMs !== undefined) {
					log("first_answer_delta", { elapsed_ms: before.firstAnswerMs });
				}
			}
			return transmission.finish();
		} catch (error) {
			if (error instanceof InferenceError) return transmission.finish(error);
			log("internal_error", errorFields(error));
			return transmission.finish(
				new InferenceError("internal", "Unexpected error"),
			);
		}
	}

	#logResult(result: TransmissionResult, edits: number, log: Log): void {
		log(
			result.outcome === "COMPLETED" ? "request_completed" : "request_failed",
			{
				outcome: result.outcome,
				category: result.failure?.kind,
				detail: result.failure?.message,
				status: result.failure?.status,
				model: this.#config.inference.model,
				finish_reason: result.finishReason,
				prompt_tokens: result.promptTokens,
				tokens: result.tokens,
				rate: result.tokensPerSecond,
				first_delta_ms: result.firstDeltaMs,
				reasoning_ms: result.reasoningMs,
				answer_ms: result.answerMs,
				elapsed_ms: result.elapsedMs,
				telemetry_edits: edits,
			},
		);
	}
}
