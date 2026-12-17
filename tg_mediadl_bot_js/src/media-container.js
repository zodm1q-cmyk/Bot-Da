import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const READY_TIMEOUT_MS = 60_000;

/**
 * One named, shared Cloudflare Container instance for this small private bot.
 * The Worker talks to it through this Durable Object; the media server never
 * accepts public internet traffic directly.
 */
export class MediaContainer extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await ctx.container.setInactivityTimeout(this.idleTimeout());
      });
    }
  }

  idleTimeout() {
    const configuredMinutes = Number(this.env.MEDIA_INSTANCE_IDLE_MINUTES || 10);
    const minutes = Math.max(10, Math.min(120, Number.isFinite(configuredMinutes) ? configuredMinutes : 10));
    return minutes * 60 * 1000;
  }

  async fetch(request) {
    await this.startAndWaitForPort();
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    this.starting ??= this.startAndProbe().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async startAndProbe() {
    const container = this.ctx.container;

    if (!container.running) {
      if (!this.env.BOT_TOKEN || !this.env.MEDIA_SECRET) {
        throw new Error("Missing BOT_TOKEN or MEDIA_SECRET Worker secret.");
      }
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true,
        env: {
          TELEGRAM_BOT_TOKEN: this.env.BOT_TOKEN,
          MEDIA_SECRET: this.env.MEDIA_SECRET,
          MAX_VIDEO_MB: String(this.env.MAX_VIDEO_MB || 49)
        }
      });
    }

    await container.setInactivityTimeout(this.idleTimeout());
    const port = container.getTcpPort(PORT);
    const startedAt = Date.now();
    let lastError = "not ready";

    while (Date.now() - startedAt < READY_TIMEOUT_MS) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(2500)
        });
        const data = await response.json();
        if (response.ok && data?.ok === true) return;
        lastError = data?.error || `HTTP ${response.status}`;
      } catch (error) {
        lastError = error?.message || String(error);
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }

    throw new Error(`Media container did not become ready: ${lastError}`);
  }
}
