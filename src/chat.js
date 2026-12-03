import { ChannelType, MessageFlags } from "discord.js";
import {
  calculateCost,
  formatMoney,
  getActivePricing,
  getModelInfo,
  parseModelKey,
} from "./config.js";
import {
  addMessage,
  createConversation,
  deleteMessage,
  getConversationByChannel,
  getConversationById,
  getLatestAssistantMessage,
  getMessagesBefore,
  getPrecedingUserMessage,
  getRecentMessages,
  getSetting,
  listConversations,
  setDiscordMessageId,
  setDiscordMessageIds,
  setTopicUpdated,
  touchConversation,
  updateConversation,
} from "./db.js";
import { runAgent, generateChatMeta } from "./agent.js";
import { attachSpinner, initialLoadingContent, retryRow } from "./loading.js";
import { finishTask, setCancelHandler, startTask } from "./tasks.js";
import {
  ensureCreateChatChannel,
  getChatsCategory,
  NAMES,
  refreshCreateChatPanel,
  updateChatPanel,
} from "./layout.js";
import { getCreateChatModel, getCreateChatPersonality, getSystemPromptWithContext } from "./settings.js";
import { personalityPrompt } from "./personalities.js";
import {
  chunkMarkdown,
  cleanDescription,
  fallbackSummary,
  sanitizeChannelName,
  suppressEmbeds,
  truncate,
} from "./util.js";

const TOPIC_INTERVAL_MS = 10 * 60 * 1000;
const topicTimers = new Map();

const sendFailedWeb = async (client, { url, title, screenshot }) => {
  const id = getSetting("channel:failed-web");
  if (!id) return;
  const channel = client.channels.cache.get(id) ?? (await client.channels.fetch(id).catch(() => null));
  if (!channel) return;
  const content = `${title ? `**${truncate(title, 120)}**\n` : ""}Failed to browse: <${url}>`;
  await channel
    .send({
      content: suppressEmbeds(content),
      files: screenshot ? [{ attachment: screenshot, name: "challenge.jpg" }] : [],
    })
    .catch((error) => console.warn(`[failed-web] ${error.message}`));
};

const notifyAlreadyRunning = async (message) => {
  const attachmentLinks = [...message.attachments.values()].map((attachment) => `<${attachment.url}>`);
  const dmText = [
    "Your message wasn't processed because a response is already running in that channel.",
    "Here it is so you can copy it again:",
    "",
    message.content || "(no text)",
    ...(attachmentLinks.length > 0 ? ["", "Attachments:", ...attachmentLinks] : []),
  ].join("\n");

  let dmSent = false;
  try {
    for (const chunk of chunkMarkdown(suppressEmbeds(dmText), 1900)) {
      await message.author.send(chunk);
    }
    dmSent = true;
  } catch {
    dmSent = false;
  }

  if (dmSent) await message.delete().catch(() => {});

  const notice = await message.channel
    .send(
      dmSent
        ? "A response is already running in this channel. I DM'd your message back to you."
        : "A response is already running in this channel. I couldn't DM you, so your message was left in place.",
    )
    .catch(() => null);

  if (notice) {
    const timer = setTimeout(() => notice.delete().catch(() => {}), 5_000);
    timer.unref?.();
  }
};

const collectImages = async (attachments) => {
  const images = [];
  for (const attachment of attachments.values()) {
    if (images.length >= 4) break;
    const isImage =
      attachment.contentType?.startsWith("image/") ||
      /\.(png|jpe?g|gif|webp)$/i.test(attachment.name ?? "");
    if (!isImage || attachment.size > 10 * 1024 * 1024) continue;
    const response = await fetch(attachment.url).catch(() => null);
    if (!response?.ok) continue;
    const buffer = Buffer.from(await response.arrayBuffer());
    const mediaType = attachment.contentType?.startsWith("image/")
      ? attachment.contentType
      : "image/png";
    images.push({
      name: attachment.name,
      dataUrl: `data:${mediaType};base64,${buffer.toString("base64")}`,
    });
  }
  return images;
};

const setTopic = async (channel, conversation) => {
  const description = conversation.description || "New chat";
  const spend = formatMoney(conversation.total_cost);
  await channel
    .setTopic(`${spend} spent · ${truncate(description, 190)}`)
    .catch((error) => console.warn(`[topic] ${channel.id}: ${error.message}`));
  setTopicUpdated(conversation.id);
};

export const moveToTop = async (channel, guild) => {
  try {
    const category = await getChatsCategory(guild);
    if (channel.parentId !== category.id) {
      await channel.setParent(category.id, { lockPermissions: false });
    }
    await channel.setPosition(0);
  } catch (error) {
    console.warn(`[order] ${channel.id}: ${error.message}`);
  }
};

export const scheduleTopicUpdate = async (channel, conversationId) => {
  if (topicTimers.has(channel.id)) clearTimeout(topicTimers.get(channel.id));
  const conversation = getConversationById(conversationId);
  if (!conversation) return;
  const last = conversation.topic_updated_at ? Date.parse(conversation.topic_updated_at) : 0;
  const wait = Math.max(0, last + TOPIC_INTERVAL_MS - Date.now());
  if (wait === 0) {
    await setTopic(channel, conversation);
    return;
  }
  const timer = setTimeout(async () => {
    topicTimers.delete(channel.id);
    const latest = getConversationById(conversationId);
    if (latest && latest.status !== "deleted") {
      await setTopic(channel, latest);
    }
  }, wait);
  timer.unref?.();
  topicTimers.set(channel.id, timer);
};

export const scheduleAllTopicUpdates = async (client) => {
  for (const conversation of listConversations()) {
    const channel = await client.channels.fetch(conversation.channel_id).catch(() => null);
    if (channel?.type === ChannelType.GuildText) {
      await scheduleTopicUpdate(channel, conversation.id);
    }
  }
};

export const reconcileConversations = async (client, guild) => {
  const category = await getChatsCategory(guild);
  const conversations = listConversations().filter((conversation) => conversation.status !== "deleted");
  const positions = [];

  for (const conversation of conversations) {
    let channel = await client.channels.fetch(conversation.channel_id).catch(() => null);
    if (channel?.guildId !== guild.id || channel?.type !== ChannelType.GuildText) {
      channel = await guild.channels
        .create({
          name: sanitizeChannelName(conversation.title),
          type: ChannelType.GuildText,
          parent: category.id,
          topic: `${formatMoney(conversation.total_cost)} spent · ${truncate(
            conversation.description || "Restored chat",
            190,
          )}`,
        })
        .catch((error) => {
          console.warn(`[restore] ${conversation.title}: ${error.message}`);
          return null;
        });
      if (!channel) continue;
      updateConversation(conversation.id, { channel_id: channel.id });
      setTopicUpdated(conversation.id);
      await channel
        .send("This chat was restored from the local database. History remains available to the agent and `/search`.")
        .catch(() => {});
      console.log(`[restore] recreated #${channel.name} for conversation ${conversation.id}`);
    } else if (channel.parentId !== category.id) {
      await channel.setParent(category.id, { lockPermissions: false }).catch(() => {});
    }
    await updateChatPanel(channel, conversation);
    positions.push({ channel: channel.id, position: positions.length });
  }

  if (positions.length > 0) {
    await guild.channels
      .setPositions(positions)
      .catch((error) => console.warn(`[positions] ${error.message}`));
  }
};

const findNewChatCategory = (guild) => guild.channels.cache.find((channel) => channel.name === NAMES.newChatCategory) ?? null;

const startCreateChat = async ({ message, content, images }) => {
  const selectedKey = getCreateChatModel();
  const parsed = parseModelKey(selectedKey);
  if (!parsed) {
    await message.reply("No model is available. Add a provider key to `.env` and restart the bot.");
    return;
  }

  const meta = await generateChatMeta({
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    userContent: content || "Image conversation",
  });

  const title = sanitizeChannelName(meta.title || fallbackSummary(content));
  const description = cleanDescription(meta.description || content || "Image conversation");

  const conversationId = createConversation({
    title,
    description,
    channelId: message.channel.id,
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    personality: getCreateChatPersonality(),
    toolsEnabled: true,
  });

  const conversation = getConversationById(conversationId);
  const channel = message.channel;
  const guild = message.guild;

  await channel.setName(title).catch((error) => console.warn(`[rename] ${error.message}`));
  await setTopic(channel, conversation);
  await moveToTop(channel, guild);
  await updateChatPanel(channel, conversation);

  const category = findNewChatCategory(guild);
  if (category) {
    const createChannel = await ensureCreateChatChannel(guild, category);
    await refreshCreateChatPanel(createChannel);
  }

  return processTurn({ message, conversation, content, images });
};

const rowsToHistory = (rows) => {
  const result = [];
  for (const row of rows) {
    if (row.status === "cancelled") continue;
    if (row.role === "assistant" && row.tool_history) {
      let calls = [];
      try {
        calls = JSON.parse(row.tool_history);
      } catch {
        calls = [];
      }
      if (Array.isArray(calls) && calls.length > 0) {
        result.push({
          role: "assistant",
          content: null,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments ?? "{}" },
          })),
        });
        for (const call of calls) {
          result.push({
            role: "tool",
            tool_call_id: call.id,
            content: String(call.result ?? call.summary ?? "Tool completed."),
          });
        }
      }
    }
    if ((row.role === "user" || row.role === "assistant") && row.content?.trim()) {
      result.push({ role: row.role, content: row.content });
    }
  }
  return result;
};

const buildHistory = (conversationId) => rowsToHistory(getRecentMessages(conversationId, 24));

const processTurn = async ({ message, conversation, content, images }) => {
  const model = getModelInfo(conversation.provider_id, conversation.model_id);
  if (!model?.available) {
    await message.reply(
      `The model for this chat (**${conversation.provider_id}/${conversation.model_id}**) is no longer available. Use \`/model\` to pick another.`,
    );
    return;
  }

  const controller = new AbortController();
  if (!startTask(message.channel.id, { controller, kind: "prompt" })) {
    await notifyAlreadyRunning(message);
    return;
  }

  let spinner = null;
  let placeholder = null;
  let userMessageId = null;
  let cancelled = false;

  try {
    // 1. Persist the user's message before prompting.
    const history = buildHistory(conversation.id);
    userMessageId = addMessage({
      conversationId: conversation.id,
      role: "user",
      content: content || "(image message)",
      attachments: images.map((image) => ({ name: image.name })),
    });
    touchConversation({ conversationId: conversation.id });
    moveToTop(message.channel, message.guild);

    const personality = personalityPrompt(conversation.personality);
    console.log(
      `[chat] ${conversation.title}: personality=${conversation.personality ?? "default"}`,
    );

    // 2. Start prompting before the loading message is sent.
    const agentPromise = runAgent({
      providerId: conversation.provider_id,
      modelId: conversation.model_id,
      systemPrompt: getSystemPromptWithContext(),
      personalitySystemPrompt: personality
        ? `${personality}\n\nAdopt this personality completely for this conversation. It replaces any conflicting tone or style instructions from the system prompt above.`
        : "",
      history,
      userContent: content,
      images,
      toolsEnabled: Boolean(conversation.tools_enabled),
      signal: controller.signal,
      onToolStart: async ({ id, name, args }) => spinner?.addTool(id, name, args),
      onToolEnd: async ({ id, success }) => spinner?.endTool(id, success),
      onToolProgress: async ({ id, status }) => spinner?.setToolProgress(id, status),
      onToolChallenge: async (challenge) => sendFailedWeb(message.client, challenge),
    });
    agentPromise.catch(() => {});

    // 3. Send the loading message with Stop, then edit it into the answer.
    placeholder = await message.channel.send(initialLoadingContent()).catch(() => null);
    if (placeholder) {
      spinner = await attachSpinner(placeholder, message.channel.id);
      setCancelHandler(message.channel.id, async () => {
        if (cancelled) return;
        cancelled = true;
        await spinner.cancel();
        if (userMessageId && placeholder) {
          addMessage({
            conversationId: conversation.id,
            role: "assistant",
            content: "Reply cancelled.",
            status: "cancelled",
            discordMessageId: placeholder.id,
          });
        }
      });
    }

    const result = await agentPromise;
    const pricing = getActivePricing(conversation.provider_id, conversation.model_id);
    const cost = calculateCost({
      pricing,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
    });

    const body = result.content;
    const previous = getLatestAssistantMessage(conversation.id);
    const assistantId = addMessage({
      conversationId: conversation.id,
      role: "assistant",
      content: body,
      toolCalls: result.toolCalls,
      toolHistory: result.toolCalls,
      sources: result.sources,
      discordMessageId: placeholder?.id ?? null,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
      unitPriceInput: pricing?.input ?? null,
      unitPriceOutput: pricing?.output ?? null,
      priceWindow: pricing?.window ?? null,
      cost,
    });
    touchConversation({
      conversationId: conversation.id,
      cost,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
    });

    const chunks = chunkMarkdown(
      suppressEmbeds(`${spinner?.toolSummary() ? `${spinner.toolSummary()}\n\n` : ""}${body}`),
      1900,
    );
    const replyMessageIds = [];
    if (spinner) {
      await spinner.finish(chunks[0], { retry: chunks.length === 1 });
      replyMessageIds.push(placeholder.id);
    } else if (placeholder) {
      await placeholder.edit(chunks[0]).catch(() => {});
      replyMessageIds.push(placeholder.id);
    } else {
      const sent = await message.channel.send(chunks[0]);
      replyMessageIds.push(sent.id);
    }
    for (let index = 1; index < chunks.length; index += 1) {
      const sent = await message.channel.send(chunks[index]);
      replyMessageIds.push(sent.id);
      if (index === chunks.length - 1 && assistantId) {
        await sent.edit({ components: [retryRow(sent.id)] }).catch(() => {});
        setDiscordMessageId(assistantId, sent.id);
      }
    }
    if (assistantId && replyMessageIds.length > 0) {
      setDiscordMessageIds(assistantId, replyMessageIds);
    }
    // The reply is delivered; release the channel before any cleanup that could stall.
    finishTask(message.channel.id);

    if (previous?.discord_message_id && previous.discord_message_id !== placeholder?.id) {
      const old = await message.channel.messages
        .fetch(previous.discord_message_id)
        .catch(() => null);
      if (old) await old.edit({ components: [] }).catch(() => {});
    }

    const latest = getConversationById(conversation.id);
    if (latest) {
      const firstTurn = conversation.prompt_tokens === 0 && conversation.completion_tokens === 0;
      if (firstTurn) setTopic(message.channel, latest).catch(() => {});
      else scheduleTopicUpdate(message.channel, latest.id).catch(() => {});
    }
  } catch (error) {
    const stopped = controller.signal.aborted || error.name === "AbortError";
    if (stopped) {
      console.log(`[chat] ${conversation.title}: stopped`);
      if (!cancelled) {
        if (spinner) await spinner.cancel();
        else if (placeholder) await placeholder.edit("-# Reply cancelled.").catch(() => {});
        else await message.channel.send("-# Reply cancelled.").catch(() => {});
      }
    } else {
      console.error("[chat]", error);
      const text = suppressEmbeds(`⚠️ ${error.message}`);
      if (spinner) await spinner.fail(text);
      else if (placeholder) await placeholder.edit(truncate(text, 1900)).catch(() => {});
      else await message.channel.send(truncate(text, 1900)).catch(() => {});
    }
  } finally {
    finishTask(message.channel.id);
  }
};

export const retryAssistantResponse = async ({ interaction, conversation, assistantRow, userRow }) => {
  const channel = interaction.channel;
  const interactionMessage = interaction.message;
  let storedIds = [];
  try {
    storedIds = JSON.parse(assistantRow.discord_message_ids || "[]");
  } catch {
    storedIds = [];
  }
  if (!Array.isArray(storedIds) || storedIds.length === 0) {
    storedIds = [assistantRow.discord_message_id || interactionMessage.id];
  }
  const targetId = storedIds[0] || interactionMessage.id;
  const message = (await channel.messages.fetch(targetId).catch(() => null)) ?? interactionMessage;
  const extraIds = storedIds.slice(1).filter((id) => id !== message.id);
  const controller = new AbortController();

  if (!startTask(channel.id, { controller, kind: "retry", messageId: message.id })) {
    await interaction
      .reply({ content: "A response is already running in this channel.", flags: MessageFlags.Ephemeral })
      .catch(() => {});
    return;
  }

  await interaction.deferUpdate().catch(() => {});

  let spinner = null;
  let cancelled = false;
  try {
    // Collapse the old multi-message reply back to its first message.
    for (const id of extraIds) {
      const extra = await channel.messages.fetch(id).catch(() => null);
      if (extra) await extra.delete().catch(() => {});
    }
    setDiscordMessageId(assistantRow.id, message.id);
    setDiscordMessageIds(assistantRow.id, [message.id]);

    spinner = await attachSpinner(message, channel.id);
    setCancelHandler(channel.id, async () => {
      if (cancelled) return;
      cancelled = true;
      await spinner.cancel();
    });
    const history = rowsToHistory(getMessagesBefore(conversation.id, userRow.id, 24));

    let retryContent = userRow.content;
    if (userRow.attachments) {
      retryContent +=
        "\n\n[Note: attachments from the original request cannot be restored during a retry.]";
    }

    const personality = personalityPrompt(conversation.personality);
    const result = await runAgent({
      providerId: conversation.provider_id,
      modelId: conversation.model_id,
      systemPrompt: getSystemPromptWithContext(),
      personalitySystemPrompt: personality
        ? `${personality}\n\nAdopt this personality completely for this conversation. It replaces any conflicting tone or style instructions from the system prompt above.`
        : "",
      history,
      userContent: retryContent,
      images: [],
      toolsEnabled: Boolean(conversation.tools_enabled),
      signal: controller.signal,
      onToolStart: async ({ id, name, args }) => spinner.addTool(id, name, args),
      onToolEnd: async ({ id, success }) => spinner.endTool(id, success),
      onToolProgress: async ({ id, status }) => spinner.setToolProgress(id, status),
      onToolChallenge: async (challenge) => sendFailedWeb(interaction.client, challenge),
    });

    const pricing = getActivePricing(conversation.provider_id, conversation.model_id);
    const cost = calculateCost({
      pricing,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
    });
    const body = result.content;
    const chunks = chunkMarkdown(
      suppressEmbeds(`${spinner.toolSummary() ? `${spinner.toolSummary()}\n\n` : ""}${body}`),
      1900,
    );

    // Replace the old response only after the retry succeeds.
    deleteMessage(assistantRow.id);
    const assistantId = addMessage({
      conversationId: conversation.id,
      role: "assistant",
      content: body,
      toolCalls: result.toolCalls,
      toolHistory: result.toolCalls,
      sources: result.sources,
      discordMessageId: message.id,
      discordMessageIds: [message.id],
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
      unitPriceInput: pricing?.input ?? null,
      unitPriceOutput: pricing?.output ?? null,
      priceWindow: pricing?.window ?? null,
      cost,
    });
    touchConversation({
      conversationId: conversation.id,
      cost,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
    });

    const replyMessageIds = [message.id];
    await spinner.finish(chunks[0], { retry: chunks.length === 1 });
    for (let index = 1; index < chunks.length; index += 1) {
      const sent = await channel.send(chunks[index]);
      replyMessageIds.push(sent.id);
      if (index === chunks.length - 1) {
        await sent.edit({ components: [retryRow(sent.id)] }).catch(() => {});
        setDiscordMessageId(assistantId, sent.id);
      }
    }
    setDiscordMessageIds(assistantId, replyMessageIds);
    finishTask(channel.id);
    scheduleTopicUpdate(channel, conversation.id).catch(() => {});
  } catch (error) {
    if (controller.signal.aborted || error.name === "AbortError") {
      if (spinner) await spinner.cancel();
      else await message.edit({ content: "-# Reply cancelled.", components: [] }).catch(() => {});
    } else {
      console.error("[retry]", error);
      const text = suppressEmbeds(`⚠️ ${error.message}`);
      if (spinner) await spinner.fail(text, { retry: true });
      else await message.edit(truncate(text, 1900)).catch(() => {});
    }
  } finally {
    finishTask(channel.id);
  }
};

export const handleChatMessage = async (message) => {
  if (!message.guild || message.author.bot) return;
  if (message.channel.type !== ChannelType.GuildText) return;
  if (message.channel.name === NAMES.info || message.channel.name === NAMES.settings) return;

  const content = message.content?.trim() ?? "";
  const hasAttachments = message.attachments.size > 0;
  if (!content && !hasAttachments) return;

  // One typing indicator per incoming message.
  message.channel.sendTyping().catch(() => {});
  const images = await collectImages(message.attachments);
  const conversation = getConversationByChannel(message.channel.id);

  if (!conversation) {
    if (message.channel.name !== NAMES.createChat) return;
    await startCreateChat({ message, content, images });
    return;
  }

  if (conversation.status === "archived") {
    updateConversation(conversation.id, { status: "active" });
  }

  await processTurn({ message, conversation, content, images });
};

export const createChatForCommand = async (guild) => {
  const category = findNewChatCategory(guild);
  if (!category) throw new Error("The new chat category is missing. Restart the bot to rebuild the layout.");
  const channel = await ensureCreateChatChannel(guild, category);
  await refreshCreateChatPanel(channel);
  return channel;
};
