import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config();

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const paths = {
  root: rootDir,
  models: path.join(rootDir, "MODELS.json"),
  personalities: path.join(rootDir, "personalities.json"),
  data: path.join(rootDir, "data"),
  database:
    process.env.DATABASE_PATH && process.env.DATABASE_PATH.trim()
      ? path.resolve(rootDir, process.env.DATABASE_PATH.trim())
      : path.join(rootDir, "data", "agent.db"),
};

export const env = {
  discordToken: process.env.DISCORD_TOKEN?.trim() ?? "",
  guildId: process.env.DISCORD_GUILD_ID?.trim() ?? "",
};

export const isProviderAvailable = (provider) => {
  const keyName = provider?.apiKeyEnv;
  return Boolean(keyName && process.env[keyName]?.trim());
};

// JSON config is deliberately never cached: every access reads the file from disk.
const readModels = () => {
  if (!fs.existsSync(paths.models)) {
    throw new Error(`MODELS.json not found at ${paths.models}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(paths.models, "utf8"));
  } catch (error) {
    throw new Error(`MODELS.json is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || !parsed.providers) {
    throw new Error("MODELS.json must contain a providers object.");
  }
  return parsed;
};

export const getConfig = () => readModels();

const getProvider = (providerId, config = readModels()) => config.providers?.[providerId] ?? null;

const getModel = (providerId, modelId, config = readModels()) =>
  getProvider(providerId, config)?.models?.[modelId] ?? null;

export const modelKey = (providerId, modelId) => `${providerId}/${modelId}`;

export const parseModelKey = (key, config = readModels()) => {
  if (typeof key !== "string") return null;
  const index = key.indexOf("/");
  if (index < 1) return null;
  const providerId = key.slice(0, index);
  const modelId = key.slice(index + 1);
  if (!getProvider(providerId, config) || !getModel(providerId, modelId, config)) return null;
  return { providerId, modelId };
};

export const listModels = (config = readModels()) =>
  Object.entries(config.providers ?? {}).flatMap(([providerId, provider]) =>
    Object.entries(provider.models ?? {}).map(([modelId, model]) => ({
      providerId,
      providerLabel: provider.label ?? providerId,
      modelId,
      label: model.label ?? modelId,
      vision: Boolean(model.vision),
      tools: Array.isArray(model.tools) ? model.tools : [],
      available: isProviderAvailable(provider),
      contextWindow: model.contextWindow ?? null,
      pricing: model.pricing ?? {},
    })),
  );

export const availableModels = (config = readModels()) =>
  listModels(config).filter((model) => model.available);

export const getModelInfo = (providerId, modelId, config = readModels()) => {
  const provider = getProvider(providerId, config);
  const model = getModel(providerId, modelId, config);
  if (!provider || !model) return null;
  return {
    providerId,
    providerLabel: provider.label ?? providerId,
    provider,
    modelId,
    label: model.label ?? modelId,
    model,
    available: isProviderAvailable(provider),
  };
};

export const getDefaultModelKey = () => {
  const config = readModels();
  const configured = config.defaultModel;
  const parsed = parseModelKey(configured, config);
  if (parsed) {
    const info = getModelInfo(parsed.providerId, parsed.modelId, config);
    if (info?.available) return configured;
  }
  const fallback = availableModels(config)[0];
  return fallback ? modelKey(fallback.providerId, fallback.modelId) : null;
};

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function zonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "UTC",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  const minute = Number(parts.minute);
  const weekdayIndex = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return {
    day: WEEKDAYS[weekdayIndex >= 0 ? weekdayIndex : 0],
    minutes: hour * 60 + minute,
  };
}

const toMinutes = (value) => {
  const [hours, minutes] = String(value ?? "0:0").split(":").map(Number);
  return (hours || 0) * 60 + (minutes || 0);
};

const windowMatches = (window, now) => {
  if (!window?.start || !window?.end) return false;
  const parts = zonedParts(now, window.timezone);
  const days = Array.isArray(window.days) ? window.days : WEEKDAYS;
  if (!days.includes(parts.day)) return false;
  const start = toMinutes(window.start);
  const end = toMinutes(window.end);
  if (start === end) return true;
  if (start < end) return parts.minutes >= start && parts.minutes < end;
  return parts.minutes >= start || parts.minutes < end;
};

export const getActivePricing = (providerId, modelId, now = new Date(), config = readModels()) => {
  const model = getModel(providerId, modelId, config);
  if (!model) return null;
  const pricing = model.pricing ?? {};
  const base = {
    input: Number(pricing.input ?? 0),
    output: Number(pricing.output ?? 0),
    cacheRead: pricing.cacheRead == null ? null : Number(pricing.cacheRead),
    cacheWrite: pricing.cacheWrite == null ? null : Number(pricing.cacheWrite),
    currency: pricing.currency ?? "USD",
    unit: pricing.unit ?? "per_1m_tokens",
    window: null,
  };

  const window = (Array.isArray(pricing.windows) ? pricing.windows : []).find((entry) =>
    windowMatches(entry, now),
  );
  if (!window) return base;

  const multiplier = window.multiplier == null ? 1 : Number(window.multiplier);
  return {
    ...base,
    input: window.input == null ? base.input * multiplier : Number(window.input),
    output: window.output == null ? base.output * multiplier : Number(window.output),
    cacheRead:
      window.cacheRead != null
        ? Number(window.cacheRead)
        : base.cacheRead == null
          ? null
          : base.cacheRead * multiplier,
    cacheWrite:
      window.cacheWrite != null
        ? Number(window.cacheWrite)
        : base.cacheWrite == null
          ? null
          : base.cacheWrite * multiplier,
    window: window.label ?? "window",
  };
};

export const calculateCost = ({ pricing, promptTokens = 0, completionTokens = 0, cachedTokens = 0 }) => {
  if (!pricing) return 0;
  const cacheRate = pricing.cacheRead == null ? pricing.input : pricing.cacheRead;
  const uncached = Math.max(0, promptTokens - cachedTokens);
  return (
    (uncached / 1_000_000) * pricing.input +
    (cachedTokens / 1_000_000) * cacheRate +
    (completionTokens / 1_000_000) * pricing.output
  );
};

export const formatMoney = (value, currency = "USD") =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: value < 0.01 ? 4 : 2,
    maximumFractionDigits: value < 0.01 ? 4 : 2,
  }).format(Number.isFinite(value) ? value : 0);

export const toolsConfig = (config = readModels()) => config.tools ?? {};

export const writePricingSnapshot = ({ providerId, modelId, input, output, cacheRead, peakMultiplier }) => {
  const config = readModels();
  const provider = getProvider(providerId, config);
  const model = getModel(providerId, modelId, config);
  if (!provider || !model) throw new Error("Unknown model.");
  const pricing = model.pricing ?? (model.pricing = {});
  if (input != null) pricing.input = Number(input);
  if (output != null) pricing.output = Number(output);
  if (cacheRead != null) pricing.cacheRead = Number(cacheRead);
  if (peakMultiplier != null) {
    const windows = Array.isArray(pricing.windows) ? pricing.windows : (pricing.windows = []);
    const peak = windows.find((window) => /peak/i.test(window.label ?? ""));
    if (peak) peak.multiplier = Number(peakMultiplier);
  }
  fs.writeFileSync(paths.models, `${JSON.stringify(config, null, 2)}\n`, "utf8");
};
