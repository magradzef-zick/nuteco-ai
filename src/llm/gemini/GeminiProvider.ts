import { callWithRetry, type AttemptResult } from "../../shared/retry";
import { createLogger, type Logger } from "../../observability/logger";
import type { LlmProvider, LlmReplyRequest, LlmReplyResult } from "../LlmProvider";

/**
 * Gemini's error envelope on a non-2xx response: { error: { code, message,
 * status, details } }. On a 429, `details` carries a RetryInfo entry with
 * exactly how long Gemini wants us to wait -- e.g. `retryDelay: "27s"`.
 */
interface GeminiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ "@type"?: string; retryDelay?: string }>;
  };
}

const RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";

/**
 * A cap on how long a single retry wait is ever allowed to be, regardless
 * of what Gemini's RetryInfo says -- a defensive bound against a malformed
 * or unusually large value turning one customer's turn into a multi-minute
 * hang. Every real value observed in production has been under a minute
 * (free-tier quota windows reset quickly); this is headroom, not a tuned
 * expectation.
 */
const MAX_RETRY_DELAY_MS = 60_000;

/**
 * Extracts Gemini's own suggested wait from a 429's RetryInfo, instead of
 * guessing with generic exponential backoff. Without this, the retry logic
 * waited ~500ms-1s total while Gemini's free-tier rate limit needed 15-50s
 * to clear -- every retry was doomed before it started, and real customer
 * questions (confirmed in production logs) fell through to "не получилось
 * ответить" for no reason a longer wait couldn't have fixed.
 */
function parseRetryDelayMs(errorBody: GeminiErrorBody): number | undefined {
  const retryInfo = errorBody.error?.details?.find((detail) => detail["@type"] === RETRY_INFO_TYPE);
  const match = retryInfo?.retryDelay?.match(/^(\d+(?:\.\d+)?)s$/);
  if (!match) return undefined;
  return Math.min(Number(match[1]) * 1000, MAX_RETRY_DELAY_MS);
}

interface GeminiGenerateContentBody {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
}

export class GeminiApiError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
    this.name = "GeminiApiError";
  }
}

export class GeminiNetworkError extends Error {
  constructor(message: string, public readonly cause: unknown) {
    super(message);
    this.name = "GeminiNetworkError";
  }
}

function isRetryableGeminiError(statusCode: number): boolean {
  return statusCode === 429 || statusCode >= 500;
}

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  /** Used for the last attempt only, when `model` keeps failing: an overload (503) or a quota is per model. */
  fallbackModel?: string;
  /** Injectable for tests -- defaults to the global fetch. Never mocked in production. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests -- defaults to a real setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  temperature?: number;
  maxOutputTokens?: number;
  logger?: Logger;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_TEMPERATURE = 0.4;
/**
 * Generous relative to this project's actual replies (the longest real
 * reply seen in live testing -- a full multi-product price list -- used
 * ~120 output tokens), because thinking is disabled below and no longer
 * shares this budget. This is headroom for a genuinely long reply (e.g.
 * a multi-item order summary), not a number tuned to the common case.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 800;
/** Gemini's `finishReason` value when generation stopped because maxOutputTokens was reached, rather than the model finishing naturally. */
const FINISH_REASON_MAX_TOKENS = "MAX_TOKENS";

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The real, network-calling implementation of LlmProvider, using Gemini's
 * plain HTTP REST API and Node's built-in `fetch` -- no SDK dependency,
 * same philosophy as HttpTelegramTransport.ts. Reuses the exact same
 * retry/backoff module (src/shared/retry.ts) rather than re-implementing
 * retry logic a second time.
 *
 * Security note, mirroring HttpTelegramTransport.ts's own lesson: Gemini's
 * API key is passed as a URL query parameter, so it is embedded directly
 * in every request URL. This class only ever logs the method name (e.g.
 * "generateContent"), never the URL -- and the shared logger additionally
 * scrubs Google API-key-shaped strings from every log line as a second,
 * independent layer (see src/observability/logger.ts).
 */
export class GeminiProvider implements LlmProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fallbackModel: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly temperature: number;
  private readonly maxOutputTokens: number;
  private readonly logger: Logger;

  constructor(options: GeminiProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fallbackModel = options.fallbackModel;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? realSleep;
    this.baseUrl = options.baseUrl ?? "https://generativelanguage.googleapis.com";
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.logger = options.logger ?? createLogger();
  }

  async generateReply(request: LlmReplyRequest): Promise<LlmReplyResult> {
    const body = {
      system_instruction: { parts: [{ text: request.systemPrompt }] },
      contents: [
        ...request.historyTurns.map((turn) => ({
          role: turn.role === "assistant" ? "model" : "user",
          parts: [{ text: turn.text }],
        })),
        // Attachments precede the text on purpose: Google's own guidance
        // is that a single image/audio part placed before the prompt gives
        // better results than the reverse, and the text here is usually a
        // question *about* the file ("это у вас есть?").
        {
          role: "user",
          parts: [
            ...(request.attachments ?? []).map((attachment) => ({
              inline_data: { mime_type: attachment.mimeType, data: attachment.dataBase64 },
            })),
            // An empty text part is omitted rather than sent as "". A voice
            // message carries its language in the audio alone, and any text
            // sitting beside it competes with what the model hears -- an
            // Uzbek question answered in Russian, in production, because a
            // Russian placeholder was the only text in the request. The
            // guard on `attachments` keeps a text-only turn from producing
            // a request with no parts at all.
            ...(request.newUserMessage.length > 0 || (request.attachments ?? []).length === 0
              ? [{ text: request.newUserMessage }]
              : []),
          ],
        },
      ],
      generationConfig: {
        temperature: this.temperature,
        maxOutputTokens: this.maxOutputTokens,
        // Gemini 2.5 models "think" before answering by default, and those
        // thinking tokens are drawn from the same maxOutputTokens budget as
        // the visible reply -- discovered live when a customer received a
        // reply truncated mid-sentence with finishReason "MAX_TOKENS" well
        // under what should have been a comfortable token budget. This task
        // (short, direct answers grounded in an injected knowledge base) has
        // no need for extended reasoning, so thinking is disabled outright
        // rather than just budgeted around -- removing the unpredictable
        // consumption at its source, not papering over it with a bigger
        // number that the same failure mode could still exceed later.
        thinkingConfig: { thinkingBudget: 0 },
      },
    };

    const result = (await this.callApi("generateContent", body)) as GeminiGenerateContentBody;
    const text = result.candidates?.[0]?.content?.parts?.[0]?.text;

    if (typeof text !== "string") {
      const blockReason = result.promptFeedback?.blockReason;
      const finishReason = result.candidates?.[0]?.finishReason;
      throw new GeminiApiError(
        `Gemini returned no usable text${blockReason ? ` (prompt blocked: ${blockReason})` : ""}` +
          `${finishReason ? ` (finish reason: ${finishReason})` : ""}.`,
        200
      );
    }

    // Defense in depth alongside disabling thinking above: even with
    // thinking off, a sufficiently long legitimate answer (e.g. a
    // multi-item order summary) could still hit maxOutputTokens. Surfacing
    // that here -- rather than only detecting the "no text at all" case
    // above -- lets the caller treat a truncated reply as unsafe to send,
    // the same way it already treats an unverified number as unsafe.
    const truncated = result.candidates?.[0]?.finishReason === FINISH_REASON_MAX_TOKENS;

    return { text, truncated };
  }

  async checkHealth(): Promise<void> {
    const url = `${this.baseUrl}/v1beta/models?key=${this.apiKey}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url);
    } catch (cause) {
      throw new GeminiNetworkError("Network error checking Gemini API health.", cause);
    }
    if (!response.ok) {
      throw new GeminiApiError(`Gemini health check failed with status ${response.status}.`, response.status);
    }
  }

  private async callApi(method: string, body: unknown): Promise<unknown> {
    return callWithRetry((attemptNumber) => this.attemptApiCall(method, body, attemptNumber), {
      maxAttempts: this.maxAttempts,
      baseDelayMs: this.baseDelayMs,
      sleep: this.sleep,
      onRetry: (attemptNumber, delayMs, error) => {
        // Never log the URL -- it contains the API key. `method` is the
        // Gemini API method name (e.g. "generateContent"), safe to log.
        this.logger.warn("gemini_api.retry", { method, attemptNumber, delayMs, error: error.message });
      },
    });
  }

  private async attemptApiCall(method: string, body: unknown, attemptNumber: number): Promise<AttemptResult<unknown>> {
    const model = attemptNumber === this.maxAttempts ? (this.fallbackModel ?? this.model) : this.model;
    const url = `${this.baseUrl}/v1beta/models/${model}:${method}?key=${this.apiKey}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (cause) {
      const error = new GeminiNetworkError(
        `Network error calling Gemini method "${method}". This is usually a connectivity issue rather ` +
          `than something wrong with the request itself -- it will be retried automatically.`,
        cause
      );
      this.logger.error("gemini_api.error", { method, model, retryable: true, error: error.message });
      return { outcome: "failure", failure: { error, retryable: true } };
    }

    if (response.ok) {
      return { outcome: "success", result: await response.json() };
    }

    const errorBody = (await response.json().catch(() => ({}))) as GeminiErrorBody;
    const statusCode = errorBody.error?.code ?? response.status;
    const error = new GeminiApiError(buildApiErrorMessage(method, statusCode, errorBody.error?.message), statusCode);
    const retryable = isRetryableGeminiError(statusCode);
    const retryAfterMs = parseRetryDelayMs(errorBody);

    this.logger.error("gemini_api.error", { method, model, statusCode, retryable, retryAfterMs, error: error.message });

    return { outcome: "failure", failure: { error, retryable, retryAfterMs } };
  }
}

/** Builds an error message that explains what happened and, for the most common real cases, why and how to fix it. */
function buildApiErrorMessage(method: string, statusCode: number, description: string | undefined): string {
  const base = description ?? `Gemini API call "${method}" failed with status ${statusCode}.`;

  if (statusCode === 401 || statusCode === 403) {
    return `${base} This usually means GEMINI_API_KEY is invalid or doesn't have access to model requests -- check it in your .env file against the Google AI Studio / Google Cloud console.`;
  }

  if (statusCode === 400) {
    return (
      `${base} Gemini reports a 400 as a bare "invalid argument" with no field name, so the usual cause is worth ` +
      `checking first: newer models (gemini-flash-latest, gemini-3.6-flash and friends) reject the ` +
      `\`thinkingConfig.thinkingBudget: 0\` this provider sends, and want \`thinkingLevel\` instead. If this started ` +
      `right after a GEMINI_MODEL change, that's why -- either pick a model that accepts it (gemini-3.5-flash does) ` +
      `or update the generationConfig in this file.`
    );
  }

  if (statusCode === 429) {
    return (
      `${base} On a free-tier key this is usually the *daily* allowance for this specific model, not a burst ` +
      `limit that clears in a minute -- gemini-3.5-flash, for one, permits 20 generate calls per project per ` +
      `day, after which every customer message becomes an escalation until midnight Pacific. Retrying cannot ` +
      `fix that. Either enable billing on the Google Cloud project (the only real fix for a deployment taking ` +
      `messages all day) or move GEMINI_MODEL to a model whose separate quota is still unspent.`
    );
  }

  if (statusCode === 404) {
    return `${base} This usually means the configured GEMINI_MODEL name doesn't exist or isn't available to this API key -- check the model name against Google's current model list.`;
  }

  return base;
}
