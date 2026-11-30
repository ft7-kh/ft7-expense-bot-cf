// Unit test for worker/tesseract-ai.js with a fake Workers AI binding.
const assert = require("assert");
const { recognize } = require("../worker/tesseract-ai.js");
const { guessAmount } = require("../ocr.js");

(async () => {
  const calls = [];
  let agreed = false;
  globalThis.__FT7_AI = {
    async run(model, input) {
      calls.push({ model, input });
      if (input.prompt === "agree") { agreed = true; return { response: "ok" }; }
      if (!agreed) throw new Error("5016: Prior to using this model, you must submit the prompt 'agree' (Meta license)");
      return { response: "ABA Bank\nTransfer success\nAmount: 25,000 KHR\nTo: SOK" };
    },
  };
  const { data } = await recognize(Buffer.from([0xff, 0xd8, 0xff]));
  assert.ok(agreed, "sends 'agree' once when the licence is not accepted");
  assert.ok(calls[0].input.image.startsWith("data:image/jpeg;base64,"), "sends image as data URL");
  assert.deepStrictEqual(guessAmount(data.text), { amount: 25000, currency: "KHR" });
  assert.strictEqual(calls.filter((c) => c.input.prompt === "agree").length, 1);
  console.log("✅ Workers AI OCR adapter: licence auto-accept, image format, amount detection");
})().catch((e) => { console.error("❌", e); process.exit(1); });
