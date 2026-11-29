let defaultSafeStorage = null;
try {
  const electron = require('electron');
  if (electron && typeof electron === 'object') defaultSafeStorage = electron.safeStorage || null;
} catch {}
const { createGeoEnricher } = require('./ai-geo-enrichment');

const PROVIDERS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    kind: 'cloud',
    requiresKey: true,
    defaultModel: 'gemini-3.8-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyUrl: 'https://aistudio.google.com/apikey'
  }),
  groq: Object.freeze({
    id: 'groq',
    kind: 'cloud',
    requiresKey: true,
    defaultModel: 'llama-3.3-70b-versatile',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys'
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    kind: 'cloud',
    requiresKey: true,
    defaultModel: 'openrouter/free',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys'
  }),
  ollama: Object.freeze({
    id: 'ollama',
    kind: 'local',
    requiresKey: false,
    defaultModel: '',
    defaultEndpoint: 'http://127.0.0.1:11434',
    keyUrl: 'https://ollama.com/download'
  }),
  'local-openai': Object.freeze({
    id: 'local-openai',
    kind: 'local',
    requiresKey: false,
    defaultModel: '',
    defaultEndpoint: 'http://127.0.0.1:1234/v1',
    keyUrl: 'https://learn.microsoft.com/azure/ai-foundry/foundry-local/get-started'
  })
});

const ALLOWED_EXTERNAL_AI_URLS = new Set(Object.values(PROVIDERS).map(provider => provider.keyUrl));
const DEFAULT_PROVIDER = 'gemini';
const CLOUD_TIMEOUT_MS = 90000;
const LOCAL_TIMEOUT_MS = 180000;

function isValidProvider(providerId) {
  return Object.hasOwn(PROVIDERS, providerId);
}

function validateLocalEndpoint(rawUrl, fallbackUrl) {
  const text = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : fallbackUrl;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error('Enter a valid localhost URL (for example http://127.0.0.1:11434).');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Local AI endpoint must use http or https.');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    throw new Error('Local AI endpoint must point to localhost or 127.0.0.1.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Local AI endpoint cannot contain embedded credentials.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function ensureEncryptedStorage(storage) {
  if (!storage || typeof storage.isEncryptionAvailable !== 'function' || !storage.isEncryptionAvailable()) {
    throw new Error('Secure OS credential storage is unavailable on this system.');
  }
}

function encryptKey(plainKey, storage) {
  ensureEncryptedStorage(storage);
  return storage.encryptString(plainKey).toString('base64');
}

function decryptKey(encodedKey, storage) {
  if (!encodedKey || typeof encodedKey !== 'string') return '';
  ensureEncryptedStorage(storage);
  return storage.decryptString(Buffer.from(encodedKey, 'base64'));
}

function sanitizeModelsMap(raw) {
  const models = {};
  if (raw && typeof raw === 'object') {
    for (const id of Object.keys(PROVIDERS)) {
      if (typeof raw[id] === 'string' && raw[id].trim()) models[id] = raw[id].trim();
    }
  }
  return models;
}

function sanitizeEndpointsMap(raw) {
  const endpoints = {};
  for (const id of ['ollama', 'local-openai']) {
    const candidate = raw && typeof raw[id] === 'string' ? raw[id].trim() : '';
    try {
      endpoints[id] = validateLocalEndpoint(candidate, PROVIDERS[id].defaultEndpoint);
    } catch {
      endpoints[id] = PROVIDERS[id].defaultEndpoint;
    }
  }
  return endpoints;
}

function publicAiConfig(settings) {
  const ai = settings?.ai && typeof settings.ai === 'object' ? settings.ai : {};
  const provider = isValidProvider(ai.provider) ? ai.provider : DEFAULT_PROVIDER;
  const models = sanitizeModelsMap(ai.models);
  const endpoints = sanitizeEndpointsMap(ai.endpoints);
  const encryptedKeys = ai.keys && typeof ai.keys === 'object' ? ai.keys : {};
  const configuredKeys = {
    gemini: typeof encryptedKeys.gemini === 'string' && encryptedKeys.gemini.length > 0,
    groq: typeof encryptedKeys.groq === 'string' && encryptedKeys.groq.length > 0,
    openrouter: typeof encryptedKeys.openrouter === 'string' && encryptedKeys.openrouter.length > 0
  };
  const includeGps = typeof ai.includeGps === 'boolean' ? ai.includeGps : true;
  const enrichGps = typeof ai.enrichGps === 'boolean' ? ai.enrichGps : true;
  return {
    provider,
    model: models[provider] || PROVIDERS[provider].defaultModel || '',
    models,
    endpoints,
    configuredKeys,
    includeGps,
    enrichGps
  };
}

function rankGeminiModel(id) {
  const lower = id.toLowerCase();
  if (/flash-lite/.test(lower)) return 2;
  if (/flash|hydrogen/.test(lower)) return 1;
  if (/gemma/.test(lower)) return 3;
  return 4;
}

function filterGeminiModels(models) {
  const items = (Array.isArray(models) ? models : [])
    .filter(item => Array.isArray(item.supportedGenerationMethods) && item.supportedGenerationMethods.includes('generateContent'))
    .map(item => String(item.name || '').replace(/^models\//, ''))
    .filter(name => name && !/embedding|imagen|veo|tts|aqa|robotics|lyria/i.test(name));
  return [...new Set(items)].sort((a, b) => rankGeminiModel(a) - rankGeminiModel(b) || b.localeCompare(a));
}

function filterGroqModels(models) {
  const items = (Array.isArray(models) ? models : [])
    .map(item => String(item.id || ''))
    .filter(id => id && !/whisper|guard|tts|playai/i.test(id));
  return [...new Set(items)].sort((a, b) => {
    const score = id => /llama-3\.3|gpt-oss|qwen|llama/i.test(id) ? 0 : 1;
    return score(a) - score(b) || a.localeCompare(b);
  });
}

function filterOpenRouterFreeModels(models) {
  const freeIds = (Array.isArray(models) ? models : [])
    .filter(item => {
      const id = String(item.id || '');
      if (id === 'openrouter/free' || id.endsWith(':free')) return true;
      const pricing = item.pricing;
      return pricing && Number(pricing.prompt) === 0 && Number(pricing.completion) === 0;
    })
    .map(item => String(item.id));
  const unique = [...new Set(freeIds.filter(id => id !== 'openrouter/free'))].sort();
  return ['openrouter/free', ...unique];
}

function extractErrorDetail(bodyText) {
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText);
    const msg = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof msg === 'string') return msg.trim();
  } catch {}
  return String(bodyText).trim().slice(0, 240);
}

function mapProviderHttpError(providerId, status, bodyText) {
  const detail = extractErrorDetail(bodyText);
  if (status === 401 || status === 403) {
    return new Error('The AI provider rejected the API key. Check your key and try again.');
  }
  if (status === 429) {
    return new Error('The free AI rate limit was reached. Wait a moment or switch provider or model.');
  }
  if (status === 404) {
    return new Error(`The selected AI model was not found (${detail || '404'}). Refresh models and choose another.`);
  }
  return new Error(`AI provider request failed (HTTP ${status}): ${detail || 'error'}.`);
}

function mapNetworkError(providerId, error) {
  if (error?.name === 'AbortError') return error;
  const code = error?.cause?.code || error?.code;
  if (providerId === 'ollama' || providerId === 'local-openai') {
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || /fetch failed/i.test(String(error?.message))) {
      return new Error('Could not connect to the local AI runtime. Start Ollama or your local AI server and try again.');
    }
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || /fetch failed/i.test(String(error?.message))) {
    return new Error('Could not reach the AI service. Check your internet connection and try again.');
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function consumeStreamLines(response, onLine) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const full = await response.text();
    for (const line of full.split(/\r?\n/)) await onLine(line);
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        await onLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) await onLine(buffer.replace(/\r$/, ''));
  } finally {
    reader.releaseLock?.();
  }
}

async function listProviderModels({ providerId, apiKey = '', endpoint = '', fetchImpl = fetch, signal }) {
  if (!isValidProvider(providerId)) throw new Error('Choose a valid AI provider.');
  const provider = PROVIDERS[providerId];
  if (provider.requiresKey && !apiKey) {
    if (providerId === 'openrouter') return ['openrouter/free'];
    throw new Error('Save an API key for this provider first.');
  }
  try {
    if (providerId === 'gemini') {
      const response = await fetchImpl(`${provider.baseUrl}/models`, {
        headers: { 'x-goog-api-key': apiKey },
        signal
      });
      if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());
      const data = await response.json();
      return filterGeminiModels(data.models);
    }
    if (providerId === 'groq') {
      const response = await fetchImpl(`${provider.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal
      });
      if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());
      const data = await response.json();
      return filterGroqModels(data.data);
    }
    if (providerId === 'openrouter') {
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const response = await fetchImpl(`${provider.baseUrl}/models`, { headers, signal });
      if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());
      const data = await response.json();
      return filterOpenRouterFreeModels(data.data);
    }
    if (providerId === 'ollama') {
      const base = validateLocalEndpoint(endpoint, provider.defaultEndpoint);
      const response = await fetchImpl(`${base}/api/tags`, { signal });
      if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());
      const data = await response.json();
      return (Array.isArray(data.models) ? data.models : []).map(item => String(item.name || '')).filter(Boolean);
    }
    if (providerId === 'local-openai') {
      const base = validateLocalEndpoint(endpoint, provider.defaultEndpoint);
      const response = await fetchImpl(`${base}/models`, { signal });
      if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());
      const data = await response.json();
      return (Array.isArray(data.data) ? data.data : []).map(item => String(item.id || '')).filter(Boolean);
    }
    return [];
  } catch (error) {
    throw mapNetworkError(providerId, error);
  }
}

async function callGemini({ model, apiKey, prompt, csvText, signal, fetchImpl, onChunk }) {
  const baseUrl = PROVIDERS.gemini.baseUrl;
  const payload = {
    contents: [{ role: 'user', parts: [{ text: `${prompt}\n\n\`\`\`csv\n${csvText}\n\`\`\`` }] }],
    generationConfig: { temperature: 0.35 }
  };
  const response = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(payload),
    signal
  });
  if (!response.ok) throw mapProviderHttpError('gemini', response.status, await response.text());

  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
    const data = await response.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map(part => part.text || '').join('');
    if (text) onChunk(text, 1);
    return text;
  }

  let fullText = '';
  let chunkCount = 0;
  await consumeStreamLines(response, line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      const parts = parsed?.candidates?.[0]?.content?.parts || [];
      const delta = parts.map(part => part.text || '').join('');
      if (delta) {
        fullText += delta;
        chunkCount++;
        onChunk(fullText, chunkCount);
      }
    } catch {}
  });
  return fullText;
}

async function callOpenAiCompatible({ providerId, baseUrl, apiKey, model, prompt, csvText, signal, fetchImpl, onChunk }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/apexdrive/apex-telemetry';
    headers['X-Title'] = 'Apex Telemetry';
  }
  const payload = {
    model,
    stream: true,
    temperature: 0.35,
    messages: [
      { role: 'user', content: `${prompt}\n\n\`\`\`csv\n${csvText}\n\`\`\`` }
    ]
  };
  const response = await fetchImpl(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal
  });
  if (!response.ok) throw mapProviderHttpError(providerId, response.status, await response.text());

  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content || '';
    if (text) onChunk(text, 1);
    return text;
  }

  let fullText = '';
  let chunkCount = 0;
  await consumeStreamLines(response, line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      const delta = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content ?? '';
      if (delta) {
        fullText += delta;
        chunkCount++;
        onChunk(fullText, chunkCount);
      }
    } catch {}
  });
  return fullText;
}

async function callOllama({ endpoint, model, prompt, csvText, signal, fetchImpl, onChunk }) {
  const response = await fetchImpl(`${endpoint}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'user', content: `${prompt}\n\n\`\`\`csv\n${csvText}\n\`\`\`` }]
    }),
    signal
  });
  if (!response.ok) throw mapProviderHttpError('ollama', response.status, await response.text());

  let fullText = '';
  let chunkCount = 0;
  await consumeStreamLines(response, line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      const delta = parsed?.message?.content ?? parsed?.response ?? '';
      if (delta) {
        fullText += delta;
        chunkCount++;
        onChunk(fullText, chunkCount);
      }
    } catch {}
  });
  return fullText;
}

function createAiService({ readSettings, updateSettings, storage = defaultSafeStorage, fetchImpl = fetch, version = '1.0.0', geoEnricher = null } = {}) {
  let activeEvaluation = null;
  let configQueue = Promise.resolve();
  const enricher = geoEnricher || createGeoEnricher({ fetchImpl, version });

  const enqueueMutation = fn => {
    const next = configQueue.then(fn, fn);
    configQueue = next.catch(() => {});
    return next;
  };

  async function getConfig() {
    return publicAiConfig(await readSettings());
  }

  function saveConfig({ provider, model, endpoint, includeGps, enrichGps } = {}) {
    return enqueueMutation(async () => {
      const current = await readSettings();
      const ai = current?.ai && typeof current.ai === 'object' ? { ...current.ai } : {};
      const nextProvider = isValidProvider(provider)
        ? provider
        : isValidProvider(ai.provider) ? ai.provider : DEFAULT_PROVIDER;
      const models = sanitizeModelsMap(ai.models);
      if (typeof model === 'string') {
        if (model.trim()) models[nextProvider] = model.trim();
        else delete models[nextProvider];
      }
      const endpoints = sanitizeEndpointsMap(ai.endpoints);
      if (typeof endpoint === 'string' && (nextProvider === 'ollama' || nextProvider === 'local-openai')) {
        endpoints[nextProvider] = validateLocalEndpoint(endpoint, PROVIDERS[nextProvider].defaultEndpoint);
      }
      ai.provider = nextProvider;
      ai.models = models;
      ai.endpoints = endpoints;
      if (typeof includeGps === 'boolean') ai.includeGps = includeGps;
      if (typeof enrichGps === 'boolean') ai.enrichGps = enrichGps;
      await updateSettings({ ai });
      return publicAiConfig({ ...current, ai });
    });
  }

  function saveKey({ provider, apiKey }) {
    return enqueueMutation(async () => {
      if (!isValidProvider(provider) || !PROVIDERS[provider].requiresKey) {
        throw new Error('This AI provider does not use an API key.');
      }
      const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
      if (!trimmed) throw new Error('Enter a valid API key.');
      const encrypted = encryptKey(trimmed, storage);
      const current = await readSettings();
      const ai = current?.ai && typeof current.ai === 'object' ? { ...current.ai } : {};
      ai.keys = { ...(ai.keys && typeof ai.keys === 'object' ? ai.keys : {}), [provider]: encrypted };
      await updateSettings({ ai });
      return publicAiConfig({ ...current, ai });
    });
  }

  function clearKey({ provider }) {
    return enqueueMutation(async () => {
      if (!isValidProvider(provider) || !PROVIDERS[provider].requiresKey) {
        throw new Error('This AI provider does not use an API key.');
      }
      const current = await readSettings();
      const ai = current?.ai && typeof current.ai === 'object' ? { ...current.ai } : {};
      const keys = { ...(ai.keys && typeof ai.keys === 'object' ? ai.keys : {}) };
      delete keys[provider];
      ai.keys = keys;
      await updateSettings({ ai });
      return publicAiConfig({ ...current, ai });
    });
  }

  async function resolveApiKey(settings, providerId) {
    const encoded = settings?.ai?.keys?.[providerId];
    if (!encoded) return '';
    return decryptKey(encoded, storage);
  }

  async function listModels({ provider, endpoint } = {}) {
    const settings = await readSettings();
    const cfg = publicAiConfig(settings);
    const providerId = isValidProvider(provider) ? provider : cfg.provider;
    const apiKey = PROVIDERS[providerId].requiresKey ? await resolveApiKey(settings, providerId) : '';
    const resolvedEndpoint = endpoint || cfg.endpoints[providerId];
    return {
      provider: providerId,
      models: await listProviderModels({ providerId, apiKey, endpoint: resolvedEndpoint, fetchImpl })
    };
  }

  async function evaluate({ provider, model, endpoint, prompt, csvText, gpsTracks = null, enrichGps = false, onProgress = () => {} } = {}) {
    if (activeEvaluation) throw new Error('An AI evaluation is already running.');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('The AI evaluation prompt is empty.');
    if (typeof csvText !== 'string' || !csvText.trim()) throw new Error('No telemetry CSV data is available to evaluate.');

    const settings = await readSettings();
    const cfg = publicAiConfig(settings);
    const providerId = isValidProvider(provider) ? provider : cfg.provider;
    const spec = PROVIDERS[providerId];
    const apiKey = spec.requiresKey ? await resolveApiKey(settings, providerId) : '';
    if (spec.requiresKey && !apiKey) {
      throw new Error('Save a free API key for the selected provider or switch to a local AI runtime.');
    }
    const resolvedEndpoint = spec.kind === 'local'
      ? validateLocalEndpoint(endpoint || cfg.endpoints[providerId], spec.defaultEndpoint)
      : spec.baseUrl;

    let selectedModel = (typeof model === 'string' && model.trim())
      ? model.trim()
      : (cfg.models[providerId] || spec.defaultModel || '');

    if (providerId === 'openrouter' && selectedModel && selectedModel !== 'openrouter/free' && !selectedModel.endsWith(':free')) {
      throw new Error('OpenRouter is restricted to free models (:free or openrouter/free) to prevent billing.');
    }

    const controller = new AbortController();
    const timeoutMs = spec.kind === 'local' ? LOCAL_TIMEOUT_MS : CLOUD_TIMEOUT_MS;
    const startedAt = Date.now();
    const timer = setTimeout(() => controller.abort(new Error('AI_TIMEOUT')), timeoutMs);
    activeEvaluation = controller;

    const emit = (phase, extra = {}) => onProgress({
      phase,
      provider: providerId,
      model: selectedModel,
      elapsedMs: Date.now() - startedAt,
      ...extra
    });

    try {
      let enrichedCsv = csvText;
      if (enrichGps && Array.isArray(gpsTracks) && gpsTracks.length) {
        emit('enriching');
        const geo = await enricher.enrich({ tracks: gpsTracks, signal: controller.signal });
        if (controller.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        if (geo?.csvAppendix) enrichedCsv = `${csvText}\n\n${geo.csvAppendix}`;
      }
      emit('connecting');
      if (!selectedModel) {
        const discovered = await listProviderModels({
          providerId,
          apiKey,
          endpoint: resolvedEndpoint,
          fetchImpl,
          signal: controller.signal
        });
        if (!discovered.length) {
          throw new Error(providerId === 'ollama'
            ? 'No local Ollama models found. Install a model in Ollama and try again.'
            : 'No AI models were found on the local AI server.');
        }
        selectedModel = discovered[0];
      }

      const onChunk = (text, chunkCount) => emit('streaming', { text, chunkCount });
      let text = '';

      if (providerId === 'gemini') {
        try {
          text = await callGemini({ model: selectedModel, apiKey, prompt, csvText: enrichedCsv, signal: controller.signal, fetchImpl, onChunk });
        } catch (error) {
          // If the default model code rotated out, discover active Gemini free-tier Flash models once.
          if (/not found/i.test(error.message) && (!model || model === spec.defaultModel)) {
            const available = await listProviderModels({ providerId, apiKey, fetchImpl, signal: controller.signal });
            const fallbackModel = available.find(id => id !== selectedModel);
            if (!fallbackModel) throw error;
            selectedModel = fallbackModel;
            emit('connecting');
            text = await callGemini({ model: selectedModel, apiKey, prompt, csvText: enrichedCsv, signal: controller.signal, fetchImpl, onChunk });
          } else {
            throw error;
          }
        }
      } else if (providerId === 'ollama') {
        text = await callOllama({ endpoint: resolvedEndpoint, model: selectedModel, prompt, csvText: enrichedCsv, signal: controller.signal, fetchImpl, onChunk });
      } else {
        text = await callOpenAiCompatible({
          providerId,
          baseUrl: resolvedEndpoint,
          apiKey,
          model: selectedModel,
          prompt,
          csvText: enrichedCsv,
          signal: controller.signal,
          fetchImpl,
          onChunk
        });
      }

      if (!text || !text.trim()) {
        throw new Error('The AI model returned an empty evaluation.');
      }

      const elapsedMs = Date.now() - startedAt;
      emit('done', { text, elapsedMs });
      return { provider: providerId, model: selectedModel, text, elapsedMs, enrichedCsv };
    } catch (error) {
      if (controller.signal.aborted) {
        if (controller.signal.reason?.message === 'AI_TIMEOUT') {
          throw new Error('The AI request timed out. Try again or use a smaller selection or faster model.');
        }
        throw new Error('AI evaluation cancelled.');
      }
      throw mapNetworkError(providerId, error);
    } finally {
      clearTimeout(timer);
      if (activeEvaluation === controller) activeEvaluation = null;
    }
  }

  function cancel() {
    activeEvaluation?.abort(new Error('AI_CANCELLED'));
  }

  return { getConfig, saveConfig, saveKey, clearKey, listModels, evaluate, cancel };
}

function registerAiEvaluation(ipcMain, deps) {
  const service = createAiService(deps);
  ipcMain.handle('ai-get-config', () => service.getConfig());
  ipcMain.handle('ai-save-config', (_, config) => service.saveConfig(config));
  ipcMain.handle('ai-save-key', (_, payload) => service.saveKey(payload));
  ipcMain.handle('ai-clear-key', (_, payload) => service.clearKey(payload));
  ipcMain.handle('ai-list-models', (_, payload) => service.listModels(payload));
  ipcMain.handle('ai-cancel', () => { service.cancel(); });
  ipcMain.handle('ai-evaluate', async (event, payload) => service.evaluate({
    ...payload,
    onProgress: progress => {
      if (!event.sender.isDestroyed()) event.sender.send('ai-progress', progress);
    }
  }));
  return service;
}

module.exports = {
  PROVIDERS,
  ALLOWED_EXTERNAL_AI_URLS,
  validateLocalEndpoint,
  filterGeminiModels,
  filterGroqModels,
  filterOpenRouterFreeModels,
  createAiService,
  registerAiEvaluation
};
