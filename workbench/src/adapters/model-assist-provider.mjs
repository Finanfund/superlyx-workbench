import { readFile } from "node:fs/promises";
import { unprotectCurrentUser } from "../core/windows-dpapi.mjs";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEEPSEEK_REASONING_EFFORTS = ["none", "low", "high", "max"];
const DEEPSEEK_MODELS = [
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" }
].map((model) => ({
  ...model,
  contextTokens: 1_048_576,
  maxOutputTokens: 393_216,
  reasoningEfforts: DEEPSEEK_REASONING_EFFORTS,
  defaultReasoningEffort: "high"
}));
const DEEPSEEK_FLASH_ALIASES = new Set(["deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-chat", "deepseek-reasoner"]);
const DEEPSEEK_LEGACY_EFFORTS = new Map([["deepseek-chat", "none"], ["deepseek-reasoner", "high"]]);
const COMPATIBLE_DEEPSEEK_MODELS = [
  { id: "deepseek-v4-flash", contextTokens: 1_000_000 },
  { id: "deepseek-v4-pro", contextTokens: 1_000_000 }
];
const SUPPORTED_PROTOCOLS = new Set(["openai-chat-completions", "openai-responses", "anthropic-messages"]);
const SUPPORTED_AUTH_SCHEMES = new Set(["bearer", "x-api-key", "anthropic-token"]);
const SUPPORTED_CLIENT_PROFILES = new Set(["standard"]);

function modelRecords(value, fallback = []) {
  if (!Array.isArray(value)) return fallback;
  const records = value.map((entry) => {
    if (typeof entry === "string") return { id: entry.trim(), contextTokens: null };
    if (!entry || typeof entry !== "object") return null;
    const id = String(entry.id || "").trim();
    if (!id) return null;
    const contextTokens = Number(entry.contextTokens);
    return { id, contextTokens: Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : null };
  }).filter((entry) => entry?.id);
  return records.length ? records : fallback;
}

function deepSeekModelId(id) {
  return DEEPSEEK_FLASH_ALIASES.has(id) ? "deepseek-flash" : id;
}

function officialDeepSeekModels(configuredModels, configuredDefault) {
  const models = new Map();
  for (const model of configuredModels) {
    const id = deepSeekModelId(model.id);
    const documented = DEEPSEEK_MODELS.find((entry) => entry.id === id);
    models.set(id, { ...documented, id, contextTokens: model.contextTokens ?? documented?.contextTokens ?? null });
  }
  if (!models.size || configuredModels.some((model) => DEEPSEEK_FLASH_ALIASES.has(model.id)) || DEEPSEEK_FLASH_ALIASES.has(configuredDefault)) {
    for (const model of DEEPSEEK_MODELS) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
  }
  return [...models.values()];
}

function discoveredDeepSeekModels(data, configuredModels) {
  const byId = new Map(data.map((entry) => [entry?.id, entry]));
  return configuredModels.map((configured) => {
    const entry = byId.get(configured.id);
    if (!entry) return configured;
    const supported = entry.effort?.supported_levels;
    const reasoningEfforts = Array.isArray(supported) && configured.reasoningEfforts
      ? configured.reasoningEfforts.filter((effort) => effort === "none" || supported.includes(effort))
      : configured.reasoningEfforts;
    const defaultReasoningEffort = [entry.effort?.default_level, configured.defaultReasoningEffort]
      .find((effort) => reasoningEfforts?.includes(effort));
    return {
      ...configured,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name : configured.name,
      contextTokens: entry.context_window > 0 ? entry.context_window : configured.contextTokens,
      maxOutputTokens: entry.max_output_tokens > 0 ? entry.max_output_tokens : configured.maxOutputTokens,
      reasoningEfforts,
      defaultReasoningEffort
    };
  });
}

function endpoint(baseUrl, relativePath) {
  const normalized = `${String(baseUrl || "").replace(/\/+$/, "")}/`;
  return new URL(relativePath.replace(/^\/+/, ""), normalized).toString();
}

function anthropicEndpoint(baseUrl) {
  const normalized = String(baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  return endpoint(normalized, normalized.endsWith("/v1") ? "messages" : "v1/messages");
}

function normalizeProtocol(value, kind) {
  const candidate = String(value || "").trim();
  if (candidate === "openai-compatible") return "openai-chat-completions";
  if (SUPPORTED_PROTOCOLS.has(candidate)) return candidate;
  if (kind === "anthropic-messages" || kind === "anthropic-compatible") return "anthropic-messages";
  if (kind === "openai-responses") return "openai-responses";
  return "openai-chat-completions";
}

function normalizeAuthScheme(value, protocol) {
  const candidate = String(value || "").trim();
  if (SUPPORTED_AUTH_SCHEMES.has(candidate)) return candidate;
  return protocol === "anthropic-messages" ? "x-api-key" : "bearer";
}

function normalizeClientProfile(value) {
  const candidate = String(value || "standard").trim();
  return SUPPORTED_CLIENT_PROFILES.has(candidate) ? candidate : "standard";
}

function providerId(value, index, kind, used) {
  let id = String(value || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) id = kind === "deepseek" ? "deepseek" : `provider-${index + 1}`;
  const base = id;
  let suffix = 2;
  while (used.has(id)) id = `${base}-${suffix++}`;
  used.add(id);
  return id;
}

function configuredProviderRecords(root) {
  const modelAssist = root?.modelAssist && typeof root.modelAssist === "object" ? root.modelAssist : {};
  if (Array.isArray(modelAssist.providers) && modelAssist.providers.length) return modelAssist.providers;
  if (modelAssist.provider && typeof modelAssist.provider === "object") return [modelAssist.provider];
  if (root?.deepseek && typeof root.deepseek === "object") {
    return [{ id: "deepseek", kind: "deepseek", name: "DeepSeek", protocol: "openai-chat-completions", ...root.deepseek }];
  }
  return [{
    id: "deepseek", kind: "deepseek", name: "DeepSeek", protocol: "openai-chat-completions",
    authScheme: "bearer", baseUrl: DEFAULT_BASE_URL
  }];
}

function normalizeProvider(raw, index, used, allowGenericEnvironmentKey) {
  const kind = String(raw?.kind || "openai-compatible").trim();
  const protocol = normalizeProtocol(raw?.protocol, kind);
  const baseUrl = String(raw?.baseUrl || (kind === "deepseek" ? DEFAULT_BASE_URL : "")).trim().replace(/\/+$/, "");
  const officialDeepSeek = protocol === "openai-chat-completions" && /^https:\/\/api\.deepseek\.com(?:\/v1)?$/i.test(baseUrl);
  const fallbackModels = kind === "deepseek" && !officialDeepSeek ? COMPATIBLE_DEEPSEEK_MODELS : [];
  let models = modelRecords(raw?.models, fallbackModels);
  const configuredDefault = String(raw?.defaultModel || models[0]?.id || "").trim();
  if (officialDeepSeek) models = officialDeepSeekModels(models, configuredDefault);
  const defaultModel = officialDeepSeek
    ? models.find((model) => model.id === deepSeekModelId(configuredDefault))?.id || models[0].id
    : configuredDefault;
  if (!models.length && defaultModel) models = [{ id: defaultModel, contextTokens: null }];
  const environmentKey = kind === "deepseek" ? process.env.DEEPSEEK_API_KEY : "";
  const genericEnvironmentKey = allowGenericEnvironmentKey ? process.env.MODEL_ASSIST_API_KEY : "";
  const apiKey = String(raw?.apiKey || environmentKey || genericEnvironmentKey || "").trim();
  return {
    id: providerId(raw?.id, index, kind, used),
    kind,
    protocol,
    authScheme: normalizeAuthScheme(raw?.authScheme, protocol),
    clientProfile: normalizeClientProfile(raw?.clientProfile),
    providerName: String(raw?.name || (kind === "deepseek" ? "DeepSeek" : kind)).trim(),
    apiKey,
    baseUrl,
    officialDeepSeek,
    models,
    defaultModel,
    legacyDefaultReasoningEffort: officialDeepSeek && configuredDefault === "deepseek-reasoner" ? "high" : undefined
  };
}

function publicProvider(provider, overrides = {}) {
  return {
    providerId: provider.id,
    providerName: provider.providerName,
    kind: provider.kind,
    protocol: provider.protocol,
    authScheme: provider.authScheme,
    clientProfile: provider.clientProfile,
    configured: Boolean(provider.apiKey && provider.baseUrl && provider.models.length),
    models: provider.models,
    defaultModel: provider.defaultModel,
    ...overrides
  };
}

function authenticationHeaders(provider) {
  if (provider.authScheme === "x-api-key") return { "x-api-key": provider.apiKey };
  if (provider.authScheme === "anthropic-token") {
    return { Authorization: `Bearer ${provider.apiKey}`, "x-api-key": provider.apiKey };
  }
  return { Authorization: `Bearer ${provider.apiKey}` };
}

function anthropicHeaders(provider) {
  const headers = {
    ...authenticationHeaders(provider),
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  return headers;
}

function anthropicRequest(provider, conversation, model) {
  return { model, system: conversation.system, messages: conversation.messages, max_tokens: 8192, stream: false, temperature: 0 };
}

function anthropicConversation(messages) {
  const system = messages.filter((message) => message.role === "system").map((message) => String(message.content || "")).join("\n\n");
  const conversation = [];
  for (const message of messages.filter((entry) => entry.role === "user" || entry.role === "assistant")) {
    const role = message.role;
    const content = String(message.content || "");
    if (conversation.at(-1)?.role === role) conversation.at(-1).content += `\n\n${content}`;
    else conversation.push({ role, content });
  }
  if (conversation[0]?.role === "assistant") {
    conversation.unshift({ role: "user", content: "Treat the following assistant message as a prior candidate, then follow the next user instruction." });
  }
  return { system, messages: conversation };
}

async function responseBody(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 4000) };
  }
}

function upstreamError(response, body, providerName) {
  const message = String(body?.error?.message || body?.message || body?.raw || `${providerName} returned HTTP ${response.status}.`).slice(0, 4000);
  const error = new Error(message);
  error.code = response.status === 401 ? "MODEL_ASSIST_AUTH_FAILED"
    : response.status === 402 ? "MODEL_ASSIST_BALANCE_REQUIRED"
      : response.status === 429 ? "MODEL_ASSIST_RATE_LIMITED"
        : "MODEL_ASSIST_UPSTREAM_ERROR";
  error.statusCode = response.status === 401 || response.status === 402 ? response.status : 502;
  error.upstreamStatus = response.status;
  return error;
}

function finiteUsageValue(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizedCacheUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = finiteUsageValue(usage.prompt_tokens ?? usage.input_tokens);
  const hitTokens = finiteUsageValue(usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens
    ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens);
  let missTokens = finiteUsageValue(usage.prompt_cache_miss_tokens);
  const creationTokens = finiteUsageValue(usage.cache_creation_input_tokens);
  if (missTokens === null && inputTokens !== null && hitTokens !== null) missTokens = Math.max(0, inputTokens - hitTokens);
  if ([inputTokens, hitTokens, missTokens, creationTokens].every((value) => value === null)) return null;
  const measuredInput = hitTokens !== null || missTokens !== null ? (hitTokens || 0) + (missTokens || 0) : inputTokens;
  return { inputTokens, hitTokens, missTokens, creationTokens, hitRatio: measuredInput > 0 && hitTokens !== null ? hitTokens / measuredInput : null };
}

function responsesContent(body) {
  if (typeof body?.output_text === "string" && body.output_text.trim()) return body.output_text;
  const parts = [];
  for (const item of Array.isArray(body?.output) ? body.output : []) {
    for (const content of Array.isArray(item?.content) ? item.content : []) {
      if ((content?.type === "output_text" || content?.type === "text") && typeof content.text === "string") parts.push(content.text);
    }
  }
  return parts.join("\n");
}

function normalizedStructuredContent(value) {
  const original = typeof value === "string" ? value : "";
  const trimmed = original.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidates = [fenced?.[1], trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates.filter(Boolean)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify(parsed);
    } catch {}
  }
  return original;
}

export class ModelAssistProviderAdapter {
  constructor({ authorizationPath, protectedAuthorization = false, fetchImpl = fetch } = {}) {
    if (!authorizationPath) throw new Error("Model Assist authorization path is required.");
    this.authorizationPath = authorizationPath;
    this.protectedAuthorization = protectedAuthorization;
    this.fetchImpl = fetchImpl;
  }

  async configuration() {
    let root = {};
    try {
      const content = await readFile(this.authorizationPath, "utf8");
      const json = this.protectedAuthorization ? await unprotectCurrentUser(content) : content;
      root = JSON.parse(json.replace(/^\uFEFF/, ""));
    } catch (error) {
      if (error.code !== "ENOENT") {
        const message = this.protectedAuthorization ? "Could not read the protected Model Assist authorization file." : `Could not read authorization.json: ${error.message}`;
        throw Object.assign(new Error(message), { code: "MODEL_ASSIST_CONFIG_INVALID", statusCode: 500 });
      }
    }
    const rawProviders = configuredProviderRecords(root);
    const used = new Set();
    const providers = rawProviders.map((provider, index) => normalizeProvider(provider, index, used, rawProviders.length === 1));
    const requestedActiveId = String(root?.modelAssist?.activeProviderId || root?.modelAssist?.provider?.id || "").trim();
    const activeProviderId = providers.some((provider) => provider.id === requestedActiveId) ? requestedActiveId : providers[0].id;
    return { providers, activeProviderId };
  }

  async provider(providerId) {
    const config = await this.configuration();
    const id = String(providerId || config.activeProviderId).trim();
    const provider = config.providers.find((entry) => entry.id === id);
    if (!provider) throw Object.assign(new Error(`Model Assist provider "${id}" is not configured.`), { code: "MODEL_ASSIST_PROVIDER_NOT_CONFIGURED", statusCode: 400 });
    return { provider, activeProviderId: config.activeProviderId };
  }

  async listModels({ providerId, signal } = {}) {
    const { provider } = await this.provider(providerId);
    return this.#listModels(provider, signal);
  }

  async #listModels(provider, signal) {
    const common = publicProvider(provider);
    if (!provider.apiKey || !provider.baseUrl || provider.protocol === "anthropic-messages") return common;
    try {
      const response = await this.fetchImpl(endpoint(provider.baseUrl, "models"), {
        method: "GET",
        headers: { ...authenticationHeaders(provider), Accept: "application/json" },
        signal
      });
      const body = await responseBody(response);
      if (!response.ok) throw upstreamError(response, body, provider.providerName);
      if (provider.officialDeepSeek && Array.isArray(body.data)) {
        return publicProvider(provider, { models: discoveredDeepSeekModels(body.data, provider.models) });
      }
      const contextById = new Map(provider.models.map((model) => [model.id, model.contextTokens]));
      const models = Array.isArray(body.data)
        ? body.data.map((entry) => String(entry?.id || "").trim()).filter(Boolean).map((id) => ({ id, contextTokens: contextById.get(id) ?? null }))
        : [];
      return publicProvider(provider, { models: models.length ? models : provider.models, configured: Boolean(models.length || provider.models.length) });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      return { ...common, warning: error.message };
    }
  }

  async listProviders({ signal } = {}) {
    const config = await this.configuration();
    const providers = await Promise.all(config.providers.map((provider) => this.#listModels(provider, signal)));
    return { activeProviderId: config.activeProviderId, providers, authorizationPath: this.authorizationPath };
  }

  async complete({ providerId, model, messages, reasoningEffort, needsReasoning = false, signal }) {
    const { provider } = await this.provider(providerId);
    if (!provider.apiKey || !provider.baseUrl) {
      const code = provider.kind === "deepseek" ? "DEEPSEEK_NOT_CONFIGURED" : "MODEL_ASSIST_NOT_CONFIGURED";
      throw Object.assign(new Error(`${provider.providerName} is not fully configured in ${this.authorizationPath}.`), { code, statusCode: 409 });
    }
    const inputModel = String(model || "").trim();
    const requestedModel = provider.officialDeepSeek ? deepSeekModelId(inputModel) : inputModel;
    const selectedModel = provider.models.find((entry) => entry.id === requestedModel);
    if (!selectedModel) {
      throw Object.assign(new Error(`Model "${requestedModel}" is not configured for ${provider.providerName}.`), { code: "MODEL_ASSIST_MODEL_NOT_CONFIGURED", statusCode: 400 });
    }
    if (reasoningEffort !== undefined && !DEEPSEEK_REASONING_EFFORTS.includes(reasoningEffort)) {
      throw Object.assign(new Error("Model Assist reasoning effort must be none, low, high, or max."), { code: "MODEL_ASSIST_REASONING_EFFORT_INVALID", statusCode: 400 });
    }
    if (reasoningEffort !== undefined && !selectedModel.reasoningEfforts?.includes(reasoningEffort)) {
      throw Object.assign(new Error(`Model "${requestedModel}" does not support a reasoning effort setting.`), { code: "MODEL_ASSIST_REASONING_EFFORT_UNSUPPORTED", statusCode: 400 });
    }
    const legacyEffort = DEEPSEEK_LEGACY_EFFORTS.get(inputModel)
      ?? (requestedModel === provider.defaultModel ? provider.legacyDefaultReasoningEffort : undefined);
    const appliedReasoningEffort = selectedModel.reasoningEfforts
      ? reasoningEffort ?? legacyEffort ?? (needsReasoning ? "low" : "none")
      : undefined;

    let response, body;
    try {
      signal?.throwIfAborted();
      if (provider.protocol === "anthropic-messages") {
        const conversation = anthropicConversation(messages);
        response = await this.fetchImpl(anthropicEndpoint(provider.baseUrl), {
          method: "POST",
          headers: anthropicHeaders(provider),
          body: JSON.stringify(anthropicRequest(provider, conversation, requestedModel)),
          signal
        });
      } else if (provider.protocol === "openai-responses") {
        response = await this.fetchImpl(endpoint(provider.baseUrl, "responses"), {
          method: "POST",
          headers: { ...authenticationHeaders(provider), "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            model: requestedModel,
            input: messages,
            text: { format: { type: "json_schema", name: "lyx_translation", strict: true, schema: { type: "object", properties: { translation: { type: "string" } }, required: ["translation"], additionalProperties: false } } },
            max_output_tokens: 8192,
            stream: false,
            store: false
          }),
          signal
        });
      } else {
        const request = { model: requestedModel, messages, response_format: { type: "json_object" }, stream: false };
        if (appliedReasoningEffort !== undefined) request.reasoning_effort = appliedReasoningEffort;
        else if (provider.kind === "deepseek") request.thinking = { type: "disabled" };
        if (appliedReasoningEffort === undefined || appliedReasoningEffort === "none") {
          request.temperature = 0;
          request.max_tokens = 8192;
        }
        response = await this.fetchImpl(endpoint(provider.baseUrl, "chat/completions"), {
          method: "POST",
          headers: { ...authenticationHeaders(provider), "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(request),
          signal
        });
      }
      body = await responseBody(response);
      signal?.throwIfAborted();
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw Object.assign(new Error("The local Model Assist request was cancelled; upstream termination is not guaranteed."), { code: "MODEL_ASSIST_CANCELLED", statusCode: 499 });
      throw Object.assign(new Error(`${provider.providerName} connection failed: ${error.message}`), { code: "MODEL_ASSIST_CONNECTION_FAILED", statusCode: 502 });
    }

    if (!response.ok) throw upstreamError(response, body, provider.providerName);
    const finishReason = provider.protocol === "anthropic-messages" ? body.stop_reason || null
      : provider.protocol === "openai-responses" ? body.status || null : body?.choices?.[0]?.finish_reason || null;
    const providerContent = provider.protocol === "anthropic-messages"
      ? body?.content?.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
      : provider.protocol === "openai-responses" ? responsesContent(body) : body?.choices?.[0]?.message?.content;
    const content = normalizedStructuredContent(providerContent);
    if (!content.trim()) {
      if (appliedReasoningEffort !== undefined && finishReason === "length") {
        throw Object.assign(new Error(`${provider.providerName} reached its token limit before returning a translation.`), { code: "MODEL_ASSIST_TRUNCATED_RESPONSE", statusCode: 502 });
      }
      throw Object.assign(new Error(`${provider.providerName} returned an empty completion.`), { code: "MODEL_ASSIST_EMPTY_RESPONSE", statusCode: 502 });
    }
    return {
      providerId: provider.id,
      providerName: provider.providerName,
      protocol: provider.protocol,
      id: body.id || null,
      model: body.model || requestedModel,
      content,
      finishReason,
      ...(appliedReasoningEffort !== undefined && { reasoningEffort: appliedReasoningEffort }),
      systemFingerprint: body.system_fingerprint || null,
      usage: body.usage || null,
      cacheUsage: normalizedCacheUsage(body.usage)
    };
  }
}
