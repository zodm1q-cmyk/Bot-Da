import { MediaContainer } from "./media-container.js";
import {
  answerCallback,
  copyMessage,
  editMessage,
  sendMessage,
  telegram,
  TelegramError
} from "./telegram.js";
import { extractSupportedUrl, getPlatform } from "./sources.js";
import {
  adminHomeKeyboard,
  adminUsersKeyboard,
  broadcastConfirmKeyboard,
  formatKeyboard,
  formatBytes,
  progressMessage,
  userDetailKeyboard
} from "./ui.js";

export { MediaContainer };

const ACTIVE_SQL = "'queued','extracting','choosing','downloading','uploading'";
const PAGE_SIZE = 8;

const isoNow = () => new Date().toISOString();
const randomId = (length = 10) => crypto.randomUUID().replaceAll("-", "").slice(0, length);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const resultRows = async statement => (await statement.all()).results || [];
const changes = result => Number(result?.meta?.changes || 0);
const textOrCaption = message => message?.text || message?.caption || "";

function isAdmin(env, id) {
  return Boolean(env.ADMIN_ID) && String(id) === String(env.ADMIN_ID);
}

function plainName(user) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(" ").trim() || "بدون نام";
}

function escapeLine(value, max = 120) {
  return String(value || "").replace(/[\r\n\t]+/g, " ").slice(0, max);
}

async function notifyAdminAccessRequest(env, from, telegramId, repeated = false) {
  if (!env.ADMIN_ID) return;
  const user = await env.DB.prepare("SELECT admin_notified_at FROM users WHERE telegram_id=?").bind(telegramId).first();
  if (!user || user.admin_notified_at) return;
  const label = from.username ? `@${from.username}` : plainName(from);
  await sendMessage(env, env.ADMIN_ID,
    `${repeated ? "🔁 درخواست مجدد دسترسی" : "🆕 درخواست دسترسی جدید"}\n\n👤 نام: ${plainName(from)}\n🔎 شناسه: ${telegramId}\n🔗 کاربر: ${label}\n🕒 زمان: ${isoNow()}`,
    { inline_keyboard: [[
      { text: "✅ تأیید دسترسی", callback_data: `a:approve:${telegramId}` },
      { text: "⛔ رد درخواست", callback_data: `a:reject:${telegramId}` }
    ]] }
  );
  await env.DB.prepare("UPDATE users SET admin_notified_at=? WHERE telegram_id=?").bind(isoNow(), telegramId).run();
}

async function cancelUserDownloads(env, userId, ctx, reason = "دسترسی کاربر لغو شد.") {
  const activeJobs = await resultRows(env.DB.prepare(`
    SELECT job_id, chat_id, message_id FROM downloads
    WHERE user_id=? AND status IN (${ACTIVE_SQL})
  `).bind(String(userId)));
  for (const job of activeJobs) {
    const at = isoNow();
    const changed = await env.DB.prepare(`
      UPDATE downloads SET status='cancelled', error_message=?, updated_at=?, completed_at=?
      WHERE job_id=? AND status IN (${ACTIVE_SQL})
    `).bind(reason, at, at, job.job_id).run();
    if (changes(changed) !== 1) continue;
    if (job.message_id) {
      await sendOrEdit(env, job, `🛑 ${reason}`).catch(() => {});
    }
    ctx.waitUntil(callMedia(env, "/cancel", { jobId: job.job_id }, 20_000)
      .catch(error => console.warn("User job cancellation failed", job.job_id, error?.message)));
  }
}

async function callMedia(env, path, payload, timeoutMs = 20_000) {
  if (!env.MEDIA_CONTAINER) throw new Error("Media Container binding is missing.");
  const stub = env.MEDIA_CONTAINER.getByName("media-primary");
  const response = await stub.fetch(`http://media.internal${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-media-internal-key": env.MEDIA_SECRET || ""
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });

  let data;
  try { data = await response.json(); } catch { data = { error: `Media service HTTP ${response.status}` }; }
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.error || `Media service returned HTTP ${response.status}.`);
  }
  return data;
}

async function sendOrEdit(env, job, text, markup = undefined) {
  if (!job?.message_id) return;
  return editMessage(env, job.chat_id, job.message_id, text, markup);
}

async function markDownloadFailed(env, jobId, message) {
  const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id = ?").bind(jobId).first();
  if (!job || ["completed", "cancelled", "failed"].includes(job.status)) return;
  const cleanMessage = escapeLine(message || "خطای نامشخص", 350);
  const failedAt = isoNow();
  const updated = await env.DB.prepare(`
    UPDATE downloads
    SET status = 'failed', error_message = ?, updated_at = ?, completed_at = ?
    WHERE job_id = ? AND status NOT IN ('completed','cancelled','failed')
  `).bind(cleanMessage, failedAt, failedAt, jobId).run();
  if (changes(updated) !== 1) return;
  await env.DB.prepare(`
    UPDATE users SET failed_downloads = failed_downloads + 1
    WHERE telegram_id = ?
  `).bind(job.user_id).run();
  try {
    await sendOrEdit(env, job, `❌ عملیات ناموفق بود\n\n${cleanMessage}\n\nلطفاً لینک را دوباره ارسال کن یا کیفیت پایین‌تری انتخاب کن.`);
  } catch (error) {
    console.error("Could not notify user about failed download", jobId, error?.message);
  }
}

async function dispatchExtract(env, jobId, callbackUrl = null) {
  const claimed = await env.DB.prepare(`
    UPDATE downloads
    SET status = 'extracting', dispatch_attempts = dispatch_attempts + 1, updated_at = ?
    WHERE job_id = ? AND status = 'queued'
  `).bind(isoNow(), jobId).run();
  if (changes(claimed) !== 1) return;

  const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id = ?").bind(jobId).first();
  try {
    await callMedia(env, "/extract", {
      jobId: job.job_id,
      url: job.source_url,
      platform: job.platform,
      userId: job.user_id,
      chatId: job.chat_id,
      callbackUrl: callbackUrl || job.callback_url
    }, 90_000);
  } catch (error) {
    console.error("dispatchExtract failed", jobId, error?.message);
    // Leave it queued for the minute-based recovery handler unless attempts are exhausted.
    const isCapacityError = /busy|HTTP 429/i.test(String(error.message || ""));
    if (!isCapacityError && Number(job.dispatch_attempts || 0) >= 3) {
      await markDownloadFailed(env, jobId, error.message);
    } else {
      await env.DB.prepare(`
        UPDATE downloads SET status='queued', dispatch_attempts=CASE WHEN ?=1 THEN MAX(0, dispatch_attempts-1) ELSE dispatch_attempts END,
          updated_at=? WHERE job_id=? AND status='extracting'
      `).bind(isCapacityError ? 1 : 0, isoNow(), jobId).run();
    }
  }
}

async function dispatchDownload(env, jobId, formatIndex, callbackUrl) {
  let job = null;
  try {
    job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id=?").bind(jobId).first();
    if (!job || job.status !== "downloading") return;
    let formats = [];
    try { formats = JSON.parse(job.formats_json || "[]"); } catch { /* malformed metadata */ }
    const formatOption = formats[formatIndex];
    if (!formatOption?.selector) throw new Error("اطلاعات کیفیت انتخاب‌شده منقضی شده است. لینک را دوباره بفرست.");
    await callMedia(env, "/download", {
      jobId,
      sourceUrl: job.source_url,
      platform: job.platform,
      userId: job.user_id,
      chatId: job.chat_id,
      title: job.title,
      formatOption,
      callbackUrl: callbackUrl || job.callback_url
    }, 90_000);
  } catch (error) {
    if (/busy|HTTP 429/i.test(String(error?.message || ""))) {
      // A simultaneous click can win the last Container slot. Return the
      // request to quality selection instead of counting a failed download.
      const reset = await env.DB.prepare(`
        UPDATE downloads SET status='choosing', selected_index=NULL, selected_quality=NULL,
          progress_phase=NULL, progress_percent=0, updated_at=?
        WHERE job_id=? AND status='downloading'
      `).bind(isoNow(), jobId).run();
      if (changes(reset) === 1 && job) {
        let retryFormats = [];
        try { retryFormats = JSON.parse(job.formats_json || "[]"); } catch { /* malformed metadata */ }
        await sendOrEdit(env, { ...job, selected_quality: null },
          `⏳ ظرفیت پردازش هم‌زمان پر شد.

کیفیت دلخواهت را دوباره انتخاب کن؛ این درخواست ناموفق محسوب نشده است.`,
          formatKeyboard(jobId, retryFormats)).catch(editError => {
            console.warn("Could not restore quality keyboard", jobId, editError?.message);
          });
      }
      return;
    }
    console.error("dispatchDownload failed", jobId, error?.message);
    await markDownloadFailed(env, jobId, error.message);
  }
}

async function handleStart(env, message) {
  const from = message.from;
  if (!from) return;
  const telegramId = String(from.id);
  if (isAdmin(env, telegramId)) {
    await sendMessage(env, message.chat.id, "سلام ادمین. پنل مدیریت از دستور /admin در دسترس است.", adminHomeKeyboard());
    return;
  }

  let user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(telegramId).first();
  if (!user) {
    await env.DB.prepare(`
      INSERT INTO users (telegram_id, username, first_name, last_name, status)
      VALUES (?, ?, ?, ?, 'pending')
    `).bind(telegramId, from.username || null, from.first_name || null, from.last_name || null).run();
    user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(telegramId).first();
    await sendMessage(env, message.chat.id,
      "👋 سلام!\n\nدرخواست استفاده از ربات برای مدیر ارسال شد. بعد از تأیید، پیام دریافت می‌کنی.\n\nتا آن زمان امکان دانلود فعال نیست.");
    await notifyAdminAccessRequest(env, from, telegramId, false);
    return;
  }

  await env.DB.prepare(`
    UPDATE users SET username = ?, first_name = ?, last_name = ?, last_seen_at = ?
    WHERE telegram_id = ?
  `).bind(from.username || null, from.first_name || null, from.last_name || null, isoNow(), telegramId).run();

  if (user.status === "removed") {
    await env.DB.prepare(`UPDATE users SET status='pending', requested_at=?, admin_notified_at=NULL WHERE telegram_id=?`)
      .bind(isoNow(), telegramId).run();
    await sendMessage(env, message.chat.id, "درخواست تازه‌ات برای مدیر ارسال شد. پس از تأیید می‌توانی از ربات استفاده کنی.");
    await notifyAdminAccessRequest(env, from, telegramId, true);
    return;
  }

  if (user.status === "approved") {
    await sendMessage(env, message.chat.id,
      "✅ دسترسی تو فعال است.\n\nلینک ویدئوی YouTube یا X را بفرست تا کیفیت‌های موجود و حجم هرکدام را نمایش بدهم.\n\n/help برای راهنما");
  } else if (user.status === "pending") {
    await sendMessage(env, message.chat.id, "⏳ درخواستت هنوز در انتظار بررسی مدیر است. پس از تأیید، پیام دریافت می‌کنی.");
    await notifyAdminAccessRequest(env, from, telegramId, false);
  } else {
    await sendMessage(env, message.chat.id, "⛔ در حال حاضر اجازه استفاده از این ربات برای حساب تو فعال نیست. برای پیگیری با مدیر تماس بگیر.");
  }
}


async function cancelPendingBroadcastDraft(env, adminId) {
  const session = await env.DB.prepare("SELECT state, data_json FROM admin_sessions WHERE admin_id=?").bind(String(adminId)).first();
  if (session?.state !== "confirm_broadcast") return;
  try {
    const data = JSON.parse(session.data_json || "{}");
    if (data.broadcastId) {
      await env.DB.prepare("UPDATE broadcasts SET status='cancelled' WHERE id=? AND status='draft'")
        .bind(String(data.broadcastId)).run();
    }
  } catch {
    // Ignore malformed, stale session metadata; the session itself is cleared by the caller.
  }
}

async function handleAdminMessage(env, message, ctx) {
  const adminId = String(env.ADMIN_ID);
  const text = textOrCaption(message).trim();

  if (/^\/admin(?:@\w+)?$/i.test(text)) {
    await cancelPendingBroadcastDraft(env, adminId);
    await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").bind(adminId).run();
    await sendMessage(env, message.chat.id, "🛠 پنل مدیریت ربات", adminHomeKeyboard());
    return true;
  }
  if (/^\/cancel(?:@\w+)?$/i.test(text)) {
    await cancelPendingBroadcastDraft(env, adminId);
    await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").bind(adminId).run();
    await sendMessage(env, message.chat.id, "عملیات جاری لغو شد.", adminHomeKeyboard());
    return true;
  }
  if (/^\/broadcast(?:@\w+)?$/i.test(text)) {
    await cancelPendingBroadcastDraft(env, adminId);
    await env.DB.prepare(`
      INSERT INTO admin_sessions (admin_id, state, data_json, updated_at)
      VALUES (?, 'awaiting_broadcast', NULL, ?)
      ON CONFLICT(admin_id) DO UPDATE SET state='awaiting_broadcast', data_json=NULL, updated_at=excluded.updated_at
    `).bind(adminId, isoNow()).run();
    await sendMessage(env, message.chat.id,
      "📣 پیام همگانی\n\nحالا پیام موردنظرت را بفرست. می‌توانی متن، عکس، ویدئو، فایل یا پیام دارای کپشن ارسال کنی.\n\nقبل از ارسال برای کاربران، پیش‌نمایش و تأیید نهایی نمایش داده می‌شود.\nبرای لغو /cancel را بفرست.");
    return true;
  }

  const session = await env.DB.prepare("SELECT * FROM admin_sessions WHERE admin_id = ?").bind(adminId).first();
  if (session?.state === "awaiting_broadcast") {
    if (!text && !message.photo && !message.video && !message.document && !message.animation && !message.audio && !message.voice) {
      await sendMessage(env, message.chat.id, "این نوع پیام برای ارسال همگانی پشتیبانی نمی‌شود. متن، عکس، ویدئو یا فایل بفرست؛ یا /cancel.");
      return true;
    }

    const id = randomId(12);
    const preview = escapeLine(text || message.caption || "[پیام رسانه‌ای بدون کپشن]", 500);
    await env.DB.prepare(`
      INSERT INTO broadcasts (id, admin_id, source_chat_id, source_message_id, preview, status)
      VALUES (?, ?, ?, ?, ?, 'draft')
    `).bind(id, adminId, String(message.chat.id), message.message_id, preview).run();
    await env.DB.prepare(`
      UPDATE admin_sessions SET state='confirm_broadcast', data_json=?, updated_at=? WHERE admin_id=?
    `).bind(JSON.stringify({ broadcastId: id }), isoNow(), adminId).run();

    await sendMessage(env, message.chat.id,
      `📝 پیش‌نمایش پیام همگانی\n\n${preview}\n\nاین پیام فقط برای کاربران دارای دسترسی فعال ارسال می‌شود. تأیید می‌کنی؟`,
      broadcastConfirmKeyboard(id));
    return true;
  }

  if (/^\/(?:start|help)(?:@\w+)?$/i.test(text)) {
    await sendMessage(env, message.chat.id, "برای باز کردن پنل مدیریت /admin را بفرست.", adminHomeKeyboard());
    return true;
  }

  await sendMessage(env, message.chat.id, "برای مدیریت ربات /admin و برای ارسال پیام همگانی /broadcast را بفرست.");
  return true;
}

async function handleUserMessage(env, message, ctx, requestUrl) {
  const from = message.from;
  if (!from) return;
  const userId = String(from.id);
  const user = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(userId).first();
  if (!user || user.status !== "approved") {
    await sendMessage(env, message.chat.id, "⛔ ابتدا باید مدیر دسترسی حساب تو را تأیید کند. برای ثبت درخواست /start را بفرست.");
    return;
  }

  await env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE telegram_id = ?").bind(isoNow(), userId).run();

  const text = textOrCaption(message).trim();
  if (/^\/help(?:@\w+)?$/i.test(text)) {
    await sendMessage(env, message.chat.id,
      "📥 راهنمای دانلود\n\n۱) لینک ویدئوی YouTube یا X را بفرست.\n۲) ربات کیفیت‌های قابل دریافت و حجم تقریبی هرکدام را نشان می‌دهد.\n۳) کیفیت دلخواه را انتخاب کن.\n۴) درصد دانلود و ارسال در همان پیام به‌روزرسانی می‌شود.\n۵) پس از ارسال، فایل موقت از فضای پردازش حذف می‌شود.\n\nحداکثر حجم قابل ارسال در این نسخه حدود ۴۷ مگابایت است.");
    return;
  }
  if (/^\/stop(?:@\w+)?$/i.test(text)) {
    await env.DB.prepare("UPDATE users SET status='blocked', last_seen_at=? WHERE telegram_id=?").bind(isoNow(), userId).run();
    await cancelUserDownloads(env, userId, ctx, "کاربر استفاده از ربات را متوقف کرد.");
    await sendMessage(env, message.chat.id, "دسترسی حساب تو غیرفعال شد. برای فعال‌سازی دوباره باید با مدیر تماس بگیری.");
    return;
  }

  const url = extractSupportedUrl(text);
  if (!url) {
    await sendMessage(env, message.chat.id,
      "لینک معتبر پیدا نکردم.\n\nلینک مستقیم یکی از این سرویس‌ها را بفرست:\n• YouTube (ویدئوی معمولی، Shorts یا Live)\n• X / Twitter\n\nبرای راهنما /help را بفرست.");
    return;
  }

  const activeForUser = await env.DB.prepare(`
    SELECT job_id, status FROM downloads
    WHERE user_id = ? AND status IN (${ACTIVE_SQL})
    ORDER BY created_at DESC LIMIT 1
  `).bind(userId).first();
  if (activeForUser) {
    await sendMessage(env, message.chat.id, `یک درخواست دیگر هنوز در حال انجام است (${activeForUser.status}). ابتدا منتظر پایان آن بمان یا آن را لغو کن.`);
    return;
  }

  const activeTotal = await env.DB.prepare(`
    SELECT COUNT(*) AS count FROM downloads WHERE status IN (${ACTIVE_SQL})
  `).first();
  const configuredMax = Number(env.MAX_ACTIVE_DOWNLOADS || 2);
  const maxActive = Number.isFinite(configuredMax) ? Math.max(1, Math.min(2, configuredMax)) : 2;
  if (Number(activeTotal?.count || 0) >= maxActive) {
    await sendMessage(env, message.chat.id, "⏳ در حال حاضر ظرفیت دانلود پر است. چون ربات برای تعداد محدودی کاربر تنظیم شده، چند دقیقه دیگر دوباره تلاش کن.");
    return;
  }

  const jobId = randomId(10);
  const platform = getPlatform(url);
  const sent = await sendMessage(env, message.chat.id, "🔎 لینک دریافت شد.\n\nدر حال بررسی ویدئو و استخراج کیفیت‌های موجود…");
  try {
    await env.DB.prepare(`
      INSERT INTO downloads (job_id, user_id, chat_id, source_url, callback_url, platform, status, message_id)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
    `).bind(jobId, userId, String(message.chat.id), url, `${new URL(requestUrl).origin}/internal/media-event`, platform, sent.message_id).run();
  } catch (error) {
    console.warn("Could not create download job", userId, error?.message);
    await editMessage(env, message.chat.id, sent.message_id,
      "یک درخواست دانلود برای حساب تو در حال انجام است. پس از پایان یا لغو آن، لینک بعدی را بفرست.").catch(() => {});
    return;
  }
  await env.DB.prepare("UPDATE users SET total_downloads=total_downloads+1 WHERE telegram_id=?").bind(userId).run();

  ctx.waitUntil(dispatchExtract(env, jobId));
}

async function handleMessage(env, message, ctx, requestUrl) {
  if (!message?.from || !message?.chat) return;
  // The bot is intended for private, approved users; group processing is disabled.
  if (message.chat.type !== "private") return;
  if (isAdmin(env, message.from.id)) {
    await handleAdminMessage(env, message, ctx);
    return;
  }
  const text = textOrCaption(message).trim();
  if (/^\/start(?:@\w+)?(?:\s|$)/i.test(text)) {
    await handleStart(env, message);
    return;
  }
  await handleUserMessage(env, message, ctx, requestUrl);
}

async function handleFormatsEvent(env, event) {
  const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id = ?").bind(event.jobId).first();
  // Duplicate callbacks are expected after transient network failures, but a
  // late extraction event must never reopen a job after the user chose a format.
  if (!job || !["queued", "extracting", "choosing"].includes(job.status)) return;
  const formats = Array.isArray(event.formats) ? event.formats.slice(0, 10) : [];
  if (!formats.length) {
    await markDownloadFailed(env, event.jobId, "برای این ویدئو کیفیت قابل ارسال پیدا نشد.");
    return;
  }

  const safeFormats = formats.map(f => ({
    label: escapeLine(f.label || "کیفیت نامشخص", 20),
    height: Number(f.height || 0),
    sizeBytes: f.sizeBytes !== null && f.sizeBytes !== undefined && Number.isFinite(Number(f.sizeBytes))
      ? Number(f.sizeBytes) : null,
    selector: /^[A-Za-z0-9._+:/-]{1,120}$/.test(String(f.selector || "")) ? String(f.selector) : null,
    tooLarge: Boolean(f.tooLarge)
  }));
  const title = escapeLine(event.title || "ویدئو", 180);
  const updatedResult = await env.DB.prepare(`
    UPDATE downloads SET title=?, formats_json=?, status='choosing', progress_phase=NULL,
      progress_percent=0, updated_at=? WHERE job_id=? AND status IN ('queued','extracting','choosing')
  `).bind(title, JSON.stringify(safeFormats), isoNow(), event.jobId).run();
  if (changes(updatedResult) !== 1) return;

  const updated = { ...job, title };
  const lines = safeFormats.map(f => {
    const size = f.sizeBytes ? formatBytes(f.sizeBytes) : "حجم نامشخص";
    return `${f.tooLarge ? "⚠️" : "•"} ${f.label} — ${size}${f.tooLarge ? " (بیش از حد مجاز)" : ""}`;
  }).join("\n");
  await sendOrEdit(env, updated,
    `🎬 ${title}\n\nکیفیت موردنظرت را انتخاب کن. حجم‌ها تقریبی هستند و بر اساس اطلاعات منبع محاسبه شده‌اند.\n\n${lines}\n\n⚠️ سقف این نسخه حدود ۴۷ مگابایت است.`,
    formatKeyboard(event.jobId, safeFormats));
}

async function handleMediaEvent(request, env) {
  if (!env.MEDIA_SECRET || request.headers.get("x-media-secret") !== env.MEDIA_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }

  let event;
  try { event = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!event?.jobId || !event?.type) return new Response("Missing event fields", { status: 400 });

  try {
    if (event.type === "formats") {
      await handleFormatsEvent(env, event);
      return Response.json({ ok: true });
    }

    const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id = ?").bind(event.jobId).first();
    if (!job) return Response.json({ ok: false, error: "Unknown job" }, { status: 404 });

    if (event.type === "progress") {
      if (!["downloading", "uploading"].includes(job.status)) return Response.json({ ok: true });
      const percent = Math.max(0, Math.min(100, Number(event.percent) || 0));
      const phase = event.phase === "uploading" ? "uploading" : "downloading";
      // Ignore delayed download callbacks once upload has begun, and ignore
      // duplicate/out-of-order percentages for the same phase.
      if (job.status === "uploading" && phase === "downloading") return Response.json({ ok: true });
      if (job.progress_phase === phase && percent < Number(job.progress_percent || 0)) {
        return Response.json({ ok: true });
      }
      const previous = Number(job.progress_percent || 0);
      const phaseChanged = job.progress_phase !== phase;
      const lastEditedAt = Date.parse(job.progress_last_edit_at || "") || 0;
      const elapsedSinceEdit = Date.now() - lastEditedAt;
      const shouldEdit = phaseChanged || percent >= 100 ||
        (elapsedSinceEdit >= 1400 && (percent - previous >= 2 || elapsedSinceEdit >= 4500));
      const now = isoNow();
      const progressUpdate = await env.DB.prepare(`
        UPDATE downloads SET status=?, progress_phase=?, progress_percent=?, progress_bytes=?, total_bytes=?,
          updated_at=?, progress_last_edit_at=CASE WHEN ?=1 THEN ? ELSE progress_last_edit_at END
        WHERE job_id=? AND status IN ('downloading','uploading')
          AND NOT (status='uploading' AND ?='downloading')
          AND NOT (progress_phase=? AND progress_percent>?)
      `).bind(phase, phase, percent, Number(event.bytes || 0), Number(event.totalBytes || 0) || null,
        now, shouldEdit ? 1 : 0, now, event.jobId, phase, phase, percent).run();
      if (changes(progressUpdate) !== 1) return Response.json({ ok: true });
      if (shouldEdit) {
        const markup = { inline_keyboard: [[{ text: "❌ لغو عملیات", callback_data: `cancel:${event.jobId}` }]] };
        await sendOrEdit(env, job, progressMessage(job, event), markup).catch(error => {
          console.warn("Progress edit failed", event.jobId, error?.message);
        });
      }
      return Response.json({ ok: true });
    }

    if (event.type === "complete") {
      const completedAt = isoNow();
      const completedUpdate = await env.DB.prepare(`
        UPDATE downloads SET status='completed', progress_phase='completed', progress_percent=100,
          file_size=?, updated_at=?, completed_at=?
        WHERE job_id=? AND status NOT IN ('completed','cancelled','failed')
      `).bind(Number(event.fileSize || 0) || null, completedAt, completedAt, event.jobId).run();
      if (changes(completedUpdate) === 1) {
        await env.DB.prepare(`
          UPDATE users SET successful_downloads=successful_downloads+1 WHERE telegram_id=?
        `).bind(job.user_id).run();
      } else if (job.status !== "completed") {
        return Response.json({ ok: true, ignored: true });
      }
      await sendOrEdit(env, job,
        `✅ ویدئو با موفقیت ارسال شد.\n\n🎬 ${escapeLine(job.title || "ویدئو", 150)}\n🎞 کیفیت: ${job.selected_quality || "—"}\n📦 حجم فایل: ${formatBytes(event.fileSize)}\n\nفایل موقت پس از ارسال از فضای پردازش حذف شد.`).catch(error => {
          console.warn("Completion edit failed", event.jobId, error?.message);
        });
      return Response.json({ ok: true });
    }

    if (event.type === "failed") {
      if (event.cancelled) {
        const cancelledAt = isoNow();
        const cancelledUpdate = await env.DB.prepare(`
          UPDATE downloads SET status='cancelled', error_message=?, updated_at=?, completed_at=?
          WHERE job_id=? AND status NOT IN ('completed','cancelled','failed')
        `).bind(escapeLine(event.error || "لغو شد", 250), cancelledAt, cancelledAt, event.jobId).run();
        if (changes(cancelledUpdate) === 1) {
          await sendOrEdit(env, job, "🛑 درخواست دانلود لغو شد.").catch(() => {});
        }
      } else {
        await markDownloadFailed(env, event.jobId, event.error || "دانلود یا ارسال ویدئو ناموفق بود.");
      }
      return Response.json({ ok: true });
    }

    return Response.json({ ok: false, error: "Unsupported event" }, { status: 400 });
  } catch (error) {
    console.error("Internal media event handler failed", error?.message);
    return Response.json({ ok: false, error: "Event processing failed" }, { status: 500 });
  }
}

async function handleFormatCallback(env, callback, ctx, requestUrl, data) {
  const [, jobId, indexString] = data.split(":");
  const index = Number(indexString);
  const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id=?").bind(jobId).first();
  if (!job || job.user_id !== String(callback.from.id)) {
    await answerCallback(env, callback.id, "این درخواست متعلق به حساب تو نیست یا منقضی شده است.", true);
    return;
  }
  if (job.status !== "choosing") {
    await answerCallback(env, callback.id, "این درخواست دیگر قابل انتخاب نیست.", true);
    return;
  }

  let formats = [];
  try { formats = JSON.parse(job.formats_json || "[]"); } catch { /* malformed database field */ }
  if (!Number.isInteger(index) || index < 0 || index >= formats.length) {
    await answerCallback(env, callback.id, "کیفیت انتخاب‌شده معتبر نیست.", true);
    return;
  }
  const chosen = formats[index];
  const configuredMaxMb = Number(env.MAX_VIDEO_MB || 47);
  const maxMb = Math.max(1, Math.min(47, Number.isFinite(configuredMaxMb) ? configuredMaxMb : 47));
  const maxBytes = maxMb * 1024 * 1024;
  if (!chosen?.selector) {
    await answerCallback(env, callback.id, "اطلاعات این کیفیت معتبر نیست؛ لینک را دوباره ارسال کن.", true);
    return;
  }
  if (chosen.tooLarge || (Number(chosen.sizeBytes) > 0 && Number(chosen.sizeBytes) > maxBytes)) {
    await answerCallback(env, callback.id, `حجم این کیفیت از سقف ${maxMb} مگابایت بیشتر است.`, true);
    return;
  }

  const claimed = await env.DB.prepare(`
    UPDATE downloads SET status='downloading', selected_index=?, selected_quality=?, progress_phase='downloading',
      progress_percent=0, progress_last_edit_at=NULL, updated_at=? WHERE job_id=? AND status='choosing'
  `).bind(index, chosen.label, isoNow(), jobId).run();
  if (changes(claimed) !== 1) {
    await answerCallback(env, callback.id, "این کیفیت قبلاً انتخاب شده است.", true);
    return;
  }
  await answerCallback(env, callback.id, `کیفیت ${chosen.label} انتخاب شد. دانلود شروع می‌شود.`);
  const refreshed = { ...job, selected_quality: chosen.label };
  await sendOrEdit(env, refreshed, progressMessage(refreshed, { phase: "downloading", percent: 0 } ), {
    inline_keyboard: [[{ text: "❌ لغو عملیات", callback_data: `cancel:${jobId}` }]]
  }).catch(() => {});
  const callbackUrl = `${new URL(requestUrl).origin}/internal/media-event`;
  ctx.waitUntil(dispatchDownload(env, jobId, index, callbackUrl));
}

async function handleCancelCallback(env, callback, ctx, jobId) {
  const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id=?").bind(jobId).first();
  if (!job || job.user_id !== String(callback.from.id)) {
    await answerCallback(env, callback.id, "درخواست پیدا نشد.", true);
    return;
  }
  if (!["queued", "extracting", "choosing", "downloading", "uploading"].includes(job.status)) {
    await answerCallback(env, callback.id, "این درخواست در حال اجرا نیست.", true);
    return;
  }
  const cancelledAt = isoNow();
  const changed = await env.DB.prepare(`
    UPDATE downloads SET status='cancelled', updated_at=?, completed_at=?
    WHERE job_id=? AND status IN (${ACTIVE_SQL})
  `).bind(cancelledAt, cancelledAt, jobId).run();
  if (changes(changed) !== 1) {
    await answerCallback(env, callback.id, "این درخواست در همین لحظه پایان یافته است.", true);
    return;
  }
  await answerCallback(env, callback.id, "درخواست لغو شد.");
  await sendOrEdit(env, job, "🛑 درخواست دانلود لغو شد.").catch(() => {});
  ctx.waitUntil(callMedia(env, "/cancel", { jobId }).catch(error => console.warn("Container cancel failed", error?.message)));
}

async function getUserForAdmin(env, id) {
  return env.DB.prepare("SELECT * FROM users WHERE telegram_id=?").bind(String(id)).first();
}

async function showUserList(env, chatId, messageId, page, filter = "all") {
  const allowedFilters = new Set(["all", "approved", "pending", "blocked", "removed", "unused", "inactive"]);
  const activeFilter = allowedFilters.has(filter) ? filter : "all";
  const safePage = Math.max(0, Number(page) || 0);
  const statusCounts = await env.DB.prepare(`
    SELECT status, COUNT(*) AS count FROM users GROUP BY status
  `).all();
  const rawCounts = Object.fromEntries((statusCounts.results || []).map(row => [row.status, Number(row.count || 0)]));
  const usageCounts = await env.DB.prepare(`
    SELECT
      SUM(CASE WHEN status='approved' AND successful_downloads=0 THEN 1 ELSE 0 END) AS unused,
      SUM(CASE WHEN status='approved' AND julianday(last_seen_at) < julianday('now','-30 days') THEN 1 ELSE 0 END) AS inactive
    FROM users
  `).first();
  const counts = {
    all: Object.values(rawCounts).reduce((sum, value) => sum + value, 0),
    approved: rawCounts.approved || 0,
    pending: rawCounts.pending || 0,
    blocked: (rawCounts.blocked || 0) + (rawCounts.rejected || 0),
    removed: rawCounts.removed || 0,
    unused: Number(usageCounts?.unused || 0),
    inactive: Number(usageCounts?.inactive || 0)
  };
  const whereSql = activeFilter === "all" ? "1=1"
    : activeFilter === "blocked" ? "status IN ('blocked','rejected')"
    : activeFilter === "unused" ? "status='approved' AND successful_downloads=0"
    : activeFilter === "inactive" ? "status='approved' AND julianday(last_seen_at) < julianday('now','-30 days')"
    : "status = ?";
  const needsFilterBinding = ["approved", "pending", "removed"].includes(activeFilter);
  const countStatement = needsFilterBinding
    ? env.DB.prepare(`SELECT COUNT(*) AS total FROM users WHERE ${whereSql}`).bind(activeFilter)
    : env.DB.prepare(`SELECT COUNT(*) AS total FROM users WHERE ${whereSql}`);
  const totalRow = await countStatement.first();
  const total = Number(totalRow?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const normalized = Math.min(safePage, totalPages - 1);
  const listSql = `
    SELECT telegram_id, username, first_name, status FROM users
    WHERE ${whereSql}
    ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
      last_seen_at DESC LIMIT ? OFFSET ?
  `;
  const listStatement = needsFilterBinding
    ? env.DB.prepare(listSql).bind(activeFilter, PAGE_SIZE, normalized * PAGE_SIZE)
    : env.DB.prepare(listSql).bind(PAGE_SIZE, normalized * PAGE_SIZE);
  const users = await resultRows(listStatement);
  const filterLabels = {
    all: "همه کاربران", approved: "کاربران مجاز", pending: "در انتظار تأیید",
    blocked: "مسدود یا ردشده", removed: "حذف‌شده‌ها", unused: "کاربران مجاز بدون دانلود موفق",
    inactive: "کاربران مجاز غیرفعال در ۳۰ روز اخیر"
  };
  const text = `👥 ${filterLabels[activeFilter]}\n\nتعداد این بخش: ${total}\nتعداد کل: ${counts.all}\n\nبرای مشاهده جزئیات روی هر کاربر بزن:`;
  if (messageId) await editMessage(env, chatId, messageId, text, adminUsersKeyboard(users, normalized, totalPages, activeFilter, counts));
  else await sendMessage(env, chatId, text, adminUsersKeyboard(users, normalized, totalPages, activeFilter, counts));
}
async function showUserDetail(env, chatId, messageId, id) {
  const user = await getUserForAdmin(env, id);
  if (!user) {
    await editMessage(env, chatId, messageId, "کاربر پیدا نشد.", adminHomeKeyboard());
    return;
  }
  const statusLabels = { pending: "در انتظار تأیید", approved: "مجاز", rejected: "رد شده", blocked: "مسدود", removed: "حذف‌شده از فهرست" };
  const text = [
    "👤 جزئیات کاربر",
    "",
    `نام: ${plainName(user)}`,
    `نام کاربری: ${user.username ? `@${user.username}` : "ندارد"}`,
    `شناسه تلگرام: ${user.telegram_id}`,
    `وضعیت: ${statusLabels[user.status] || user.status}`,
    `ثبت درخواست: ${user.requested_at || "—"}`,
    `آخرین فعالیت: ${user.last_seen_at || "—"}`,
    "",
    `کل درخواست‌های دانلود: ${user.total_downloads}`,
    `دانلود موفق: ${user.successful_downloads}`,
    `دانلود ناموفق: ${user.failed_downloads}`
  ].join("\n");
  await editMessage(env, chatId, messageId, text, userDetailKeyboard(user));
}

async function showStats(env, chatId, messageId) {
  const stats = await env.DB.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status IN ('blocked','rejected') THEN 1 ELSE 0 END) AS blocked,
      SUM(CASE WHEN status='removed' THEN 1 ELSE 0 END) AS removed,
      SUM(CASE WHEN status='approved' AND successful_downloads=0 THEN 1 ELSE 0 END) AS never_used,
      SUM(CASE WHEN status='approved' AND julianday(last_seen_at) < julianday('now','-30 days') THEN 1 ELSE 0 END) AS inactive_30d
    FROM users
  `).first();
  const downloads = await env.DB.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status IN (${ACTIVE_SQL}) THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status='completed' THEN COALESCE(file_size,0) ELSE 0 END) AS delivered_bytes
    FROM downloads
  `).first();
  const week = await env.DB.prepare(`
    SELECT COUNT(*) AS count FROM downloads
    WHERE julianday(created_at) >= julianday('now','-7 days')
  `).first();

  const text = [
    "📊 آمار ربات",
    "",
    "👥 کاربران",
    `• کل حساب‌های ثبت‌شده: ${stats.total || 0}`,
    `• دارای دسترسی: ${stats.approved || 0}`,
    `• در انتظار تأیید: ${stats.pending || 0}`,
    `• مسدود یا ردشده: ${stats.blocked || 0}`,
    `• حذف‌شده از فهرست: ${stats.removed || 0}`,
    `• هنوز دانلود موفق نداشته‌اند: ${stats.never_used || 0}`,
    `• غیرفعال در ۳۰ روز اخیر: ${stats.inactive_30d || 0}`,
    "",
    "📥 دانلودها",
    `• کل درخواست‌ها: ${downloads.total || 0}`,
    `• موفق: ${downloads.completed || 0}`,
    `• ناموفق: ${downloads.failed || 0}`,
    `• در حال انجام: ${downloads.active || 0}`,
    `• درخواست در ۷ روز اخیر: ${week.count || 0}`,
    `• مجموع حجم ارسال‌شده: ${formatBytes(downloads.delivered_bytes)}`
  ].join("\n");
  const keyboard = { inline_keyboard: [[{ text: "↩️ منوی مدیریت", callback_data: "a:home" }]] };
  if (messageId) await editMessage(env, chatId, messageId, text, keyboard);
  else await sendMessage(env, chatId, text, keyboard);
}

async function processBroadcastBatch(env, broadcastId) {
  const lock = await env.DB.prepare(`
    UPDATE broadcasts SET lock_until=datetime('now','+4 minutes')
    WHERE id=? AND status='running' AND (lock_until IS NULL OR lock_until < datetime('now'))
  `).bind(broadcastId).run();
  if (changes(lock) !== 1) return;

  try {
    const recipients = await resultRows(env.DB.prepare(`
      SELECT r.user_id FROM broadcast_recipients r
      JOIN users u ON u.telegram_id = r.user_id
      WHERE r.broadcast_id=? AND r.status='pending' AND u.status='approved'
      ORDER BY r.user_id LIMIT 8
    `).bind(broadcastId));
    const campaign = await env.DB.prepare("SELECT * FROM broadcasts WHERE id=?").bind(broadcastId).first();
    if (!campaign || campaign.status !== "running") return;

    const revoked = await env.DB.prepare(`
      UPDATE broadcast_recipients SET status='failed', attempts=attempts+1, last_error='دسترسی کاربر لغو شده است.'
      WHERE broadcast_id=? AND status='pending'
        AND user_id IN (SELECT telegram_id FROM users WHERE status!='approved')
    `).bind(broadcastId).run();
    const revokedCount = changes(revoked);
    if (revokedCount) {
      await env.DB.prepare("UPDATE broadcasts SET failed_count=failed_count+? WHERE id=?")
        .bind(revokedCount, broadcastId).run();
    }

    for (const recipient of recipients) {
      try {
        await copyMessage(env, recipient.user_id, campaign.source_chat_id, campaign.source_message_id);
        await env.DB.prepare(`
          UPDATE broadcast_recipients SET status='sent', sent_at=?, attempts=attempts+1
          WHERE broadcast_id=? AND user_id=? AND status='pending'
        `).bind(isoNow(), broadcastId, recipient.user_id).run();
        await env.DB.prepare("UPDATE broadcasts SET sent_count=sent_count+1 WHERE id=?").bind(broadcastId).run();
      } catch (error) {
        const isPermanent = error instanceof TelegramError && [400, 403].includes(error.errorCode);
        const attempts = await env.DB.prepare(`
          SELECT attempts FROM broadcast_recipients WHERE broadcast_id=? AND user_id=?
        `).bind(broadcastId, recipient.user_id).first();
        if (isPermanent || Number(attempts?.attempts || 0) >= 2) {
          await env.DB.prepare(`
            UPDATE broadcast_recipients SET status='failed', attempts=attempts+1, last_error=?
            WHERE broadcast_id=? AND user_id=? AND status='pending'
          `).bind(escapeLine(error.message, 250), broadcastId, recipient.user_id).run();
          await env.DB.prepare("UPDATE broadcasts SET failed_count=failed_count+1 WHERE id=?").bind(broadcastId).run();
          if (error instanceof TelegramError && error.errorCode === 403) {
            await env.DB.prepare("UPDATE users SET status='blocked' WHERE telegram_id=?").bind(recipient.user_id).run();
          }
        } else {
          // Retry transient/network errors on a later cron tick.
          await env.DB.prepare(`
            UPDATE broadcast_recipients SET attempts=attempts+1, last_error=?
            WHERE broadcast_id=? AND user_id=? AND status='pending'
          `).bind(escapeLine(error.message, 250), broadcastId, recipient.user_id).run();
        }
        if (error instanceof TelegramError && error.retryAfter) await sleep(Math.min(30, error.retryAfter) * 1000);
      }
      await sleep(45); // keeps comfortably below Telegram's normal bulk rate.
    }

    const pending = await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM broadcast_recipients WHERE broadcast_id=? AND status='pending'
    `).bind(broadcastId).first();
    if (Number(pending?.count || 0) === 0) {
      await env.DB.prepare(`
        UPDATE broadcasts SET status='completed', completed_at=?, lock_until=NULL WHERE id=?
      `).bind(isoNow(), broadcastId).run();
      const finalCampaign = await env.DB.prepare("SELECT * FROM broadcasts WHERE id=?").bind(broadcastId).first();
      await sendMessage(env, env.ADMIN_ID,
        `✅ ارسال همگانی پایان یافت.\n\n👥 گیرندگان: ${finalCampaign.total_recipients}\n✅ ارسال موفق: ${finalCampaign.sent_count}\n❌ ناموفق: ${finalCampaign.failed_count}`);
    } else {
      await env.DB.prepare("UPDATE broadcasts SET lock_until=NULL WHERE id=?").bind(broadcastId).run();
    }
  } catch (error) {
    console.error("Broadcast batch failed", broadcastId, error?.message);
    await env.DB.prepare("UPDATE broadcasts SET lock_until=NULL WHERE id=?").bind(broadcastId).run();
  }
}

async function handleAdminCallback(env, callback, ctx) {
  const data = callback.data || "";
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  const adminId = String(env.ADMIN_ID);

  if (data === "a:noop") {
    await answerCallback(env, callback.id);
    return;
  }
  if (data === "a:home") {
    await answerCallback(env, callback.id);
    await editMessage(env, chatId, messageId, "🛠 پنل مدیریت ربات", adminHomeKeyboard());
    return;
  }
  if (data === "a:guide") {
    await answerCallback(env, callback.id);
    await editMessage(env, chatId, messageId,
      "راهنمای مدیر\n\n• درخواست‌های جدید با دکمه تأیید/رد برایت ارسال می‌شوند.\n• در مدیریت کاربران می‌توانی کاربران را بر اساس وضعیت فیلتر کنی، دسترسی را لغو یا دوباره فعال کنی، از فهرست فعال خارج کنی یا با تأیید دوم تمام اطلاعات را برای همیشه پاک کنی.\n• پیام همگانی از متن، عکس، ویدئو و فایل پشتیبانی می‌کند و پیش از ارسال تأیید می‌گیرد.\n• آمار، کاربران غیرفعال و کاربران بدون دانلود موفق را جداگانه نشان می‌دهد.\n• وضعیت سیستم، دسترسی دانلودر و نسخه ابزارها را آزمایش می‌کند.",
      { inline_keyboard: [[{ text: "↩️ بازگشت", callback_data: "a:home" }]] });
    return;
  }
  if (data.startsWith("a:users:")) {
    await answerCallback(env, callback.id);
    const [, , page, filter = "all"] = data.split(":");
    await showUserList(env, chatId, messageId, Number(page), filter);
    return;
  }
  if (data === "a:stats") {
    await answerCallback(env, callback.id);
    await showStats(env, chatId, messageId);
    return;
  }
  if (data.startsWith("a:user:")) {
    await answerCallback(env, callback.id);
    await showUserDetail(env, chatId, messageId, data.split(":")[2]);
    return;
  }
  if (data.startsWith("a:approve:") || data.startsWith("a:reject:")) {
    const [, action, id] = data.split(":");
    const user = await getUserForAdmin(env, id);
    if (!user) {
      await answerCallback(env, callback.id, "کاربر پیدا نشد.", true);
      return;
    }
    const status = action === "approve" ? "approved" : "rejected";
    await env.DB.prepare(`
      UPDATE users SET status=?, approved_at=CASE WHEN ?='approved' THEN ? ELSE approved_at END
      WHERE telegram_id=?
    `).bind(status, status, isoNow(), id).run();
    await answerCallback(env, callback.id, action === "approve" ? "دسترسی فعال شد." : "درخواست رد شد.");
    await editMessage(env, chatId, messageId,
      `${action === "approve" ? "✅ دسترسی کاربر تأیید شد." : "⛔ درخواست کاربر رد شد."}\n\nشناسه: ${id}`,
      { inline_keyboard: [[{ text: "👤 جزئیات کاربر", callback_data: `a:user:${id}` }], [{ text: "↩️ پنل مدیریت", callback_data: "a:home" }]] }).catch(() => {});
    try {
      await sendMessage(env, id, action === "approve"
        ? "✅ درخواستت تأیید شد. اکنون می‌توانی لینک ویدئوی YouTube یا X را برای دانلود بفرستی. /help برای راهنما"
        : "⛔ درخواست استفاده از ربات توسط مدیر تأیید نشد.");
    } catch (error) {
      console.warn("Could not notify user about access decision", id, error?.message);
    }
    return;
  }
  if (data.startsWith("a:toggle:")) {
    const id = data.split(":")[2];
    const user = await getUserForAdmin(env, id);
    if (!user) {
      await answerCallback(env, callback.id, "کاربر پیدا نشد.", true);
      return;
    }
    const status = user.status === "approved" ? "blocked" : "approved";
    await env.DB.prepare("UPDATE users SET status=?, approved_at=CASE WHEN ?='approved' THEN ? ELSE approved_at END WHERE telegram_id=?")
      .bind(status, status, isoNow(), id).run();
    if (status !== "approved") await cancelUserDownloads(env, id, ctx, "دسترسی کاربر توسط مدیر لغو شد.");
    await answerCallback(env, callback.id, status === "approved" ? "کاربر فعال شد." : "دسترسی لغو شد.");
    await showUserDetail(env, chatId, messageId, id);
    try { await sendMessage(env, id, status === "approved" ? "✅ دسترسی تو دوباره فعال شد." : "🚫 دسترسی تو توسط مدیر غیرفعال شد."); } catch {}
    return;
  }
  if (data.startsWith("a:remove:")) {
    const id = data.split(":")[2];
    const user = await getUserForAdmin(env, id);
    if (!user) {
      await answerCallback(env, callback.id, "کاربر پیدا نشد.", true);
      return;
    }
    await env.DB.prepare("UPDATE users SET status='removed' WHERE telegram_id=?").bind(id).run();
    await cancelUserDownloads(env, id, ctx, "دسترسی کاربر توسط مدیر حذف شد.");
    await answerCallback(env, callback.id, "کاربر از فهرست کاربران فعال خارج شد.");
    await showUserDetail(env, chatId, messageId, id);
    try { await sendMessage(env, id, "🚫 دسترسی تو از این ربات حذف شد. برای درخواست مجدد /start را بفرست."); } catch {}
    return;
  }
  if (data.startsWith("a:purge:")) {
    const id = data.split(":")[2];
    await answerCallback(env, callback.id, "تأیید حذف کامل اطلاعات لازم است.", true);
    await editMessage(env, chatId, messageId,
      `⚠️ آیا مطمئنی تمام اطلاعات کاربر ${id} و سابقه دانلودهایش حذف شود؟ این کار قابل بازگشت نیست.`,
      { inline_keyboard: [[
        { text: "🗑 بله، حذف کامل", callback_data: `a:purge_yes:${id}` },
        { text: "لغو", callback_data: `a:user:${id}` }
      ]] });
    return;
  }
  if (data.startsWith("a:purge_yes:")) {
    const id = data.split(":")[2];
    await cancelUserDownloads(env, id, ctx, "اطلاعات و دسترسی کاربر توسط مدیر حذف شد.");
    await env.DB.prepare("DELETE FROM users WHERE telegram_id=?").bind(id).run();
    await answerCallback(env, callback.id, "اطلاعات کاربر حذف شد.");
    await showUserList(env, chatId, messageId, 0);
    return;
  }
  if (data === "a:broadcast") {
    await answerCallback(env, callback.id);
    await cancelPendingBroadcastDraft(env, adminId);
    await env.DB.prepare(`
      INSERT INTO admin_sessions (admin_id, state, updated_at) VALUES (?, 'awaiting_broadcast', ?)
      ON CONFLICT(admin_id) DO UPDATE SET state='awaiting_broadcast', data_json=NULL, updated_at=excluded.updated_at
    `).bind(adminId, isoNow()).run();
    await editMessage(env, chatId, messageId,
      "📣 برای آماده‌سازی پیام همگانی، از پنل خارج شو و پیام موردنظرت را برای خود ربات بفرست.\n\nمتن، عکس، ویدئو و فایل پشتیبانی می‌شوند. قبل از ارسال، تأیید نهایی می‌گیری.",
      { inline_keyboard: [[{ text: "↩️ بازگشت", callback_data: "a:home" }]] });
    return;
  }
  if (data.startsWith("a:broadcast_send:")) {
    const id = data.split(":")[2];
    const campaign = await env.DB.prepare("SELECT * FROM broadcasts WHERE id=? AND status='draft'").bind(id).first();
    if (!campaign) {
      await answerCallback(env, callback.id, "پیش‌نویس پیدا نشد یا قبلاً پردازش شده است.", true);
      return;
    }
    await env.DB.prepare(`
      INSERT OR IGNORE INTO broadcast_recipients (broadcast_id, user_id)
      SELECT ?, telegram_id FROM users WHERE status='approved'
    `).bind(id).run();
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM broadcast_recipients WHERE broadcast_id=?").bind(id).first();
    await env.DB.prepare("UPDATE broadcasts SET status='running', total_recipients=? WHERE id=?").bind(Number(countRow?.count || 0), id).run();
    await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(adminId).run();
    await answerCallback(env, callback.id, "ارسال همگانی در صف قرار گرفت.");
    await editMessage(env, chatId, messageId,
      `📣 ارسال همگانی شروع شد.\n\nتعداد گیرندگان: ${countRow?.count || 0}\nگزارش نهایی پس از پایان برایت ارسال می‌شود.`,
      { inline_keyboard: [[{ text: "↩️ پنل مدیریت", callback_data: "a:home" }]] });
    ctx.waitUntil(processBroadcastBatch(env, id));
    return;
  }
  if (data.startsWith("a:broadcast_cancel:")) {
    const id = data.split(":")[2];
    await env.DB.prepare("UPDATE broadcasts SET status='cancelled' WHERE id=? AND status='draft'").bind(id).run();
    await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(adminId).run();
    await answerCallback(env, callback.id, "پیام همگانی لغو شد.");
    await editMessage(env, chatId, messageId, "❌ پیش‌نویس پیام همگانی لغو شد.", adminHomeKeyboard());
    return;
  }
  if (data === "a:health") {
    await answerCallback(env, callback.id, "در حال بررسی سرویس دانلودر…");
    ctx.waitUntil((async () => {
      try {
        const health = await callMedia(env, "/admin/health", {}, 65_000);
        await sendMessage(env, chatId,
          `🧪 وضعیت سیستم\n\n✅ سرویس دانلودر فعال است.\nyt-dlp: ${health.ytDlp || "نامشخص"}\nFFmpeg: ${health.ffmpeg || "نامشخص"}\nNode.js: ${health.node || "نامشخص"}\nوظایف فعال: ${health.activeJobs ?? "—"}`);
      } catch (error) {
        await sendMessage(env, chatId, `❌ بررسی سیستم ناموفق بود.\n\n${escapeLine(error.message, 300)}`);
      }
    })());
    return;
  }

  await answerCallback(env, callback.id, "دستور ناشناخته است.", true);
}

async function handleCallback(env, callback, ctx, requestUrl) {
  if (!callback?.from || !callback.data) return;
  const data = callback.data;
  if (data.startsWith("a:")) {
    if (!isAdmin(env, callback.from.id)) {
      await answerCallback(env, callback.id, "این بخش فقط برای مدیر است.", true);
      return;
    }
    await handleAdminCallback(env, callback, ctx);
    return;
  }
  if (data.startsWith("fmt:")) {
    await handleFormatCallback(env, callback, ctx, requestUrl, data);
    return;
  }
  if (data.startsWith("fmtcancel:")) {
    const jobId = data.split(":")[1];
    const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id=?").bind(jobId).first();
    if (!job || job.user_id !== String(callback.from.id)) {
      await answerCallback(env, callback.id, "درخواست پیدا نشد.", true);
      return;
    }
    const cancelledAt = isoNow();
    const changed = await env.DB.prepare("UPDATE downloads SET status='cancelled', updated_at=?, completed_at=? WHERE job_id=? AND status='choosing'")
      .bind(cancelledAt, cancelledAt, jobId).run();
    if (changes(changed) !== 1) {
      await answerCallback(env, callback.id, "این درخواست دیگر فعال نیست.", true);
      return;
    }
    await answerCallback(env, callback.id, "درخواست لغو شد.");
    await sendOrEdit(env, job, "🛑 درخواست لغو شد.").catch(() => {});
    ctx.waitUntil(callMedia(env, "/cancel", { jobId }).catch(() => {}));
    return;
  }
  if (data.startsWith("cancel:")) {
    await handleCancelCallback(env, callback, ctx, data.split(":")[1]);
    return;
  }
  await answerCallback(env, callback.id, "دکمه منقضی شده است.", true);
}

async function scheduledTasks(env) {
  // Recover jobs whose Worker was interrupted while the container was starting.
  await env.DB.prepare(`
    UPDATE downloads SET status='queued', updated_at=?
    WHERE status='extracting' AND julianday(updated_at) < julianday('now','-5 minutes')
      AND dispatch_attempts < 3
  `).bind(isoNow()).run();

  const queued = await resultRows(env.DB.prepare(`
    SELECT job_id FROM downloads WHERE status='queued' ORDER BY created_at LIMIT 4
  `));
  for (const item of queued) {
    const job = await env.DB.prepare("SELECT * FROM downloads WHERE job_id=?").bind(item.job_id).first();
    if (!job) continue;
    await dispatchExtract(env, item.job_id);
  }

  const campaigns = await resultRows(env.DB.prepare(`
    SELECT id FROM broadcasts WHERE status='running'
      AND (lock_until IS NULL OR lock_until < datetime('now')) LIMIT 5
  `));
  for (const item of campaigns) await processBroadcastBatch(env, item.id);

  // Expire quality-choice sessions after one hour. Selected quality metadata lives in D1,
  // so a live choice can still be restored if the Container restarts before that point.
  const expiredChoices = await resultRows(env.DB.prepare(`
    SELECT job_id FROM downloads
    WHERE status='choosing' AND julianday(updated_at) < julianday('now','-1 hour')
  `));
  for (const row of expiredChoices) await markDownloadFailed(env, row.job_id, "مهلت انتخاب کیفیت به پایان رسید.");

  // Do not keep work items active forever after a Container restart or a lost worker callback.
  // Progress callbacks refresh updated_at, so 30 minutes without any heartbeat is stale.
  const stale = await resultRows(env.DB.prepare(`
    SELECT job_id FROM downloads
    WHERE status IN ('queued','downloading','uploading')
      AND julianday(updated_at) < julianday('now','-30 minutes')
  `));
  for (const row of stale) await markDownloadFailed(env, row.job_id, "پردازش بیش از حد طول کشید یا ارتباط با دانلودر قطع شد.");

  const exhaustedExtractions = await resultRows(env.DB.prepare(`
    SELECT job_id FROM downloads
    WHERE status='extracting' AND dispatch_attempts >= 3
      AND julianday(updated_at) < julianday('now','-5 minutes')
  `));
  for (const row of exhaustedExtractions) await markDownloadFailed(env, row.job_id, "استخراج اطلاعات ویدئو پس از چند تلاش کامل نشد.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "telegram-media-downloader", version: "2.0.0" });
    }

    if (request.method === "POST" && url.pathname === "/internal/media-event") {
      return handleMediaEvent(request, env);
    }

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (!env.WEBHOOK_SECRET || request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      let update;
      try { update = await request.json(); } catch { return new Response("Bad Request", { status: 400 }); }
      try {
        if (update.message) await handleMessage(env, update.message, ctx, request.url);
        else if (update.callback_query) await handleCallback(env, update.callback_query, ctx, request.url);
      } catch (error) {
        console.error("Telegram update failed", error?.message, error?.stack);
        return new Response("Temporary processing error", { status: 500 });
      }
      return new Response("ok");
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Telegram Media Downloader is running.", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(scheduledTasks(env));
  }
};
