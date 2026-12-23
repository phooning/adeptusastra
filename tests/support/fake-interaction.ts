import type { AstropathInteraction } from "../../src/discord/astropath.ts";
import type { FinalMessage } from "../../src/discord/messages.ts";

type Reply = Parameters<AstropathInteraction["reply"]>[0];

/** Records what Discord would have been asked to show. */
export class FakeInteraction implements AstropathInteraction {
	id = "1234";
	replies: Reply[] = [];
	/** Edits in the order they completed. */
	edits: FinalMessage[] = [];
	editsInFlight = 0;
	maxEditsInFlight = 0;
	options: AstropathInteraction["options"];
	onReply: () => Promise<void> = async () => {};
	onEdit: (message: FinalMessage) => Promise<void> = async () => {};

	constructor(prompt = "Explain seL4.") {
		this.options = { getString: () => prompt };
	}

	async reply(message: Reply): Promise<void> {
		this.replies.push(message);
		await this.onReply();
	}

	async editReply(message: FinalMessage): Promise<void> {
		this.editsInFlight++;
		this.maxEditsInFlight = Math.max(this.maxEditsInFlight, this.editsInFlight);
		try {
			await this.onEdit(message);
			this.edits.push(message);
		} finally {
			this.editsInFlight--;
		}
	}

	get final(): FinalMessage {
		const last = this.edits.at(-1);
		if (!last) throw new Error("No edits were made");
		return last;
	}

	get telemetry(): string[] {
		return this.edits
			.map((edit) => edit.content ?? "")
			.filter((content) => content.startsWith("**⟐"));
	}
}

export function attachmentText(message: FinalMessage): string {
	const file = message.files?.[0]?.attachment;
	if (!Buffer.isBuffer(file)) throw new Error("No attachment");
	return file.toString("utf8");
}
