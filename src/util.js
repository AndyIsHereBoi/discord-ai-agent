const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "to", "of", "in", "on", "for", "with", "about",
  "can", "could", "would", "should", "please", "help", "me", "my", "i", "we", "you", "is",
  "are", "was", "were", "be", "been", "do", "does", "did", "how", "what", "why", "when",
  "where", "which", "who", "this", "that", "it", "its", "as", "at", "by", "from", "so",
]);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const truncate = (text, max = 2000) => {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
};

export const sanitizeChannelName = (title) => {
  const cleaned = String(title ?? "")
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=[\]{}|\\;:'",.<>/?]/g, " ")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join("-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 90) || "new-chat";
};

export const fallbackSummary = (text) => {
  const words = String(text ?? "")
    .replace(/<@!?\d+>/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];
  const meaningful = words.filter((word) => word.length > 2 && !STOPWORDS.has(word));
  const picked = (meaningful.length >= 2 ? meaningful : words).slice(0, 3);
  return picked.length > 0 ? picked.join(" ") : "new chat";
};

export const cleanDescription = (text, max = 190) => {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .replace(/[*_`~|]/g, "")
    .trim();
  return truncate(value, max);
};

// Split markdown into Discord-sized messages while keeping code fences balanced.
export const chunkMarkdown = (text, limit = 1900) => {
  const content = String(text ?? "").trim();
  if (!content) return [""];
  const chunks = [];
  const lines = content.split("\n");
  let current = "";
  let fence = null;

  const flush = () => {
    if (!current.trim()) return;
    let value = current.trimEnd();
    if (fence) value += `\n\`\`\``;
    chunks.push(value);
    current = fence ? `\`\`\`${fence}\n` : "";
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^```(\S*)/);
    if (fenceMatch) {
      if (fence) fence = null;
      else fence = fenceMatch[1] || "";
    }

    const addition = `${current ? "\n" : ""}${line}`;
    if (current.length + addition.length > limit) {
      flush();
    }
    current += addition;
  }
  if (current.trim()) {
    if (fence) current += "\n```";
    chunks.push(current.trimEnd());
  }
  return chunks.length > 0 ? chunks : [truncate(content, limit)];
};

export const stripMarkdown = (text) =>
  String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~|-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const escapeMarkdown = (text) => String(text ?? "").replace(/([*_`~|>])/g, "\\$1");

// Wrap URLs in <...> so Discord never renders link previews/embeds.
export const suppressEmbeds = (text) =>
  String(text ?? "")
    // Repair malformed double-wrapped links like https://<www.example.com>.
    .replace(/https?:\/\/<(www\.[^<>\s]+)>/g, "<https://$1>")
    // Markdown links: keep the label, wrap the destination.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "[$1](<$2>)")
    .replace(/\[([^\]]+)\]\((www\.[^\s)]+)\)/g, "[$1](<$2>)")
    // Bare URLs: leave already-wrapped <url> alone, wrap everything else.
    .replace(
      /<((?:https?:\/\/|www\.)[^<>\s]+)>|((?:https?:\/\/|www\.)[^\s<>()]+)/g,
      (match, wrapped, bare) => {
        if (wrapped) return match;
        const trailing = bare.match(/[.,!?;:]+$/)?.[0] ?? "";
        const url = trailing ? bare.slice(0, -trailing.length) : bare;
        return `<${url}>${trailing}`;
      },
    );
