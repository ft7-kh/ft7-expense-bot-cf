// worker/tesseract-ai.js — stands in for tesseract.js on Cloudflare Workers.
// Reads slip/invoice text with a Workers AI vision model; ocr.js then picks the amount as before.
// Tries several models / image formats in turn, because Workers AI models differ in what they accept.

const PROMPT =
  "Transcribe all text in this receipt, invoice or bank transfer slip exactly as written, " +
  "one line per line, keeping numbers, decimal points, commas and currency symbols ($, ៛, USD, KHR, riel). " +
  "Output only the transcribed text, nothing else.";

const errText = (err) => String((err && (err.message || err.name)) || err || "unknown error").slice(0, 300);

function textOf(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result.response === "string") return result.response;
  if (typeof result.description === "string") return result.description;
  if (result.result && typeof result.result.response === "string") return result.result.response;
  const choice = result.choices && result.choices[0];
  if (choice && choice.message && typeof choice.message.content === "string") return choice.message.content;
  return "";
}

function attempts(bytes) {
  const b64 = Buffer.from(bytes).toString("base64");
  const dataUrl = `data:image/jpeg;base64,${b64}`;
  const byteArray = Array.from(bytes);
  const custom = globalThis.process && process.env.OCR_MODEL;
  const llama32 = "@cf/meta/llama-3.2-11b-vision-instruct";
  const list = [
    // Llama 4 Scout: OpenAI-style multimodal messages
    ["@cf/meta/llama-4-scout-17b-16e-instruct", { messages: [{ role: "user", content: [{ type: "text", text: PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }], max_tokens: 1024 }],
    // Llama 3.2 Vision: messages + separate image (needs Meta licence "agree" once)
    [llama32, { messages: [{ role: "user", content: PROMPT }], image: byteArray, max_tokens: 1024 }],
    [llama32, { messages: [{ role: "user", content: PROMPT }], image: dataUrl, max_tokens: 1024 }],
    // LLaVA: prompt + byte array
    ["@cf/llava-hf/llava-1.5-7b-hf", { prompt: PROMPT, image: byteArray, max_tokens: 1024 }],
  ];
  if (custom) list.unshift([custom, { messages: [{ role: "user", content: [{ type: "text", text: PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }], max_tokens: 1024 }]);
  return list;
}

async function recognize(imageBuffer) {
  const ai = globalThis.__FT7_AI;
  if (!ai) throw new Error("Workers AI binding (AI) is not configured");
  const bytes = new Uint8Array(imageBuffer);
  const errors = [];
  const agreed = new Set();

  for (const [model, input] of attempts(bytes)) {
    try {
      const text = textOf(await ai.run(model, input)).trim();
      if (text) return { data: { text } };
      errors.push(`${model}: empty response`);
    } catch (err) {
      const msg = errText(err);
      // Meta models need their licence accepted once per Cloudflare account: send "agree", retry once.
      if (/agree|licen[cs]e|5016/i.test(msg) && !agreed.has(model)) {
        agreed.add(model);
        try {
          await ai.run(model, { prompt: "agree" });
          const text = textOf(await ai.run(model, input)).trim();
          if (text) return { data: { text } };
        } catch (err2) {
          errors.push(`${model} (after agree): ${errText(err2)}`);
          continue;
        }
      }
      errors.push(`${model}: ${msg}`);
    }
  }
  const failure = new Error(`All OCR models failed — ${errors.join(" | ")}`);
  console.error(failure.message);
  throw failure;
}

module.exports = { recognize };
