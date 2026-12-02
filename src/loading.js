import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { suppressEmbeds, truncate } from "./util.js";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const stopRow = (channelId) =>
  new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`stop:${channelId}`)
      .setLabel("Stop")
      .setStyle(ButtonStyle.Danger)
      .setEmoji("⏹️"),
  );

export const retryRow = (messageId) =>
  new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`retry:${messageId}`)
      .setLabel("Retry")
      .setStyle(ButtonStyle.Secondary)
      .setEmoji("🔁"),
  );

export const initialLoadingContent = () => `${SPINNER_FRAMES[0]} Loading…`;

export const attachSpinner = async (message, channelId) => {
  const entries = [];
  const byId = new Map();
  let frame = 0;
  let finished = false;
  let spinnerEdit = Promise.resolve();
  let timer = null;

  const stateIcon = { running: "⏳", waiting: "〰️", ok: "✅", fail: "❌" };
  const iconFor = (name) => (name === "web_search" ? "🔍" : name === "browse" ? "🌐" : "🔧");
  const labelFor = (name, args = {}) => {
    if (name === "web_search") return `Search: ${args.query ?? ""}`;
    if (name === "browse") return `Browsed: ${args.url ?? ""}`;
    return name;
  };
  const lineFor = (entry) =>
    entry.type === "tool"
      ? `${entry.icon} ${stateIcon[entry.state]} ${entry.label}`
      : entry.text;

  const loadingText = () => {
    const lines = entries.slice(-10).map((entry) => `• ${lineFor(entry)}`);
    return truncate(
      suppressEmbeds(
        `${SPINNER_FRAMES[frame]} Loading…${lines.length ? `\n${lines.join("\n")}` : ""}`,
      ),
      1900,
    );
  };

  const refresh = () => {
    if (finished) return;
    spinnerEdit = spinnerEdit
      .then(() =>
        message.edit({ content: loadingText(), components: [stopRow(channelId)] }),
      )
      .catch(() => {});
  };

  await message
    .edit({ content: loadingText(), components: [stopRow(channelId)] })
    .catch(() => {});

  timer = setInterval(() => {
    if (finished) return;
    frame = (frame + 1) % SPINNER_FRAMES.length;
    refresh();
  }, 1600);
  timer.unref?.();

  const finalize = async (content, { retry = false, retryMessageId = message.id } = {}) => {
    if (finished) return;
    finished = true;
    if (timer) clearInterval(timer);
    await spinnerEdit;
    await message
      .edit({
        content: suppressEmbeds(content),
        embeds: [],
        components: retry ? [retryRow(retryMessageId)] : [],
      })
      .catch(() => {});
  };

  return {
    message,
    addStatus(line) {
      entries.push({ type: "text", text: truncate(line, 140) });
      refresh();
    },
    addTool(id, name, args) {
      if (byId.has(id)) return;
      const entry = {
        type: "tool",
        id,
        icon: iconFor(name),
        label: truncate(labelFor(name, args), 160),
        state: "running",
      };
      byId.set(id, entry);
      entries.push(entry);
      refresh();
    },
    endTool(id, success) {
      const entry = byId.get(id);
      if (!entry) return;
      entry.state = success ? "ok" : "fail";
      refresh();
    },
    setToolProgress(id, status) {
      const entry = byId.get(id);
      if (!entry) return;
      entry.state = status === "challenge" ? "waiting" : "running";
      refresh();
    },
    toolSummary() {
      return entries
        .filter((entry) => entry.type === "tool")
        .slice(-12)
        .map((entry) => `-# ${lineFor(entry)}`)
        .join("\n");
    },
    cancel() {
      for (const entry of entries) {
        if (entry.type === "tool" && entry.state === "running") entry.state = "fail";
      }
      const tools = entries
        .filter((entry) => entry.type === "tool")
        .slice(-12)
        .map((entry) => `-# ${lineFor(entry)}`)
        .join("\n");
      return finalize(`${tools ? `${tools}\n\n` : ""}-# Reply cancelled.`, { retry: true });
    },
    finish: (content, options = {}) => finalize(content, { retry: true, ...options }),
    fail: (content, { retry = false } = {}) => finalize(content, { retry }),
    stop: (content = "⏹️ Stopped.") => finalize(content, { retry: false }),
  };
};
