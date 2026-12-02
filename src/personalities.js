import fs from "node:fs";
import { paths } from "./config.js";

const DEFAULT_DATA = {
  default: "assistant",
  personalities: {
    assistant: {
      label: "Assistant",
      description: "Balanced, helpful, and direct.",
      prompt:
        "Be a helpful, accurate, and direct assistant. Prefer clear explanations and practical answers.",
    },
  },
};

const ensureFile = () => {
  if (!fs.existsSync(paths.personalities)) {
    fs.writeFileSync(paths.personalities, `${JSON.stringify(DEFAULT_DATA, null, 2)}\n`, "utf8");
  }
};

// Personalities are deliberately never cached: every call reads personalities.json.
export const readPersonalities = () => {
  ensureFile();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(paths.personalities, "utf8"));
  } catch (error) {
    throw new Error(`personalities.json is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.personalities !== "object") {
    throw new Error("personalities.json must contain a personalities object.");
  }
  return parsed;
};

const writePersonalities = (data) => {
  fs.writeFileSync(paths.personalities, `${JSON.stringify(data, null, 2)}\n`, "utf8");
};

export const slugifyPersonality = (name) =>
  String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);

export const listPersonalities = () =>
  Object.entries(readPersonalities().personalities).map(([id, value]) => ({
    id,
    label: value.label ?? id,
    description: value.description ?? "",
    prompt: value.prompt ?? "",
  }));

export const findPersonality = (name) => {
  const data = readPersonalities();
  const needle = String(name ?? "").trim().toLowerCase();
  if (!needle) return null;
  const entry =
    Object.entries(data.personalities).find(([id, value]) => id === needle) ??
    Object.entries(data.personalities).find(
      ([id, value]) => String(value.label ?? "").toLowerCase() === needle,
    );
  if (!entry) return null;
  return { id: entry[0], ...entry[1], label: entry[1].label ?? entry[0] };
};

export const getDefaultPersonalityName = () => {
  const data = readPersonalities();
  if (data.default && data.personalities[data.default]) return data.default;
  return Object.keys(data.personalities)[0] ?? null;
};

export const getDefaultPersonality = () => {
  const name = getDefaultPersonalityName();
  return name ? findPersonality(name) : null;
};

export const resolvePersonality = (name) => {
  const chosen = name ? findPersonality(name) : null;
  if (chosen) return { ...chosen, fallback: false };
  const fallback = getDefaultPersonality();
  return fallback ? { ...fallback, fallback: true } : null;
};

export const personalityPrompt = (name) => {
  const personality = resolvePersonality(name);
  if (!personality) return "";
  return [
    `Personality: ${personality.label}`,
    personality.description ? `Style: ${personality.description}` : "",
    personality.prompt,
  ]
    .filter(Boolean)
    .join("\n");
};

export const setDefaultPersonality = (name) => {
  const data = readPersonalities();
  const personality = findPersonality(name);
  if (!personality) throw new Error(`Unknown personality: ${name}`);
  data.default = personality.id;
  writePersonalities(data);
  return personality.id;
};

export const addPersonality = ({ name, description = "", prompt }) => {
  const id = slugifyPersonality(name);
  if (!id) throw new Error("Personality name must contain letters or numbers.");
  if (!String(prompt ?? "").trim()) throw new Error("Personality prompt cannot be empty.");
  const data = readPersonalities();
  if (data.personalities[id]) throw new Error(`Personality **${id}** already exists.`);
  data.personalities[id] = {
    label: String(name).trim().slice(0, 80),
    description: String(description).trim().slice(0, 200),
    prompt: String(prompt).trim().slice(0, 4000),
  };
  writePersonalities(data);
  return id;
};

export const removePersonality = (name) => {
  const data = readPersonalities();
  const personality = findPersonality(name);
  if (!personality) throw new Error(`Unknown personality: ${name}`);
  const ids = Object.keys(data.personalities);
  if (ids.length <= 1) throw new Error("Cannot remove the last personality.");
  delete data.personalities[personality.id];
  if (data.default === personality.id) {
    data.default = Object.keys(data.personalities)[0];
  }
  writePersonalities(data);
  return { removed: personality.id, default: data.default };
};
