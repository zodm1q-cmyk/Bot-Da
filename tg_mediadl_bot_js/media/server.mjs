import http from "node:http";
import https from "node:https";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import FormData from "form-data";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const INTERNAL_SECRET = process.env.MEDIA_SECRET;
const WORK_DIR = process.env.MEDIA_WORK_DIR || "/tmp/telegram-media-jobs";
const configuredMaxMb = Number(process.env.MAX_VIDEO_MB || 47);
const MAX_FILE_BYTES = Math.max(1, Math.min(47, Number.isFinite(configuredMaxMb) ? configuredMaxMb : 47)) * 1024 * 1024;
const MAX_PARALLEL = 2;
const MAX_FILE_MB = MAX_FILE_BYTES / (1024 * 1024);
const JOB_TTL_MS = 3 * 60 * 60 * 1000;
const jobs = new Map();

await fsp.mkdir(WORK_DIR, { recursive: true });
// A process restart means no in-memory download job survived. Remove orphaned
// temporary files left by an interrupted download before accepting new work.
for (const name of await fsp.readdir(WORK_DIR)) {
  await fsp.rm(path.join(WORK_DIR, name), { recursive: true, force: true }).catch(error => {
    console.warn("Could not remove orphaned temp file", name, error?.message);
  });
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": data.length,
    "cache-control": "no-store"
  });
  res.end(data);
}

async function readJson(req, maxBytes = 128 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function isAuthorized(req) {
  return Boolean(INTERNAL_SECRET) && req.headers["x-media-internal-key"] === INTERNAL_SECRET;
}

function validateSourceUrl(raw) {
  const url = new URL(String(raw || ""));
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only HTTP(S) source links are allowed.");
  const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "").replace(/^mobile\./, "");
  if (host === "youtube.com" || host === "youtu.be") {
    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0] || "";
      if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
        return { url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, platform: "youtube" };
      }
    }
    if (host === "youtube.com" && url.pathname === "/watch") {
      const id = url.searchParams.get("v") || "";
      if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
        return { url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, platform: "youtube" };
      }
    }
    if (host === "youtube.com") {
      const match = url.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{6,})\/?$/);
      if (match) return { url: `https://www.youtube.com/${match[1]}/${match[2]}`, platform: "youtube" };
    }
    throw new Error("Invalid YouTube video URL.");
  }
  if (host === "x.com" || host === "twitter.com") {
    const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)(?:\/|$)/);
    if (match) return { url: `https://x.com/${match[1]}/status/${match[2]}`, platform: "x" };
    throw new Error("Invalid X/Twitter status URL.");
  }
  throw new Error("Unsupported source domain.");
}
function bytesFromFormat(format, durationSeconds) {
  if (!format) return null;
  if (Number(format.filesize) > 0) return Number(format.filesize);
  if (Number(format.filesize_approx) > 0) return Number(format.filesize_approx);
  if (Number(format.tbr) > 0 && Number(durationSeconds) > 0) {
    // yt-dlp tbr is in kbit/s.
    return Math.round(Number(format.tbr) * Number(durationSeconds) * 1000 / 8);
  }
  return null;
}

function qualityScore(format) {
  let score = Number(format.tbr || 0);
  if (format.ext === "mp4") score += 100_000;
  if (String(format.vcodec || "").startsWith("avc1")) score += 50_000;
  if (format.acodec && format.acodec !== "none") score += 20_000;
  if (format.protocol && String(format.protocol).includes("m3u8")) score -= 2_000;
  return score;
}

function buildQualityOptions(info) {
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];
  const duration = Number(info.duration || 0);
  const audioFormats = rawFormats
    .filter(f => f.acodec && f.acodec !== "none" && f.vcodec === "none")
    .sort((a, b) => {
      const aPreferred = a.ext === "m4a" ? 100_000 : 0;
      const bPreferred = b.ext === "m4a" ? 100_000 : 0;
      return (bPreferred + Number(b.abr || b.tbr || 0)) - (aPreferred + Number(a.abr || a.tbr || 0));
    });

  const videoFormats = rawFormats.filter(f => f.vcodec && f.vcodec !== "none" && Number(f.height) > 0 && Number(f.height) <= 1080);
  const heights = [...new Set(videoFormats.map(f => Number(f.height)))].sort((a, b) => a - b).slice(-8);
  const options = [];

  for (const height of heights) {
    const candidates = videoFormats.filter(f => Number(f.height) === height)
      .sort((a, b) => qualityScore(b) - qualityScore(a));
    const video = candidates[0];
    if (!video?.format_id) continue;

    let selector = String(video.format_id);
    let totalBytes = bytesFromFormat(video, duration);
    if (!video.acodec || video.acodec === "none") {
      const audio = audioFormats[0];
      if (!audio?.format_id) continue;
      selector += `+${audio.format_id}`;
      const audioBytes = bytesFromFormat(audio, duration);
      totalBytes = totalBytes !== null && audioBytes !== null ? totalBytes + audioBytes : (totalBytes ?? audioBytes);
    }

    const fallbackEstimate = totalBytes === null && Number(video.tbr) > 0 && duration > 0
      ? Math.round(Number(video.tbr) * duration * 1000 / 8)
      : totalBytes;

    options.push({
      index: options.length,
      label: `${height}p`,
      height,
      sizeBytes: fallbackEstimate,
      tooLarge: fallbackEstimate !== null && fallbackEstimate > MAX_FILE_BYTES,
      selector
    });
  }

  return options.sort((a, b) => a.height - b.height).map((item, index) => ({ ...item, index }));
}

function publicFormats(formats) {
  return formats.map(({ label, height, sizeBytes, tooLarge, selector }) => ({ label, height, sizeBytes, tooLarge, selector }));
}

async function notify(job, payload) {
  if (!job.callbackUrl) return;
  const body = JSON.stringify({ jobId: job.id, ...payload });
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(job.callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-media-secret": INTERNAL_SECRET || ""
        },
        body,
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) return;
      lastError = new Error(`Worker callback returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
  }
  console.error("Callback failed", job.id, lastError?.message);
}

function queueProgress(job, payload) {
  job.pendingProgress = payload;
  if (job.progressWorker) return;
  job.progressWorker = (async () => {
    while (job.pendingProgress && !job.cancelled) {
      const next = job.pendingProgress;
      job.pendingProgress = null;
      await notify(job, next);
    }
  })().catch(error => {
    console.warn("Progress callback queue failed", job.id, error?.message);
  }).finally(() => {
    job.progressWorker = null;
    if (job.pendingProgress && !job.cancelled) queueProgress(job, job.pendingProgress);
  });
}

async function flushProgress(job) {
  while (job.progressWorker) await job.progressWorker;
  if (job.pendingProgress && !job.cancelled) {
    const pending = job.pendingProgress;
    job.pendingProgress = null;
    await notify(job, pending);
  }
}

function parseYtDlpProgress(line) {
  const custom = line.match(/PROGRESS\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)/);
  if (custom) {
    const percent = Number.parseFloat(String(custom[1]).replace("%", "").trim());
    return {
      percent: Number.isFinite(percent) ? percent : null,
      bytes: Number(custom[2]) || 0,
      totalBytes: Number(custom[3]) || 0,
      speed: String(custom[4] || "").trim(),
      eta: String(custom[5] || "").trim()
    };
  }
  const standard = line.match(/\[download\]\s+([\d.]+)%/);
  if (!standard) return null;
  const sizeMatch = line.match(/of\s+~?([\d.]+)\s*([KMG]i?B)/i);
  const speedMatch = line.match(/\bat\s+([\d.]+\s*[KMG]i?B\/s)/i);
  const etaMatch = line.match(/\bETA\s+([0-9:]+)/i);
  let totalBytes = 0;
  if (sizeMatch) {
    const factor = { KB: 1024, KIB: 1024, MB: 1024 ** 2, MIB: 1024 ** 2, GB: 1024 ** 3, GIB: 1024 ** 3 }[sizeMatch[2].toUpperCase()] || 1;
    totalBytes = Number(sizeMatch[1]) * factor;
  }
  return {
    percent: Number(standard[1]),
    bytes: totalBytes ? Math.round(totalBytes * Number(standard[1]) / 100) : 0,
    totalBytes,
    speed: speedMatch?.[1] || "",
    eta: etaMatch?.[1] || ""
  };
}

function trackChildProgress(child, job) {
  let lastSentAt = 0;
  let lastPercent = -5;
  const onLine = line => {
    const parsed = parseYtDlpProgress(line);
    if (!parsed || parsed.percent === null || job.cancelled) return;
    const now = Date.now();
    if (now - lastSentAt < 900 && parsed.percent - lastPercent < 2) return;
    lastSentAt = now;
    lastPercent = parsed.percent;
    queueProgress(job, { type: "progress", phase: "downloading", ...parsed });
  };
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  stdout.on("line", onLine);
  stderr.on("line", onLine);
  return () => { stdout.close(); stderr.close(); };
}

async function runMetadata(job) {
  const args = ["--dump-single-json", "--no-warnings", "--no-playlist", "--skip-download", "--socket-timeout", "20", job.url];
  job.metadataAbortController = new AbortController();
  let stdout;
  try {
    ({ stdout } = await execFileAsync("yt-dlp", args, {
      timeout: 90_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      signal: job.metadataAbortController.signal
    }));
  } finally {
    job.metadataAbortController = null;
  }
  if (job.cancelled) throw Object.assign(new Error("درخواست توسط کاربر لغو شد."), { cancelled: true });
  const info = JSON.parse(stdout);
  const formats = buildQualityOptions(info);
  if (!formats.length) throw new Error("هیچ کیفیت ویدئویی قابل پردازشی از منبع دریافت نشد.");
  job.formats = formats;
  job.title = String(info.title || "Video").slice(0, 180);
  job.status = "choosing";
  await notify(job, {
    type: "formats",
    title: job.title,
    platform: job.platform,
    duration: Number(info.duration || 0),
    formats: publicFormats(formats)
  });
}

async function extractJob(job) {
  try {
    await runMetadata(job);
  } catch (error) {
    job.status = job.cancelled || error?.cancelled || error?.name === "AbortError" ? "cancelled" : "failed";
    await notify(job, {
      type: "failed",
      cancelled: job.status === "cancelled",
      error: job.cancelled ? "درخواست توسط کاربر لغو شد." : (error?.message || "Metadata extraction failed.")
    });
    console.error("Metadata extraction failed", job.id, error?.message);
  }
}

function spawnYtDlp(job, selector, outputTemplate) {
  const args = [
    "--newline",
    "--no-warnings",
    "--no-playlist",
    "--socket-timeout", "20",
    "--retries", "2",
    "--fragment-retries", "2",
    "--progress",
    "--progress-template", "download:PROGRESS|%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress._speed_str)s|%(progress._eta_str)s",
    "--format", selector,
    "--merge-output-format", "mp4",
    "--remux-video", "mp4",
    "--max-filesize", `${MAX_FILE_MB.toFixed(2)}M`,
    "--no-part",
    "--output", outputTemplate,
    job.url
  ];
  return spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

async function findJobFile(jobId) {
  // --remux-video mp4 should produce this exact final path. Never upload an
  // intermediate video-only/audio-only fragment left by yt-dlp.
  const finalPath = path.join(WORK_DIR, `${jobId}.mp4`);
  try {
    const stat = await fsp.stat(finalPath);
    return stat.isFile() ? finalPath : null;
  } catch {
    return null;
  }
}

async function sendVideoToTelegram(job, filePath, sizeBytes) {
  if (!TOKEN) throw new Error("Telegram token is missing in the media container.");
  const form = new FormData();
  form.append("chat_id", String(job.chatId));
  const videoStream = fs.createReadStream(filePath);
  job.videoStream = videoStream;
  form.append("video", videoStream, {
    filename: "video.mp4",
    contentType: "video/mp4",
    knownLength: sizeBytes
  });
  form.append("supports_streaming", "true");

  let uploaded = 0;
  let lastSentAt = 0;
  let lastPercent = -5;
  videoStream.on("data", chunk => {
    uploaded += chunk.length;
    const percent = Math.min(100, (uploaded / sizeBytes) * 100);
    const now = Date.now();
    if (now - lastSentAt >= 900 && percent - lastPercent >= 2 && !job.cancelled) {
      lastSentAt = now;
      lastPercent = percent;
      queueProgress(job, {
        type: "progress",
        phase: "uploading",
        percent,
        bytes: uploaded,
        totalBytes: sizeBytes
      });
    }
  });

  const headers = form.getHeaders();
  const contentLength = await new Promise((resolve, reject) => {
    form.getLength((error, length) => error ? reject(error) : resolve(length));
  });
  headers["content-length"] = String(contentLength);

  return await new Promise((resolve, reject) => {
    const endpoint = `https://api.telegram.org/bot${TOKEN}/sendVideo`;
    const req = https.request(endpoint, { method: "POST", headers, timeout: 600_000 }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reject(new Error(`Telegram returned an invalid response (HTTP ${response.statusCode}).`)); }
        if (response.statusCode >= 200 && response.statusCode < 300 && data.ok) return resolve(data.result);
        const description = data.description || `Telegram sendVideo failed (HTTP ${response.statusCode}).`;
        const retryAfter = data.parameters?.retry_after;
        reject(new Error(retryAfter ? `${description} Retry after ${retryAfter} seconds.` : description));
      });
    });
    job.uploadRequest = req;
    req.on("timeout", () => req.destroy(new Error("Telegram upload timed out.")));
    req.on("error", reject);
    form.on("error", reject);
    if (job.cancelled) return req.destroy(new Error("Upload cancelled."));
    form.pipe(req);
  });
}

async function cleanupFiles(jobId) {
  try {
    const files = await fsp.readdir(WORK_DIR);
    await Promise.all(files.filter(name => name.startsWith(`${jobId}.`)).map(name =>
      fsp.rm(path.join(WORK_DIR, name), { force: true }).catch(() => {})
    ));
  } catch (error) {
    console.warn("Cleanup failed", jobId, error?.message);
  }
}

async function runDownload(job, formatIndex) {
  let child = null;
  let closeProgress = () => {};
  let timeout = null;
  const stderrTail = [];

  try {
    const option = job.formats?.[formatIndex];
    if (!option || !/^[A-Za-z0-9._+:/-]{1,120}$/.test(String(option.selector || ""))) {
      throw new Error("Selected format is no longer available.");
    }
    if (option.tooLarge) throw new Error("این کیفیت از سقف حجم قابل ارسال بیشتر است.");

    job.status = "downloading";
    const output = path.join(WORK_DIR, `${job.id}.%(ext)s`);
    child = spawnYtDlp(job, option.selector, output);
    job.child = child;
    closeProgress = trackChildProgress(child, job);
    child.stderr.on("data", chunk => {
      stderrTail.push(chunk.toString("utf8"));
      while (stderrTail.join("").length > 20_000) stderrTail.shift();
    });
    timeout = setTimeout(() => {
      child?.kill("SIGTERM");
      const forceTimer = setTimeout(() => child?.kill("SIGKILL"), 5000);
      forceTimer.unref?.();
    }, 15 * 60 * 1000);
    timeout.unref?.();

    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve(code));
    });
    if (job.cancelled) throw Object.assign(new Error("درخواست توسط کاربر لغو شد."), { cancelled: true });
    if (exitCode !== 0) {
      const tail = stderrTail.join("").trim().slice(-1200);
      throw new Error(tail || `yt-dlp exited with code ${exitCode}.`);
    }

    const filePath = await findJobFile(job.id);
    if (!filePath) throw new Error("فایل نهایی دانلود پیدا نشد.");
    const stat = await fsp.stat(filePath);
    if (!stat.size) throw new Error("فایل دانلودشده خالی است.");
    if (stat.size > MAX_FILE_BYTES) throw new Error("حجم فایل نهایی از حد مجاز بیشتر شد. کیفیت پایین‌تری انتخاب کن.");

    job.status = "uploading";
    job.filePath = filePath;
    await flushProgress(job);
    await notify(job, { type: "progress", phase: "uploading", percent: 0, bytes: 0, totalBytes: stat.size });
    const sentMessage = await sendVideoToTelegram(job, filePath, stat.size);
    await flushProgress(job);
    if (job.cancelled) throw Object.assign(new Error("درخواست لغو شد."), { cancelled: true });
    await notify(job, {
      type: "complete",
      fileSize: stat.size,
      telegramMessageId: sentMessage?.message_id || null,
      telegramFileId: sentMessage?.video?.file_id || null
    });
    job.status = "completed";
  } catch (error) {
    job.status = job.cancelled || error.cancelled ? "cancelled" : "failed";
    await flushProgress(job);
    await notify(job, {
      type: "failed",
      cancelled: job.status === "cancelled",
      error: error?.message || "Download or upload failed."
    });
    console.error("Download job failed", job.id, error?.message);
  } finally {
    if (timeout) clearTimeout(timeout);
    closeProgress();
    job.child = null;
    job.uploadRequest = null;
    job.videoStream?.destroy();
    job.videoStream = null;
    await cleanupFiles(job.id);
    job.filePath = null;
    job.finishedAt = Date.now();
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "container"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    try {
      const [yt, ff] = await Promise.all([
        execFileAsync("yt-dlp", ["--version"], { timeout: 5000 }),
        execFileAsync("ffmpeg", ["-version"], { timeout: 5000 })
      ]);
      return json(res, 200, {
        ok: true,
        node: process.version,
        ytDlp: yt.stdout.trim().split(/\s+/)[0],
        ffmpeg: ff.stdout.trim().split(/\s+/).slice(0, 3).join(" "),
        activeJobs: [...jobs.values()].filter(j => ["extracting", "downloading", "uploading"].includes(j.status)).length
      });
    } catch (error) {
      return json(res, 503, { ok: false, error: error.message });
    }
  }

  if (!isAuthorized(req)) return json(res, 401, { ok: false, error: "Unauthorized" });
  if (req.method !== "POST") return json(res, 405, { ok: false, error: "Method not allowed" });

  if (url.pathname === "/admin/health") {
    try {
      const [yt, ff] = await Promise.all([
        execFileAsync("yt-dlp", ["--version"], { timeout: 5000 }),
        execFileAsync("ffmpeg", ["-version"], { timeout: 5000 })
      ]);
      return json(res, 200, {
        ok: true,
        node: process.version,
        ytDlp: yt.stdout.trim().split(/\s+/)[0],
        ffmpeg: ff.stdout.trim().split(/\s+/).slice(0, 3).join(" "),
        activeJobs: [...jobs.values()].filter(j => ["extracting", "downloading", "uploading"].includes(j.status)).length
      });
    } catch (error) {
      return json(res, 503, { ok: false, error: error.message });
    }
  }

  let body;
  try { body = await readJson(req); }
  catch (error) { return json(res, 400, { ok: false, error: error.message }); }

  if (url.pathname === "/extract") {
    try {
      if (!/^[a-f0-9]{8,16}$/i.test(String(body.jobId || ""))) throw new Error("Invalid job id.");
      const source = validateSourceUrl(body.url);
      const existing = jobs.get(body.jobId);
      if (existing) {
        // A previous callback may have failed while metadata extraction already finished.
        // Re-send the durable quality list instead of leaving the Worker stuck in "extracting".
        if (existing.status === "choosing" && existing.formats?.length) {
          await notify(existing, {
            type: "formats",
            title: existing.title || "Video",
            platform: existing.platform,
            formats: publicFormats(existing.formats)
          });
        } else if (existing.status === "failed") {
          await notify(existing, { type: "failed", error: "استخراج اطلاعات ویدئو ناموفق بود." });
        }
        return json(res, 202, { ok: true, status: existing.status, duplicate: true });
      }
      const active = [...jobs.values()].filter(j => ["extracting", "downloading", "uploading"].includes(j.status)).length;
      if (active >= MAX_PARALLEL) return json(res, 429, { ok: false, error: "Media service is busy. Try again shortly." });
      const callback = new URL(String(body.callbackUrl || ""));
      if (callback.protocol !== "https:" || callback.pathname !== "/internal/media-event") throw new Error("Invalid callback URL.");
      const job = {
        id: body.jobId,
        url: source.url,
        platform: source.platform,
        callbackUrl: callback.toString(),
        userId: String(body.userId || ""),
        chatId: String(body.chatId || ""),
        status: "extracting",
        createdAt: Date.now(),
        formats: [],
        cancelled: false
      };
      jobs.set(job.id, job);
      void extractJob(job);
      return json(res, 202, { ok: true, status: "extracting" });
    } catch (error) {
      return json(res, 400, { ok: false, error: error.message });
    }
  }

  if (url.pathname === "/download") {
    const jobId = String(body.jobId || "");
    if (!/^[a-f0-9]{8,16}$/i.test(jobId)) return json(res, 400, { ok: false, error: "Invalid job id." });
    let source;
    let callback;
    try {
      source = validateSourceUrl(body.sourceUrl);
      callback = new URL(String(body.callbackUrl || ""));
    } catch (error) {
      return json(res, 400, { ok: false, error: error.message });
    }
    const rawFormat = body.formatOption;
    if (!rawFormat || !/^[A-Za-z0-9._+:/-]{1,120}$/.test(String(rawFormat.selector || ""))) {
      return json(res, 400, { ok: false, error: "Selected quality information is invalid." });
    }
    if (callback.protocol !== "https:" || callback.pathname !== "/internal/media-event") {
      return json(res, 400, { ok: false, error: "Invalid callback URL." });
    }

    let job = jobs.get(jobId);
    const restored = !job;
    if (!job) {
      // Restore metadata from the authenticated Worker/D1 payload after a Container restart.
      job = {
        id: jobId,
        url: source.url,
        platform: source.platform,
        callbackUrl: callback.toString(),
        userId: String(body.userId || ""),
        chatId: String(body.chatId || ""),
        title: String(body.title || "Video").slice(0, 180),
        status: "choosing",
        createdAt: Date.now(),
        formats: [],
        cancelled: false
      };
      jobs.set(job.id, job);
    }

    if (job.status !== "choosing") return json(res, 409, { ok: false, error: "This job is not waiting for a quality selection." });
    if (job.userId !== String(body.userId || "") || job.chatId !== String(body.chatId || "") || job.url !== source.url) {
      return json(res, 403, { ok: false, error: "Job ownership or source mismatch." });
    }
    const active = [...jobs.values()].filter(j => ["extracting", "downloading", "uploading"].includes(j.status)).length;
    if (active >= MAX_PARALLEL) {
      return json(res, 429, { ok: false, error: "Media service is busy. Try again shortly." });
    }

    const selected = {
      label: String(rawFormat.label || "Selected quality").slice(0, 30),
      height: Number(rawFormat.height || 0),
      sizeBytes: rawFormat.sizeBytes === null || rawFormat.sizeBytes === undefined ? null : Number(rawFormat.sizeBytes),
      tooLarge: Boolean(rawFormat.tooLarge),
      selector: String(rawFormat.selector)
    };
    if (selected.tooLarge || (selected.sizeBytes !== null && selected.sizeBytes > MAX_FILE_BYTES)) {
      return json(res, 413, { ok: false, error: "This format is larger than the bot upload limit." });
    }

    job.url = source.url;
    job.platform = source.platform;
    job.callbackUrl = callback.toString();
    job.formats = [selected];
    job.status = "downloading";
    job.quality = selected.label;
    void runDownload(job, 0);
    return json(res, 202, { ok: true, status: "downloading", restored });
  }
  if (url.pathname === "/cancel") {
    const job = jobs.get(String(body.jobId || ""));
    if (!job) return json(res, 200, { ok: true, alreadyFinished: true });
    job.cancelled = true;
    if (job.metadataAbortController) job.metadataAbortController.abort();
    if (job.child && !job.child.killed) job.child.kill("SIGTERM");
    if (job.uploadRequest) job.uploadRequest.destroy(new Error("Cancelled by user."));
    job.videoStream?.destroy();
    if (!job.child && !job.uploadRequest) await cleanupFiles(job.id);
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { ok: false, error: "Not found" });
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch(error => {
    console.error("Unhandled media service error", error?.stack || error);
    if (!res.headersSent) json(res, 500, { ok: false, error: "Internal media service error" });
    else res.destroy(error);
  });
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Media service listening on ${PORT}; workdir=${WORK_DIR}; host=${os.hostname()}`);
});

const cleanupTimer = setInterval(async () => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.createdAt < cutoff && !["extracting", "downloading", "uploading"].includes(job.status)) {
      await cleanupFiles(id);
      jobs.delete(id);
    }
  }
}, 10 * 60 * 1000);
cleanupTimer.unref?.();
