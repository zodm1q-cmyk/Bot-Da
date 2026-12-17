/**
 * Strict allow-list for video URLs. Arbitrary URLs are never passed to yt-dlp.
 * Query parameters used by share/playlist links are removed where possible.
 */
const normalizeHost = hostname => hostname.toLowerCase()
  .replace(/^www\./, "")
  .replace(/^m\./, "")
  .replace(/^mobile\./, "");

export function extractSupportedUrl(text) {
  const candidates = String(text || "").match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/[),.!؟؛]+$/g, "");
    try {
      const url = new URL(cleaned);
      if (!["https:", "http:"].includes(url.protocol)) continue;
      const host = normalizeHost(url.hostname);

      if (host === "youtube.com" || host === "youtu.be") {
        if (host === "youtu.be") {
          const id = url.pathname.split("/").filter(Boolean)[0] || "";
          if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
            return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
          }
        }

        if (host === "youtube.com" && url.pathname === "/watch") {
          const id = url.searchParams.get("v") || "";
          if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
            return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
          }
        }

        if (host === "youtube.com") {
          const match = url.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{6,})\/?$/);
          if (match) return `https://www.youtube.com/${match[1]}/${match[2]}`;
        }
      }

      if (host === "x.com" || host === "twitter.com") {
        const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)(?:\/|$)/);
        if (match) return `https://x.com/${match[1]}/status/${match[2]}`;
      }
    } catch {
      // Ignore malformed URLs and continue searching the message.
    }
  }
  return null;
}

export function getPlatform(rawUrl) {
  const host = normalizeHost(new URL(rawUrl).hostname);
  return host === "x.com" || host === "twitter.com" ? "x" : "youtube";
}
