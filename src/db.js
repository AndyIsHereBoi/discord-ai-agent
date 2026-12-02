import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paths } from "./config.js";

fs.mkdirSync(path.dirname(paths.database), { recursive: true });

const db = new DatabaseSync(paths.database);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    channel_id TEXT NOT NULL UNIQUE,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    personality TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    tools_enabled INTEGER NOT NULL DEFAULT 1,
    total_cost REAL NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_message_at TEXT NOT NULL,
    topic_updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    attachments TEXT,
    tool_calls TEXT,
    tool_history TEXT,
    sources TEXT,
    discord_message_id TEXT,
    discord_message_ids TEXT,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    unit_price_input REAL,
    unit_price_output REAL,
    price_window TEXT,
    cost REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);
  CREATE INDEX IF NOT EXISTS idx_conversations_last_message ON conversations(last_message_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, tokenize = 'unicode61');

  CREATE TABLE IF NOT EXISTS api_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_api_usage_lookup ON api_usage(provider, kind, created_at);
`);

const now = () => new Date().toISOString();

// Lightweight migrations for existing databases.
const existingConversationColumns = new Set(
  db.prepare("PRAGMA table_info(conversations)").all().map((column) => column.name),
);
if (!existingConversationColumns.has("personality")) {
  db.exec("ALTER TABLE conversations ADD COLUMN personality TEXT");
}

const existingMessageColumns = new Set(
  db.prepare("PRAGMA table_info(messages)").all().map((column) => column.name),
);
if (!existingMessageColumns.has("discord_message_id")) {
  db.exec("ALTER TABLE messages ADD COLUMN discord_message_id TEXT");
}
if (!existingMessageColumns.has("status")) {
  db.exec("ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'ok'");
}
if (!existingMessageColumns.has("tool_history")) {
  db.exec("ALTER TABLE messages ADD COLUMN tool_history TEXT");
}
if (!existingMessageColumns.has("discord_message_ids")) {
  db.exec("ALTER TABLE messages ADD COLUMN discord_message_ids TEXT");
}

const statements = {
  getSetting: db.prepare("SELECT value FROM settings WHERE key = ?"),
  setSetting: db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ),
  deleteSetting: db.prepare("DELETE FROM settings WHERE key = ?"),
  insertConversation: db.prepare(`
    INSERT INTO conversations
      (title, description, channel_id, provider_id, model_id, personality, status, tools_enabled,
       created_at, updated_at, last_message_at, topic_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
  `),
  getConversationByChannel: db.prepare("SELECT * FROM conversations WHERE channel_id = ?"),
  getConversation: db.prepare("SELECT * FROM conversations WHERE id = ?"),
  listConversations: db.prepare(
    "SELECT * FROM conversations WHERE status != 'deleted' ORDER BY last_message_at DESC",
  ),
  updateConversation: null,
  deleteConversation: db.prepare("DELETE FROM conversations WHERE id = ?"),
  addMessage: db.prepare(`
    INSERT INTO messages
      (conversation_id, role, content, attachments, tool_calls, tool_history, sources,
       discord_message_id, discord_message_ids,
       prompt_tokens, completion_tokens, cached_tokens, unit_price_input,
       unit_price_output, price_window, cost, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  addFts: db.prepare("INSERT INTO messages_fts (rowid, content) VALUES (?, ?)"),
  deleteFtsForConversation: db.prepare(
    "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE conversation_id = ?)",
  ),
  recentMessages: db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
  ),
  messageById: db.prepare("SELECT * FROM messages WHERE id = ?"),
  messageByDiscordId: db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND discord_message_id = ?",
  ),
  latestAssistant: db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1",
  ),
  precedingUser: db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND id < ? AND role = 'user' ORDER BY id DESC LIMIT 1",
  ),
  messagesBefore: db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
  ),
  updateDiscordMessageId: db.prepare("UPDATE messages SET discord_message_id = ? WHERE id = ?"),
  updateDiscordMessageIds: db.prepare(
    "UPDATE messages SET discord_message_ids = ? WHERE id = ?",
  ),
  deleteMessage: db.prepare("DELETE FROM messages WHERE id = ?"),
  deleteMessageFts: db.prepare("DELETE FROM messages_fts WHERE rowid = ?"),
  messageCount: db.prepare("SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?"),
  touchConversation: db.prepare(`
    UPDATE conversations
       SET last_message_at = ?, updated_at = ?, total_cost = total_cost + ?,
           prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ?
     WHERE id = ?
  `),
  setTopicUpdated: db.prepare(
    "UPDATE conversations SET topic_updated_at = ?, updated_at = ? WHERE id = ?",
  ),
  clearPersonality: db.prepare(
    "UPDATE conversations SET personality = NULL, updated_at = ? WHERE personality = ?",
  ),
  recordUsage: db.prepare(
    "INSERT INTO api_usage (provider, kind, created_at) VALUES (?, ?, ?)",
  ),
  countUsageSince: db.prepare(
    "SELECT COUNT(*) AS count FROM api_usage WHERE provider = ? AND kind = ? AND created_at >= ?",
  ),
  modelSpendSince: db.prepare(`
    SELECT c.provider_id, c.model_id, m.price_window, SUM(m.cost) AS cost,
           COUNT(*) AS responses, SUM(m.prompt_tokens) AS prompt_tokens,
           SUM(m.completion_tokens) AS completion_tokens
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
     WHERE m.created_at >= ? AND m.role = 'assistant' AND m.status = 'ok'
     GROUP BY c.provider_id, c.model_id, m.price_window
  `),
  searchMessages: db.prepare(`
    SELECT m.id, m.content, m.created_at, c.id AS conversation_id, c.title, c.channel_id,
           snippet(messages_fts, 0, '[', ']', '…', 14) AS snippet
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.rowid
      JOIN conversations c ON c.id = m.conversation_id
     WHERE messages_fts MATCH ? AND c.status != 'deleted'
     ORDER BY rank
     LIMIT ?
  `),
  searchLike: db.prepare(`    SELECT m.id, m.content, m.created_at, c.id AS conversation_id, c.title, c.channel_id,
           substr(m.content, 1, 160) AS snippet
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
     WHERE m.content LIKE ? AND c.status != 'deleted'
     ORDER BY m.id DESC
     LIMIT ?
  `),
};

const conversationColumns = new Set([
  "title",
  "description",
  "channel_id",
  "provider_id",
  "model_id",
  "personality",
  "status",
  "tools_enabled",
  "total_cost",
  "prompt_tokens",
  "completion_tokens",
  "last_message_at",
  "topic_updated_at",
]);

export const getSetting = (key, fallback = null) => {
  const row = statements.getSetting.get(key);
  return row ? row.value : fallback;
};

export const setSetting = (key, value) => {
  if (value == null) statements.deleteSetting.run(key);
  else statements.setSetting.run(key, String(value));
};

export const createConversation = ({
  title,
  description,
  channelId,
  providerId,
  modelId,
  personality = null,
  toolsEnabled = true,
}) => {
  const timestamp = now();
  const result = statements.insertConversation.run(
    title,
    description,
    channelId,
    providerId,
    modelId,
    personality,
    toolsEnabled ? 1 : 0,
    timestamp,
    timestamp,
    timestamp,
    timestamp,
  );
  return Number(result.lastInsertRowid);
};

export const getConversationById = (id) => statements.getConversation.get(id) ?? null;

export const getConversationByChannel = (channelId) =>
  statements.getConversationByChannel.get(channelId) ?? null;

export const listConversations = () => statements.listConversations.all();

export const updateConversation = (id, fields) => {
  const entries = Object.entries(fields).filter(([key]) => conversationColumns.has(key));
  if (entries.length === 0) return;
  const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
  const values = entries.map(([, value]) => value);
  db.prepare(`UPDATE conversations SET ${assignments}, updated_at = ? WHERE id = ?`).run(
    ...values,
    now(),
    id,
  );
};

export const deleteConversation = (id) => {
  statements.deleteFtsForConversation.run(id);
  statements.deleteConversation.run(id);
};

export const addMessage = (message) => {
  const {
    conversationId,
    role,
    content,
    attachments = null,
    toolCalls = null,
    toolHistory = null,
    sources = null,
    discordMessageId = null,
    discordMessageIds = null,
    promptTokens = 0,
    completionTokens = 0,
    cachedTokens = 0,
    unitPriceInput = null,
    unitPriceOutput = null,
    priceWindow = null,
    cost = 0,
    status = "ok",
  } = message;
  const result = statements.addMessage.run(
    conversationId,
    role,
    content,
    attachments ? JSON.stringify(attachments) : null,
    toolCalls ? JSON.stringify(toolCalls) : null,
    toolHistory ? JSON.stringify(toolHistory) : null,
    sources ? JSON.stringify(sources) : null,
    discordMessageId,
    discordMessageIds ? JSON.stringify(discordMessageIds) : null,
    promptTokens,
    completionTokens,
    cachedTokens,
    unitPriceInput,
    unitPriceOutput,
    priceWindow,
    cost,
    status,
    now(),
  );
  const id = Number(result.lastInsertRowid);
  if (content && status !== "cancelled") statements.addFts.run(id, content);
  return id;
};

export const getRecentMessages = (conversationId, limit = 40) =>
  statements.recentMessages.all(conversationId, limit).reverse();

export const getMessageById = (id) => statements.messageById.get(id) ?? null;

export const getMessageByDiscordId = (conversationId, discordMessageId) =>
  statements.messageByDiscordId.get(conversationId, discordMessageId) ?? null;

export const getLatestAssistantMessage = (conversationId) =>
  statements.latestAssistant.get(conversationId) ?? null;

export const isLatestAssistantMessage = (conversationId, discordMessageId) => {
  const latest = getLatestAssistantMessage(conversationId);
  return Boolean(latest?.discord_message_id && latest.discord_message_id === discordMessageId);
};

export const getPrecedingUserMessage = (conversationId, beforeId) =>
  statements.precedingUser.get(conversationId, beforeId) ?? null;

export const getMessagesBefore = (conversationId, beforeId, limit = 24) =>
  statements.messagesBefore.all(conversationId, beforeId, limit).reverse();

export const setDiscordMessageId = (id, discordMessageId) => {
  statements.updateDiscordMessageId.run(discordMessageId, id);
};

export const setDiscordMessageIds = (id, ids) => {
  statements.updateDiscordMessageIds.run(JSON.stringify(ids), id);
};

export const deleteMessage = (id) => {
  statements.deleteMessageFts.run(id);
  statements.deleteMessage.run(id);
};

export const getMessageCount = (conversationId) =>
  Number(statements.messageCount.get(conversationId)?.count ?? 0);

export const touchConversation = ({
  conversationId,
  cost = 0,
  promptTokens = 0,
  completionTokens = 0,
  timestamp = now(),
}) => {
  statements.touchConversation.run(
    timestamp,
    timestamp,
    cost,
    promptTokens,
    completionTokens,
    conversationId,
  );
};

export const setTopicUpdated = (conversationId, timestamp = now()) => {
  statements.setTopicUpdated.run(timestamp, timestamp, conversationId);
};

export const clearPersonality = (personality) => {
  statements.clearPersonality.run(now(), personality);
};

export const recordApiUsage = (provider, kind = "search") => {
  statements.recordUsage.run(provider, kind, now());
};

export const countApiUsageSince = (provider, kind, sinceIso) =>
  Number(statements.countUsageSince.get(provider, kind, sinceIso)?.count ?? 0);

export const getModelSpendSince = (sinceIso) =>
  statements.modelSpendSince.all(sinceIso).map((row) => ({
    providerId: row.provider_id,
    modelId: row.model_id,
    priceWindow: row.price_window ?? null,
    cost: Number(row.cost ?? 0),
    responses: Number(row.responses ?? 0),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
  }));

export const searchMessages = (query, limit = 10) => {
  const tokens = String(query)
    .split(/\s+/)
    .map((token) => token.replace(/["*:()]/g, "").trim())
    .filter(Boolean);
  if (tokens.length > 0) {
    const match = tokens.map((token) => `"${token}"`).join(" AND ");
    try {
      return statements.searchMessages.all(match, limit);
    } catch {
      // Fall through to LIKE for malformed FTS queries.
    }
  }
  return statements.searchLike.all(`%${query}%`, limit);
};

export default db;
