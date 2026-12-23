export type LogFields = Record<string, string | number | undefined>;
export type Log = (event: string, fields?: LogFields) => void;

/** One `key=value` line per event. Undefined fields are omitted. */
export function formatLog(event: string, fields: LogFields = {}): string {
	const parts = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => {
			const text =
				typeof value === "number"
					? String(Math.round(value * 100) / 100)
					: String(value);
			return `${key}=${/^[^\s"=]+$/.test(text) ? text : JSON.stringify(text)}`;
		});
	return ["[ASTROPATH]", event, ...parts].join(" ");
}

export const consoleLog: Log = (event, fields) =>
	console.log(formatLog(event, fields));

/**
 * Safe summary of an unknown error. Never log a DiscordAPIError object itself:
 * it carries the request body and a URL containing the interaction token.
 */
export function errorFields(error: unknown): LogFields {
	if (!(error instanceof Error)) return { error: typeof error };
	const { code } = error as { code?: unknown };
	return {
		error: error.name,
		code:
			typeof code === "string" || typeof code === "number" ? code : undefined,
		message: error.message,
	};
}
