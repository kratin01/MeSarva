/**
 * The universal LLM controller.
 *
 * Nothing else in the codebase knows which provider is in use — agents and the
 * orchestrator only call `askText()` and `askJson()`, passing the config that
 * `aiSettingsService` resolved for the current user.
 */
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { recordFailure, recordSuccess } from '../utils/serviceHealth.js';
import { buildProvider, resolveProviderConfig } from './providers/index.js';
import { PROVIDER_CATALOG } from './providers/catalog.js';
import { extractJson } from './json.js';

function requireProvider(config) {
  const provider = buildProvider(config, env.LLM_TIMEOUT_MS);
  if (!provider) {
    // The specific reason beats the generic sentence: telling someone to add a
    // key they have already pasted sends them looking in the wrong place.
    throw ApiError.unavailable(
      config?.reason ?? 'AI is not set up yet. Add your provider and API key in Settings.',
      config?.reason
    );
  }
  return provider;
}

/** Plain text answer. */
export async function askText({ config, system, user, temperature, maxTokens }) {
  requireProvider(config);
  const started = Date.now();
  try {
    const { text } = await completeWithFallback(config, {
      system,
      user,
      json: false,
      temperature: temperature ?? env.LLM_TEMPERATURE,
      maxTokens
    });
    logger.info(`llm text · ${Date.now() - started}ms`);
    recordSuccess('ai');
    return String(text).trim();
  } catch (error) {
    recordFailure('ai', error.message);
    throw error;
  }
}

/**
 * The models to try, in order: the chosen one, then the provider's fallbacks.
 *
 * Only for providers whose model names we actually know. A custom endpoint or a
 * local Ollama could be serving anything, so guessing a name there would just
 * swap one failure for a more confusing one.
 */
const isFreeRouterModel = (model) =>
  String(model ?? '').endsWith(':free') || String(model ?? '') === 'openrouter/free';

function candidateModels(config) {
  const preset = PROVIDER_CATALOG[config?.name];
  const fallbacks =
    preset?.freeFallbacks && isFreeRouterModel(config?.model)
      ? preset.freeFallbacks
      : preset?.fallbacks ?? [];
  return [...new Set([config?.model, ...fallbacks].filter(Boolean))];
}

/**
 * Worth trying a different model on the same provider for.
 *
 * A missing or overloaded model always is. A rate limit is worth trying when
 * the provider meters per model (Google Gemini Free Tier, OpenRouter).
 */
function isModelProblem(error, config) {
  if (error?.providerTimeout) return true;
  const status = error?.providerStatus;
  if (status === 503 || status === 404) return true;
  return status === 429 && Boolean(PROVIDER_CATALOG[config?.name]?.fallbackOnRateLimit);
}

/** Worth trying a secondary shared fallback provider for. */
function isProviderFallbackProblem(error) {
  if (error?.providerTimeout) return true;
  const status = error?.providerStatus;
  return (
    status === 429 ||
    status === 503 ||
    status === 402 ||
    status === 404 ||
    (typeof status === 'number' && status >= 500)
  );
}

function backoffMs(error, config) {
  if (typeof config?._retryDelayMs === 'number') return config._retryDelayMs;
  if (error?.providerStatus === 503) return 1200;
  const hinted = error?.retryAfterMs;
  if (typeof hinted === 'number' && hinted > 10000) return null;
  return Math.min(Math.max(hinted ?? 1500, 500), 4000);
}

/**
 * Complete the request, moving to another model — and for shared server configs,
 * to a secondary configured provider — when rate-limited, overloaded or out of credit.
 */
async function completeWithFallback(config, request) {
  const providerChain = [config, ...(config?.fallbackConfigs ?? [])];
  let lastError;
  let primaryError;

  for (let pIndex = 0; pIndex < providerChain.length; pIndex += 1) {
    const active = providerChain[pIndex];
    const hasNextProvider = pIndex < providerChain.length - 1;
    const models = candidateModels(active);

    for (let mIndex = 0; mIndex < models.length; mIndex += 1) {
      const model = models[mIndex];
      const hasNextModel = mIndex < models.length - 1;
      const provider = requireProvider({ ...active, model });

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const text = await provider.complete(request);
          if (pIndex > 0) logger.warn(`Answered with fallback provider ${active.label ?? active.name}`);
          else if (mIndex > 0) logger.warn('Answered with a fallback model');
          return { text, model };
        } catch (error) {
          lastError = error;
          if (pIndex === 0 && !primaryError) primaryError = error;
          const status = error?.providerStatus;

          // A text-only fallback rejecting an image upload should surface the primary quota error.
          if (pIndex > 0 && request.images?.length && status === 400) {
            if (hasNextProvider) {
              mIndex = models.length;
              break;
            }
            throw primaryError ?? error;
          }

          // Retry a transient 503 once on the same model; retry a brief 429 burst
          // once only when there is no next model or next provider ready to take over.
          const canRetry503 = status === 503 && attempt === 1;
          const canRetry429 = status === 429 && attempt === 1 && !hasNextModel && !hasNextProvider;
          if (canRetry503 || canRetry429) {
            const delay = backoffMs(error, active);
            if (delay !== null) {
              logger.warn(status === 429 ? 'Rate limited, backing off once' : 'Model is overloaded, retrying once');
              await new Promise((resolve) => setTimeout(resolve, delay));
              continue;
            }
          }

          if (isModelProblem(error, active) && hasNextModel) {
            logger.warn('Trying the next available model');
            break;
          }

          if (hasNextProvider && isProviderFallbackProblem(error)) {
            logger.warn(`Switching from ${active.label ?? active.name} to fallback AI provider`);
            mIndex = models.length; // exit model loop -> advance providerChain
            break;
          }

          throw error;
        }
      }
    }
  }

  throw lastError;
}

/**
 * JSON answer, validated against a Zod schema.
 * One automatic retry: if the first reply does not fit the schema we tell the
 * model exactly what was wrong and ask again. After that we give up loudly.
 */
export async function askJson({ config, system, user, images, schema, temperature, maxTokens }) {
  // Surfaces a misconfiguration before any network call is attempted.
  requireProvider(config);
  let prompt = user;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const started = Date.now();
    let raw;
    try {
      const result = await completeWithFallback(config, {
        system,
        user: prompt,
        images,
        json: true,
        temperature: temperature ?? env.LLM_TEMPERATURE,
        maxTokens
      });
      raw = result.text;
      recordSuccess('ai');
    } catch (error) {
      recordFailure('ai', error.message);
      throw error;
    }
    logger.info(`llm json · attempt ${attempt} · ${Date.now() - started}ms`);

    const parsed = extractJson(raw);
    if (parsed) {
      const result = schema.safeParse(parsed);
      if (result.success) return result.data;

      if (attempt === 2) {
        logger.warn('llm json failed validation', result.error.issues.length);
        throw ApiError.unavailable('The AI response did not match the expected format.');
      }
      prompt = `${user}\n\nYour previous answer was rejected: ${describeIssues(result.error)}\nReply again with valid JSON only.`;
    } else {
      if (attempt === 2) {
        throw ApiError.unavailable('The AI did not return usable JSON.');
      }
      prompt = `${user}\n\nYour previous answer was not valid JSON. Reply with a single JSON object and nothing else.`;
    }
  }

  throw ApiError.unavailable('The AI did not return usable JSON.');
}

/** One tiny round trip, used by the "Test connection" button in Settings. */
export async function testConnection(config) {
  const provider = requireProvider(config);
  const started = Date.now();

  const reply = await provider.complete({
    system: 'You are a connection test. Reply with exactly: OK',
    user: 'Say OK.',
    json: false,
    temperature: 0,
    maxTokens: 16
  });

  return {
    model: provider.model,
    ms: Date.now() - started,
    reply: String(reply).trim().slice(0, 40)
  };
}

/** The model list for the chosen provider, fetched with the user's own key. */
export async function listModels(config) {
  const provider = requireProvider(config);
  if (typeof provider.listModels !== 'function') return [];
  return provider.listModels();
}

/** Whether the deployment ships a working default in `.env`. */
export const envLlmStatus = () =>
  resolveProviderConfig({
    provider: env.LLM_PROVIDER,
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    baseUrl: env.LLM_BASE_URL
  });

const describeIssues = (error) =>
  error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
    .join('; ');
