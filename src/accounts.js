import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const ALGORITHM = "aes-256-gcm";
const SECRET_FILE = ".capybara-secret";

export class AccountError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "AccountError";
    this.statusCode = statusCode;
  }
}

const hint = (apiKey) =>
  typeof apiKey === "string" && apiKey.length > 12
    ? `${apiKey.slice(0, 5)}…${apiKey.slice(-4)}`
    : "capy_…";

const now = () => new Date().toISOString();

export class AccountStore {
  constructor({ file = process.env.ACCOUNTS_FILE ?? path.resolve("account.json"), secret, logger } = {}) {
    this.file = file;
    this.logger = logger;
    this.secret = secret ?? process.env.CAPYBARA_SECRET ?? null;
    this.state = { version: 1, kdf: { salt: null }, accounts: [], defaultAccountId: null };
    this.derivedKey = null;
    this.plaintext = new Map();
    this.writes = Promise.resolve();
  }

  async init() {
    if (!this.secret) {
      const secretPath = path.join(path.dirname(this.file), SECRET_FILE);
      if (existsSync(secretPath)) {
        this.secret = (await readFile(secretPath, "utf8")).trim();
      } else {
        this.secret = randomBytes(32).toString("hex");
        await writeFile(secretPath, this.secret, { mode: 0o600 });
        await chmod(secretPath, 0o600).catch(() => {});
        this.logger?.warn(
          { path: secretPath },
          "generated a master key for stored account secrets; back it up or set CAPYBARA_SECRET",
        );
      }
    }

    await mkdir(path.dirname(this.file), { recursive: true });

    let loaded = null;
    try {
      loaded = JSON.parse(await readFile(this.file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    if (loaded) {
      this.state = {
        version: loaded.version ?? 1,
        kdf: loaded.kdf ?? { salt: randomBytes(16).toString("hex") },
        accounts: Array.isArray(loaded.accounts) ? loaded.accounts : [],
        defaultAccountId: loaded.defaultAccountId ?? null,
      };
      if (!this.state.kdf.salt) this.state.kdf.salt = randomBytes(16).toString("hex");
    } else {
      this.state.kdf.salt = randomBytes(16).toString("hex");
      await this.persist();
    }

    return this;
  }

  get size() {
    return this.state.accounts.length;
  }

  list() {
    return this.state.accounts.map((account) => this.publicView(account));
  }

  get(id) {
    return this.state.accounts.find((account) => account.id === id) ?? null;
  }

  resolveRef(ref) {
    if (!ref) return null;
    const needle = String(ref).trim().toLowerCase();
    return (
      this.state.accounts.find((account) => account.id.toLowerCase() === needle) ??
      this.state.accounts.find((account) => account.label.toLowerCase() === needle) ??
      null
    );
  }

  apiKeyOf(id) {
    if (this.plaintext.has(id)) return this.plaintext.get(id);

    const account = this.get(id);
    if (!account?.secret) return null;

    const decipher = createDecipheriv(
      ALGORITHM,
      this.key(),
      Buffer.from(account.secret.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(account.secret.tag, "base64"));

    const plain =
      decipher.update(Buffer.from(account.secret.data, "base64"), undefined, "utf8") +
      decipher.final("utf8");

    this.plaintext.set(id, plain);
    return plain;
  }

  async add({ label, owner, organization, projectId, apiKey, defaultModel, projects, modelsCount, balance, syncedAt } = {}) {
    const cleanLabel = String(label ?? "").trim();
    if (!cleanLabel) throw new AccountError("label is required");

    const cleanKey = String(apiKey ?? "").trim();
    if (!cleanKey) throw new AccountError("apiKey is required");
    if (!cleanKey.startsWith("capy_")) throw new AccountError("apiKey must be a Capy key starting with capy_");

    if (this.state.accounts.some((account) => account.label.toLowerCase() === cleanLabel.toLowerCase())) {
      throw new AccountError(`an account labelled "${cleanLabel}" already exists`, 409);
    }

    const account = {
      id: `acct_${randomBytes(6).toString("hex")}`,
      label: cleanLabel,
      owner: String(owner ?? "").trim() || null,
      organization: String(organization ?? "").trim() || null,
      projectId: String(projectId ?? "").trim() || null,
      defaultModel: String(defaultModel ?? "").trim() || null,
      projects: Array.isArray(projects) ? projects : [],
      modelsCount: Number.isFinite(modelsCount) ? modelsCount : null,
      balance: balance ?? null,
      syncedAt: syncedAt ?? null,
      keyHint: hint(cleanKey),
      secret: this.encrypt(cleanKey),
      createdAt: now(),
      lastUsedAt: null,
    };

    this.state.accounts.push(account);
    if (!this.state.defaultAccountId) this.state.defaultAccountId = account.id;
    this.plaintext.set(account.id, cleanKey);
    await this.persist();

    return this.publicView(account);
  }

  async update(id, patch = {}) {
    const account = this.get(id);
    if (!account) throw new AccountError("account not found", 404);

    if (patch.label !== undefined) {
      const cleanLabel = String(patch.label).trim();
      if (!cleanLabel) throw new AccountError("label cannot be empty");
      const clash = this.state.accounts.find(
        (other) => other.id !== id && other.label.toLowerCase() === cleanLabel.toLowerCase(),
      );
      if (clash) throw new AccountError(`an account labelled "${cleanLabel}" already exists`, 409);
      account.label = cleanLabel;
    }

    for (const field of ["owner", "organization", "projectId", "defaultModel"]) {
      if (patch[field] !== undefined) {
        account[field] = String(patch[field] ?? "").trim() || null;
      }
    }

    for (const field of ["syncedAt"]) {
      if (patch[field] !== undefined) account[field] = patch[field] ?? null;
    }

    if (patch.projects !== undefined) account.projects = Array.isArray(patch.projects) ? patch.projects : [];
    if (patch.modelsCount !== undefined) account.modelsCount = Number.isFinite(patch.modelsCount) ? patch.modelsCount : null;
    if (patch.balance !== undefined) account.balance = patch.balance ?? null;

    if (patch.apiKey !== undefined) {
      const cleanKey = String(patch.apiKey).trim();
      if (!cleanKey.startsWith("capy_")) throw new AccountError("apiKey must be a Capy key starting with capy_");
      account.secret = this.encrypt(cleanKey);
      account.keyHint = hint(cleanKey);
      this.plaintext.set(id, cleanKey);
    }

    await this.persist();
    return this.publicView(account);
  }

  async remove(id) {
    const index = this.state.accounts.findIndex((account) => account.id === id);
    if (index < 0) throw new AccountError("account not found", 404);

    this.state.accounts.splice(index, 1);
    this.plaintext.delete(id);

    if (this.state.defaultAccountId === id) {
      this.state.defaultAccountId = this.state.accounts[0]?.id ?? null;
    }

    await this.persist();
    return { ok: true };
  }

  async setDefault(id) {
    if (!this.get(id)) throw new AccountError("account not found", 404);
    this.state.defaultAccountId = id;
    await this.persist();
    return { ok: true };
  }

  async markUsed(id) {
    const account = this.get(id);
    if (!account) return;
    account.lastUsedAt = now();
    await this.persist();
  }

  // An explicit account reference wins; otherwise a bearer token that matches a stored key names its account.
  match({ accountRef, bearer } = {}) {
    if (accountRef) {
      const account = this.resolveRef(accountRef);
      if (!account) throw new AccountError(`no account labelled "${accountRef}"`, 404);
      return account;
    }

    if (!bearer) return null;

    const incoming = Buffer.from(bearer);
    for (const account of this.state.accounts) {
      let stored;
      try {
        stored = Buffer.from(this.apiKeyOf(account.id) ?? "");
      } catch {
        continue;
      }
      if (stored.length === incoming.length && timingSafeEqual(stored, incoming)) return account;
    }

    return null;
  }

  publicView(account) {
    return {
      id: account.id,
      label: account.label,
      owner: account.owner,
      organization: account.organization,
      projectId: account.projectId,
      defaultModel: account.defaultModel,
      keyHint: account.keyHint,
      projects: account.projects ?? [],
      modelsCount: account.modelsCount ?? null,
      balance: account.balance ?? null,
      syncedAt: account.syncedAt ?? null,
      isDefault: account.id === this.state.defaultAccountId,
      createdAt: account.createdAt,
      lastUsedAt: account.lastUsedAt,
    };
  }

  encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key(), iv);
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);

    return {
      alg: ALGORITHM,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  }

  key() {
    if (!this.derivedKey) {
      this.derivedKey = scryptSync(this.secret, Buffer.from(this.state.kdf.salt, "hex"), 32);
    }
    return this.derivedKey;
  }

  persist() {
    this.writes = this.writes.then(async () => {
      const payload = `${JSON.stringify(this.state, null, 2)}\n`;
      const temp = `${this.file}.${process.pid}.tmp`;
      await writeFile(temp, payload, { mode: 0o600 });
      await rename(temp, this.file);
      await chmod(this.file, 0o600).catch(() => {});
    });

    return this.writes;
  }
}
