/** Adapter for Google's Gemini `generateContent` API. */
import { getJson, postJson } from './http.js';

export function createGeminiProvider({ apiKey, baseUrl, model, label, audio, timeoutMs }) {
  return {
    label,
    model,
    /** Gemini takes audio on the same endpoint as text, so no extra call path. */
    supportsAudio: Boolean(audio),

    async complete({ system, user, images = [], audio = [], json, temperature, maxTokens = 1600 }) {
      const parts = [
        { text: user },
        ...images.map((img) => ({
          inline_data: { mime_type: img.mimeType, data: img.data }
        })),
        // Audio rides the same inline part as an image; only the mime differs.
        ...audio.map((clip) => ({
          inline_data: { mime_type: clip.mimeType, data: clip.data }
        }))
      ];

      const thinkingConfig = geminiThinkingConfig(model, maxTokens);
      const outputTokens = geminiOutputBudget(model, maxTokens);

      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature,
          maxOutputTokens: outputTokens,
          ...(thinkingConfig ? { thinkingConfig } : {}),
          ...(json ? { responseMimeType: 'application/json' } : {})
        }
      };

      const url = `${trimSlash(baseUrl)}/models/${encodeURIComponent(model)}:generateContent`;

      const data = await postJson(url, {
        headers: { 'x-goog-api-key': apiKey },
        body,
        timeoutMs,
        providerLabel: label
      });

      return (data?.candidates?.[0]?.content?.parts ?? [])
        .filter((part) => !part.thought)
        .map((part) => part.text ?? '')
        .join('');
    },

    async listModels() {
      const data = await getJson(`${trimSlash(baseUrl)}/models?pageSize=200`, {
        headers: { 'x-goog-api-key': apiKey },
        timeoutMs,
        providerLabel: label
      });
      return (data?.models ?? [])
        .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
        .map((m) => String(m.name).replace(/^models\//, ''))
        .filter(Boolean);
    }
  };
}

const trimSlash = (url) => url.replace(/\/+$/, '');

/** Gemini 2.5 Flash thinks by default and spends those tokens out of `maxOutputTokens`. */
const isGemini25Flash = (model) => /^gemini-2\.5-flash(?!-lite)/i.test(String(model ?? ''));
const isThinkingGemini = (model) =>
  /^gemini-(2\.5|3|4|flash-latest|pro-latest)/i.test(String(model ?? ''));

function geminiThinkingConfig(model, maxTokens) {
  if (!isGemini25Flash(model)) return null;
  // Probes and lightweight structured replies (daily inspiration, overview
  // insights) skip thinking so they finish faster and spend fewer TPM tokens.
  return { thinkingBudget: maxTokens <= 700 ? 0 : 1024 };
}

function geminiOutputBudget(model, maxTokens) {
  if (!isThinkingGemini(model)) return maxTokens;
  if (maxTokens <= 700) {
    return isGemini25Flash(model) ? maxTokens : Math.max(maxTokens, 256);
  }
  return Math.min(8192, Math.max(maxTokens + 2048, 4096));
}
