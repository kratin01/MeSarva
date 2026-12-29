/**
 * The provider catalog.
 *
 * Each entry says:
 *   kind        which adapter file knows how to talk to it
 *   baseUrl     the default API endpoint
 *   model       the default model, used when none is chosen
 *   fallbacks   models to try when the chosen one is overloaded or retired
 *   suggested   a short starting list for the Settings dropdown
 *   audio       whether it can turn a voice note into text, and with what
 *
 * `suggested` is only a starting point. Settings can also pull the live list
 * from the provider using the user's own key, which is what stops this file
 * going stale as models come and go.
 *
 * Adding a hosted provider that speaks the OpenAI format is one entry here.
 */
export const PROVIDER_CATALOG = {
  openai: {
    kind: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    fallbacks: ['gpt-4.1-mini', 'gpt-4o'],
    keyHelp: 'platform.openai.com → API keys',
    audio: { model: 'whisper-1' },
    suggested: [
      { id: 'gpt-4o-mini', note: 'Fast and cheap, recommended' },
      { id: 'gpt-4o', note: 'More capable' },
      { id: 'gpt-4.1-mini', note: 'Fast' },
      { id: 'gpt-4.1', note: 'Most capable' }
    ]
  },
  gemini: {
    kind: 'gemini',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    // Google AI Studio meters Free Tier RPM/RPD per model, so failing over
    // across live flash-lite variants on 429/503 multiplies free headroom.
    model: 'gemini-3.5-flash-lite',
    fallbacks: ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest'],
    fallbackOnRateLimit: true,
    keyHelp: 'aistudio.google.com → Get API key',
    /** Gemini reads audio on the normal endpoint, so there is no separate model. */
    audio: {},
    suggested: [
      { id: 'gemini-3.5-flash-lite', note: 'Fast and steady, recommended' },
      { id: 'gemini-3.1-flash-lite', note: 'Very fast, high free headroom' },
      { id: 'gemini-flash-lite-latest', note: 'Latest lite alias' },
      { id: 'gemini-3.5-flash', note: 'More capable, slower' },
      { id: 'gemini-flash-latest', note: 'Latest flash alias, busier' },
      { id: 'gemini-pro-latest', note: 'Most capable, slowest' }
    ]
  },
  anthropic: {
    kind: 'anthropic',
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-3-5-haiku-latest',
    keyHelp: 'console.anthropic.com → API keys',
    suggested: [
      { id: 'claude-3-5-haiku-latest', note: 'Fast, recommended' },
      { id: 'claude-sonnet-4-5', note: 'More capable' }
    ]
  },
  groq: {
    kind: 'openai',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-120b',
    fallbacks: ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'],
    fallbackOnRateLimit: true,
    keyHelp: 'console.groq.com → API keys',
    audio: { model: 'whisper-large-v3' },
    suggested: [
      { id: 'openai/gpt-oss-120b', note: 'Strong and very fast, recommended' },
      { id: 'qwen/qwen3.8-27b', note: 'Ultra fast, great JSON output' },
      { id: 'openai/gpt-oss-20b', note: 'Lightweight and fast' }
    ]
  },
  openrouter: {
    kind: 'openai',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    // OpenRouter routes to many upstreams, so a limit or an outage usually
    // belongs to one model rather than the account. Moving to another actually
    // helps here, unlike a provider with a single shared quota.
    fallbacks: [
      'meta-llama/llama-3.3-70b-instruct',
      'google/gemini-2.0-flash-001',
      'openai/gpt-4o-mini'
    ],
    freeFallbacks: [
      'openrouter/free',
      'meta-llama/llama-3.3-70b-instruct:free'
    ],
    fallbackOnRateLimit: true,
    keyHelp: 'openrouter.ai → Keys',
    suggested: [
      { id: 'deepseek/deepseek-chat', note: 'Cheap and capable, recommended' },
      { id: 'openrouter/free', note: 'Free router (50 req/day on free tier)' },
      { id: 'meta-llama/llama-3.3-70b-instruct:free', note: 'Free Llama 3.3 70B' },
      { id: 'meta-llama/llama-3.3-70b-instruct', note: 'Open weights' },
      { id: 'google/gemini-2.0-flash-001', note: 'Fast' },
      { id: 'openai/gpt-4o-mini', note: 'Reliable fallback' }
    ]
  },
  together: {
    kind: 'openai',
    label: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    keyHelp: 'api.together.xyz → API keys',
    suggested: [{ id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', note: 'Open weights' }]
  },
  deepseek: {
    kind: 'openai',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    keyHelp: 'platform.deepseek.com → API keys',
    suggested: [{ id: 'deepseek-chat', note: 'General purpose' }]
  },
  mistral: {
    kind: 'openai',
    label: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-large-latest',
    keyHelp: 'console.mistral.ai → API keys',
    suggested: [
      { id: 'mistral-small-latest', note: 'Fast' },
      { id: 'mistral-large-latest', note: 'More capable' }
    ]
  },
  ollama: {
    kind: 'openai',
    label: 'Ollama (on your machine)',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.1',
    keyOptional: true,
    keyHelp: 'No key needed. Just run Ollama locally.',
    suggested: [{ id: 'llama3.1', note: 'Whatever you have pulled' }]
  },
  lmstudio: {
    kind: 'openai',
    label: 'LM Studio (on your machine)',
    baseUrl: 'http://localhost:1234/v1',
    model: 'local-model',
    keyOptional: true,
    keyHelp: 'No key needed. Start the LM Studio server.',
    suggested: [{ id: 'local-model', note: 'Whatever is loaded' }]
  },
  custom: {
    kind: 'openai',
    label: 'Custom OpenAI-compatible endpoint',
    baseUrl: '',
    model: '',
    keyOptional: true,
    keyHelp: 'Any server that speaks the OpenAI chat format.',
    suggested: []
  }
};

export const PROVIDER_NAMES = Object.keys(PROVIDER_CATALOG);

/** What the Settings dropdowns need. Contains no secrets. */
export const publicCatalog = () =>
  PROVIDER_NAMES.map((name) => {
    const preset = PROVIDER_CATALOG[name];
    return {
      id: name,
      label: preset.label,
      defaultModel: preset.model,
      defaultBaseUrl: preset.baseUrl,
      keyOptional: Boolean(preset.keyOptional),
      keyHelp: preset.keyHelp ?? '',
      suggested: preset.suggested ?? []
    };
  });
