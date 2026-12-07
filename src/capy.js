import { config } from "./config.js";

export class CapyError extends Error {
  constructor(status, tag, detail, data = null) {
    super(`${status} ${tag}${detail ? `: ${detail}` : ""}`);
    this.name = "CapyError";
    this.status = status;
    this.tag = tag;
    this.detail = detail;
    this.data = data;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CapyClient {
  constructor({ apiKey, baseUrl = config.capyBaseUrl, projectId = config.projectId } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.projectId = projectId;
    this.lastHeaders = null;
  }

  async request(method, path, body, { signal } = {}) {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });

    this.lastHeaders = res.headers;

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const tag = data?._tag ?? data?.code ?? "capy/Unknown";
      throw new CapyError(res.status, tag, data?.message ?? (data ? undefined : text.slice(0, 300)), data);
    }
    return data;
  }

  listModels(options) {
    return this.request("GET", "/models", undefined, options);
  }

  createThread(body, options) {
    return this.request("POST", "/threads", { projectId: this.projectId, ...body }, options);
  }

  getThread(threadId, options) {
    return this.request("GET", `/threads/${threadId}`, undefined, options);
  }

  listMessages(threadId, options) {
    return this.request("GET", `/threads/${threadId}/messages?limit=200`, undefined, options);
  }

  sendMessage(threadId, body, options) {
    return this.request("POST", `/threads/${threadId}/message`, body, options);
  }

  async stream(threadId, { signal } = {}) {
    const res = await fetch(`${this.baseUrl}/threads/${threadId}/stream`, {
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "text/event-stream" },
      signal,
    });
    this.lastHeaders = res.headers;
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new CapyError(res.status, "capy/StreamUnavailable", text.slice(0, 300));
    }
    return res.body;
  }
}

export async function* readSSE(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);

      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const raw = line.slice(5).trim();
        try {
          yield { event, data: JSON.parse(raw) };
        } catch {
          yield { event, data: { raw } };
        }
      } else if (line === "") {
        event = "message";
      }
    }
  }
}
