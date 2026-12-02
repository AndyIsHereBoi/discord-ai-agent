import { Client, GatewayIntentBits, Partials } from "discord.js";
import { env, paths, getDefaultModelKey, listModels } from "./config.js";
import { ensureLayout } from "./layout.js";
import { commandDefinitions } from "./commands.js";
import { handleInteraction } from "./interactions.js";
import { handleChatMessage, reconcileConversations, scheduleAllTopicUpdates } from "./chat.js";

if (!env.discordToken) {
  console.error("DISCORD_TOKEN is missing from .env");
  process.exit(1);
}
if (!env.guildId) {
  console.error("DISCORD_GUILD_ID is missing from .env");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

client.once("clientReady", async () => {
  console.log(`[bot] Logged in as ${client.user.tag}`);
  console.log(`[db] ${paths.database}`);

  const guild = await client.guilds.fetch(env.guildId).catch(() => null);
  if (!guild) {
    console.error(`[bot] Guild ${env.guildId} not found. Is the bot invited to it?`);
    process.exit(1);
  }

  console.log(`[bot] Guild: ${guild.name}`);
  const layout = await ensureLayout(guild);
  console.log(
    `[layout] #${layout.infoChannel.name}, #${layout.failedWebChannel.name}, ${layout.newChatCategory.name}, ${layout.chatsCategory.name}, #${layout.createChatChannel.name}`,
  );

  await guild.commands.set(commandDefinitions);
  console.log(`[commands] Registered ${commandDefinitions.length} commands in ${guild.name}`);

  await reconcileConversations(client, guild);
  await scheduleAllTopicUpdates(client);
  const models = listModels().filter((model) => model.available);
  console.log(
    `[models] Available: ${models.length ? models.map((m) => `${m.providerId}/${m.modelId}`).join(", ") : "none"}`,
  );
  console.log(`[models] Default: ${getDefaultModelKey() ?? "none"}`);

  client.user.setPresence({
    status: "online",
    activities: [{ name: "your chats", type: 3 }],
  });
});

client.on("messageCreate", (message) => {
  handleChatMessage(message).catch((error) => console.error("[message]", error));
});

client.on("interactionCreate", (interaction) => {
  handleInteraction(interaction).catch((error) => console.error("[interaction]", error));
});

client.on("error", (error) => console.error("[client]", error));
process.on("unhandledRejection", (error) => console.error("[unhandled]", error));

client.login(env.discordToken).catch((error) => {
  console.error("[login]", error.message);
  process.exit(1);
});
