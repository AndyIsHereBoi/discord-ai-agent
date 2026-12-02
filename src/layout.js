import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from "discord.js";
import { getSetting, setSetting } from "./db.js";
import { availableModels, formatMoney, getActivePricing, parseModelKey } from "./config.js";
import { getCreateChatPersonality, getCreateChatModel, getDefaultModel, getModelSummary, getSystemPrompt } from "./settings.js";
import { getDefaultPersonalityName, listPersonalities } from "./personalities.js";
import { truncate } from "./util.js";

export const NAMES = {
  info: "info",
  newChatCategory: "── new chat ──",
  chatsCategory: "── chats ──",
  createChat: "create-chat",
  settings: "agent-settings",
  failedWeb: "failed-web",
};

const COMMANDS = [
  ["/search <query>", "Search past conversations"],
  ["/model", "View or change this chat's model"],
  ["/model default", "Set the default model for new chats"],
  ["/pricing", "View models, prices, and availability"],
  ["/pricing edit", "Edit a model's prices (writes MODELS.json)"],
  ["/chat", "Current chat info, tokens, and spend"],
  ["/web <query>", "Search the web"],
  ["/browse <url>", "Fetch a page as markdown"],
  ["/screenshot <url>", "Render a page and attach a screenshot"],
  ["/tools", "Toggle web tools for this chat"],
  ["/limits", "Check Brave search quota and rate limits"],
  ["/personality", "List, add, remove, or select personalities"],
  ["/new", "Create or restore the create-chat channel"],
  ["/archive", "Mark this chat as archived"],
  ["/delete", "Delete this chat"],
  ["/system prompt", "Edit the system prompt"],
  ["/settings", "Open the settings panel"],
];

const findChannel = (guild, name, type) =>
  guild.channels.cache.find((channel) => channel.name === name && channel.type === type) ?? null;

const ensureTopLevelText = async (guild, name, topic) => {
  let channel = findChannel(guild, name, ChannelType.GuildText);
  if (!channel) {
    channel = await guild.channels.create({ name, type: ChannelType.GuildText, topic });
  } else if (channel.parentId) {
    await channel.setParent(null, { lockPermissions: false }).catch(() => {});
  }
  return channel;
};

const ensureCategory = async (guild, name) => {
  let category = findChannel(guild, name, ChannelType.GuildCategory);
  if (!category) category = await guild.channels.create({ name, type: ChannelType.GuildCategory });
  return category;
};

export const ensureCreateChatChannel = async (guild, category) => {
  let channel = findChannel(guild, NAMES.createChat, ChannelType.GuildText);
  if (!channel) {
    channel = await guild.channels.create({
      name: NAMES.createChat,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: "Pick a model below, then send your first message to start a new chat.",
    });
  } else if (channel.parentId !== category.id) {
    await channel.setParent(category.id, { lockPermissions: false }).catch(() => {});
  }
  await channel.setPosition(0).catch(() => {});
  return channel;
};

const optionDescription = (modelKeyValue) => {
  const parsed = parseModelKey(modelKeyValue);
  if (!parsed) return "";
  const pricing = getActivePricing(parsed.providerId, parsed.modelId);
  if (!pricing) return "";
  const window = pricing.window ? ` (${pricing.window})` : "";
  return `${formatMoney(pricing.input, pricing.currency)} in / ${formatMoney(
    pricing.output,
    pricing.currency,
  )} out per 1M${window}`;
};

const buildCreatePayload = (conversation = null) => {
  const models = availableModels();
  const personalities = listPersonalities();
  const selected = conversation
    ? `${conversation.provider_id}/${conversation.model_id}`
    : getCreateChatModel();
  const selectedPersonality = conversation
    ? conversation.personality
    : getCreateChatPersonality();
  const personality = personalities.find((entry) => entry.id === selectedPersonality);
  const inChat = Boolean(conversation);
  const embed = new EmbedBuilder()
    .setTitle(inChat ? "Chat settings" : "Start a new chat")
    .setDescription(
      inChat
        ? "Changing these updates this chat immediately. The transcript and spend stay in SQLite."
        : "Choose a model and personality, then send your first message here. I'll name this channel, move it to **chats**, and keep the conversation in SQLite.\n\nUse `/pricing` to inspect prices and peak windows.",
    )
    .setColor(0x5865f2);

  if (selected) {
    embed.addFields({
      name: inChat ? "Current model" : "Selected model",
      value: getModelSummary(selected),
      inline: false,
    });
  }
  embed.addFields({
    name: inChat ? "Current personality" : "Selected personality",
    value: personality
      ? `**${personality.id}** — ${personality.description || personality.label}`
      : conversation?.personality
        ? `**${conversation.personality}** *(removed — falling back to default)*`
        : "No personalities configured",
    inline: false,
  });

  if (models.length === 0) {
    embed.addFields({
      name: "No models available",
      value: "Add at least one provider API key to `.env`, then restart. Check `/pricing` for details.",
    });
  }

  const components = [];
  if (models.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId("createchat:model")
      .setPlaceholder(inChat ? "Change this chat's model" : "Select a model for your next chat")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        models.slice(0, 25).map((model) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(truncate(`${model.providerLabel} · ${model.label}`, 100))
            .setValue(`${model.providerId}/${model.modelId}`)
            .setDescription(
              truncate(optionDescription(`${model.providerId}/${model.modelId}`), 100) || "Model",
            )
            .setDefault(`${model.providerId}/${model.modelId}` === selected),
        ),
      );
    components.push(new ActionRowBuilder().addComponents(select));
  }

  if (personalities.length > 0) {
    const personalitySelect = new StringSelectMenuBuilder()
      .setCustomId("createchat:personality")
      .setPlaceholder(inChat ? "Change this chat's personality" : "Select a personality for your next chat")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        personalities.slice(0, 25).map((entry) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(truncate(entry.label || entry.id, 100))
            .setValue(entry.id)
            .setDescription(truncate(entry.description || "No description", 100))
            .setDefault(entry.id === selectedPersonality),
        ),
      );
    components.push(new ActionRowBuilder().addComponents(personalitySelect));
  }

  return { embeds: [embed], components };
};

const buildSettingsPayload = () => {
  const prompt = getSystemPrompt();
  const embed = new EmbedBuilder()
    .setTitle("Agent settings")
    .setDescription(
      "Use the buttons below to edit the system prompt. Changes apply to every existing chat starting with its next message. Model defaults live in `/model default`.",
    )
    .addFields(
      { name: "Default model", value: getModelSummary(getDefaultModel()), inline: false },
      {
        name: "Default personality",
        value: getDefaultPersonalityName() ?? "None",
        inline: false,
      },
      { name: "System prompt", value: truncate(prompt, 1000), inline: false },
    )
    .setColor(0x2ecc71);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("settings:edit-prompt")
      .setLabel("Edit system prompt")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("settings:reset-prompt")
      .setLabel("Reset prompt")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("settings:select-model")
      .setLabel("Default model")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("settings:personality")
      .setLabel("Default personality")
      .setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
};

const buildInfoPayload = () => {
  const models = availableModels();
  const embed = new EmbedBuilder()
    .setTitle("Discord AI Agent")
    .setDescription(
      "A personal AI agent that lives in this server. Each channel is a chat. Chats, settings, and costs are stored in a local SQLite database — Discord is only the interface.",
    )
    .addFields(
      {
        name: "Commands",
        value: truncate(
          COMMANDS.map(([command, description]) => `\`${command}\` — ${description}`).join("\n"),
          1024,
        ),
      },
      {
        name: "Models",
        value: truncate(
          models.length > 0
            ? models
                .slice(0, 12)
                .map((model) => `• ${model.providerLabel} · ${model.label}`)
                .join("\n")
            : "None available — configure provider keys in `.env`.",
          1024,
        ),
      },
      {
        name: "How chats work",
        value:
          "Send a message in **#create-chat** to start. The channel is renamed to a short summary, moved to the top of **chats**, and a fresh #create-chat is created. Channel topics show spend, refreshed at most every 10 minutes.",
      },
    )
    .setFooter({ text: "Model prices are estimates from MODELS.json, not billed amounts." })
    .setColor(0x9b59b6);
  return { embeds: [embed] };
};

const ensurePanel = async ({ channel, key, build }) => {
  const existingId = getSetting(key);
  if (existingId) {
    const existing = await channel.messages.fetch(existingId).catch(() => null);
    if (existing) {
      await existing.edit(build()).catch(() => {});
      return existing;
    }
  }
  const message = await channel.send(build());
  setSetting(key, message.id);
  return message;
};

export const refreshCreateChatPanel = async (channel, conversation = null) =>
  ensurePanel({
    channel,
    key: `panel:${channel.id}`,
    build: () => buildCreatePayload(conversation),
  });

export const updateChatPanel = async (channel, conversation) => {
  const id = getSetting(`panel:${channel.id}`);
  if (!id) return null;
  const message = await channel.messages.fetch(id).catch(() => null);
  if (!message) return null;
  await message.edit(buildCreatePayload(conversation)).catch(() => {});
  return message;
};

export const refreshSettingsPanel = async (channel) =>
  ensurePanel({ channel, key: "panel:settings", build: buildSettingsPayload });

export const refreshInfoChannel = async (channel) => {
  const message = await ensurePanel({ channel, key: "panel:info", build: buildInfoPayload });
  await message.pin().catch(() => {});
  return message;
};

export const ensureLayout = async (guild) => {
  const infoChannel = await ensureTopLevelText(
    guild,
    NAMES.info,
    "Bot info and command reference.",
  );
  const settingsChannel = await ensureTopLevelText(
    guild,
    NAMES.settings,
    "Agent settings. Edit the system prompt and default model here.",
  );
  const failedWebChannel = await ensureTopLevelText(
    guild,
    NAMES.failedWeb,
    "Browser challenge pages and failed fetches.",
  );
  const newChatCategory = await ensureCategory(guild, NAMES.newChatCategory);
  const chatsCategory = await ensureCategory(guild, NAMES.chatsCategory);
  const createChatChannel = await ensureCreateChatChannel(guild, newChatCategory);

  setSetting("channel:info", infoChannel.id);
  setSetting("channel:settings", settingsChannel.id);
  setSetting("channel:failed-web", failedWebChannel.id);
  setSetting("category:new-chat", newChatCategory.id);
  setSetting("category:chats", chatsCategory.id);
  setSetting("channel:create-chat", createChatChannel.id);

  await guild.channels
    .setPositions([
      { channel: infoChannel.id, position: 0 },
      { channel: newChatCategory.id, position: 1 },
      { channel: chatsCategory.id, position: 2 },
      { channel: settingsChannel.id, position: 3 },
      { channel: failedWebChannel.id, position: 4 },
    ])
    .catch((error) => console.warn(`[positions] ${error.message}`));

  // Best effort: make #info read-only for regular members.
  await infoChannel
    .permissionOverwrites?.edit(guild.roles.everyone, { SendMessages: false })
    .catch(() => {});

  await refreshInfoChannel(infoChannel);
  await refreshSettingsPanel(settingsChannel);
  await refreshCreateChatPanel(createChatChannel);

  return { infoChannel, settingsChannel, failedWebChannel, newChatCategory, chatsCategory, createChatChannel };
};

export const refreshInfo = async (guild) => {
  const channel = findChannel(guild, NAMES.info, ChannelType.GuildText);
  if (channel) await refreshInfoChannel(channel);
};

export const getChatsCategory = async (guild) => {
  const id = getSetting("category:chats");
  const channel = id ? guild.channels.cache.get(id) : null;
  return channel ?? ensureCategory(guild, NAMES.chatsCategory);
};
