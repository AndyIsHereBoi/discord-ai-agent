import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import TurndownService from "turndown";
import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { toolsConfig } from "./config.js";
import { getSetting, recordApiUsage, setSetting } from "./db.js";
import { truncate } from "./util.js";

const stealth = StealthPlugin();
// Keep the profile consistent with the Linux host and avoid own-property
// patches that fingerprinting scripts detect. Real webdriver/languages/plugins
// behavior is left to the browser.
for (const evasion of [
  "navigator.hardwareConcurrency",
  "navigator.webdriver",
  "navigator.languages",
  "navigator.plugins",
  "navigator.permissions",
  "webgl.vendor",
  "user-agent-override",
]) {
  stealth.enabledEvasions.delete(evasion);
}
chromium.use(stealth);

const platformToken =
  process.platform === "win32"
    ? "Windows NT 10.0; Win64; x64"
    : process.platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : `X11; Linux ${os.arch() === "arm64" ? "aarch64" : "x86_64"}`;

const DEFAULT_UA = `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36`;

const platformName = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
const architecture = os.arch() === "arm64" ? "arm" : os.arch() === "ia32" ? "x86" : "x86";
const bitness = os.arch() === "ia32" ? "32" : "64";
const platformVersion = os.release().split("-")[0];

const buildClientHints = (fullVersion) => {
  const major = String(fullVersion).split(".")[0];
  const brands = [
    { brand: "Google Chrome", version: major },
    { brand: "Chromium", version: major },
    { brand: "Not_A Brand", version: "99" },
  ];
  const fullVersionList = [
    { brand: "Google Chrome", version: fullVersion },
    { brand: "Chromium", version: fullVersion },
    { brand: "Not_A Brand", version: "99.0.0.0" },
  ];
  const highEntropy = {
    architecture,
    bitness,
    brands,
    fullVersionList,
    mobile: false,
    model: "",
    platform: platformName,
    platformVersion,
    uaFullVersion: fullVersion,
    wow64: false,
  };
  return {
    brands,
    highEntropy,
    headers: {
      "sec-ch-ua": brands.map((entry) => `"${entry.brand}";v="${entry.version}"`).join(", "),
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": `"${platformName}"`,
      "sec-ch-ua-platform-version": `"${platformVersion}"`,
      "sec-ch-ua-arch": `"${architecture}"`,
      "sec-ch-ua-bitness": `"${bitness}"`,
      "sec-ch-ua-model": "",
      "sec-ch-ua-full-version": `"${fullVersion}"`,
      "sec-ch-ua-full-version-list": fullVersionList
        .map((entry) => `"${entry.brand}";v="${entry.version}"`)
        .join(", "),
      "sec-ch-ua-wow64": "?0",
    },
  };
};

const clientHintsScript = (fullVersion) => {
  const { brands, highEntropy } = buildClientHints(fullVersion);
  return `
    (() => {
      const brands = ${JSON.stringify(brands)};
      const highEntropy = ${JSON.stringify(highEntropy)};
      const data = {
        brands,
        mobile: false,
        platform: ${JSON.stringify(platformName)},
        getHighEntropyValues: async (hints = []) => {
          const result = { brands, mobile: false, platform: ${JSON.stringify(platformName)} };
          for (const hint of hints) {
            if (Object.prototype.hasOwnProperty.call(highEntropy, hint)) {
              result[hint] = highEntropy[hint];
            }
          }
          return result;
        },
        toJSON() {
          return { brands, mobile: false, platform: ${JSON.stringify(platformName)} };
        },
      };
      try {
        Object.defineProperty(Navigator.prototype, 'userAgentData', {
          configurable: true,
          enumerable: true,
          get: () => data,
        });
      } catch {}
    })();
  `;
};

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});

turndown.remove(["script", "style", "noscript", "svg", "iframe", "form", "nav", "footer"]);
turndown.addRule("ignoreImages", {
  filter: ["img", "picture", "video", "audio"],
  replacement: () => "",
});

const PRIVATE_V4 = [
  [/^10\./, 8],
  [/^127\./, 8],
  [/^169\.254\./, 16],
  [/^172\.(1[6-9]|2\d|3[01])\./, 12],
  [/^192\.168\./, 16],
  [/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, 10],
  [/^0\./, 8],
];

const isPrivateAddress = (address) => {
  if (net.isIPv4(address)) {
    return PRIVATE_V4.some(([pattern, bits]) => {
      const match = address.match(pattern);
      if (!match) return false;
      if (bits === 8 && pattern.source === "^0\\.") return true;
      return true;
    });
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
  }
  return false;
};

export const assertPublicUrl = async (rawUrl) => {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("That is not a valid URL.");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only http and https URLs are supported.");
  }
  if (url.username || url.password) {
    throw new Error("URLs with credentials are not allowed.");
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".internal")) {
    throw new Error("Local addresses are not allowed.");
  }
  const addresses = net.isIP(hostname)
    ? [{ address: hostname }]
    : await dns.lookup(hostname, { all: true });
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Private or local addresses are not allowed.");
  }
  return url;
};

const readBodyLimited = async (response, maxBytes) => {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`Response is larger than ${Math.round(maxBytes / 1000)} KB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const withTimeout = (signal, ms) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

const looksBlocked = (markdown) => {
  const text = String(markdown ?? "");
  if (text.trim().length > 4000) return false;
  return /(access denied|403 forbidden|request blocked|captcha|verify you are human|enable javascript|unusual traffic|cloudflare ray id|something went wrong on our end|error page \||pardon our interruption|checking your browser|before you access)/i.test(
    text,
  );
};

const CHALLENGE_TEXT =
  /(checking your browser|pardon our interruption|verify you are human|just a moment|enable javascript and cookies)/i;

const waitForChallengeResolution = async (page, timeoutMs = 15_000, onProgress = null) => {
  const readText = () =>
    page.evaluate(() => document.body?.innerText?.slice(0, 2000) ?? "").catch(() => null);
  const initial = await readText();
  if (initial == null || !CHALLENGE_TEXT.test(initial)) return;
  onProgress?.("challenge");
  await page
    .waitForFunction(
      () =>
        (() => {
          const text = document.body?.innerText ?? "";
          return (
            text.length > 200 &&
            !/(checking your browser|pardon our interruption|verify you are human|just a moment|enable javascript and cookies)/i.test(
              text,
            )
          );
        })(),
      { timeout: timeoutMs, polling: 250 },
    )
    .catch(() => {});
  await page.waitForTimeout(400);
  onProgress?.("resolved");
};

let browserPromise = null;

const getBrowser = async () => {
  if (!browserPromise) {
    const browserConfig = toolsConfig().browse?.browser ?? {};
    browserPromise = chromium
      .launch({
        headless: browserConfig.headless !== false,
        channel: browserConfig.channel || undefined,
        executablePath: browserConfig.executablePath || process.env.BROWSER_EXECUTABLE_PATH || undefined,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--disable-dev-shm-usage",
          "--no-sandbox",
          "--lang=en-US",
          ...(process.platform === "linux"
            ? [
                "--disable-setuid-sandbox",
                "--enable-unsafe-swiftshader",
                "--use-gl=angle",
                "--use-angle=swiftshader",
              ]
            : []),
        ],
      })
      .catch((error) => {
        browserPromise = null;
        throw error;
      });
  }
  return browserPromise;
};

const STEALTH_SCRIPT = `
  (() => {
    try {
      delete navigator.webdriver;
    } catch {}
    try {
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        configurable: true,
        get: () => false,
      });
    } catch {}
    if (!window.chrome) window.chrome = { runtime: {} };
  })();
`;

const browserBrowse = async (rawUrl, { signal, onProgress, onChallenge } = {}) => {
  const settings = toolsConfig().browse ?? {};
  const browserConfig = settings.browser ?? {};
  const url = await assertPublicUrl(rawUrl);
  const browser = await getBrowser();
  const fullVersion = browser.version();
  const clientHints = buildClientHints(fullVersion);
  const context = await browser.newContext({
    userAgent: settings.userAgent ?? DEFAULT_UA,
    viewport: { width: 1366, height: 768 },
    screen: { width: 1366, height: 768 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: browserConfig.timezone ?? "America/Chicago",
    colorScheme: "light",
    javaScriptEnabled: true,
    serviceWorkers: "block",
    extraHTTPHeaders: {
      "accept-language": settings.acceptLanguage ?? "en-US",
      ...clientHints.headers,
    },
  });

  if (signal?.aborted) {
    await context.close().catch(() => {});
    throw new DOMException("Aborted", "AbortError");
  }
  const closeOnAbort = () => context.close().catch(() => {});
  signal?.addEventListener("abort", closeOnAbort, { once: true });
  try {
    await context.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (type === "image" || type === "media" || type === "font") {
        return route.abort();
      }
      try {
        const host = new URL(route.request().url()).hostname;
        if (
          /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adnxs\.com|criteo\.com|taboola\.com|outbrain\.com|scorecardresearch\.com|quantserve\.com)$/.test(
            host,
          )
        ) {
          return route.abort();
        }
      } catch {}
      return route.continue();
    });
    await context.addInitScript(STEALTH_SCRIPT);
    await context.addInitScript(clientHintsScript(fullVersion));
      const page = await context.newPage();
    page.setDefaultTimeout(Number(browserConfig.timeoutMs ?? 30_000));
    page.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));
    await page.goto(url.toString(), {
      waitUntil: "domcontentloaded",
      timeout: Number(browserConfig.timeoutMs ?? 45_000),
    });
    // Extract as soon as real text exists. Some sites (e.g. AP) initially render
    // content and then blank the body while scripts reload; waiting for
    // networkidle can miss the usable content.
    await page
      .waitForFunction(
        () => (document.body?.innerText?.trim().length ?? 0) > 100,
        { timeout: 10_000, polling: 100 },
      )
      .catch(() => {});
    await waitForChallengeResolution(
      page,
      Number(browserConfig.challengeWaitMs ?? 15_000),
      onProgress,
    );
    await page.waitForTimeout(Number(browserConfig.waitMs ?? 2000));

    const title = await page.title();
    const extracted = await page.evaluate(() => ({
      html: document.body ? document.body.innerHTML.slice(0, 1_000_000) : "",
      text: document.body ? (document.body.innerText || "").slice(0, 60_000) : "",
    }));

    const cleanedHtml = extracted.html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(
        /<(script|style|noscript|svg|iframe|template|form|nav|footer|header|aside|button)[^>]*>[\s\S]*?<\/\1>/gi,
        " ",
      );
    let markdown = turndown.turndown(cleanedHtml).replace(/\n{3,}/g, "\n\n").trim();
    if (markdown.length < 200) markdown = extracted.text.trim();
    if (!markdown) throw new Error("browser returned no readable content");
    if (looksBlocked(markdown)) {
      const screenshot = await page
        .screenshot({ type: "jpeg", quality: 80 })
        .catch(() => null);
      await onChallenge?.({
        url: page.url() || url.toString(),
        title: title || url.hostname,
        screenshot,
      });
      throw new Error("browser hit a bot challenge page");
    }

    return {
      url: page.url() || url.toString(),
      title: title || url.hostname,
      markdown: truncate(markdown, 60_000),
      truncated: markdown.length > 60_000,
      provider: "browser",
    };
  } finally {
    signal?.removeEventListener?.("abort", closeOnAbort);
    await context.close().catch(() => {});
  }
};

const nativeBrowse = async (rawUrl, { signal } = {}) => {
  const settings = toolsConfig().browse ?? {};
  const maxBytes = Number(settings.maxBytes ?? 2_000_000);
  const timeoutMs = Number(settings.timeoutMs ?? 15_000);
  const maxRedirects = Number(settings.maxRedirects ?? 5);

  let url = await assertPublicUrl(rawUrl);
  let response;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    response = await fetch(url, {
      redirect: "manual",
      signal: withTimeout(signal, timeoutMs),
      headers: {
        "user-agent": settings.userAgent ?? DEFAULT_UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        "accept-language": settings.acceptLanguage ?? "en-US",
        "cache-control": "no-cache",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
        "sec-fetch-user": "?1",
        "upgrade-insecure-requests": "1",
      },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect without a location.");
      url = await assertPublicUrl(new URL(location, url).toString());
      continue;
    }
    break;
  }

  if (!response.ok) throw new Error(`native fetch returned HTTP ${response.status}`);
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/") && !contentType.includes("json") && !contentType.includes("xml")) {
    throw new Error(`unsupported content type: ${contentType || "unknown"}`);
  }

  const buffer = await readBodyLimited(response, maxBytes);
  const body = buffer.toString("utf8");
  const title =
    body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() ?? url.hostname;
  let markdown;
  if (contentType.includes("html") || body.trimStart().startsWith("<")) {
    const cleaned = body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, " ");
    markdown = turndown.turndown(cleaned);
  } else {
    markdown = body;
  }
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();
  if (looksBlocked(markdown)) throw new Error("page looked like a bot challenge");

  return {
    url: url.toString(),
    title,
    markdown: truncate(markdown, 60_000),
    truncated: markdown.length > 60_000,
    provider: "native",
  };
};

export const screenshotUrl = async (rawUrl, { signal, fullPage = false, onProgress } = {}) => {
  const settings = toolsConfig().browse ?? {};
  const browserConfig = settings.browser ?? {};
  const url = await assertPublicUrl(rawUrl);
  const browser = await getBrowser();
  const fullVersion = browser.version();
  const clientHints = buildClientHints(fullVersion);
  const context = await browser.newContext({
    userAgent: settings.userAgent ?? DEFAULT_UA,
    viewport: { width: 1366, height: 768 },
    screen: { width: 1366, height: 768 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: browserConfig.timezone ?? "America/Chicago",
    colorScheme: "light",
    serviceWorkers: "block",
    extraHTTPHeaders: {
      "accept-language": settings.acceptLanguage ?? "en-US",
      ...clientHints.headers,
    },
  });

  try {
    await context.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (type === "media" || type === "font") return route.abort();
      return route.continue();
    });
    await context.addInitScript(STEALTH_SCRIPT);
    await context.addInitScript(clientHintsScript(fullVersion));
    const page = await context.newPage();
    page.setDefaultTimeout(Number(browserConfig.timeoutMs ?? 30_000));
    await page.goto(url.toString(), {
      waitUntil: "domcontentloaded",
      timeout: Number(browserConfig.timeoutMs ?? 45_000),
    });
    await page
      .waitForFunction(() => (document.body?.innerText?.trim().length ?? 0) > 20, {
        timeout: 8_000,
        polling: 100,
      })
      .catch(() => {});
    await waitForChallengeResolution(
      page,
      Number(browserConfig.challengeWaitMs ?? 15_000),
      onProgress,
    );
    await page.waitForTimeout(Number(browserConfig.waitMs ?? 2000));
    const buffer = await page.screenshot({ type: "jpeg", quality: 80, fullPage });
    const title = await page.title();
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    return {
      buffer,
      title: title || url.hostname,
      url: page.url() || url.toString(),
      blocked: looksBlocked(text),
    };
  } finally {
    await context.close().catch(() => {});
  }
};

const jinaBrowse = async (rawUrl, { signal } = {}) => {
  const url = await assertPublicUrl(rawUrl);
  const key = process.env.JINA_API_KEY?.trim();
  const response = await fetch(`https://r.jina.ai/${url.toString()}`, {
    headers: {
      accept: "text/plain",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    signal: withTimeout(signal, 30_000),
  });
  if (!response.ok) throw new Error(`Jina Reader returned HTTP ${response.status}`);
  const body = await response.text();
  const targetError = body.match(/Target URL returned error (\d{3})/i);
  if (targetError) throw new Error(`Jina target returned HTTP ${targetError[1]}`);
  if (looksBlocked(body)) throw new Error("Jina returned a bot challenge");

  let title = url.hostname;
  let markdown = body;
  const titleMatch = body.match(/^Title:\s*(.+)$/m);
  if (titleMatch) title = titleMatch[1].trim();
  const contentIndex = body.indexOf("Markdown Content:");
  if (contentIndex >= 0) markdown = body.slice(contentIndex + "Markdown Content:".length).trim();
  if (!markdown) throw new Error("Jina returned no content");

  return {
    url: url.toString(),
    title,
    markdown: truncate(markdown, 60_000),
    truncated: markdown.length > 60_000,
    provider: "jina",
  };
};

const tavilyBrowse = async (rawUrl, { signal } = {}) => {
  const url = await assertPublicUrl(rawUrl);
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) throw new Error("TAVILY_API_KEY is not set");
  const response = await fetch("https://api.tavily.com/extract", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ api_key: key, urls: [url.toString()], extract_depth: "basic" }),
    signal: withTimeout(signal, 45_000),
  });
  if (!response.ok) throw new Error(`Tavily extract returned HTTP ${response.status}`);
  const data = await response.json();
  const content = data.results?.[0]?.raw_content;
  if (!content) throw new Error("Tavily extract returned no content");
  return {
    url: url.toString(),
    title: data.results[0].title ?? url.hostname,
    markdown: truncate(content.replace(/\n{3,}/g, "\n\n").trim(), 60_000),
    truncated: content.length > 60_000,
    provider: "tavily",
  };
};

const firecrawlBrowse = async (rawUrl, { signal } = {}) => {
  const url = await assertPublicUrl(rawUrl);
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  if (!key) throw new Error("FIRECRAWL_API_KEY is not set");
  const response = await fetch("https://api.firecrawl.dev/v1/scrape", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ url: url.toString(), formats: ["markdown"], onlyMainContent: true }),
    signal: withTimeout(signal, 60_000),
  });
  if (!response.ok) throw new Error(`Firecrawl returned HTTP ${response.status}`);
  const data = await response.json();
  const markdown = data.data?.markdown;
  if (!markdown) throw new Error("Firecrawl returned no content");
  return {
    url: url.toString(),
    title: data.data?.metadata?.title ?? url.hostname,
    markdown: truncate(markdown.replace(/\n{3,}/g, "\n\n").trim(), 60_000),
    truncated: markdown.length > 60_000,
    provider: "firecrawl",
  };
};

const BROWSE_PROVIDERS = {
  browser: browserBrowse,
  native: nativeBrowse,
  jina: jinaBrowse,
  tavily: tavilyBrowse,
  firecrawl: firecrawlBrowse,
};

export const browseUrl = async (rawUrl, { signal, onProgress, onChallenge } = {}) => {
  const settings = toolsConfig().browse ?? {};
  const providers = Array.isArray(settings.providers) && settings.providers.length > 0
    ? settings.providers
    : ["browser", "native", "jina"];
  const errors = [];

  for (const provider of providers) {
    const fetcher = BROWSE_PROVIDERS[provider];
    if (!fetcher) {
      errors.push(`${provider}: unknown provider`);
      continue;
    }
    try {
      return await fetcher(rawUrl, { signal, onProgress, onChallenge });
    } catch (error) {
      errors.push(`${provider}: ${error.message}`);
      console.warn(`[browse] ${provider} failed for ${rawUrl}: ${error.message}`);
      if (provider === "browser" && /target crashed|crash|target closed/i.test(error.message)) {
        try {
          return await fetcher(rawUrl, { signal, onProgress, onChallenge });
        } catch (retryError) {
          errors.push(`browser retry: ${retryError.message}`);
          console.warn(`[browse] browser retry failed for ${rawUrl}: ${retryError.message}`);
        }
      }
    }
  }

  throw new Error(`Could not fetch page. ${truncate(errors.join("; "), 400)}`);
};

const braveQuota = {
  updatedAt: 0,
  status: null,
  monthlyLimit: null,
  monthlyRemaining: null,
  monthlyResetSeconds: null,
  perSecondLimit: null,
  perSecondRemaining: null,
  perSecondResetSeconds: null,
  probe: false,
};

try {
  const stored = getSetting("brave_quota");
  if (stored) Object.assign(braveQuota, JSON.parse(stored));
} catch {
  // Ignore malformed persisted quota data.
}

const headerNumbers = (headers, name) =>
  (headers.get(name) ?? "")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isFinite(value));

const captureBraveHeaders = (headers, status) => {
  const limits = headerNumbers(headers, "x-ratelimit-limit");
  const remaining = headerNumbers(headers, "x-ratelimit-remaining");
  const reset = headerNumbers(headers, "x-ratelimit-reset");
  if (limits.length === 0 && remaining.length === 0) return;
  const policy = (headers.get("x-ratelimit-policy") ?? "")
    .split(",")
    .map((value) => value.trim());
  let monthlyIndex = policy.findIndex((value) => /w=2592000/.test(value));
  if (monthlyIndex < 0 && limits.length > 1) monthlyIndex = 1;
  const index = monthlyIndex >= 0 ? monthlyIndex : 1;
  Object.assign(braveQuota, {
    updatedAt: Date.now(),
    status,
    perSecondLimit: limits[0] ?? braveQuota.perSecondLimit,
    perSecondRemaining: remaining[0] ?? braveQuota.perSecondRemaining,
    perSecondResetSeconds: reset[0] ?? braveQuota.perSecondResetSeconds,
    monthlyLimit: limits[index] ?? braveQuota.monthlyLimit,
    monthlyRemaining: remaining[index] ?? braveQuota.monthlyRemaining,
    monthlyResetSeconds: reset[index] ?? braveQuota.monthlyResetSeconds,
  });
  setSetting("brave_quota", JSON.stringify(braveQuota));
};

export const getBraveQuota = () => ({ ...braveQuota });

export const refreshBraveQuota = async () => {
  if (braveQuota.updatedAt && Date.now() - braveQuota.updatedAt < 120_000) {
    return getBraveQuota();
  }
  const settings = toolsConfig().webSearch ?? {};
  const key = process.env[settings.apiKeyEnv ?? "BRAVE_SEARCH_API_KEY"]?.trim();
  if (!key) throw new Error("Brave Search is not configured (missing API key).");
  const timeoutMs = Math.min(30_000, Math.max(3_000, Number(settings.timeoutMs ?? 8_000)));
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", "quota check");
  url.searchParams.set("count", "1");

  const response = await fetch(url, {
    headers: { accept: "application/json", "x-subscription-token": key },
    signal: AbortSignal.timeout(timeoutMs),
  });
  captureBraveHeaders(response.headers, response.status);
  if (response.ok) recordApiUsage("brave", "search");
  braveQuota.probe = true;
  if (response.status === 402) {
    markSearchExhausted(
      "brave search spending limit reached (HTTP 402). Raise the limit or wait for it to reset.",
    );
  }
  if (!response.ok && response.status !== 402 && response.status !== 429) {
    throw new Error(`Brave quota check returned HTTP ${response.status}.`);
  }
  return getBraveQuota();
};

const braveSearch = async ({ query, count, key, signal, timeoutMs }) => {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(count));
  const response = await fetch(url, {
    headers: { accept: "application/json", "x-subscription-token": key },
    signal: withTimeout(signal, timeoutMs),
  });
  captureBraveHeaders(response.headers, response.status);
  if (response.ok) recordApiUsage("brave", "search");
  if (!response.ok) throw new Error(`Brave Search returned HTTP ${response.status}.`);
  const data = await response.json();
  return (data.web?.results ?? []).slice(0, count).map((result) => ({
    title: result.title ?? result.url,
    url: result.url,
    description: (result.description ?? "").replace(/<[^>]+>/g, "").trim(),
  }));
};

const tavilySearch = async ({ query, count, key, signal, timeoutMs }) => {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      api_key: key,
      query,
      max_results: count,
      include_answer: false,
      search_depth: "basic",
    }),
    signal: withTimeout(signal, timeoutMs),
  });
  if (!response.ok) throw new Error(`Tavily returned HTTP ${response.status}.`);
  const data = await response.json();
  return (data.results ?? []).slice(0, count).map((result) => ({
    title: result.title ?? result.url,
    url: result.url,
    description: String(result.content ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
  }));
};

const serperSearch = async ({ query, count, key, signal, timeoutMs }) => {
  const response = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({ q: query, num: count }),
    signal: withTimeout(signal, timeoutMs),
  });
  if (!response.ok) throw new Error(`Serper returned HTTP ${response.status}.`);
  const data = await response.json();
  return (data.organic ?? []).slice(0, count).map((result) => ({
    title: result.title ?? result.link,
    url: result.link,
    description: String(result.snippet ?? "").trim(),
  }));
};

const SEARCH_COOLDOWN_MS = 15 * 60 * 1000;
let searchExhaustedUntil = 0;
let searchExhaustedReason = "";

export const getSearchStatus = () => ({
  exhausted: Date.now() < searchExhaustedUntil,
  reason: searchExhaustedReason,
  retryAt: searchExhaustedUntil,
});

const markSearchExhausted = (reason) => {
  searchExhaustedUntil = Date.now() + SEARCH_COOLDOWN_MS;
  searchExhaustedReason = reason;
  console.warn(`[search] ${reason}`);
};

export const webSearch = async (query, { signal } = {}) => {
  const status = getSearchStatus();
  if (status.exhausted) {
    throw new Error(
      "Web search is unavailable: the search API spending limit has been reached (HTTP 402). Raise the limit or wait for it to reset; browsing still works.",
    );
  }

  const settings = toolsConfig().webSearch ?? {};
  const provider = settings.provider ?? "brave";
  const key = process.env[settings.apiKeyEnv ?? "BRAVE_SEARCH_API_KEY"]?.trim();
  if (!key) throw new Error("Web search is not configured (missing search API key).");
  const count = Math.min(10, Math.max(1, Number(settings.maxResults ?? 5)));
  const timeoutMs = Math.min(30_000, Math.max(3_000, Number(settings.timeoutMs ?? 8_000)));

  let results;
  try {
    if (provider === "tavily") {
      results = await tavilySearch({ query, count, key, signal, timeoutMs });
    } else if (provider === "serper") {
      results = await serperSearch({ query, count, key, signal, timeoutMs });
    } else {
      results = await braveSearch({ query, count, key, signal, timeoutMs });
    }
  } catch (error) {
    if (/HTTP\s*402/.test(error.message)) {
      markSearchExhausted(
        `${provider} search spending limit reached (HTTP 402). Raise the limit or wait for it to reset.`,
      );
      throw new Error(
        "Web search is unavailable: the search API spending limit has been reached (HTTP 402). Raise the limit or wait for it to reset; browsing still works.",
      );
    }
    if (
      !signal?.aborted &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new Error(`Web search timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw error;
  }

  const markdown = results
    .map(
      (result, index) =>
        `${index + 1}. [${result.title}](${result.url})\n   ${result.description}`.trim(),
    )
    .join("\n");

  return {
    query,
    results,
    markdown: markdown || "No results.",
  };
};

export const webToolsEnabled = () => {
  const browseEnabled = toolsConfig().browse?.enabled !== false;
  const key = process.env[toolsConfig().webSearch?.apiKeyEnv ?? "BRAVE_SEARCH_API_KEY"];
  const searchStatus = getSearchStatus();
  const searchEnabled = Boolean(key) && !searchStatus.exhausted;
  return { searchEnabled, browseEnabled, searchStatus };
};

export const toolDefinitions = () => {
  const { searchEnabled, browseEnabled } = webToolsEnabled();
  const definitions = [];
  if (searchEnabled) {
    definitions.push({
      type: "function",
      function: {
        name: "web_search",
        description: "Search the web and return ranked results with titles, URLs and snippets.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "The search query." },
          },
          required: ["query"],
        },
      },
    });
  }
  if (browseEnabled) {
    definitions.push({
      type: "function",
      function: {
        name: "browse",
        description: "Fetch a web page and return its readable content converted to markdown.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "The http(s) URL to fetch." },
          },
          required: ["url"],
        },
      },
    });
  }
  return definitions;
};

const executeToolInner = async (name, args = {}, signal = null, onProgress = null, onChallenge = null) => {
  if (name === "web_search") {
    const result = await webSearch(String(args.query ?? "").trim(), { signal });
    return {
      content: `Web search results for "${result.query}":\n\n${result.markdown}`,
      sources: result.results.map((entry) => ({ title: entry.title, url: entry.url })),
      summary: `🔍 Search: ${result.query}`,
    };
  }
  if (name === "browse") {
    const result = await browseUrl(String(args.url ?? "").trim(), {
      signal,
      onProgress,
      onChallenge,
    });
    return {
      content: `Page: ${result.title}\nURL: ${result.url}\nFetched via: ${result.provider}\n\n${result.markdown}`,
      sources: [{ title: result.title, url: result.url }],
      summary: `🌐 Browsed: ${result.url}`,
    };
  }
  throw new Error(`Unknown tool: ${name}`);
};

// Serialize all tool executions: only one search/browse can run at a time.
let toolQueue = Promise.resolve();

export const executeTool = (name, args = {}, signal = null, onProgress = null, onChallenge = null) => {
  const run = toolQueue.then(() =>
    executeToolInner(name, args, signal, onProgress, onChallenge),
  );
  toolQueue = run.catch(() => {});
  return run;
};

export const formatSources = (sources) => {
  const unique = [];
  const seen = new Set();
  for (const source of sources) {
    if (!source?.url || seen.has(source.url)) continue;
    seen.add(source.url);
    unique.push(source);
  }
  if (unique.length === 0) return "";
  return `\n\n-# Sources\n${unique
    .slice(0, 8)
    .map(
      (source, index) =>
        `-# ${index + 1}. ${truncate(source.title || "source", 80)} — <${source.url}>`,
    )
    .join("\n")}`;
};
