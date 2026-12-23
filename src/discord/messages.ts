import { AttachmentBuilder } from "discord.js";
import type { FailureKind } from "../inference/client.ts";
import type { TransmissionResult } from "../inference/transmission.ts";

const MAX_CONTENT_CHARS = 2000;

export const ACKNOWLEDGEMENT = "⟐ ESTABLISHING ASTROPATHIC COMMUNION...";
export const BUSY = "ASTROPATHIC CHOIR OCCUPIED";
export const OFFLINE = "ASTROPATH COMMUNICATIONS RELAY OFFLINE";
const TIMED_OUT = "ASTROPATHIC CONTACT LOST";
const TRUNCATED = "ASTROPATH TRANSMISSION INCOMPLETE";
const FAILED = "ASTROPATH TRANSMISSION CORRUPTED";
const CANCELLED = "ASTROPATHIC TRANSMISSION CANCELLED";

const FAILURE_DETAILS: Partial<Record<FailureKind, string>> = {
	auth: "The relay rejected this bot's credentials.",
	rejected: "The relay rejected the request.",
	server: "The relay reported an error during generation.",
	protocol: "The relay sent a malformed response.",
	disconnected: "The relay disconnected during generation.",
	unsupported: "The model requested a tool call, which is not supported.",
	overflow: "The answer exceeded the size limit.",
	empty: "The model finished without producing an answer.",
	internal: "An internal error occurred.",
};

export interface FinalMessage {
	/** null clears the telemetry text when the answer moves to an attachment. */
	content: string | null;
	files?: AttachmentBuilder[];
	allowedMentions: { parse: [] };
}

function status(result: TransmissionResult, maxTokens: number): string {
	switch (result.outcome) {
		case "OFFLINE":
			return OFFLINE;
		case "TIMED_OUT":
			return `${TIMED_OUT}\nThe transmission exceeded its time limit.`;
		case "CANCELLED":
			return `${CANCELLED}\nThe bot is shutting down.`;
		case "TRUNCATED":
			return `${TRUNCATED}\nThe generation budget of ${maxTokens} tokens ran out${
				result.answer.trim() ? "" : " before an answer was produced"
			}.`;
		default: {
			const { kind, status: http } = result.failure ?? {};
			const detail = FAILURE_DETAILS[kind ?? "internal"];
			return `${FAILED}\n${detail}${http ? ` (HTTP ${http})` : ""}`;
		}
	}
}

export function finalMessage(
	result: TransmissionResult,
	maxTokens: number,
): FinalMessage {
	const allowedMentions = { parse: [] as [] };
	const complete = result.outcome === "COMPLETED";
	const hasAnswer = result.answer.trim() !== "";

	if (!complete && !hasAnswer) {
		return { content: status(result, maxTokens), allowedMentions };
	}

	const warning = `⚠ ${status(result, maxTokens)}\nThe partial answer received is`;
	const inline = complete
		? result.answer
		: `${warning} below.\n\n${result.answer}`;
	if (inline.length <= MAX_CONTENT_CHARS) {
		return { content: inline, allowedMentions };
	}

	return {
		content: complete ? null : `${warning} attached.`,
		files: [
			new AttachmentBuilder(Buffer.from(result.answer, "utf8"), {
				name: "transmission.md",
			}),
		],
		allowedMentions,
	};
}
