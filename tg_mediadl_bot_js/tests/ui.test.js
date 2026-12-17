import test from "node:test";
import assert from "node:assert/strict";
import { adminUsersKeyboard, formatBytes, formatKeyboard, progressBar, progressMessage } from "../src/ui.js";

test("progress bar clamps values and always has a fixed width", () => {
  assert.equal(progressBar(-10, 10), "░░░░░░░░░░");
  assert.equal(progressBar(150, 10), "██████████");
  assert.equal(progressBar(50, 10), "█████░░░░░");
});

test("formats file sizes and handles unknown values", () => {
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatBytes(null), "—");
});

test("quality keyboard includes estimated sizes and warns on oversized formats", () => {
  const keyboard = formatKeyboard("abcdef1234", [
    { label: "360p", sizeBytes: 2 * 1024 * 1024, tooLarge: false },
    { label: "1080p", sizeBytes: 60 * 1024 * 1024, tooLarge: true }
  ]);
  assert.match(keyboard.inline_keyboard[0][0].text, /360p/);
  assert.match(keyboard.inline_keyboard[0][0].text, /2\.0 MB/);
  assert.match(keyboard.inline_keyboard[1][0].text, /⚠️/);
  assert.match(keyboard.inline_keyboard[2][0].callback_data, /fmtcancel/);
});

test("progress message distinguishes downloading and uploading phases", () => {
  const job = { title: "Sample video", selected_quality: "720p" };
  assert.match(progressMessage(job, { phase: "downloading", percent: 35 }), /در حال دانلود/);
  assert.match(progressMessage(job, { phase: "uploading", percent: 80, bytes: 800, totalBytes: 1000 }), /در حال ارسال/);
});


test("admin user filters and pagination retain the selected filter", () => {
  const keyboard = adminUsersKeyboard(
    [{ telegram_id: "42", status: "approved", first_name: "Test" }],
    1,
    3,
    "unused",
    { unused: 4, inactive: 2 }
  );
  const buttons = keyboard.inline_keyboard.flat();
  assert.ok(buttons.some(button => button.callback_data === "a:users:0:unused" && button.text.includes("4")));
  assert.ok(buttons.some(button => button.callback_data === "a:users:2:unused"));
  assert.ok(buttons.some(button => button.callback_data === "a:users:0:inactive" && button.text.includes("2")));
});
