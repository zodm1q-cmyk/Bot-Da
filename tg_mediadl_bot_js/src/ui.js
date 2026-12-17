const BTN = (text, callback_data) => ({ text, callback_data });

export function adminHomeKeyboard() {
  return { inline_keyboard: [
    [BTN("👥 مدیریت کاربران", "a:users:0"), BTN("📊 آمار ربات", "a:stats")],
    [BTN("📣 پیام همگانی", "a:broadcast"), BTN("🧪 وضعیت سیستم", "a:health")],
    [BTN("❔ راهنمای مدیریت", "a:guide")]
  ] };
}

export function adminUsersKeyboard(rows, page, totalPages, filter = "all", counts = {}) {
  const keyboard = rows.map(user => {
    const statusIcon = ({ approved: "✅", pending: "🕓", rejected: "⛔", blocked: "🚫", removed: "🗑" })[user.status] || "❔";
    const label = user.username ? `@${user.username}` : `${user.first_name || "کاربر"} · ${user.telegram_id}`;
    return [BTN(`${statusIcon} ${label}`.slice(0, 60), `a:user:${user.telegram_id}`)];
  });
  const nav = [];
  if (page > 0) nav.push(BTN("⬅️ قبلی", `a:users:${page - 1}:${filter}`));
  nav.push(BTN(`${page + 1}/${Math.max(1, totalPages)}`, "a:noop"));
  if (page + 1 < totalPages) nav.push(BTN("بعدی ➡️", `a:users:${page + 1}:${filter}`));
  keyboard.push(nav);
  const filters = [
    ["all", "همه"], ["approved", "مجاز"], ["pending", "در انتظار"],
    ["blocked", "مسدود"], ["removed", "حذف‌شده"], ["unused", "بدون دانلود"], ["inactive", "۳۰ روز غیرفعال"]
  ];
  const renderFilter = ([key, label]) => BTN(
    `${filter === key ? "• " : ""}${label}${counts[key] !== undefined ? ` (${counts[key]})` : ""}`,
    `a:users:0:${key}`
  );
  keyboard.push(filters.slice(0, 3).map(renderFilter));
  keyboard.push(filters.slice(3).map(renderFilter));
  keyboard.push([BTN("↩️ منوی مدیریت", "a:home")]);
  return { inline_keyboard: keyboard };
}

export function userDetailKeyboard(user) {
  const rows = [];
  if (user.status === "approved") rows.push([BTN("🚫 لغو دسترسی", `a:toggle:${user.telegram_id}`)]);
  else if (user.status === "blocked" || user.status === "rejected" || user.status === "removed") {
    rows.push([BTN("✅ فعال‌سازی کاربر", `a:toggle:${user.telegram_id}`)]);
  } else if (user.status === "pending") {
    rows.push([BTN("✅ تأیید", `a:approve:${user.telegram_id}`), BTN("⛔ رد درخواست", `a:reject:${user.telegram_id}`)]);
  }
  if (user.status !== "removed") {
    rows.push([BTN("🗑 حذف از فهرست کاربران", `a:remove:${user.telegram_id}`)]);
  }
  rows.push([BTN("⚠️ حذف دائمی تمام اطلاعات", `a:purge:${user.telegram_id}`)]);
  rows.push([BTN("↩️ بازگشت به فهرست", "a:users:0")]);
  return { inline_keyboard: rows };
}

export function broadcastConfirmKeyboard(id) {
  return { inline_keyboard: [
    [BTN("✅ ارسال برای کاربران مجاز", `a:broadcast_send:${id}`)],
    [BTN("❌ لغو", `a:broadcast_cancel:${id}`)]
  ] };
}

export function formatKeyboard(jobId, formats) {
  const rows = [];
  for (let i = 0; i < formats.length; i++) {
    const f = formats[i];
    const size = f.sizeBytes !== null && f.sizeBytes !== undefined ? `${(f.sizeBytes / 1024 / 1024).toFixed(1)} MB` : "حجم نامشخص";
    const label = f.tooLarge ? `⚠️ ${f.label} · ${size}` : `⬇️ ${f.label} · ${size}`;
    rows.push([BTN(label.slice(0, 60), `fmt:${jobId}:${i}`)]);
  }
  rows.push([BTN("لغو درخواست", `fmtcancel:${jobId}`)]);
  return { inline_keyboard: rows };
}

export function progressBar(percent, width = 12) {
  const safe = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round((safe / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = Number(bytes);
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(index >= 2 ? 1 : 0)} ${units[index]}`;
}

export function progressMessage(job, event) {
  const percent = Math.max(0, Math.min(100, Number(event.percent) || 0));
  const quality = job.selected_quality || "کیفیت انتخاب‌شده";
  const title = (job.title || "ویدئو").slice(0, 100);
  const bar = progressBar(percent);

  if (event.phase === "uploading") {
    return `📤 در حال ارسال ویدئو به تلگرام\n\n🎬 ${title}\n🎞 کیفیت: ${quality}\n\n${bar} ${Math.floor(percent)}%\n📦 ارسال‌شده: ${formatBytes(event.bytes)} از ${formatBytes(event.totalBytes)}\n\nدرصد ارسال تقریبی است؛ پس از تأیید تلگرام پیام تکمیل نمایش داده می‌شود.`;
  }

  return `⬇️ در حال دانلود ویدئو\n\n🎬 ${title}\n🎞 کیفیت: ${quality}\n\n${bar} ${Math.floor(percent)}%\n📦 دریافت‌شده: ${formatBytes(event.bytes)} از ${formatBytes(event.totalBytes)}${event.speed ? `\n⚡ سرعت: ${event.speed}` : ""}${event.eta ? `\n⏱ زمان باقی‌مانده: ${event.eta}` : ""}\n\nپس از دانلود، ویدئو مستقیماً برایت ارسال می‌شود.`;
}
