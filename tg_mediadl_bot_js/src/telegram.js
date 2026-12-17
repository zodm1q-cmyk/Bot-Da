export class TelegramError extends Error {
  constructor(message, errorCode = 0, retryAfter = null) {
    super(message);
    this.name = "TelegramError";
    this.errorCode = errorCode;
    this.retryAfter = retryAfter;
  }
}

export async function telegram(env, method, payload, options = {}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured.");

  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(options.timeoutMs || 20_000)
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new TelegramError(`Telegram returned HTTP ${response.status} with invalid JSON.`, response.status);
  }

  if (!response.ok || data?.ok !== true) {
    throw new TelegramError(
      data?.description || `Telegram API error (${response.status}).`,
      data?.error_code || response.status,
      data?.parameters?.retry_after ?? null
    );
  }
  return data.result;
}

export const sendMessage = (env, chatId, text, replyMarkup) => telegram(env, "sendMessage", {
  chat_id: chatId,
  text,
  ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  disable_web_page_preview: true
});

export async function editMessage(env, chatId, messageId, text, replyMarkup) {
  try {
    return await telegram(env, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      disable_web_page_preview: true
    });
  } catch (error) {
    if (String(error.message).toLowerCase().includes("message is not modified")) return null;
    throw error;
  }
}

export const answerCallback = (env, callbackId, text = "", showAlert = false) => telegram(env, "answerCallbackQuery", {
  callback_query_id: callbackId,
  ...(text ? { text } : {}),
  show_alert: showAlert
});

export const copyMessage = (env, chatId, fromChatId, messageId) => telegram(env, "copyMessage", {
  chat_id: chatId,
  from_chat_id: fromChatId,
  message_id: messageId
});
