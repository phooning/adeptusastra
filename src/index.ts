import {
	AttachmentBuilder,
	Client,
	Events,
	GatewayIntentBits,
	SlashCommandBuilder,
} from "discord.js";

const client = new Client({
	intents: [GatewayIntentBits.Guilds],
});

function requireEnv(key: string): string {
  const value = process.env[key];

  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }

  return value;
}

const endpoint = requireEnv("LLAMA_URL");
const model = requireEnv("LLAMA_MODEL");

const ASTROPATH_RES = {
	OFFLINE: "ASTROPATH COMMUNICATIONS RELAY OFFLINE",
	FAILED: "ASTROPATH TRANSMISSION FAILED",
	BUSY: "ASTROPATH COMMUNICATIONS RELAY OCCUPIED",
};

const command = new SlashCommandBuilder()
	.setName("astropath")
	.setDescription("Transmit an inquiry to the Astropathic relay")
	.addStringOption((option) =>
		option
			.setName("prompt")
			.setDescription("Your transmission")
			.setRequired(true)
			.setMaxLength(4000),
	);

let busy = false;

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

	const guildId = process.env.DISCORD_GUILD_ID;

	try {
    if (!guildId) {
      throw new Error("No DISCORD_GUILD_ID provided.");
		}

		const guild = await ready.guilds.fetch(guildId);
		await guild.commands.create(command.toJSON());

		console.log(`Guild: ${guild.name}`);
		console.log(`Astropath online: ${ready.user.tag}`);
	} catch (error) {
		console.error(`Failed to initialize guild ${guildId}`);
		console.error(error);
		ready.destroy();
		process.exitCode = 1;
	}
});

client.on(Events.Error, (error) => {
	console.error("Discord client error:", error);
});

client.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isChatInputCommand()) return;
	if (interaction.commandName !== "astropath") return;

	if (busy) {
		await interaction.reply({
			content: ASTROPATH_RES.BUSY,
			ephemeral: true,
		});
		return;
	}

	busy = true;

	try {
		await interaction.reply({
			content: "⟐ ESTABLISHING ASTROPATHIC TRANSMISSION <a:astropath:EMOJI_ID>",
			allowedMentions: { parse: [] },
		});
		const prompt = interaction.options.getString("prompt", true);

		const health = await fetch(`${endpoint}/health`, {
			signal: AbortSignal.timeout(3000),
		}).catch(() => null);

		if (!health?.ok) {
			await interaction.editReply(ASTROPATH_RES.OFFLINE);
			return;
		}

		const response = await fetch(`${endpoint}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(process.env.LLAMA_API_KEY
					? {
							Authorization: `Bearer ${process.env.LLAMA_API_KEY}`,
						}
					: {}),
			},
			signal: AbortSignal.timeout(
				Number(process.env.LLAMA_TIMEOUT_MS ?? 600_000),
			),
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: prompt }],
				temperature: Number(process.env.LLAMA_TEMPERATURE ?? 0.7),
				max_tokens: Number(process.env.LLAMA_MAX_TOKENS ?? 8192),
				stream: false,
			}),
		});

		if (!response.ok) {
			if (response.status === 503) {
				await interaction.editReply(ASTROPATH_RES.OFFLINE);
				return;
			}
			throw new Error(`Inference HTTP ${response.status}`);
		}

		const data = await response.json();
		const choice = data.choices?.[0];
		const message = choice?.message;

		const output =
			typeof message?.content === "string" ? message.content.trim() : "";

		console.info("[ASTROPATH] Transmission received", {
			status: response.status,
			model: data.model,
			finishReason: choice?.finish_reason,
			completionTokens: data.usage?.completion_tokens,
			contentLength: message?.content?.length ?? 0,
			reasoningLength: message?.reasoning_content?.length ?? 0,
			tokensPerSecond: data.timings?.predicted_per_second,
			generationMs: data.timings?.predicted_ms,
		});

		if (!output) {
			console.warn("[ASTROPATH] Empty completion", {
				finishReason: choice?.finish_reason,
				messageKeys: Object.keys(message ?? {}),
				responseKeys: Object.keys(data),
			});

			throw new Error("Empty completion");
		}

		const allowedMentions = { parse: [] as never[] };

		if (output.length <= 2000) {
			await interaction.editReply({
				content: output,
				allowedMentions,
			});
		} else {
			await interaction.editReply({
				files: [
					new AttachmentBuilder(Buffer.from(output), {
						name: "transmission.md",
					}),
				],
				allowedMentions,
			});
		}
	} catch (error) {
		console.error(error);

		const message =
			error instanceof TypeError ? ASTROPATH_RES.OFFLINE : ASTROPATH_RES.FAILED;

		if (interaction.deferred || interaction.replied) {
			await interaction.editReply(message).catch(console.error);
		} else {
			await interaction.reply(message).catch(console.error);
		}
	} finally {
		busy = false;
	}
});

client.login(process.env.DISCORD_TOKEN);
