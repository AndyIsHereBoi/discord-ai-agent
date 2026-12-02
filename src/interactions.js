import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import {
  formatMoney,
  getActivePricing,
  getModelInfo,
  listModels,
  availableModels,
  parseModelKey,
  toolsConfig,
  writePricingSnapshot,
} from "./config.js";
import {
  deleteConversation,
  clearPersonality,
  countApiUsageSince,
  getConversationByChannel,
  getMessageByDiscordId,
  getMessageCount,
  getModelSpendSince,
  getPrecedingUserMessage,
  getSetting,
  isLatestAssistantMessage,
  searchMessages,
  updateConversation,
} from "./db.js";
import {
  addPersonality,
  findPersonality,
  getDefaultPersonalityName,
  listPersonalities,
  removePersonality,
  resolvePersonality,
  setDefaultPersonality,
} from "./personalities.js";
import {
  getDefaultModel,
  getModelSummary,
  getSystemPrompt,
  setDefaultModel,
  setCreateChatModel,
  setCreateChatPersonality,
  setSystemPrompt,
} from "./settings.js";
import { createChatForCommand, retryAssistantResponse } from "./chat.js";
import { refreshInfo, refreshCreateChatPanel, refreshSettingsPanel, updateChatPanel } from "./layout.js";
import { browseUrl, getBraveQuota, getSearchStatus, screenshotUrl, webSearch } from "./tools.js";
import { stopTask } from "./tasks.js";
import { chunkMarkdown, suppressEmbeds, truncate } from "./util.js";

const ephemeral = { flags: MessageFlags.Ephemeral };
const MODEL_OPTION_LIMIT = 25;

const reply = (interaction, options) =>
  interaction.reply({ ...ephemeral, ...options, flags: MessageFlags.Ephemeral });

const requireConversation = (interaction) => {
  const conversation = getConversationByChannel(interaction.channelId);
  if (!conversation) {
    reply(interaction, {
      content: "This channel is not a chat yet. Send a message in `#create-chat` to start one.",
    });
    return null;
  }
  return conversation;
};

const modelSelectRow = (customId, selectedKey) => {
  const models = availableModels();
  if (models.length === 0) return null;
  const select = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder("Select a model")
    .addOptions(
      models.slice(0, MODEL_OPTION_LIMIT).map((model) => {
        const key = `${model.providerId}/${model.modelId}`;
        return new StringSelectMenuOptionBuilder()
          .setLabel(truncate(`${model.providerLabel} · ${model.label}`, 100))
          .setValue(key)
          .setDefault(key === selectedKey);
      }),
    );
  return new ActionRowBuilder().addComponents(select);
};

const modelEmbed = (conversation) => {
  const pricing = getActivePricing(conversation.provider_id, conversation.model_id);
  const info = getModelInfo(conversation.provider_id, conversation.model_id);
  return new EmbedBuilder()
    .setTitle("Current model")
    .setDescription(getModelSummary(`${conversation.provider_id}/${conversation.model_id}`))
    .addFields(
      {
        name: "Price now",
        value: pricing
          ? `${formatMoney(pricing.input, pricing.currency)} in / ${formatMoney(
              pricing.output,
              pricing.currency,
            )} out per 1M${pricing.window ? ` · ${pricing.window}` : ""}`
          : "Unknown",
      },
      { name: "Availability", value: info?.available ? "Available" : "Missing API key" },
    )
    .setColor(0x5865f2);
};

const refreshSettings = async (interaction) => {
  const id = getSetting("channel:settings");
  const channel = id ? await interaction.client.channels.fetch(id).catch(() => null) : null;
  if (channel) await refreshSettingsPanel(channel);
};

const refreshCreateChat = async (interaction) => {
  let channel = null;
  const id = getSetting("channel:create-chat");
  if (id) channel = await interaction.client.channels.fetch(id).catch(() => null);
  if (!channel) {
    channel = interaction.guild?.channels.cache.find((entry) => entry.name === "create-chat") ?? null;
  }
  if (channel) await refreshCreateChatPanel(channel).catch(() => {});
};

const openSystemPromptModal = async (interaction) => {
  const modal = new ModalBuilder().setCustomId("system:prompt").setTitle("System prompt");
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId("prompt")
        .setLabel("System prompt")
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(false)
        .setMaxLength(4000)
        .setValue(truncate(getSystemPrompt(), 4000)),
    ),
  );
  await interaction.showModal(modal);
};

const handleAutocomplete = async (interaction) => {
  const focused = interaction.options.getFocused(true);
  const query = String(focused.value ?? "").toLowerCase();

  if (focused.name === "name") {
    const choices = listPersonalities()
      .filter((personality) => !query || `${personality.id} ${personality.label}`.toLowerCase().includes(query))
      .slice(0, 25)
      .map((personality) => ({
        name: truncate(`${personality.id} — ${personality.description || personality.label}`, 100),
        value: personality.id,
      }));
    await interaction.respond(choices);
    return;
  }

  const models = focused.name === "model" ? listModels() : availableModels();
  const choices = models
    .map((model) => {
      const key = `${model.providerId}/${model.modelId}`;
      return {
        name: truncate(
          `${key} — ${model.providerLabel} ${model.label}${model.available ? "" : " (key missing)"}`,
          100,
        ),
        value: key,
        haystack: `${key} ${model.label} ${model.providerLabel}`.toLowerCase(),
      };
    })
    .filter((choice) => !query || choice.haystack.includes(query))
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
  await interaction.respond(choices);
};

const handleModelCommand = async (interaction) => {
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommand === "default") {
    const key = interaction.options.getString("model", true);
    try {
      setDefaultModel(key);
      await refreshSettings(interaction);
      await reply(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle("Default model updated")
            .setDescription(getModelSummary(getDefaultModel()))
            .setColor(0x2ecc71),
        ],
      });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (subcommand === "set") {
    const conversation = requireConversation(interaction);
    if (!conversation) return;
    const key = interaction.options.getString("model", true);
    const parsed = parseModelKey(key);
    const info = parsed ? getModelInfo(parsed.providerId, parsed.modelId) : null;
    if (!parsed || !info) {
      await reply(interaction, { content: "Unknown model. Pick one from autocomplete." });
      return;
    }
    if (!info.available) {
      await reply(interaction, {
        content: `**${info.providerLabel}** has no API key configured. Set \`${info.provider.apiKeyEnv}\` in \`.env\` and restart.`,
      });
      return;
    }
    updateConversation(conversation.id, {
      provider_id: parsed.providerId,
      model_id: parsed.modelId,
    });
    const updated = getConversationByChannel(interaction.channelId);
    await updateChatPanel(interaction.channel, updated);
    await reply(interaction, {
      content: `Model switched to **${info.providerLabel} · ${info.label}**.`,
      embeds: [modelEmbed(updated)],
    });
    return;
  }

  const conversation = getConversationByChannel(interaction.channelId);
  if (!conversation) {
    const models = availableModels();
    await reply(interaction, {
      embeds: [
        new EmbedBuilder()
          .setTitle("Available models")
          .setDescription(
            models.length > 0
              ? models.map((model) => `• \`${model.providerId}/${model.modelId}\` — ${model.label}`).join("\n")
              : "No providers are configured. Add an API key to `.env`.",
          )
          .setFooter({ text: "Use /model default <model> to set the default for new chats." })
          .setColor(0x5865f2),
      ],
    });
    return;
  }

  const row = modelSelectRow("chat:model", `${conversation.provider_id}/${conversation.model_id}`);
  await reply(interaction, {
    embeds: [modelEmbed(conversation)],
    components: row ? [row] : [],
  });
};

const handlePricingCommand = async (interaction) => {
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommand === "edit") {
    const key = interaction.options.getString("model", true);
    const parsed = parseModelKey(key);
    const info = parsed ? getModelInfo(parsed.providerId, parsed.modelId) : null;
    if (!parsed || !info) {
      await reply(interaction, { content: "Unknown model." });
      return;
    }
    const pricing = info.model.pricing ?? {};
    const peak = (pricing.windows ?? []).find((window) => /peak/i.test(window.label ?? ""));
    const modal = new ModalBuilder()
      .setCustomId(`pricing:edit:${parsed.providerId}:${parsed.modelId}`)
      .setTitle(truncate(`Pricing · ${info.label}`, 45));
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("pinput")
          .setLabel("Input price per 1M tokens")
          .setStyle(TextInputStyle.Short)
          .setValue(String(pricing.input ?? 0))
          .setRequired(true),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("poutput")
          .setLabel("Output price per 1M tokens")
          .setStyle(TextInputStyle.Short)
          .setValue(String(pricing.output ?? 0))
          .setRequired(true),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("pcache")
          .setLabel("Cache read price per 1M (optional)")
          .setStyle(TextInputStyle.Short)
          .setValue(pricing.cacheRead == null ? "" : String(pricing.cacheRead))
          .setRequired(false),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("ppeak")
          .setLabel("Peak multiplier (optional)")
          .setStyle(TextInputStyle.Short)
          .setValue(peak?.multiplier == null ? "" : String(peak.multiplier))
          .setRequired(false),
      ),
    );
    await interaction.showModal(modal);
    return;
  }

  const models = listModels();
  const providers = new Map();
  for (const model of models) {
    if (!providers.has(model.providerId)) {
      providers.set(model.providerId, { label: model.providerLabel, models: [] });
    }
    providers.get(model.providerId).models.push(model);
  }

  const fields = [...providers.entries()].map(([providerId, provider]) => {
    const available = provider.models.some((model) => model.available);
    const lines = provider.models.map((model) => {
      const pricing = getActivePricing(providerId, model.modelId);
      const window = pricing?.window ? ` *(${pricing.window})*` : "";
      return `• \`${providerId}/${model.modelId}\` — ${formatMoney(
        pricing?.input ?? 0,
        pricing?.currency ?? "USD",
      )} in / ${formatMoney(pricing?.output ?? 0, pricing?.currency ?? "USD")} out per 1M${window}`;
    });
    return {
      name: `${provider.label}${available ? "" : " — 🔒 missing API key"}`,
      value: truncate(lines.join("\n"), 1024),
      inline: false,
    };
  });

  if (fields.length === 0) fields.push({ name: "No models", value: "MODELS.json has no models." });
  const currency =
    models.length > 0
      ? getActivePricing(models[0].providerId, models[0].modelId)?.currency ?? "USD"
      : "USD";

  await reply(interaction, {
    embeds: [
      new EmbedBuilder()
        .setTitle("Model pricing")
        .setDescription(
          `Active prices from \`MODELS.json\` (time windows applied). Currency: ${currency}. Estimates only.\nEdit prices with \`/pricing edit\`.`,
        )
        .addFields(fields)
        .setColor(0xf1c40f),
    ],
  });
};

const handleChatCommand = async (interaction) => {
  const conversation = requireConversation(interaction);
  if (!conversation) return;
  const pricing = getActivePricing(conversation.provider_id, conversation.model_id);
  const embed = new EmbedBuilder()
    .setTitle(`#${conversation.title}`)
    .setURL(`https://discord.com/channels/${interaction.guildId}/${conversation.channel_id}`)
    .setDescription(conversation.description || "No description")
    .addFields(
      { name: "Model", value: getModelSummary(`${conversation.provider_id}/${conversation.model_id}`) },
      {
        name: "Personality",
        value: (() => {
          const personality = resolvePersonality(conversation.personality);
          return personality
            ? `${personality.id}${personality.fallback ? " (default fallback)" : ""}`
            : "None";
        })(),
        inline: true,
      },
      {
        name: "Spend",
        value: `${formatMoney(conversation.total_cost, pricing?.currency ?? "USD")} (exact)`,
        inline: true,
      },
      { name: "Messages", value: String(getMessageCount(conversation.id)), inline: true },
      {
        name: "Tokens",
        value: `${conversation.prompt_tokens.toLocaleString()} in / ${conversation.completion_tokens.toLocaleString()} out`,
        inline: true,
      },
      { name: "Web tools", value: conversation.tools_enabled ? "Enabled" : "Disabled", inline: true },
      { name: "Status", value: conversation.status, inline: true },
      {
        name: "Topic updated",
        value: conversation.topic_updated_at
          ? `<t:${Math.floor(Date.parse(conversation.topic_updated_at) / 1000)}:R>`
          : "Never",
        inline: true,
      },
    )
    .setFooter({ text: "Costs are estimates based on MODELS.json." })
    .setColor(0x3498db);
  await reply(interaction, { embeds: [embed] });
};

const handleSearchCommand = async (interaction) => {
  const query = interaction.options.getString("query", true);
  const results = searchMessages(query, 8);
  if (results.length === 0) {
    await reply(interaction, { content: `No messages found for **${query}**.` });
    return;
  }
  const lines = results.map((row) => {
    const link = `https://discord.com/channels/${interaction.guildId}/${row.channel_id}`;
    const snippet = String(row.snippet ?? "")
      .replace(/[[\]]/g, "")
      .replace(/\s+/g, " ")
      .slice(0, 160);
    return `**[${truncate(row.title, 40)}](${link})** — <t:${Math.floor(
      Date.parse(row.created_at) / 1000,
    )}:R>\n> ${snippet}`;
  });
  await reply(interaction, {
    embeds: [
      new EmbedBuilder()
        .setTitle(`Search results for “${truncate(query, 100)}”`)
        .setDescription(truncate(suppressEmbeds(lines.join("\n\n")), 4000))
        .setColor(0x1abc9c),
    ],
  });
};

const handleSystemCommand = async (interaction) => {
  const subcommand = interaction.options.getSubcommand(false);
  if (subcommand === "prompt") {
    await openSystemPromptModal(interaction);
    return;
  }
  await reply(interaction, { content: "Use `/system prompt`." });
};

const handleSettingsCommand = async (interaction) => {
  const id = getSetting("channel:settings");
  if (!id) {
    await reply(interaction, { content: "Settings channel not found. Restart the bot to rebuild it." });
    return;
  }
  await reply(interaction, {
    content: `Settings: <#${id}>\nDefault model: **${getModelSummary(getDefaultModel())}**`,
  });
};

const handleWebCommand = async (interaction) => {
  const query = interaction.options.getString("query", true);
  await interaction.deferReply().catch(() => {});
  try {
    const result = await webSearch(query);
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`🔍 Web results: ${truncate(query, 100)}`)
          .setDescription(truncate(suppressEmbeds(result.markdown), 4000) || "No results.")
          .setColor(0x00b0f4),
      ],
    });
  } catch (error) {
    await interaction.editReply({ content: `⚠️ ${error.message}` });
  }
};

const handleBrowseCommand = async (interaction) => {
  const url = interaction.options.getString("url", true);
  await interaction.deferReply().catch(() => {});
  try {
    await interaction.editReply("Rendering page…");
    const page = await browseUrl(url, {
      onProgress: (status) => {
        if (status === "challenge") {
          interaction.editReply("〰️ Waiting for browser check…").catch(() => {});
        }
      },
    });
    const body = `🌐 **${truncate(page.title, 200)}**\n${page.url}\n-# fetched via ${page.provider}\n\n${page.markdown}${
      page.truncated ? "\n\n_(truncated)_" : ""
    }`;
    const chunks = chunkMarkdown(suppressEmbeds(body), 1900);
    await interaction.editReply(chunks[0]);
    for (const chunk of chunks.slice(1, 6)) {
      await interaction.followUp(chunk);
    }
  } catch (error) {
    await interaction.editReply({ content: `⚠️ ${error.message}` });
  }
};

const handleScreenshotCommand = async (interaction) => {
  const url = interaction.options.getString("url", true);
  const fullPage = interaction.options.getBoolean("full_page") ?? false;
  await interaction.deferReply().catch(() => {});
  try {
    await interaction.editReply("Rendering page…");
    const shot = await screenshotUrl(url, {
      fullPage,
      onProgress: (status) => {
        if (status === "challenge") {
          interaction.editReply("〰️ Waiting for browser check…").catch(() => {});
        }
      },
    });
    const notes = [`${shot.blocked ? "⚠️ Bot challenge page" : "Rendered"} — ${shot.url}`];
    await interaction.editReply({
      content: notes.join("\n"),
      files: [{ attachment: shot.buffer, name: "page.jpg" }],
    });
  } catch (error) {
    await interaction.editReply({ content: `⚠️ ${error.message}` });
  }
};

const handlePersonalityCommand = async (interaction) => {
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === "list") {
    const personalities = listPersonalities();
    const defaultName = getDefaultPersonalityName();
    await reply(interaction, {
      embeds: [
        new EmbedBuilder()
          .setTitle("Personalities")
          .setDescription(
            personalities
              .map(
                (personality) =>
                  `• **${personality.id}**${personality.id === defaultName ? " *(default)*" : ""} — ${
                    personality.description || personality.label
                  }`,
              )
              .join("\n") || "No personalities configured.",
          )
          .setFooter({ text: "Use /personality use <name> for this chat, or /personality default <name>." })
          .setColor(0xe67e22),
      ],
    });
    return;
  }

  if (subcommand === "add") {
    const modal = new ModalBuilder().setCustomId("personality:add").setTitle("Add personality");
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("pname")
          .setLabel("Name")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(60),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("pdesc")
          .setLabel("Short description (optional)")
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(150),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("pprompt")
          .setLabel("Personality prompt")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(4000),
      ),
    );
    await interaction.showModal(modal);
    return;
  }

  const name = interaction.options.getString("name", true);
  const personality = findPersonality(name);
  if (!personality) {
    await reply(interaction, { content: `Unknown personality: **${name}**.` });
    return;
  }

  if (subcommand === "use") {
    const conversation = requireConversation(interaction);
    if (!conversation) return;
    updateConversation(conversation.id, { personality: personality.id });
    const updated = getConversationByChannel(interaction.channelId);
    await updateChatPanel(interaction.channel, updated);
    await reply(interaction, {
      content: `Personality for this chat set to **${personality.id}** (${personality.label}). Stored value: \`${updated?.personality ?? "none"}\`.`,
    });
    return;
  }

  if (subcommand === "default") {
    try {
      setDefaultPersonality(personality.id);
      await refreshSettings(interaction);
      await refreshCreateChat(interaction);
      await reply(interaction, { content: `Default personality set to **${personality.id}**.` });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (subcommand === "remove") {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`personality:remove:${personality.id}`)
        .setLabel("Remove personality")
        .setStyle(ButtonStyle.Danger),
    );
    await reply(interaction, {
      content: `Remove **${personality.id}**? Chats using it will fall back to the default personality.`,
      components: [row],
    });
  }
};

const handleLimitsCommand = async (interaction) => {
  const settings = toolsConfig().webSearch ?? {};
  if ((settings.provider ?? "brave") !== "brave") {
    await reply(interaction, {
      content: `Quota reporting is only implemented for Brave. Current search provider: **${settings.provider}**.`,
    });
    return;
  }

  await interaction.deferReply().catch(() => {});
  try {
    const quota = getBraveQuota();
    const status = getSearchStatus();

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const botSearches = countApiUsageSince("brave", "search", monthStart.toISOString());
    const credit = Number(settings.monthlyCreditUsd ?? 5);
    const pricePerThousand = Number(settings.costPerThousandUsd ?? 5);
    const perSearch = pricePerThousand / 1000;
    const estimatedCreditLeft = Math.max(0, credit - botSearches * perSearch);
    const estimatedLimit = perSearch > 0 ? Math.floor(credit / perSearch) : null;
    const oneMonthAgo = new Date(now);
    oneMonthAgo.setUTCMonth(oneMonthAgo.getUTCMonth() - 1);

    const nextMonthReset = Math.floor(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000,
    );
    const reset = `<t:${nextMonthReset}:F>`;

    const braveFields = [];
    if (quota.monthlyLimit != null && quota.monthlyLimit > 0) {
      braveFields.push({
        name: "Brave monthly quota",
        value: `${quota.monthlyRemaining ?? "?"} / ${quota.monthlyLimit} remaining (${
          quota.monthlyRemaining != null ? quota.monthlyLimit - quota.monthlyRemaining : "?"
        } used)`,
        inline: false,
      });
    }
    braveFields.push(
      { name: "Brave window reset", value: reset, inline: true },
      {
        name: "Bot-recorded searches",
        value: `${botSearches}${estimatedLimit != null ? ` / ~${estimatedLimit}` : ""} (UTC month)`,
        inline: true,
      },
      {
        name: "Estimated credit left",
        value: formatMoney(estimatedCreditLeft),
        inline: true,
      },
    );

    const content = [
      "**Brave Search** — this count covers only searches made by this bot; the Brave dashboard is authoritative.",
      status.exhausted ? "⚠️ Brave reports the spending limit as exhausted (HTTP 402)." : "",
      "**AI spend** — estimates from this bot's stored per-message costs, split by peak/off-peak; not billed amounts.",
      "`/limits` uses headers captured from real searches and never makes a probe request.",
    ]
      .filter(Boolean)
      .join("\n");

    const braveEmbed = new EmbedBuilder()
      .setTitle("Brave Search limits")
      .addFields(braveFields)
      .setColor(status.exhausted ? 0xe74c3c : 0x3498db);

    const spendByModel = new Map();
    for (const row of getModelSpendSince(oneMonthAgo.toISOString())) {
      const key = `${row.providerId}/${row.modelId}`;
      const entry = spendByModel.get(key) ?? { cost: 0, peak: 0, offPeak: 0, responses: 0 };
      entry.cost += row.cost;
      entry.responses += row.responses;
      if (row.priceWindow) entry.peak += row.cost;
      else entry.offPeak += row.cost;
      spendByModel.set(key, entry);
    }
    const models = listModels();
    const byProvider = new Map();
    for (const model of models) {
      if (!byProvider.has(model.providerId)) {
        byProvider.set(model.providerId, { label: model.providerLabel, models: [] });
      }
      byProvider.get(model.providerId).models.push(model);
    }

    const tree = [];
    for (const [providerId, provider] of byProvider) {
      tree.push(`**${provider.label}**`);
      provider.models.forEach((model, index) => {
        const lastModel = index === provider.models.length - 1;
        const branch = lastModel ? "└─" : "├─";
        const child = lastModel ? "   " : "│  ";
        const pricing = model.pricing ?? {};
        const currency = pricing.currency ?? "USD";
        const spend = spendByModel.get(`${providerId}/${model.modelId}`);
        tree.push(`${branch} **${model.label}**`);
        tree.push(
          `${child}├─ Spend since <t:${Math.floor(oneMonthAgo.getTime() / 1000)}:D>: ${formatMoney(
            spend?.cost ?? 0,
            currency,
          )}`,
        );
        tree.push(`${child}├─ Off-peak: ${formatMoney(spend?.offPeak ?? 0, currency)}`);
        tree.push(`${child}└─ Peak: ${formatMoney(spend?.peak ?? 0, currency)}`);
      });
    }

    const aiEmbed = new EmbedBuilder()
      .setTitle("AI spend by model")
      .setDescription(
        truncate(tree.length > 0 ? tree.join("\n") : "No models configured in `MODELS.json`.", 4000),
      )
      .setColor(0x9b59b6);

    await interaction.editReply({ content, embeds: [braveEmbed, aiEmbed] });
  } catch (error) {
    await interaction.editReply({ content: `⚠️ ${error.message}` });
  }
};

const handleToolsCommand = async (interaction) => {
  const conversation = requireConversation(interaction);
  if (!conversation) return;
  const enabled = !conversation.tools_enabled;
  updateConversation(conversation.id, { tools_enabled: enabled ? 1 : 0 });
  await reply(interaction, { content: `Web tools are now **${enabled ? "enabled" : "disabled"}** for this chat.` });
};

const handleDeleteCommand = async (interaction) => {
  const conversation = requireConversation(interaction);
  if (!conversation) return;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`deleteconfirm:${conversation.id}`)
      .setLabel("Delete forever")
      .setStyle(ButtonStyle.Danger),
  );
  await reply(interaction, {
    content: `Delete **#${conversation.title}** and its database record? This cannot be undone.`,
    components: [row],
  });
};

const handleCommand = async (interaction) => {
  const { commandName } = interaction;
  switch (commandName) {
    case "model":
      await handleModelCommand(interaction);
      break;
    case "pricing":
      await handlePricingCommand(interaction);
      break;
    case "search":
      await handleSearchCommand(interaction);
      break;
    case "chat":
      await handleChatCommand(interaction);
      break;
    case "system":
      await handleSystemCommand(interaction);
      break;
    case "settings":
      await handleSettingsCommand(interaction);
      break;
    case "web":
      await handleWebCommand(interaction);
      break;
    case "browse":
      await handleBrowseCommand(interaction);
      break;
    case "screenshot":
      await handleScreenshotCommand(interaction);
      break;
    case "tools":
      await handleToolsCommand(interaction);
      break;
    case "limits":
      await handleLimitsCommand(interaction);
      break;
    case "personality":
      await handlePersonalityCommand(interaction);
      break;
    case "delete":
      await handleDeleteCommand(interaction);
      break;
    case "archive": {
      const conversation = requireConversation(interaction);
      if (!conversation) return;
      updateConversation(conversation.id, { status: "archived" });
      await reply(interaction, { content: `Archived **#${conversation.title}**. It stays searchable.` });
      break;
    }
    case "new": {
      try {
        const channel = await createChatForCommand(interaction.guild);
        await reply(interaction, { content: `Ready: <#${channel.id}>` });
      } catch (error) {
        await reply(interaction, { content: `⚠️ ${error.message}` });
      }
      break;
    }
    default:
      await reply(interaction, { content: "Unknown command." });
  }
};

const handleSelect = async (interaction) => {
  if (interaction.customId === "createchat:model") {
    const key = interaction.values[0];
    try {
      const conversation = getConversationByChannel(interaction.channelId);
      if (conversation) {
        const parsed = parseModelKey(key);
        const info = parsed ? getModelInfo(parsed.providerId, parsed.modelId) : null;
        if (!parsed || !info?.available) throw new Error("That model is not available.");
        updateConversation(conversation.id, {
          provider_id: parsed.providerId,
          model_id: parsed.modelId,
        });
        const updated = getConversationByChannel(interaction.channelId);
        await updateChatPanel(interaction.channel, updated);
        await reply(interaction, {
          content: `This chat's model is now **${info.providerLabel} · ${info.label}**.`,
        });
      } else {
        setCreateChatModel(key);
        await refreshCreateChatPanel(interaction.channel);
        await reply(interaction, {
          content: `Model set to **${getModelSummary(key)}** for the next chat.`,
        });
      }
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (interaction.customId === "createchat:personality") {
    const name = interaction.values[0];
    try {
      const conversation = getConversationByChannel(interaction.channelId);
      if (conversation) {
        const personality = findPersonality(name);
        if (!personality) throw new Error(`Unknown personality: ${name}`);
        updateConversation(conversation.id, { personality: personality.id });
        const updated = getConversationByChannel(interaction.channelId);
        await updateChatPanel(interaction.channel, updated);
        await reply(interaction, {
          content: `This chat's personality is now **${personality.id}** (${personality.label}).`,
        });
      } else {
        setCreateChatPersonality(name);
        await refreshCreateChatPanel(interaction.channel);
        await reply(interaction, {
          content: `Personality for the next chat set to **${name}**.`,
        });
      }
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (interaction.customId === "chat:model") {
    const conversation = requireConversation(interaction);
    if (!conversation) return;
    const key = interaction.values[0];
    const parsed = parseModelKey(key);
    const info = parsed ? getModelInfo(parsed.providerId, parsed.modelId) : null;
    if (!parsed || !info?.available) {
      await reply(interaction, { content: "That model is not available." });
      return;
    }
    updateConversation(conversation.id, { provider_id: parsed.providerId, model_id: parsed.modelId });
    const updated = getConversationByChannel(interaction.channelId);
    await updateChatPanel(interaction.channel, updated);
    await reply(interaction, { content: `Model switched to **${info.providerLabel} · ${info.label}**.`, embeds: [modelEmbed(updated)] });
    return;
  }

  if (interaction.customId === "settings:personality-select") {
    const name = interaction.values[0];
    try {
      setDefaultPersonality(name);
      await refreshSettings(interaction);
      await refreshCreateChat(interaction);
      await reply(interaction, { content: `Default personality set to **${name}**.` });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (interaction.customId === "settings:model-select") {
    const key = interaction.values[0];
    try {
      setDefaultModel(key);
      await refreshSettings(interaction);
      await reply(interaction, { content: `Default model set to **${getModelSummary(key)}**.` });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
  }
};

const handleButton = async (interaction) => {
  if (interaction.customId.startsWith("stop:")) {
    const channelId = interaction.customId.slice("stop:".length);
    const stopped = await stopTask(channelId);
    await reply(interaction, {
      content: stopped ? "Response cancelled." : "Nothing is running in this channel.",
    });
    return;
  }

  if (interaction.customId.startsWith("retry:")) {
    const messageId = interaction.customId.slice("retry:".length);
    const conversation = requireConversation(interaction);
    if (!conversation) return;
    if (!isLatestAssistantMessage(conversation.id, messageId)) {
      await reply(interaction, {
        content: "Only the most recent AI reply can be retried.",
      });
      return;
    }
    const assistantRow = getMessageByDiscordId(conversation.id, messageId);
    if (!assistantRow) {
      await reply(interaction, { content: "I couldn't find the stored message to retry." });
      return;
    }
    const userRow = getPrecedingUserMessage(conversation.id, assistantRow.id);
    if (!userRow) {
      await reply(interaction, { content: "I couldn't find the original prompt for this reply." });
      return;
    }
    await retryAssistantResponse({ interaction, conversation, assistantRow, userRow });
    return;
  }

  if (interaction.customId === "settings:edit-prompt") {
    await openSystemPromptModal(interaction);
    return;
  }
  if (interaction.customId === "settings:reset-prompt") {
    setSystemPrompt(null);
    await refreshSettings(interaction);
    await reply(interaction, { content: "System prompt reset to the default." });
    return;
  }
  if (interaction.customId === "settings:select-model") {
    const row = modelSelectRow("settings:model-select", getDefaultModel());
    await reply(interaction, {
      content: "Choose the default model for new chats:",
      components: row ? [row] : [],
    });
    return;
  }
  if (interaction.customId === "settings:personality") {
    const personalities = listPersonalities();
    if (personalities.length === 0) {
      await reply(interaction, { content: "No personalities configured." });
      return;
    }
    const select = new StringSelectMenuBuilder()
      .setCustomId("settings:personality-select")
      .setPlaceholder("Choose the default personality")
      .addOptions(
        personalities.slice(0, 25).map((personality) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(truncate(personality.label || personality.id, 100))
            .setDescription(truncate(personality.description || "No description", 100))
            .setValue(personality.id)
            .setDefault(personality.id === getDefaultPersonalityName()),
        ),
      );
    await reply(interaction, {
      content: "Choose the default personality for new chats:",
      components: [new ActionRowBuilder().addComponents(select)],
    });
    return;
  }
  if (interaction.customId.startsWith("personality:remove:")) {
    const name = interaction.customId.slice("personality:remove:".length);
    try {
      const result = removePersonality(name);
      clearPersonality(result.removed);
      await refreshSettings(interaction);
      await refreshCreateChat(interaction);
      const updated = getConversationByChannel(interaction.channelId);
      if (updated) await updateChatPanel(interaction.channel, updated);
      await reply(interaction, {
        content: `Removed **${result.removed}**. Default is now **${result.default}**; chats using it fall back automatically.`,
      });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }
  if (interaction.customId.startsWith("deleteconfirm:")) {
    const id = Number(interaction.customId.split(":")[1]);
    const conversation = getConversationByChannel(interaction.channelId);
    if (!conversation || conversation.id !== id) {
      await reply(interaction, { content: "That chat no longer matches." });
      return;
    }
    const channel = interaction.channel;
    deleteConversation(id);
    await interaction.update({ content: "Deleted. This channel is being removed.", embeds: [], components: [] });
    await channel.delete().catch((error) => console.warn(`[delete] ${error.message}`));
  }
};

const handleModal = async (interaction) => {
  if (interaction.customId === "personality:add") {
    const name = interaction.fields.getTextInputValue("pname");
    const description = interaction.fields.getTextInputValue("pdesc");
    const prompt = interaction.fields.getTextInputValue("pprompt");
    try {
      const id = addPersonality({ name, description, prompt });
      await refreshSettings(interaction);
      await refreshCreateChat(interaction);
      const current = getConversationByChannel(interaction.channelId);
      if (current) await updateChatPanel(interaction.channel, current);
      await reply(interaction, {
        content: `Added personality **${id}** to \`personalities.json\`.`,
      });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
    return;
  }

  if (interaction.customId === "system:prompt") {
    setSystemPrompt(interaction.fields.getTextInputValue("prompt"));
    await refreshSettings(interaction);
    await reply(interaction, {
      content:
        "System prompt saved. It applies to every existing chat starting with its next message; a reply already in progress keeps the prompt it started with.",
    });
    return;
  }

  if (interaction.customId.startsWith("pricing:edit:")) {
    const [, , providerId, modelId] = interaction.customId.split(":");
    const input = interaction.fields.getTextInputValue("pinput").trim();
    const output = interaction.fields.getTextInputValue("poutput").trim();
    const cache = interaction.fields.getTextInputValue("pcache").trim();
    const peak = interaction.fields.getTextInputValue("ppeak").trim();
    const numbers = { input: Number(input), output: Number(output) };
    if (
      !Number.isFinite(numbers.input) ||
      !Number.isFinite(numbers.output) ||
      numbers.input < 0 ||
      numbers.output < 0
    ) {
      await reply(interaction, { content: "Input and output prices must be non-negative numbers." });
      return;
    }
    try {
      writePricingSnapshot({
        providerId,
        modelId,
        input: numbers.input,
        output: numbers.output,
        cacheRead: cache === "" ? null : Number(cache),
        peakMultiplier: peak === "" ? null : Number(peak),
      });
      await refreshInfo(interaction.guild).catch(() => {});
      await reply(interaction, {
        content: `Updated pricing for **${providerId}/${modelId}** in \`MODELS.json\`. New costs apply to future messages.`,
      });
    } catch (error) {
      await reply(interaction, { content: `⚠️ ${error.message}` });
    }
  }
};

export const handleInteraction = async (interaction) => {  try {
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }
    if (interaction.isChatInputCommand()) {
      await handleCommand(interaction);
      return;
    }
    if (interaction.isStringSelectMenu()) {
      await handleSelect(interaction);
      return;
    }
    if (interaction.isButton()) {
      await handleButton(interaction);
      return;
    }
    if (interaction.isModalSubmit()) {
      await handleModal(interaction);
    }
  } catch (error) {
    console.error("[interaction]", error);
    const payload = { content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
};
