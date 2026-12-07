# capybara

An OpenAI-compatible HTTP API in front of [Capy](https://capy.ai), plus an admin UI that connects several Capy accounts
and routes each request to one of them.

```
OpenAI client ──POST /v1/chat/completions──▶ capybara ──POST /threads────────▶ api.capy.ai
                                            │        ──GET  /threads/:id/stream
                                            ◀──SSE───┘
```

## Quickstart

```bash
cd capybara
npm install
cp .env.example .env          # add a Capy key in .env or connect an account in /admin
npm start                     # http://127.0.0.1:8787/v1, admin at /admin
```

Then any OpenAI client works:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="proxy-secret")

reply = client.chat.completions.create(
    model="default",
    messages=[{"role": "user", "content": "what changed in the last commit?"}],
)
print(reply.choices[0].message.content)
print(reply.capy_thread_id)  # the Capy thread behind this answer
```

```js
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: "proxy-secret" });

const stream = await client.chat.completions.create({
  model: "default",
  stream: true,
  messages: [{ role: "user", content: "run the tests and fix what fails" }],
});

for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
```

## Accounts and the admin UI

Open `http://127.0.0.1:8787/admin`. With `ADMIN_PASSWORD` (or `PROXY_API_KEY`) set, the page asks for HTTP Basic auth,
user `admin`; without it the page is reachable from localhost only.

**How connecting works.** Capy has no public OAuth or sign-in endpoint: API keys are minted only in the app under
[Settings → API](https://capy.ai/settings/api), and the plaintext is shown once. So connecting an account is a
three-step flow in the page:

1. **Open the key page** and mint a key, or reuse one you hold.
2. **Paste the key.** The proxy verifies it by calling `GET /projects` and `GET /models` with exactly that key.
3. **Confirm.** The page fills in what the key can see — every project, the default model, the model count, plus a
   suggested label — you pick the project and save.

Saving stores the key, the project list, the chosen project, the default model, and a sync timestamp. `Refresh` on any
row re-runs discovery, so projects and models stay current; `Test` makes one `GET /models` call and reports the count.

**Where secrets live.** Keys are AES-256-GCM encrypted inside `account.json`; the file only ever holds ciphertext, a
key hint (`capy_…cdef`), and metadata. The master key comes from `CAPYBARA_SECRET`, or from `.capybara-secret`, which is
generated on first run with owner-only permissions where the OS honours them. Losing that master key means re-entering the keys; losing `account.json`
only means reconnecting the accounts.

**Routing a request to an account.** Three ways, in priority order:

| How | Example |
| - | - |
| Account header | `x-capy-account: delta-personal` |
| Body field | `{"capy_account": "delta-personal"}` |
| The key itself | `Authorization: Bearer capy_…` matching a stored account |
| Nothing at all | the default account (the ● row in `/admin`) |

Account references accept the label or the id (`acct_…`).

**No client key is required.** A request with no `Authorization` header, or with a placeholder such as
`Authorization: Bearer sk-no-key` (anything that does not start with `capy_`), runs as the default account, so an OpenAI
SDK configured with any dummy key works. Precedence is: explicit account reference, bearer matching a stored account,
the default account, then `CAPY_API_KEY`. Only a bearer starting with `capy_` is ever treated as a Capy key.

The account's project and default model apply unless the request sets `capy_project_id` or `model`. `GET /v1/accounts`
lists what you can route to, without secrets, and is reachable without a key when a default account exists — put the
proxy behind your own auth before binding it beyond localhost.

## Run on your own machine

By default a Capy thread gets a fresh cloud VM. Set a device target and every thread this proxy creates runs on your
computer instead (no machine-time charge):

| Variable | Meaning |
| - | - |
| `CAPY_DEVICE_ID` | The Capy device id, `device_…` — not the `machine_…` id. |
| `CAPY_DEVICE_KIND` | `worktree` (default when no root) or `linked`. |
| `CAPY_DEVICE_ROOT` | An existing Capy worktree root for `worktree`, or a folder linked in the app for `linked`. |

Capy rejects a target it does not know: `Device not found` for a wrong device id, `This device does not link a folder
at …` for an unlinked root, `This device holds no Capy worktree at …` for a folder that is not a Capy worktree. A
per-request `capy_device` / `capy_device_root` overrides the default. Order of precedence is the same as models:
request, then account, then process.

`npm start` loads `.env` when present (`node --env-file-if-exists`).

## Deploy it (Railway, Fly, anywhere)

Three things differ from a laptop:

| Setting | Value | Why |
| - | - | - |
| `HOST` | `0.0.0.0` | Containers must bind all interfaces. |
| `PROXY_API_KEY` | a long random value | Required off localhost: the proxy refuses to start keyless on a public interface, because anyone reaching it would spend your Capy account. |
| `ADMIN_PASSWORD` | a long random value | `/admin` is Basic auth (`admin` + this password) once set. |
| `ACCOUNTS_FILE` | `/data/account.json` | Accounts must live on a mounted volume or a redeploy wipes them. |
| `CAPYBARA_SECRET` | a fixed 32-byte hex value | Without it the proxy generates the master key next to `account.json`; if the volume is empty on a fresh container the stored keys become undecryptable. |

`/health` works as a health check.

### What machine id does a deploy use?

`CAPY_DEVICE_ID` is not derived from where the proxy runs — it is a parameter that asks **Capy** to run the thread on a
paired device. So:

- **Leave `CAPY_DEVICE_ID` set to your computer's `device_…`** and the deploy on Railway will still target your PC.
  Threads only run while that PC is paired, awake, and running the desktop app (or `capy dock`); otherwise Capy answers
  `Device not found` or parks the thread until the device returns.
- **Unset it** and threads run on Capy-managed cloud VMs, which is the right choice for a hosted deployment.
- **To make the deploy itself a device**, use the bundled `Dockerfile` and `docker-entrypoint.sh` — see
  [Run it as its own device](#run-it-as-its-own-device). It pairs on first boot and keeps the identity on a volume.

### Run it as its own device

The image boots the container *as* a Capy device: `docker-entrypoint.sh` installs the Dock CLI, starts `capy dock` with a
pty, links `/data/work`, waits for the pairing approval, caches the device id on the volume, and only then starts the
proxy.

1. Deploy this folder as a service (`railway up`, or connect the repo). `railway.json` and the `Dockerfile` are picked up
   automatically.
2. Add a volume mounted at `/data`. It holds the device identity (`/data/.capy`), the accounts file, `/data/device_id`,
   the linked work folder, and `dock.log`.
3. Set `PROXY_API_KEY`, `ADMIN_PASSWORD`, and a fixed 32-byte `CAPYBARA_SECRET`. `HOST=0.0.0.0`, `DATA_DIR=/data`, and
   `PORT=8787` are set by the image.
4. Deploy once and open the service logs. `capy dock` prints a link and a pairing code; approve **your own** code at
   [device settings](https://capy.ai/settings/devices) → Pair a device. The entrypoint then reads `device_…` out of
   `/data/.capy`, saves it to `/data/device_id`, and starts the proxy.
5. Later deploys skip pairing: the id and device identity come back from the volume.

What to expect:

- Until pairing is approved the proxy is not listening, so `/health` fails; `railway.json` deliberately sets no
  healthcheck so Railway does not restart the container while you are pairing. It waits up to 20 minutes.
- The pairing code shows up in Railway's logs, which is exactly what Capy warns about. Approve only a deploy you are
  watching, and treat those logs as sensitive afterwards.
- One user on one machine runs one device: do not start a second `capy dock` for the same account on that box.
- Without a volume every deploy is a brand-new unpaired container.
- Threads on a device run git worktrees, so `/data/work` fills up; watch the volume size.

## Endpoints


| Method | Path | Purpose |
| - | - | - |
| `POST` | `/v1/chat/completions` | Chat completions, streaming (`stream: true`) or buffered. |
| `GET` | `/v1/models` | Capy's catalog in OpenAI `model` shape, for the acting account. |
| `GET` | `/v1/accounts` | Accounts you can route to: label, owner, project, model count. |
| `GET` | `/v1/capy/threads/:id` | Thread status plus transcript, for debugging. |
| `GET` | `/health` | Liveness, upstream URL, session and account counts. |
| `GET` | `/admin` | The account UI. |
| `POST` | `/admin/api/discover` | Verify a key and fetch its projects and models. |
| `POST` | `/admin/api/accounts` | Connect an account; discovery runs server-side. |
| `POST` | `/admin/api/accounts/:id/refresh` | Re-run discovery for a stored account. |
| `POST` | `/admin/api/accounts/:id/test` | Check the stored key still works. |
| `PATCH`/`DELETE` | `/admin/api/accounts/:id` | Edit fields or rotate the key; delete the account. |
| `POST` | `/admin/api/accounts/:id/default` | Make it the default account. |

Each completion carries `x-capy-thread-id` (also `capy_thread_id` in the body) so you can open the thread in the app.

## Configuration

| Variable | Default | Meaning |
| - | - | - |
| `CAPY_API_KEY` | — | Key used when no account is selected and clients send none. |
| `CAPY_PROJECT_ID` | — | Fallback project when no account names one. |
| `CAPY_BASE_URL` | `https://api.capy.ai/api/v1` | Upstream base URL. |
| `PROXY_API_KEY` | — | Optional gate: if set, clients must send it. Leave empty for keyless use, where requests ride the default account. |
| `ADMIN_PASSWORD` | — | HTTP Basic password for `/admin` (user `admin`). Empty keeps admin localhost-only. |
| `ACCOUNTS_FILE` | `./account.json` | Where connected accounts are stored. |
| `CAPYBARA_SECRET` | generated | Master key for encrypting stored account keys. |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Where the proxy listens. |
| `CAPY_DEFAULT_MODEL` | — | Model used when neither the request nor the account names one. |
| `CAPY_MODEL_ALIASES` | — | JSON map from OpenAI names to Capy catalog ids. |
| `CAPY_MACHINE_SIZE` | — | `small` … `bigguy` for threads the proxy creates. |
| `CAPY_DELIVERY` | `queue` | How a follow-up reaches a busy thread: `queue`, `steer`, `interrupt`. |
| `CAPY_TIMEOUT_MS` | `300000` | How long one request may wait for the agent. |
| `CAPY_MAX_SESSIONS` / `CAPY_SESSION_TTL_MS` | `200` / `6h` | Conversation-to-thread cache bounds. |
| `LOG_LEVEL` | `info` | Fastify logger level. |

## How a request becomes a thread

1. The `messages` array is flattened into a prompt (`system`, then `User:` / `Assistant:` turns).
2. The proxy looks for a cached thread whose already-sent user messages are a **prefix** of the incoming ones, matching
   on account, project, model, and system prompt. Sessions are in memory, LRU-capped, and expire after
   `CAPY_SESSION_TTL_MS`.
3. **Hit**: only the new user message is sent (`POST /threads/{id}/message`, deduplicated by `clientKey`, so a retried
   HTTP request returns the first answer instead of starting another turn).
   **Miss**: a thread is created with the whole transcript; `requestId` is derived from the conversation, so a retried
   create replays the same thread instead of billing a second run.
4. The proxy attaches to `GET /threads/{id}/stream`. `assistant` frames become content deltas, and the request settles
   when the thread reaches `idle`. If frames were missed (the run finished before the stream attached), it falls back to
   the last assistant transcript entry and thread polling.
5. Force a specific thread with `x-capy-thread-id` or `capy_thread_id`; the proxy syncs against that thread's transcript
   and sends only what is missing.

## Deliberate limits

- **No `tool_calls`.** The agent runs its own tools; OpenAI function calling is ignored and answered in plain text.
- **Images are dropped.** Multimodal content keeps its text parts and notes `[image omitted]`.
- **Model routing is Capy's call.** A named model is validated (an unknown id answers `ModelSelection.Rejected`), but the transcript shows which model actually produced the answer; on a plan without credits the run can land on the default model instead.
- **Token counts are estimates** (`characters / 4`), because Capy bills credits, not tokens.
- **One thread per conversation prefix,** per account. Send `x-capy-thread-id` for strict separation.
- **The session cache is in-process.** Restarting loses continuity unless clients pass `x-capy-thread-id`.
- **Non-streaming requests hold the connection** while the agent works. Use `stream: true` for long jobs.
- **No account identity from Capy.** `GET /projects` and `GET /models` say what a key can do, not who owns it, so the
  owner field is yours to fill in. A model that cannot run comes back as `ModelSelection.Rejected` with its candidate
  connections surfaced in the error body.

## Development

```bash
npm test          # 27 tests: account store, admin API, routing, HTTP and OpenAI SDK paths
```

`test/fake-capy.mjs` is a scripted stand-in for `api.capy.ai` (projects, models, threads, messages, SSE frames,
client-key deduplication) so the suite runs with no key and no network.
