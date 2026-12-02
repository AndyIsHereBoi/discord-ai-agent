import { getSetting, setSetting } from "./db.js";
import { getDefaultModelKey, getModelInfo, parseModelKey, modelKey, formatMoney, getActivePricing } from "./config.js";
import { findPersonality, getDefaultPersonalityName } from "./personalities.js";

export const DEFAULT_SYSTEM_PROMPT = [
  "You are a personal AI assistant living in a private Discord server.",
  "Be accurate and useful. Use Discord markdown: short paragraphs, bullet lists,",
  "and fenced code blocks with a language tag where useful.",
  "When you use web results, cite them as markdown links.",
].join(" ");

const availableKey = (key) => {
  const parsed = parseModelKey(key);
  if (!parsed) return null;
  const info = getModelInfo(parsed.providerId, parsed.modelId);
  return info?.available ? key : null;
};

export const getSystemPrompt = () => getSetting("system_prompt") || DEFAULT_SYSTEM_PROMPT;

export const getDateTimeContext = () => {
  const requested = process.env.USER_TIMEZONE?.trim() || "Etc/GMT+6";
  let timeZone = requested;
  let formatted;
  try {
    formatted = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date());
  } catch {
    timeZone = "Etc/GMT+6";
    formatted = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date());
  }
  return `Current date and time: ${formatted} (${timeZone}). Treat this as the actual current time for all time-sensitive answers.`;
};

export const getSystemPromptWithContext = () => `${getSystemPrompt()}\n\n${getDateTimeContext()}`;

export const setSystemPrompt = (value) => {
  const trimmed = String(value ?? "").trim();
  if (trimmed) setSetting("system_prompt", trimmed.slice(0, 8000));
  else setSetting("system_prompt", null);
};

export const getDefaultModel = () =>
  availableKey(getSetting("default_model")) ?? getDefaultModelKey();

export const setDefaultModel = (key) => {
  if (!availableKey(key)) throw new Error("That model is not available.");
  setSetting("default_model", key);
};

export const getCreateChatModel = () =>
  availableKey(getSetting("create_chat_model")) ?? getDefaultModel();

export const setCreateChatModel = (key) => {
  if (!availableKey(key)) throw new Error("That model is not available.");
  setSetting("create_chat_model", key);
};

export const getCreateChatPersonality = () => {
  const stored = getSetting("create_chat_personality");
  if (stored && findPersonality(stored)) return findPersonality(stored).id;
  return getDefaultPersonalityName();
};

export const setCreateChatPersonality = (name) => {
  const personality = findPersonality(name);
  if (!personality) throw new Error(`Unknown personality: ${name}`);
  setSetting("create_chat_personality", personality.id);
};

export const getModelSummary = (key) => {
  const parsed = parseModelKey(key);
  if (!parsed) return "No model selected";
  const info = getModelInfo(parsed.providerId, parsed.modelId);
  if (!info) return "No model selected";
  const pricing = getActivePricing(parsed.providerId, parsed.modelId);
  const price = pricing
    ? `${formatMoney(pricing.input, pricing.currency)} in / ${formatMoney(pricing.output, pricing.currency)} out per 1M`
    : "";
  return `${info.providerLabel} · ${info.label}${price ? ` — ${price}` : ""}`;
};

export const modelKeyOf = modelKey;
