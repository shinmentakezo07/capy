import { createHash } from "node:crypto";

export const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 32);

export class SessionStore {
  constructor({ max = 200, ttlMs = 6 * 60 * 60 * 1000 } = {}) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  prune() {
    const now = Date.now();
    for (const [key, session] of this.sessions) {
      if (now - session.usedAt > this.ttlMs) this.sessions.delete(key);
    }
    while (this.sessions.size > this.max) {
      const oldest = this.sessions.keys().next().value;
      this.sessions.delete(oldest);
    }
  }

  find({ accountId = null, projectId, system, modelId, userTexts }) {
    this.prune();

    let best = null;
    for (const session of this.sessions.values()) {
      if (session.accountId !== accountId) continue;
      if (session.projectId !== projectId) continue;
      if (session.system !== system) continue;
      if (session.modelId && modelId && session.modelId !== modelId) continue;
      if (session.userTexts.length > userTexts.length) continue;

      const prefixMatches = session.userTexts.every((text, index) => userTexts[index] === text);
      if (!prefixMatches) continue;

      if (!best || session.userTexts.length > best.userTexts.length) best = session;
    }

    if (best) best.usedAt = Date.now();
    return best;
  }

  remember({ threadId, accountId = null, projectId, system, modelId, userTexts }) {
    const key = threadId;
    this.sessions.set(key, {
      threadId,
      accountId,
      projectId,
      system,
      modelId: modelId ?? null,
      userTexts: [...userTexts],
      usedAt: Date.now(),
    });
    this.prune();
  }

  forget(threadId) {
    this.sessions.delete(threadId);
  }
}
