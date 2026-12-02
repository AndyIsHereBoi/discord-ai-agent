import { getModelInfo, getConfig, getActivePricing, toolsConfig } from "./config.js";
import { executeTool, toolDefinitions, webToolsEnabled } from "./tools.js";
import { fallbackSummary, truncate } from "./util.js";

const REQUEST_TIMEOUT_MS = 180_000;

const requestSignal = (external) =>
  external
    ? AbortSignal.any([external, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);

const endpointFor = (baseUrl, suffix) => `${String(baseUrl).replace(/\/+$/, "")}${suffix}`;

const normalizeOpenAIUsage = (usage = {}) => ({
  promptTokens: Number(usage.prompt_tokens ?? 0),
  completionTokens: Number(usage.completion_tokens ?? 0),
  cachedTokens: Number(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens ??
      0,
  ),
});

const normalizeAnthropicUsage = (usage = {}) => ({
  promptTokens: Number(usage.input_tokens ?? 0),
  completionTokens: Number(usage.output_tokens ?? 0),
  cachedTokens: Number(usage.cache_read_input_tokens ?? 0),
});

const parseErrorBody = async (response) => {
  const text = await response.text().catch(() => "");
  try {
    const data = JSON.parse(text);
    return data.error?.message ?? data.message ?? text.slice(0, 400);
  } catch {
    return text.slice(0, 400) || response.statusText;
  }
};

async function callOpenAICompatible({
  provider,
  modelId,
  systemPrompt,
  personalitySystemPrompt,
  messages,
  tools,
  maxOutput,
  signal,
}) {
  const key = process.env[provider.apiKeyEnv]?.trim();
  if (!key) throw new Error(`${provider.label ?? "Provider"} is not configured (missing API key).`);

  const systemMessages = [{ role: "system", content: systemPrompt }];
  if (personalitySystemPrompt) {
    systemMessages.push({ role: "system", content: personalitySystemPrompt });
  }

  const body = {
    model: modelId,
    messages: [...systemMessages, ...messages],
    max_tokens: maxOutput,
    temperature: 0.7,
  };
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const response = await fetch(endpointFor(provider.baseUrl, "/chat/completions"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
    signal: requestSignal(signal),
  });

  if (!response.ok) {
    throw new Error(`${provider.label ?? provider.apiKeyEnv} error: ${await parseErrorBody(response)}`);
  }

  const data = await response.json();
  const message = data.choices?.[0]?.message ?? {};
  return {
    content: typeof message.content === "string" ? message.content : "",
    toolCalls: (message.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function?.name,
      arguments: call.function?.arguments ?? "{}",
    })),
    usage: normalizeOpenAIUsage(data.usage),
    finishReason: data.choices?.[0]?.finish_reason,
  };
}

const toAnthropicContent = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "image_url") {
      const dataUrl = part.image_url?.url ?? "";
      const match = dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
      if (match) {
        return {
          type: "image",
          source: { type: "base64", media_type: match[1], data: match[2] },
        };
      }
      return { type: "text", text: `[Image: ${dataUrl}]` };
    }
    return { type: "text", text: JSON.stringify(part) };
  });
};

const toAnthropicMessages = (messages) => {
  const result = [];
  for (const message of messages) {
    if (message.role === "tool") {
      result.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id,
            content: String(message.content ?? "").slice(0, 100_000),
          },
        ],
      });
      continue;
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      const blocks = [];
      if (message.content) blocks.push({ type: "text", text: message.content });
      for (const call of message.tool_calls) {
        let input = {};
        try {
          input = JSON.parse(call.function?.arguments ?? "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
      }
      result.push({ role: "assistant", content: blocks });
      continue;
    }
    if (message.role === "user" || message.role === "assistant") {
      result.push({ role: message.role, content: toAnthropicContent(message.content) });
    }
  }
  return result;
};

async function callAnthropic({
  provider,
  modelId,
  systemPrompt,
  personalitySystemPrompt,
  messages,
  tools,
  maxOutput,
  signal,
}) {
  const key = process.env[provider.apiKeyEnv]?.trim();
  if (!key) throw new Error(`${provider.label ?? "Provider"} is not configured (missing API key).`);

  const systemBlocks = [{ type: "text", text: systemPrompt }];
  if (personalitySystemPrompt) {
    systemBlocks.push({ type: "text", text: personalitySystemPrompt });
  }

  const body = {
    model: modelId,
    max_tokens: maxOutput,
    system: systemBlocks,
    messages: toAnthropicMessages(messages),
  };
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }));
  }

  const response = await fetch(endpointFor(provider.baseUrl, "/messages"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal: requestSignal(signal),
  });

  if (!response.ok) {
    throw new Error(`${provider.label ?? "Anthropic"} error: ${await parseErrorBody(response)}`);
  }

  const data = await response.json();
  const blocks = Array.isArray(data.content) ? data.content : [];
  const content = blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  const toolCalls = blocks
    .filter((block) => block.type === "tool_use")
    .map((block) => ({
      id: block.id,
      name: block.name,
      arguments: JSON.stringify(block.input ?? {}),
    }));

  return {
    content,
    toolCalls,
    usage: normalizeAnthropicUsage(data.usage),
    finishReason: data.stop_reason,
  };
}

const callModel = (params) =>
  params.providerId === "anthropic" ? callAnthropic(params) : callOpenAICompatible(params);

const allowedToolsForModel = (modelInfo, toolsEnabled) => {
  if (!toolsEnabled) return [];
  const declared = new Set(modelInfo.model.tools ?? []);
  return toolDefinitions().filter((tool) => declared.has(tool.function.name));
};

const parseToolArguments = (raw) => {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

export async function runAgent({
  providerId,
  modelId,
  systemPrompt,
  personalitySystemPrompt = "",
  history,
  userContent,
  images = [],
  toolsEnabled = true,
  onToolUse = () => {},
  onToolStart = () => {},
  onToolEnd = () => {},
  onToolProgress = () => {},
  onToolChallenge = () => {},
  signal = null,
}) {
  const info = getModelInfo(providerId, modelId);
  if (!info) throw new Error("Unknown model.");
  if (!info.available) throw new Error(`${info.providerLabel} is not configured (missing API key).`);

  const model = info.model;
  const maxOutput = Math.min(Number(model.maxOutput ?? 4096), 8192);
  const tools = allowedToolsForModel(info, toolsEnabled);
  const toolStatus = webToolsEnabled();
  const toolNotes = [];
  if (toolStatus.searchStatus?.exhausted) {
    toolNotes.push(
      "Web search is currently unavailable because the search API spending limit was reached (HTTP 402). Browsing is still available. If the user asks for a web search, tell them the limit is maxed out.",
    );
  } else if (!toolStatus.searchEnabled) {
    toolNotes.push("Web search is not configured (missing API key). Browsing is still available.");
  }
  const effectiveSystemPrompt =
    toolNotes.length > 0 ? `${systemPrompt}\n\nTool availability:\n- ${toolNotes.join("\n- ")}` : systemPrompt;

  const parts = [];
  if (userContent) parts.push({ type: "text", text: userContent });
  if (images.length > 0) {
    if (model.vision) {
      for (const image of images) {
        parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
      }
    } else {
      parts.push({
        type: "text",
        text: `[The user attached ${images.length} image(s), but this model cannot view images.]`,
      });
    }
  }
  if (parts.length === 0) parts.push({ type: "text", text: "(empty message)" });

  const working = [...history, { role: "user", content: parts }];
  const sources = [];
  const toolCalls = [];
  const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  const maxRounds = Math.min(8, Math.max(1, Number(toolsConfig().maxToolRounds ?? 5)));

  let content = "";
  let rounds = 0;

  while (rounds < maxRounds) {
    if (signal?.aborted) {
      const error = new Error("Stopped.");
      error.name = "AbortError";
      throw error;
    }
    const result = await callModel({
      providerId,
      provider: info.provider,
      modelId,
      systemPrompt: effectiveSystemPrompt,
      personalitySystemPrompt,
      messages: working,
      tools,
      maxOutput,
      signal,
    });

    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    usage.cachedTokens += result.usage.cachedTokens;

    if (result.toolCalls.length === 0) {
      content = result.content;
      break;
    }

    working.push({
      role: "assistant",
      content: result.content || null,
      tool_calls: result.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of result.toolCalls) {
      const args = parseToolArguments(call.arguments);
      await onToolStart({ id: call.id, name: call.name, args });
      let toolResult;
      let success = true;
      try {
        toolResult = await executeTool(
          call.name,
          args,
          signal,
          (status) => onToolProgress({ id: call.id, name: call.name, status }),
          (challenge) => onToolChallenge({ id: call.id, name: call.name, ...challenge }),
        );
      } catch (error) {
        success = false;
        toolResult = {
          content: `Tool error: ${error.message}`,
          sources: [],
          summary: `${call.name} failed`,
        };
      }
      await onToolEnd({ id: call.id, name: call.name, args, success, error: success ? null : toolResult.content });
      sources.push(...toolResult.sources);
      toolCalls.push({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        result: truncate(toolResult.content, 8000),
        success,
        summary: toolResult.summary,
      });
      await onToolUse(toolResult.summary);
      working.push({
        role: "tool",
        tool_call_id: call.id,
        content: truncate(toolResult.content, 100_000),
      });
    }

    if (result.content) content = result.content;
    rounds += 1;
  }

  return { content: content || "I couldn't produce a response.", usage, sources, toolCalls };
}

export async function generateChatMeta({ providerId, modelId, userContent }) {
  const info = getModelInfo(providerId, modelId);
  if (!info?.available) {
    return { title: fallbackSummary(userContent), description: truncate(userContent, 190), usage: null };
  }

  const prompt = `Create a chat label for the user's request.
Rules:
- "title": exactly 1 to 3 short lowercase words, hyphen-separated, no punctuation (max 40 chars).
- "description": one clear sentence under 140 characters describing the request.
Return ONLY JSON like {"title":"debug-webhook-error","description":"Debugging a Discord webhook error."}

User request:
${truncate(userContent, 1500)}`;

  try {
    const result = await callModel({
      providerId,
      provider: info.provider,
      modelId,
      systemPrompt: "You name chat channels. Reply with JSON only.",
      messages: [{ role: "user", content: prompt }],
      tools: [],
      maxOutput: 150,
    });
    const match = result.content.match(/\{[\s\S]*\}/);
    const parsed = match ? JSON.parse(match[0]) : null;
    return {
      title: parsed?.title ? String(parsed.title) : fallbackSummary(userContent),
      description: parsed?.description
        ? String(parsed.description)
        : truncate(userContent, 190),
      usage: result.usage,
    };
  } catch {
    return { title: fallbackSummary(userContent), description: truncate(userContent, 190), usage: null };
  }
}

export { getActivePricing, getConfig };
