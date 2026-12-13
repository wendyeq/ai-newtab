import { chatCompletionsUrl, credentialNeedle } from "./tool-loop";

export class RequestFailure extends Error {
  constructor(
    message: string,
    readonly kind: "temporary" | "configuration" | "invalid" | "context",
    readonly retryAt = 0,
    readonly reason: "transport" | "stream" | "total" | "compatibility" = "transport",
  ) {
    super(message);
  }
}

export type ChatBudget = { calls: number; elapsedMs: number };
const MAX_CALLS = 12;
const MAX_ACTIVE_MS = 900_000;
export function hasChatBudget(budget: ChatBudget) {
  return budget.calls < MAX_CALLS && budget.elapsedMs < MAX_ACTIVE_MS;
}

type ChatOptions = {
  budget?: ChatBudget;
  delayed?: () => boolean;
  beforeRequest?: () => Promise<void>;
  onRetry?: () => Promise<void>;
  onLog?: (line: string) => void;
  timeouts?: { first: number; idle: number; total: number };
};
type Completion = { text: string; finish?: string };
const interrupted = (detail: string) =>
  new RequestFailure("Model stream interrupted: " + detail, "temporary", 0, "stream");

async function readResponse(response: Response, progress: (length: number) => void): Promise<Completion> {
  if (!response.body) throw interrupted("empty response body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const events = response.headers.get("content-type")?.includes("text/event-stream");
  let buffer = "";
  let text = "";
  let finish: string | undefined;
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      progress(value.length);
      size += value.length;
      if (size > 2_000_000) throw new RequestFailure("Response too large", "invalid");
      buffer += value;
      if (!events) continue;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          if (!finish) throw interrupted("missing finish reason");
          return { text, finish };
        }
        const event = JSON.parse(payload);
        if (event.error) {
          const status = Number(event.error.status ?? event.error.code);
          if (status === 401 || status === 403)
            throw new RequestFailure("Model stream rejected: " + status, "configuration");
          if (status === 429) throw new RequestFailure("Model stream rate limited: 429", "temporary");
          throw interrupted("provider error event");
        }
        const choice = event.choices?.[0];
        text += choice?.delta?.content ?? "";
        finish = choice?.finish_reason ?? finish;
      }
    }
    if (events) {
      if (!finish || (buffer.trim() && !/^data:\s*\[DONE\]$/.test(buffer.trim())))
        throw interrupted("incomplete SSE response");
      return { text, finish };
    }
    const choice = JSON.parse(buffer).choices?.[0];
    if (typeof choice?.message?.content !== "string")
      throw new RequestFailure("Missing model message in JSON response", "temporary");
    return { text: choice.message.content, finish: choice.finish_reason };
  } catch (error) {
    if (error instanceof RequestFailure) throw error;
    if (error instanceof SyntaxError)
      throw new RequestFailure(events ? "Malformed SSE event" : "Malformed JSON response", "temporary");
    throw interrupted("connection closed while reading");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!ms) return;
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function homepageChat(
  config: { baseUrl: string; apiKey: string; model: string },
  signal: AbortSignal,
  options: ChatOptions = {},
) {
  let stream = true;
  const endpoint = chatCompletionsUrl(config.baseUrl);
  const key = credentialNeedle(config.baseUrl, config.apiKey);
  const budget = options.budget ?? { calls: 0, elapsedMs: 0 };
  const limits = options.timeouts ?? { first: 90_000, idle: 60_000, total: 300_000 };
  async function request(system: string, content: string): Promise<Completion> {
    if (!hasChatBudget(budget)) throw new RequestFailure("Homepage request budget exhausted", "invalid");
    signal.throwIfAborted();
    budget.calls++;
    await options.beforeRequest?.();
    signal.throwIfAborted();
    const started = performance.now();
    const controller = new AbortController();
    let timeout: "first" | "idle" | "total" | undefined;
    let chars = 0;
    const abort = () => controller.abort();
    const expire = (kind: "first" | "idle" | "total") => {
      timeout ??= kind;
      abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    const totalMs = Math.min(limits.total, MAX_ACTIVE_MS - budget.elapsedMs);
    const total = setTimeout(() => expire("total"), totalMs);
    let idle = setTimeout(() => expire("first"), limits.first);
    const progress = (length: number) => {
      chars += length;
      clearTimeout(idle);
      idle = setTimeout(() => expire("idle"), limits.idle);
    };
    let outcome = "cancelled";
    const mode = stream ? "stream" : "buffered";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: config.model,
          stream,
          messages: [
            { role: "system", content: system },
            { role: "user", content },
          ],
        }),
      });
      if (!response.ok) {
        const status = response.status;
        if ([400, 413, 422].includes(status)) {
          const reason = (await response.text()).slice(0, 1000);
          if (
            status === 413 ||
            /context_length_exceeded|maximum context length|too many input tokens/i.test(reason)
          )
            throw new RequestFailure("Input exceeds model context", "context");
          if (
            stream &&
            /stream(?:ing)?.{0,60}(unsupported|not supported|not allowed|must be false)|unsupported.{0,40}stream/i.test(
              reason,
            )
          )
            throw new RequestFailure("Streaming unsupported", "invalid", 0, "compatibility");
        }
        const wait = response.headers.get("retry-after");
        const retryAt =
          wait && /^\d+$/.test(wait) ? Date.now() + Number(wait) * 1000 : Date.parse(wait ?? "") || 0;
        throw new RequestFailure(
          "Model request failed: HTTP " + status,
          [408, 429, 502, 503, 504].includes(status)
            ? "temporary"
            : [401, 403].includes(status)
              ? "configuration"
              : "invalid",
          retryAt,
        );
      }
      const result = await readResponse(response, progress);
      if (controller.signal.aborted) throw new Error("aborted");
      outcome = result.finish === "length" ? "truncated" : "received";
      return result;
    } catch (error) {
      if (signal.aborted) throw new Error("aborted");
      const failure = timeout
        ? new RequestFailure(
            timeout === "first"
              ? "First response timeout"
              : timeout === "idle"
                ? "Response idle timeout"
                : "Total request timeout",
            "temporary",
            0,
            timeout === "total" ? "total" : "transport",
          )
        : error instanceof RequestFailure
          ? error
          : new RequestFailure("Network failure before response", "temporary");
      outcome = failure.message;
      throw failure;
    } finally {
      clearTimeout(total);
      clearTimeout(idle);
      signal.removeEventListener("abort", abort);
      const elapsed = Math.ceil(performance.now() - started);
      budget.elapsedMs += elapsed;
      options.onLog?.(
        "#" + budget.calls + " " + mode + ": " + outcome + " · " + elapsed + "ms · " + chars + " chars",
      );
    }
  }

  return async (system: string, input: unknown) => {
    const content = JSON.stringify(input);
    let concise = false;
    let retries = 0;
    while (true) {
      let result: Completion;
      const suffix = concise ? " Be concise and return a complete shorter answer." : "";
      try {
        result = await request(system + suffix, content);
      } catch (error) {
        if (!(error instanceof RequestFailure)) throw error;
        if (error.reason === "compatibility") {
          stream = false;
          continue;
        }
        if (error.kind !== "temporary" || options.delayed?.() || retries >= 2 || !hasChatBudget(budget))
          throw error;
        if (error.reason === "total") {
          if (concise) throw error;
          concise = true;
        }
        // A long Retry-After belongs to the persistent alarm, not a sleeping worker.
        const delay =
          error.retryAt > 0
            ? Math.max(0, error.retryAt - Date.now())
            : error.reason === "stream"
              ? 0
              : retries === 0
                ? 2000
                : 5000;
        if (delay > 5000 || budget.elapsedMs + delay >= MAX_ACTIVE_MS) throw error;
        retries++;
        options.onLog?.("Retry " + retries + " in " + delay + "ms" + (concise ? " · concise" : ""));
        await options.onRetry?.();
        await waitForRetry(delay, signal);
        budget.elapsedMs += delay;
        continue;
      }
      if (result.finish === "length") {
        if (concise) throw new RequestFailure("Shortened response still truncated", "invalid");
        concise = true;
        await options.onRetry?.();
        continue;
      }
      if (result.finish && result.finish !== "stop")
        throw new RequestFailure("No complete model response", "invalid");
      if (key && result.text.includes(key))
        throw new RequestFailure("Response contained credentials", "invalid");
      return result.text
        .trim()
        .replace(/^```(?:json|html)?\s*/i, "")
        .replace(/\s*```$/, "");
    }
  };
}
