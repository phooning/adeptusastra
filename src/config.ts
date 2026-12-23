/**
 * Discord interaction tokens die after 15 minutes. Capping inference at 14
 * leaves room for a slow in-flight edit plus the final delivery.
 */
const MAX_TIMEOUT_MS = 14 * 60_000;

export interface InferenceConfig {
	/** Base URL without a trailing slash or `/v1`. */
	baseUrl: string;
	model: string;
	apiKey: string | undefined;
	maxTokens: number;
	temperature: number;
}

export interface AstropathConfig {
	inference: InferenceConfig;
	timeoutMs: number;
	relayName: string;
	updateIntervalMs: number;
}

export interface Config extends AstropathConfig {
	discordToken: string;
	guildId: string;
}

type Env = Record<string, string | undefined>;

// Validation errors name the variable but never echo its value.

function required(env: Env, key: string): string {
	const value = env[key]?.trim();
	if (!value) throw new Error(`Missing required environment variable: ${key}`);
	return value;
}

function number(
	env: Env,
	key: string,
	fallback: number,
	{ min, max, integer }: { min: number; max: number; integer: boolean },
): number {
	const raw = env[key]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (
		!(value >= min && value <= max) ||
		(integer && !Number.isInteger(value))
	) {
		throw new Error(
			`${key} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}`,
		);
	}
	return value;
}

function baseUrl(env: Env): string {
	const url = URL.parse(required(env, "LLAMA_URL"));
	if (!url || !["http:", "https:"].includes(url.protocol)) {
		throw new Error("LLAMA_URL must be an http(s) URL");
	}
	if (url.username || url.password) {
		throw new Error("LLAMA_URL must not contain credentials");
	}
	const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
	return url.origin + path;
}

function apiKey(env: Env): string | undefined {
	const key = env.LLAMA_API_KEY?.trim();
	if (!key) return undefined;
	// fetch() quotes invalid header values in its error, which would leak the key.
	if (!/^[\x21-\x7e]+$/.test(key)) {
		throw new Error("LLAMA_API_KEY contains characters not valid in a header");
	}
	return key;
}

export function loadConfig(env: Env): Config {
	// Earlier .env files used the singular name, which was silently ignored.
	const maxTokensKey = env.LLAMA_MAX_TOKENS
		? "LLAMA_MAX_TOKENS"
		: "LLAMA_MAX_TOKEN";

	return {
		discordToken: required(env, "DISCORD_TOKEN"),
		guildId: required(env, "DISCORD_GUILD_ID"),
		inference: {
			baseUrl: baseUrl(env),
			model: required(env, "LLAMA_MODEL"),
			apiKey: apiKey(env),
			maxTokens: number(env, maxTokensKey, 8192, {
				min: 1,
				max: 1_000_000,
				integer: true,
			}),
			temperature: number(env, "LLAMA_TEMPERATURE", 0.7, {
				min: 0,
				max: 2,
				integer: false,
			}),
		},
		timeoutMs: number(env, "LLAMA_TIMEOUT_MS", 600_000, {
			min: 1000,
			max: MAX_TIMEOUT_MS,
			integer: true,
		}),
		relayName: env.ASTROPATH_RELAY_NAME?.trim() || "MAJESTIC",
		updateIntervalMs: number(env, "ASTROPATH_UPDATE_INTERVAL_MS", 3000, {
			min: 1000,
			max: 60_000,
			integer: true,
		}),
	};
}
