export interface SseEvent {
	event: string;
	data: string;
}

export class SseOverflowError extends Error {}

/** Incremental text/event-stream parser. Input may be split anywhere. */
export class SseParser {
	#maxChars: number;
	#line = "";
	#skipLf = false;
	#event = "";
	#data: string[] = [];
	#dataChars = 0;

	constructor(maxChars = 1_048_576) {
		this.#maxChars = maxChars;
	}

	*push(text: string): Generator<SseEvent> {
		let start = 0;
		// A CR ending the previous chunk already ended its line; drop its LF.
		if (this.#skipLf && text.length > 0) {
			if (text[0] === "\n") start = 1;
			this.#skipLf = false;
		}

		const lineBreak = /\r\n|\r|\n/g;
		lineBreak.lastIndex = start;
		for (
			let match = lineBreak.exec(text);
			match;
			match = lineBreak.exec(text)
		) {
			const line = this.#line + text.slice(start, match.index);
			this.#line = "";
			start = lineBreak.lastIndex;
			this.#skipLf = match[0] === "\r" && start === text.length;

			const event = this.#endLine(line);
			if (event) yield event;
		}

		this.#line += text.slice(start);
		this.#checkSize(this.#line.length);
	}

	#endLine(line: string): SseEvent | undefined {
		if (line === "") {
			const event = { event: this.#event, data: this.#data.join("\n") };
			const hasData = this.#data.length > 0;
			this.#event = "";
			this.#data = [];
			this.#dataChars = 0;
			return hasData ? event : undefined;
		}

		const colon = line.indexOf(":");
		if (colon === 0) return undefined; // comment / heartbeat
		const field = colon < 0 ? line : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");

		if (field === "event") {
			this.#event = value;
		} else if (field === "data") {
			this.#checkSize(value.length);
			this.#data.push(value);
			this.#dataChars += value.length + 1;
		}
		return undefined;
	}

	#checkSize(pending: number): void {
		if (this.#dataChars + pending > this.#maxChars) {
			throw new SseOverflowError("SSE event exceeds the size limit");
		}
	}
}

/**
 * Decode a response body into SSE events. An event left unterminated at end of
 * stream is discarded, as the SSE specification requires. Leaving the loop
 * early cancels the body, which closes the connection.
 */
export async function* readSse(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
	const decoder = new TextDecoder();
	const parser = new SseParser();
	for await (const chunk of body) {
		yield* parser.push(decoder.decode(chunk, { stream: true }));
	}
}
