import { Client, Events, GatewayIntentBits } from "discord.js";
import { loadConfig } from "./config.ts";
import { Astropath, astropathCommand } from "./discord/astropath.ts";
import { consoleLog, errorFields } from "./log.ts";

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig(process.env);
const astropath = new Astropath(config, consoleLog);

const client = new Client({
	intents: [GatewayIntentBits.Guilds],
	// Bounds each edit to about 20s, so that an in-flight telemetry edit and the
	// final delivery both fit in the headroom left by the inference deadline.
	rest: { timeout: 10_000, retries: 1 },
});

client.once(Events.ClientReady, async (ready) => {
	console.log(`Authenticated as ${ready.user.tag}`);
	console.log(`Bot ID: ${ready.user.id}`);
	console.log(`Application ID ${ready.application.id}`);

	console.table(
		ready.guilds.cache.map((guild) => ({
			id: guild.id,
			name: guild.name,
		})),
	);

	try {
		const guild = await ready.guilds.fetch(config.guildId);
		await guild.commands.create(astropathCommand.toJSON());

		console.log(`Guild: ${guild.name}`);
		console.log(`Astropath online: ${ready.user.tag}`);
	} catch (error) {
		consoleLog("guild_init_failed", {
			guild_id: config.guildId,
			...errorFields(error),
		});
		process.exitCode = 1;
		await ready.destroy();
	}
});

client.on(Events.Error, (error) => {
	consoleLog("discord_client_error", errorFields(error));
});

client.on(Events.InteractionCreate, (interaction) => {
	if (!interaction.isChatInputCommand()) return;
	if (interaction.commandName !== astropathCommand.name) return;
	void astropath.handle(interaction);
});

let stopping = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
	if (stopping) return;
	stopping = true;
	consoleLog("shutdown_started", { signal });

	const grace = new Promise((resolve) =>
		setTimeout(resolve, SHUTDOWN_GRACE_MS),
	);
	await Promise.race([astropath.shutdown(), grace]);
	await client.destroy().catch(() => {});
	consoleLog("shutdown_completed");
	process.exit();
}

// `on`, not `once`: package runners often forward a second copy of the signal,
// which must not kill the process while it is cleaning up.
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
	await client.login(config.discordToken);
} catch (error) {
	consoleLog("login_failed", errorFields(error));
	process.exitCode = 1;
	await client.destroy();
}
