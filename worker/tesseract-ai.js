// worker/tesseract-ai.js — stands in for tesseract.js on Cloudflare Workers.
// Reads slip/invoice text with a Workers AI vision model; ocr.js then picks the amount as before.

const PROMPT =
  "Transcribe all text in this receipt, invoice or bank transfer slip exactly as written, " +
  "one line per line, keeping numbers, decimal points, commas and currency symbols ($, ៛, USD, KHR, riel). " +
  "Output only the transcribed text, nothing else.";

async function run(ai, model, image) {
  return ai.run(model, {
    messages: [{ role: "user", content: PROMPT }],
    image,
    max_tokens: 1024,
  });
}

async function recognize(imageBuffer) {
  const ai = globalThis.__FT7_AI;
  if (!ai) throw new Error("Workers AI binding (AI) is not configured");
  const model = (globalThis.process && process.env.OCR_MODEL) || "@cf/meta/llama-3.2-11b-vision-instruct";
  const image = `data:image/jpeg;base64,${Buffer.from(imageBuffer).toString("base64")}`;

  let result;
  try {
    result = await run(ai, model, image);
  } catch (err) {
    // Llama 3.2 Vision needs Meta's licence accepted once per Cloudflare account: send "agree", then retry.
    if (!/agree|licen[cs]e/i.test(String(err && err.message))) throw err;
    await ai.run(model, { prompt: "agree" });
    result = await run(ai, model, image);
  }
  const text = (result && (result.response ?? result.result?.response)) || "";
  return { data: { text: String(text) } };
}

module.exports = { recognize };
