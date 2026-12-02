# discord-ai-agent

A personal AI agent that lives inside its own dedicated Discord server and is driven entirely through Discord. Instead of a web UI, you chat with the model in ordinary Discord channels — one channel per conversation — and manage the whole thing with slash commands and modals.

> **Status:** early development. This README describes the intended design and feature set.

## Concept

- **Every channel is a chat.** Each conversation gets its own channel, so history is browsable, searchable, and easy to keep side by side.
- **The database is the source of truth.** Chats, messages, and settings live in a local SQLite database, not in Discord. Discord channels are a *view* of that data — clearing a channel or losing history never breaks the agent.
- **A blank channel is always waiting.** One `#create-chat` channel stays empty. Send the first message and it becomes a real chat, gets a short name and description, moves into the `chats` category, and a fresh `#create-chat` is created.
- **The system prompt is editable in Discord.** A dedicated settings channel holds a panel with buttons that open Discord modals, so the agent's persona and instructions can be changed without touching code.
- **Images in, Discord markdown out.** Attach images and the agent can see them; replies are rendered with Discord's markdown flavour (including formatting that only makes sense in Discord).
- **Chats are searchable.** Search your past conversations from within Discord and jump straight to the relevant channel.
- **Models are configured in a file, not in code.** `MODELS.json` defines providers, models, capabilities, and prices — including peak-time price windows. API keys live independently in `.env`, and a provider with no key simply can't be selected.
- **The agent can search and browse the web.** Models can call a web search tool and fetch pages, with results and page content converted to markdown and cited inline.

## Server layout

```
Server
├── #info
├── #failed-web
├── ── new chat ──        (category)
│   └── #create-chat
└── ── chats ──           (category)
    ├── #debug-webhook-error
    ├── #discord-ai-design
    ├── #sqlite-schema
    └── … (most recent first)
```

### `#info`

- Not placed in any category.
- A bot-maintained read-only channel describing the bot and listing every command, with a link to settings.
- Updated automatically when commands change; keep it pinned and view-only for members.

### `#failed-web`

- Not placed in any category; created automatically on startup if missing.
- Receives the URL and a screenshot whenever Chromium hits a challenge/blocked page, so failures are inspectable without polluting the chat.

### `── new chat ──`

- A category containing exactly one channel: `#create-chat`.
- `#create-chat` holds the **model dropdown** (provider → model) and **personality dropdown** used to choose how the next chat answers.
- On the first user message in `#create-chat`:
  1. The selected model and personality are recorded for the new chat.
  2. The channel is renamed to a **1–3 word summary** of the request (e.g. `debug-webhook-error`).
  3. The channel topic is set to the full short description, prefixed with the chat's current spend.
  4. The channel moves to the top of the `chats` category.
  5. A replacement `#create-chat` is created in `── new chat ──` with fresh dropdowns, defaulting to the last-used model and personality.
- If the channel exists but is empty, nothing else is created — there is always exactly one `#create-chat`.
- Empty channels that never receive a message are cleaned up, and a missing `#create-chat` is recreated on startup.

### `── chats ──`

- Every used chat channel lives here, named with its 1–3 word summary.
- **Most recent chat at the top.** Whenever a chat receives a message, the channel is moved to position 0 in the category; inactive chats are pushed down automatically.
- Archived chats stay in place, still searchable and still linked to their database record.

### Channel topic: spend + description

Topic format:

```
$0.042 spent · A chat about debugging the Discord webhook error
```

- The spend is the running total for that channel, read from SQLite.
- Discord only allows **2 topic updates per 10 minutes per channel**, so topics are refreshed on a batched scheduler roughly **every 10 minutes** — not on every message. A rename or first-message topic write counts toward that budget, and the updater backs off if Discord returns a rate limit.
- Spend shown in the topic is a cached value; `/chat` always shows the exact current total.

## Features

### Chats as channels

- Each channel is linked to a conversation record by ID; the channel is just a rendering surface.
- Channel titles are 1–3 word summaries, generated from the first message and kept short so they fit Discord.
- Replies are sent as formatted messages, split to respect Discord's 2000-character limit.
- While a response is running, its loading message has a **Stop** button that cancels the request immediately. The message keeps the tool history at the top, appends `-# Reply cancelled.`, and swaps the Stop button for **Retry**. Finished replies also have a **Retry** button; only the most recent AI reply in a channel can be retried. If a reply spans multiple messages, Retry is placed on the newest/last message.
- All messages are written to SQLite as they arrive, independent of what Discord retains.
- If a channel is deleted, cleared, or loses messages, the conversation still exists in the database and can be restored or replayed into a new channel.
- Category order is derived from `last_message_at`, so it survives restarts and channel recreation.

### Local SQLite storage

- The agent uses a single local SQLite database file.
- **If the database file does not exist, it is created automatically on first run**, along with its schema — no manual setup or migration step.
- Stores conversations, messages, settings, usage/cost per message, and the full-text search index.
- Discord is never treated as storage: the bot never reconstructs history from channel messages. On startup it reconciles channels against the database and reconnects or recreates them as needed.
- There is no dependency on Discord's message history, retention, or backup behaviour.
- The database file lives under a local `data/` directory and is ignored by git.

### Model configuration (`MODELS.json`)

- **All provider/model configuration and pricing lives in `MODELS.json`**, committed alongside the code.
- It defines providers (base URL, API key env var, label), their models, capabilities (vision, context window, max output, available tools), and pricing.
- A top-level `tools` block configures the search provider and browsing limits; each model lists which tools it may use.
- Pricing includes per-1M-token input/output prices, optional cache read/write prices, and **named price windows** for peak times with a start/end, days, timezone, and either replacement prices or a multiplier.
- `MODELS.json` is the source of truth at runtime. It is loaded at startup, watched for changes, and can be reloaded without restarting.
- `/pricing edit` opens modals and writes changes back to `MODELS.json`; editing the file by hand works too.
- See [Configuration](#configuration) for a full example.

### Providers, keys & availability

- Each provider reads its key from `.env` via the `apiKeyEnv` name declared in `MODELS.json` (convention: `<PROVIDER>_API_KEY`).
- **If a provider's key is missing, that provider is disabled.** Its models are not offered in the dropdown and `/model` rejects them with a clear message.
- Disabled providers are still listed by `/pricing` with an "unavailable — missing API key" note, so it's obvious what to fix.
- Availability is re-evaluated on startup and when `.env` is reloaded; no key ever appears in `MODELS.json` or the database.
- The search key is treated the same way: without it, `web_search` is not exposed to models, while `browse` remains available.

### Models & pricing

- **Choose a model per chat** three ways:
  1. **Dropdown in `#create-chat`** — pick a provider/model before sending your first message; it applies to the chat that gets created. Once a chat exists, use `/model` to swap it.
  2. **`/model`** — view the current chat's model and switch it, with autocomplete over available providers/models.
  3. **`/settings`** — set the server-wide default for new chats.
- Pricing is per model and may be time-dependent:
  - Input/output prices per 1M tokens, optional cache-read/cache-write prices, and currency.
  - **Price windows** override the base price during their schedule — e.g. DeepSeek's peak window and off-peak discount. Windows are evaluated in their configured timezone (UTC by default).
- Usage is metered per message: prompt tokens, completion tokens, cached tokens, the active price window, and the resulting cost. **Costs are frozen onto the message at request time**, so editing prices later never rewrites history.
- `/chat` shows the current chat's model, message count, token totals, and exact running cost; the `#create-chat` dropdown shows the price currently in effect for the highlighted model.
- Costs are informational estimates based on your configured prices; they are not billed amounts.

### System prompt & settings

- A dedicated settings channel hosts a persistent panel of buttons.
- Buttons open Discord **modals** (text inputs) for editing the system prompt, appending instructions, and resetting to defaults.
- Settings are stored centrally and applied to every chat on its next message; a reply already in progress keeps the prompt it started with. A chat can inherit or override personality separately.
- Every request includes the current date and time. Discord doesn't expose a user timezone, so `USER_TIMEZONE` is used when set; otherwise it falls back to CST (UTC-6).
- Additional panes can expose default model, temperature, context length, and topic-refresh interval.

### Personalities

- Named personalities live in **`personalities.json`** at the project root, with a default and any number of entries:
  ```json
  {
    "default": "assistant",
    "personalities": {
      "assistant": { "label": "Assistant", "description": "Balanced.", "prompt": "Be helpful and direct." }
    }
  }
  ```
- Manage them entirely from Discord:
  - `/personality list` — list personalities and the default.
  - `/personality use <name>` — set the personality for the current chat.
  - `/personality default <name>` — set the default for new chats.
  - `/personality add` — opens a modal for name, description, and prompt.
  - `/personality remove <name>` — confirms, then deletes it.
- New chats snapshot the current default into SQLite. If a personality is later removed, affected chats automatically fall back to the current default.
- The `#create-chat` panel also has a **personality dropdown**, so each new chat can start with a different personality. The replacement `#create-chat` remembers the last selection.
- Once a channel becomes a chat, its existing panel turns into **Chat settings**. Changing either dropdown there updates that chat immediately, and `/personality use` or `/model set` syncs the panel message too.
- **The file is never cached.** Every personality read goes to `personalities.json` on disk, so manual edits or command changes take effect on the next message without a restart. The same applies to `MODELS.json`.
- The request is sent with **two system messages**: the configured system prompt first, then the personality prompt. The personality message explicitly replaces conflicting tone/style guidance.

### Images and attachments

- Attach images (or paste them) in a chat; they are passed to the model as vision input, and vision-capable models are marked in `MODELS.json`.
- Text files and code snippets can be attached as context.
- Output is formatted for Discord: headings, bold/italics, code blocks with language hints, lists, quotes, spoilers, timestamps, and mentions where appropriate.
- Long responses are split intelligently across multiple messages (code fences are kept intact).

### Web search & browsing

- Models with the capability enabled in `MODELS.json` can call two tools:
  - **`web_search`** — query a search API and get back ranked results (title, URL, snippet, date) as markdown.
  - **`browse`** — fetch a specific URL in a fallback chain: **real headless Chromium (Playwright)** → native browser-like fetch → Jina Reader → Tavily Extract → Firecrawl. The browser renders JavaScript, uses a consistent desktop fingerprint, and returns readable markdown.
- The agent decides when to use them, or you can force them with `/web <query>` (search) and `/browse <url>`.
- While tools run, the loading message stacks each call as it starts and updates its state in place: `🔍 ⏳ Search: …` → `🔍 ✅ Search: …` or `🔍 ❌ Search: …`. Final and cancelled replies keep the full tool history at the top.
- **Sources are not appended automatically.** Tool results and URLs are stored in SQLite, and the model may cite links inline when it makes sense or when asked. A `-# Sources` block is only added if the model chooses to include one.
- Page content is normalized to markdown (headings, lists, tables, code, links) so the model reads clean text and replies in the same format.
- Tools can be toggled per chat with `/tools`, and disabled globally from the settings panel.
- The headless browser profile is aligned with the host: the UA/platform string matches the actual OS and architecture, CPU counts are not spoofed, and Chrome's real software-WebGL (SwiftShader) values are left intact. Extra Noto/Roboto/Open Sans fonts are installed into the container's fontconfig directory to avoid a nearly-empty Linux font list.
- Safety and limits: no cookies, auth headers, or form submission; private/loopback addresses are blocked (SSRF protection); timeouts, redirect caps, and response-size limits apply; `robots.txt` is respected for browsing.
- If the search provider returns **HTTP 402** (spending limit exhausted), web search is marked unavailable for 15 minutes, the tool is removed from the model's tool list, and the model is told the limit is maxed out. `/web` reports the same. Browsing continues to work.
- `/limits` returns two embeds: Brave Search quota/credit, and AI spend since one month ago broken down by peak and off-peak spend per model. Brave only reports quota when the plan has a monthly cap; pay-as-you-go shows no fixed cap.
- Successful Brave searches are counted locally in SQLite per UTC calendar month. `/limits` uses `monthlyCreditUsd` and `costPerThousandUsd` to estimate bot spend and credit left; other apps using the same key are not counted. The monthly window resets at 00:00 UTC on the 1st.
- `/limits` never makes a Brave request itself; it only uses headers captured from real searches.
- Tool usage is recorded per message (`tool_calls` and `sources` in SQLite) so `/chat` can show what was used and the reply stays traceable.
- The search provider is configurable (`brave`, `tavily`, or `serper`) in `MODELS.json`; the key comes from `.env`. If no key is set, `web_search` is unavailable and models are told so.

### Chat search

- Search the full text of past conversations, queried directly against the local database (not Discord's search).
- Results show a short snippet, the matching chat, and a link that jumps to the channel.
- Filters for date range and chat name.
- Search results respect Discord permissions — this server is private, so only you can see them anyway.

## Commands (planned)

| Command | Description |
| --- | --- |
| `/search <query>` | Search past conversations and jump to the matching chat. |
| `/model` | Show or change the current chat's model; `/model set <provider> <model>` with autocomplete of available models. |
| `/model default <provider> <model>` | Set the server-wide default model for new chats. |
| `/pricing` | List models, base prices, active windows, and provider availability. |
| `/pricing edit <provider> <model>` | Open a modal to edit prices or peak windows; writes back to `MODELS.json`. |
| `/web <query>` | Force a web search in the current chat and show results with links. |
| `/browse <url>` | Fetch a URL in the current chat and return its markdown content. |
| `/screenshot <url>` | Render a URL in headless Chromium and attach a screenshot; `full_page` captures the whole page. |
| `/tools` | Show or toggle web search and browsing for the current chat. |
| `/limits` | Two embeds: Brave Search quota/credit and AI spend/pricing by model. |
| `/personality` | `list`, `use <name>`, `default <name>`, `add` (modal), `remove <name>`. |
| `/chat` | Current chat info: model, message count, token totals, exact cost, description, and link. |
| `/new` | Start a new chat (useful if `#create-chat` is missing). |
| `/archive` | Mark the current chat as finished. |
| `/delete` | Delete the current chat channel after confirmation. |
| `/system prompt` | Open a modal to edit the system prompt. |
| `/settings` | Show the settings panel. |

## Configuration

### `.env`

API keys are configured independently, one per provider. Only set the providers you use.

```env
DISCORD_TOKEN=
DISCORD_GUILD_ID=

# Provider keys — a provider with no key is disabled and can't be selected.
DEEPSEEK_API_KEY=
OPENAI_API_KEY=
ANTHROPIC_API_KEY=

# Web search. Set the key for the provider selected in MODELS.json
# (provider: "brave" | "tavily" | "serper"). Browse needs no key.
BRAVE_SEARCH_API_KEY=
TAVILY_API_KEY=
SERPER_API_KEY=

# Optional page-rendering fallbacks for sites that block requests.
JINA_API_KEY=
FIRECRAWL_API_KEY=

# Optional: use a system Chrome/Chromium instead of Playwright's download.
BROWSER_EXECUTABLE_PATH=

# Optional: IANA timezone for date/time context. Defaults to CST (UTC-6).
USER_TIMEZONE=

# Optional. Defaults to ./data/agent.db and is created automatically.
DATABASE_PATH=
```

The bot creates the database, the `── new chat ──` and `── chats ──` categories, `#create-chat`, and the settings channel on first launch if they don't exist. `#info` is created and kept up to date as well.

### `MODELS.json`

```json
{
  "defaultModel": "deepseek/deepseek-flash",
  "tools": {
    "webSearch": {
      "provider": "brave",
      "apiKeyEnv": "BRAVE_SEARCH_API_KEY",
      "maxResults": 5,
      "timeoutMs": 8000,
      "monthlyCreditUsd": 5,
      "costPerThousandUsd": 5
    },
    "browse": {
      "enabled": true,
      "providers": ["browser", "native", "jina"],
      "timeoutMs": 15000,
      "maxBytes": 2000000,
      "maxRedirects": 5,
      "browser": {
        "headless": true,
        "channel": "chromium",
        "timeoutMs": 45000,
        "waitMs": 2000,
        "challengeWaitMs": 15000,
        "timezone": "America/Chicago"
      }
    }
  },
  "providers": {
    "deepseek": {
      "label": "DeepSeek",
      "baseUrl": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "models": {
        "deepseek-flash": {
          "label": "DeepSeek-V4.1-Flash-1017",
          "contextWindow": 131072,
          "maxOutput": 8192,
          "vision": true,
          "tools": ["web_search", "browse"],
          "pricing": {
            "currency": "USD",
            "unit": "per_1m_tokens",
            "input": 0.15,
            "output": 0.6,
            "cacheRead": 0.003,
            "cacheWrite": null,
            "windows": [
              {
                "label": "Peak",
                "days": ["mon", "tue", "wed", "thu", "fri"],
                "start": "01:00",
                "end": "04:00",
                "timezone": "UTC",
                "input": 0.3,
                "output": 1.2,
                "cacheRead": 0.006
              },
              {
                "label": "Peak",
                "days": ["mon", "tue", "wed", "thu", "fri"],
                "start": "06:00",
                "end": "10:00",
                "timezone": "UTC",
                "input": 0.3,
                "output": 1.2,
                "cacheRead": 0.006
              }
            ]
          }
        }
      }
    }
  }
}
```

Rules:

- `apiKeyEnv` names the environment variable; the key itself is never stored in JSON.
- Missing or empty key ⇒ provider disabled and its models hidden from selection.
- Windows are evaluated in order; the first matching window wins, otherwise base prices apply.
- A window may set `multiplier` (applied to base prices) or explicit `input`/`output` prices.
- `vision: true` is required before images can be sent to that model.
- `tools` lists the tools a model may call; omit a tool to deny it for that model.
- `web_search` needs the configured search provider's key; `browse` needs no key.
- `tools.webSearch.timeoutMs` defaults to 8000 ms (a few seconds above typical Brave latency). Timed-out searches return a clear error instead of hanging.
- Tool calls are serialized globally: only one search or browse runs at a time.
- `tools.webSearch.provider` accepts `brave`, `tavily`, or `serper`; set `apiKeyEnv` to the matching key. Cheapest depends on volume: Brave has a free monthly tier, Tavily has a small free credit allowance, Serper has the lowest per-search paid rate — check current pricing.
- `tools.browse.providers` is a fallback chain. `browser` runs real headless Chromium via Playwright; `native` fetches with browser-like headers; `jina` uses Jina Reader (keyless, optional `JINA_API_KEY`); `tavily` uses Tavily Extract; `firecrawl` uses Firecrawl scrape.
- Fallback providers send the URL to a third party. Remove them from `providers` if that matters for a given page.
- No fetcher can defeat every anti-bot system; if a site still blocks, use its official API or a site-specific integration.
- Unknown fields are ignored, so provider-specific extras can be added freely.
- Prices in this example are the configured DeepSeek-V4.1-Flash-1017 rates; peak windows use UTC and exclude Chinese public holidays (holidays are not modelled automatically).

## Architecture sketch

```
Discord (discord.js)
        │  events: messages, interactions, modals
        ▼
   Bot layer ── commands, modals, channel & category ordering
        │
        ▼
  Chat service ── one channel = one conversation
        │   ├── 1–3 word naming / topic generation
        │   ├── message history & context
        │   └── markdown formatting & chunking
        ▼
   Agent layer ── system prompt, model calls, vision input
        │  ▲
        │  └── model router + pricing engine
        ├──> tool runtime ── web_search + browse (HTML → markdown, citations)
        ▼
  SQLite (source of truth) ── conversations, messages, settings, usage, FTS
        ▲
        │
  MODELS.json ── providers, models, capabilities, tools, prices, peak windows
  personalities.json ── named personality prompts + default
  .env        ── per-provider and search API keys (never in JSON or DB)
```

The bot writes user input to SQLite first, then builds context from SQLite. Discord is rendered from the database, and `MODELS.json` is rendered from disk — neither is used as storage.

## Data model (planned)

```sql
conversations(id, title, description, channel_id, provider_id, model_id, personality,
              status, created_at, updated_at, last_message_at)
messages(id, conversation_id, role, content, attachments,
         tool_calls, sources,
         prompt_tokens, completion_tokens, cached_tokens,
         unit_price_input, unit_price_output, price_window, cost, created_at)
settings(key, value)                 -- system prompt, default model, temperature, …
messages_fts                          -- full-text search index
```

- `title` is the 1–3 word channel name; `description` is the longer topic text.
- `last_message_at` drives category ordering (newest first).
- Cost and the applied price window are written onto each message, so later edits to `MODELS.json` are purely forward-looking.
- `tool_calls` records searches and fetched URLs; `sources` keeps the cited title/URL pairs used in the reply.
- The topic spend cache is stored per channel with its last-updated timestamp to respect Discord's 2-per-10-minutes limit.

## Tech stack

- **[discord.js](https://discord.js.org/)** — Discord gateway, slash commands, modals, components, channel ordering.
- **Node.js (ES modules)** — no build step; runs directly with `node`.
- **SQLite** (via Node's built-in `node:sqlite`, created automatically on first run) — chat history, settings, usage, and the search index.
- **`MODELS.json`** — provider/model registry, capabilities, and pricing including peak windows, loaded at runtime.
- **Model router** — DeepSeek and OpenAI-compatible endpoints behind one interface; currently configured with `deepseek/deepseek-flash`.
- **Tool runtime** — Playwright headless Chromium with stealth patches for rendered pages, plus native fetch, Jina Reader, Tavily and Firecrawl fallbacks, with HTML→markdown conversion and URL/size guards.

## Getting started

1. Create a private Discord server for the agent.
2. Create a Discord application in the [Developer Portal](https://discord.com/developers/applications) and add a bot.
3. Enable the **Message Content** and **Server Members** privileged intents.
4. Invite the bot with permissions: manage channels, manage messages, send messages, embed links, attach files, read message history.
5. Copy `.env.example` to `.env` and fill in `DISCORD_TOKEN`, `DISCORD_GUILD_ID`, the provider keys you use, and a search key if you want web search. Providers without keys will be disabled.
6. Edit `MODELS.json` to match your providers, models, and prices, and list `web_search`/`browse` under the models that may use them. Add peak windows where a provider has time-based pricing.
7. Install the headless browser once:

```bash
npx playwright install chromium
```

8. Install dependencies and run:

```bash
npm install
npm run dev
```

The database is created on first launch if missing, and the server layout (`#info`, categories, `#create-chat`, settings channel) is created or reconciled automatically. `personalities.json` is created with defaults if absent.

### Linux / servers

The headless browser is cross-platform, but Linux needs the Chromium browser and its system libraries:

```bash
npx playwright install --with-deps chromium
```

If dependencies cannot be installed system-wide, install them manually or set `BROWSER_EXECUTABLE_PATH` (or `browse.browser.executablePath` in `MODELS.json`) to an existing Chrome/Chromium binary. Running as root or in a container already works because the launch args include `--no-sandbox`. Keep `browser.headless: true` on servers without a display.

## Design principles

- **Discord-native.** Use channels, categories, modals, and markdown the way Discord intends, instead of reinventing a UI.
- **Local-first storage.** SQLite is the source of truth; Discord is a disposable view. Clearing, deleting, or re-creating a channel never loses a conversation.
- **Config is data.** Models and prices live in `MODELS.json`, personalities in `personalities.json`, secrets in `.env`, and history in SQLite. Each JSON file is read from disk on every access — never cached in memory — so manual edits and Discord commands take effect immediately.
- **Fail closed on missing keys.** A provider without an API key is not selectable, rather than failing at request time.
- **Respect Discord's limits.** Category reordering and topic spend updates are batched and rate-limit aware (2 topic edits per 10 minutes).
- **Cite when useful.** Sources are stored for traceability but not appended to replies by default; the model includes links when the user asks or when they add value.
- **Single user, private server.** No multi-tenant auth or public command surface is needed.
- **Low friction.** The path to a new chat is: open `#create-chat`, pick a model, type.

## Roadmap

- [x] Bootstrap discord.js client, slash commands, and modal handling
- [x] SQLite schema with automatic database/file creation on first run
- [x] `MODELS.json` loader with validation, file watching, and hot reload
- [x] Provider availability checks from `.env`; hide/disable providers without keys
- [x] Pricing engine with base prices, peak windows, and per-message cost metering
- [x] Server layout reconciliation: `#info`, `── new chat ──`, `#create-chat`, `── chats ──`
- [x] First-message flow: short name, description, topic, move, respawn `#create-chat`
- [x] Category ordering by `last_message_at` (newest chat first)
- [x] Batched topic spend updater (≈ every 10 minutes, rate-limit aware)
- [x] Model selector dropdown and `/model` switching
- [x] `/pricing` view and modal edits that write back to `MODELS.json`
- [x] `/chat` info: model, tokens, and running cost
- [x] Conversation persistence and context management from the database
- [x] Startup reconciliation: reattach or recreate channels from stored conversations
- [ ] Streaming responses with Discord-safe formatting and chunking
- [x] Image/vision input gated on model capabilities
- [x] Web tools: search, browse, HTML→markdown, SSRF guards, source citations (search needs `BRAVE_SEARCH_API_KEY`)
- [x] Full-text chat search backed by SQLite
- [x] System prompt settings panel with modals
- [x] Personality system with `personalities.json` and Discord add/remove/use commands
- [x] `#info` command reference channel, auto-updated
