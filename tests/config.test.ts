import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";

const env = {
	DISCORD_TOKEN: "token",
	DISCORD_GUILD_ID: "1",
	LLAMA_URL: "http://relay:8339",
	LLAMA_MODEL: "model",
};

test("applies defaults, treating blank values as unset", () => {
	const config = loadConfig({
		...env,
		LLAMA_API_KEY: "",
		LLAMA_MAX_TOKENS: "",
	});
	assert.equal(config.inference.apiKey, undefined);
	assert.equal(config.inference.maxTokens, 8192);
	assert.equal(config.inference.temperature, 0.7);
	assert.equal(config.timeoutMs, 600_000);
	assert.equal(config.updateIntervalMs, 3000);
	assert.equal(config.relayName, "MAJESTIC");
});

test("normalizes the base URL", () => {
	for (const [input, expected] of [
		["http://relay:8339/", "http://relay:8339"],
		["http://relay:8339/v1/", "http://relay:8339"],
		["https://host/llama//", "https://host/llama"],
	]) {
		const config = loadConfig({ ...env, LLAMA_URL: input });
		assert.equal(config.inference.baseUrl, expected);
	}
});

test("accepts the legacy LLAMA_MAX_TOKEN name, preferring the current one", () => {
	const legacy = { ...env, LLAMA_MAX_TOKEN: "100" };
	assert.equal(loadConfig(legacy).inference.maxTokens, 100);
	const both = { ...legacy, LLAMA_MAX_TOKENS: "200" };
	assert.equal(loadConfig(both).inference.maxTokens, 200);
});

test("rejects missing and invalid settings by name", () => {
	for (const [key, value] of [
		["DISCORD_TOKEN", ""],
		["DISCORD_GUILD_ID", undefined],
		["LLAMA_URL", "not a url"],
		["LLAMA_URL", "ftp://relay"],
		["LLAMA_MODEL", " "],
		["LLAMA_MAX_TOKENS", "0"],
		["LLAMA_MAX_TOKENS", "1.5"],
		["LLAMA_TEMPERATURE", "warm"],
		["LLAMA_TIMEOUT_MS", "900000"], // outlives the interaction token
		["ASTROPATH_UPDATE_INTERVAL_MS", "10"],
	] as const) {
		assert.throws(() => loadConfig({ ...env, [key]: value }), new RegExp(key));
	}
});

test("never echoes credentials in validation errors", () => {
	for (const bad of [
		{ LLAMA_API_KEY: "hunter2\nx" },
		{ LLAMA_URL: "http://user:hunter2@relay" },
	]) {
		assert.throws(
			() => loadConfig({ ...env, ...bad }),
			(error: Error) => !error.message.includes("hunter2"),
		);
	}
});
