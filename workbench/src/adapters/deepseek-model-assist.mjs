import { readFile } from "node:fs/promises";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODELS = [
  { id: "deepseek-v4-flash", contextTokens: 1_000_000 },
  { id: "deepseek-v4-pro", contextTokens: 1_000_000 }
];

function modelRecords(value, fallback = []) {
  if (!Array.isArray(value)) return fallback;
  const records = value.map((entry) => {
    if (typeof entry === "string") return { id: entry, contextTokens: null };
    if (!entry || typeof entry !== "object") return null;
    const id = String(entry.id || "").trim();
    if (!id) return null;
    const contextTokens = Number(entry.contextTokens);
    return { id, contextTokens: Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : null };
  }).filter(Boolean);
  return records.length ? records : fallback;
}

function endpoint(baseUrl, relativePath) {
  const normalized = `${String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "")}/`;
  return new URL(relativePath.replace(/^\/+/, ""), normalized).toString();
}

function anthropicEndpoint(baseUrl) {
  const normalized = String(baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  return endpoint(normalized, normalized.endsWith("/v1") ? "messages" : "v1/messages");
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

function genericProvider(root) {
  const provider = root?.modelAssist?.provider;
  return provider && typeof provider === "object" ? provider : null;
}

function finiteUsageValue(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizedCacheUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = finiteUsageValue(usage.prompt_tokens ?? usage.input_tokens);
  const hitTokens = finiteUsageValue(usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens);
  const missTokens = finiteUsageValue(usage.prompt_cache_miss_tokens);
  const creationTokens = finiteUsageValue(usage.cache_creation_input_tokens);
  if ([inputTokens, hitTokens, missTokens, creationTokens].every((value) => value === null)) return null;
  const measuredInput = hitTokens !== null || missTokens !== null
    ? (hitTokens || 0) + (missTokens || 0)
    : inputTokens;
  return {
    inputTokens,
    hitTokens,
    missTokens,
    creationTokens,
    hitRatio: measuredInput > 0 && hitTokens !== null ? hitTokens / measuredInput : null
  };
}

export class DeepSeekModelAssistAdapter {
  constructor({ authorizationPath, fetchImpl = fetch } = {}) {
    if (!authorizationPath) throw new Error("Model Assist authorization path is required.");
    this.authorizationPath = authorizationPath;
    this.fetchImpl = fetchImpl;
  }

  async configuration() {
    let root = {};
    try {
      root = JSON.parse(await readFile(this.authorizationPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw Object.assign(new Error(`Could not read authorization.json: ${error.message}`), { code: "MODEL_ASSIST_CONFIG_INVALID", statusCode: 500 });
    }

    const generic = genericProvider(root);
    const legacy = root?.deepseek && typeof root.deepseek === "object" ? root.deepseek : {};
    const configured = generic || legacy;
    const kind = String(generic?.kind || "deepseek").trim();
    const protocol = String(generic?.protocol || (kind === "anthropic-messages" ? "anthropic-messages" : "openai-compatible")).trim();
    const providerName = String(generic?.name || (kind === "deepseek" ? "DeepSeek" : kind)).trim();
    const fallbackModels = kind === "deepseek" ? DEFAULT_MODELS : [];
    let models = modelRecords(configured.models, fallbackModels);
    const defaultModel = String(configured.defaultModel || models[0]?.id || "").trim();
    if (!models.length && defaultModel) models = [{ id: defaultModel, contextTokens: null }];
    const apiKey = String(configured.apiKey || (kind === "deepseek" ? process.env.DEEPSEEK_API_KEY : "") || process.env.MODEL_ASSIST_API_KEY || "").trim();
    const baseUrl = String(configured.baseUrl || (kind === "deepseek" ? DEFAULT_BASE_URL : "")).trim().replace(/\/+$/, "");
    return { apiKey, baseUrl, models, defaultModel, configured: Boolean(apiKey && baseUrl), kind, protocol, providerName };
  }

  async listModels({ signal } = {}) {
    const config = await this.configuration();
    const common = {
      configured: config.configured,
      models: config.models,
      defaultModel: config.defaultModel,
      providerName: config.providerName,
      protocol: config.protocol,
      authorizationPath: this.authorizationPath
    };
    if (!config.configured || config.protocol === "anthropic-messages") return common;
    try {
      const response = await this.fetchImpl(endpoint(config.baseUrl, "models"), {
        method: "GET",
        headers: { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" },
        signal
      });
      const body = await responseBody(response);
      if (!response.ok) throw upstreamError(response, body, config.providerName);
      const contextById = new Map(config.models.map((model) => [model.id, model.contextTokens]));
      const models = Array.isArray(body.data)
        ? body.data.map((entry) => String(entry?.id || "").trim()).filter(Boolean).map((id) => ({ id, contextTokens: contextById.get(id) ?? null }))
        : [];
      return { ...common, models: models.length ? models : config.models };
    } catch (error) {
      if (error.name === "AbortError") throw error;
      return { ...common, warning: error.message };
    }
  }

  async complete({ model, messages, signal }) {
    const config = await this.configuration();
    if (!config.configured) {
      const code = config.kind === "deepseek" ? "DEEPSEEK_NOT_CONFIGURED" : "MODEL_ASSIST_NOT_CONFIGURED";
      throw Object.assign(new Error(`Model Assist provider is not configured in ${this.authorizationPath}.`), { code, statusCode: 409 });
    }
    const requestedModel = String(model || "").trim();
    if (!requestedModel || !config.models.some((entry) => entry.id === requestedModel)) {
      throw Object.assign(new Error(`Model "${requestedModel}" is not configured for ${config.providerName}.`), { code: "MODEL_ASSIST_MODEL_NOT_CONFIGURED", statusCode: 400 });
    }

    let response;
    try {
      if (config.protocol === "anthropic-messages") {
        const system = messages.filter((message) => message.role === "system").map((message) => String(message.content || "")).join("\n\n");
        const conversation = messages.filter((message) => message.role === "user" || message.role === "assistant").map((message) => ({
          role: message.role,
          content: String(message.content || "")
        }));
        response = await this.fetchImpl(anthropicEndpoint(config.baseUrl), {
          method: "POST",
          headers: {
            "x-api-key": config.apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({ model, system, messages: conversation, temperature: 0, max_tokens: 8192, stream: false }),
          signal
        });
      } else {
        const body = {
          model,
          messages,
          response_format: { type: "json_object" },
          temperature: 0,
          max_tokens: 8192,
          stream: false
        };
        if (config.kind === "deepseek") body.thinking = { type: "disabled" };
        response = await this.fetchImpl(endpoint(config.baseUrl, "chat/completions"), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify(body),
          signal
        });
      }
    } catch (error) {
      if (error.name === "AbortError") {
        throw Object.assign(new Error("The local Model Assist request was cancelled; upstream termination is not guaranteed."), { code: "MODEL_ASSIST_CANCELLED", statusCode: 499 });
      }
      throw Object.assign(new Error(`${config.providerName} connection failed: ${error.message}`), { code: "MODEL_ASSIST_CONNECTION_FAILED", statusCode: 502 });
    }

    const body = await responseBody(response);
    if (!response.ok) throw upstreamError(response, body, config.providerName);
    const content = config.protocol === "anthropic-messages"
      ? body?.content?.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
      : body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw Object.assign(new Error(`${config.providerName} returned an empty completion.`), { code: "MODEL_ASSIST_EMPTY_RESPONSE", statusCode: 502 });
    }
    return {
      id: body.id || null,
      model: body.model || model,
      content,
      finishReason: config.protocol === "anthropic-messages" ? body.stop_reason || null : body?.choices?.[0]?.finish_reason || null,
      systemFingerprint: body.system_fingerprint || null,
      usage: body.usage || null,
      cacheUsage: normalizedCacheUsage(body.usage)
    };
  }
}
