import test from "node:test";
import assert from "node:assert/strict";
import { extractSupportedUrl, getPlatform } from "../src/sources.js";

test("normalizes regular YouTube watch URLs and drops playlist parameters", () => {
  const url = extractSupportedUrl("https://www.youtube.com/watch?v=AbCdEf12345&list=PL123&t=10");
  assert.equal(url, "https://www.youtube.com/watch?v=AbCdEf12345");
  assert.equal(getPlatform(url), "youtube");
});

test("supports youtu.be, shorts, live, and mobile YouTube URLs", () => {
  assert.equal(
    extractSupportedUrl("https://youtu.be/AbCdEf12345?si=abc"),
    "https://www.youtube.com/watch?v=AbCdEf12345"
  );
  assert.equal(
    extractSupportedUrl("https://m.youtube.com/shorts/AbCdEf12345"),
    "https://www.youtube.com/shorts/AbCdEf12345"
  );
  assert.equal(
    extractSupportedUrl("https://www.youtube.com/live/AbCdEf12345"),
    "https://www.youtube.com/live/AbCdEf12345"
  );
});

test("supports X and legacy Twitter status URLs", () => {
  const x = extractSupportedUrl("Check this: https://x.com/sample_user/status/1234567890");
  assert.equal(x, "https://x.com/sample_user/status/1234567890");
  assert.equal(getPlatform(x), "x");
  assert.equal(
    extractSupportedUrl("https://mobile.twitter.com/sample_user/status/1234567890"),
    "https://x.com/sample_user/status/1234567890"
  );
});

test("rejects arbitrary URLs, host spoofing, and non-status X paths", () => {
  assert.equal(extractSupportedUrl("https://notyoutube.com/watch?v=AbCdEf12345"), null);
  assert.equal(extractSupportedUrl("https://youtube.com.evil.example/watch?v=AbCdEf12345"), null);
  assert.equal(extractSupportedUrl("https://x.com/sample_user"), null);
  assert.equal(extractSupportedUrl("https://example.com/video.mp4"), null);
});

test("extracts a valid supported link from surrounding text", () => {
  assert.equal(
    extractSupportedUrl("لینک ویدئو: (https://youtu.be/AbCdEf12345). لطفاً دانلود کن"),
    "https://www.youtube.com/watch?v=AbCdEf12345"
  );
});
