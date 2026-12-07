---
sidebar_position: 4
title: 'Connect Third-Party and Self-Hosted Providers'
description: 'Connect bundled, OpenAI-compatible, and self-hosted model APIs through the Libre WebUI Provider connections workspace.'
slug: /PROVIDER_CONNECTIONS
keywords:
  [
    provider connections,
    third-party model api,
    self-hosted ai gateway,
    openai compatible,
    responses api,
    model discovery,
    custom base url,
  ]
---

# Connect Third-Party and Self-Hosted Providers

Libre WebUI 0.16.0 adds a focused **Provider connections** workspace inside
**Settings > Plugins**. Use it to activate a bundled provider, point a
compatible plugin at another API, inspect the effective model catalog, or
connect a self-hosted gateway on a trusted network.

![Libre WebUI Provider connections with provider search and selection, connection controls, model refresh, and a provider-qualified capability catalog.](./assets/provider-connections-0.16.0.png)

Libre WebUI currently ships support for these provider wire formats:

- OpenAI Chat Completions;
- OpenAI Responses;
- Anthropic Messages; and
- Google Gemini contents and function calling.

The bundled Anthropic and Gemini definitions use dedicated adapters selected by
their provider identities. A newly imported provider uses OpenAI Chat
Completions or OpenAI Responses semantics; pointing it at an Anthropic- or
Gemini-compatible API does not select those bundled adapters. A provider with
another request, streaming, tool-call, or response shape needs a backend
adapter. Plugin JSON describes routing and configuration; it does not translate
an unrelated protocol.

## Open Provider Connections

Enter provider credentials manually. Libre WebUI disables browser autofill in
provider settings and keeps saved sign-in autofill available on the login form.

1. Sign in and open **Settings > Plugins**.
2. Search the provider list in the left pane.
3. Select a provider to review its active state and effective model catalog.
4. Activate the provider for your account.
5. Select **Configure** only when you need to save a credential or override a
   connection setting.

Provider configuration is closed by default. Connection settings appear first
for administrators, while sampling controls such as temperature and token
limits remain under the separately collapsed **Advanced parameters** section.
Inherited defaults appear as hints rather than pre-filled account overrides.

Plugin definitions are shared instance configuration, so only administrators
can import, install, update, or delete them. Each authenticated user controls
their own activation state, credential, and allowed generation settings.

## Add a Connection Quickly

**Settings > Connections** is a shorter path for the common case: one
OpenAI-compatible endpoint, one API key. Administrators see a card for the
local Ollama runtime with its health and version, a list of the existing
OpenAI-compatible connections, and a small form to add another.

Adding a connection takes a display name, the full chat completions URL, and
an optional API key. Libre WebUI derives the connection ID from the name,
installs the provider definition, stores the key server-side, activates the
connection, and asks the endpoint which models it serves. The discovered
models replace the placeholder catalog and appear in the chat model picker.

Each row carries the endpoint, the model count, whether a key is stored, an
active toggle, a model refresh, and a delete. Anything beyond this — response
API modes, base URL overrides, per-capability catalogs, generation parameter
policy — still lives in the fuller **Settings > Plugins** workspace described
above.

## Codex (ChatGPT Sign-In)

The bundled **Codex (ChatGPT)** provider needs no API key and uses ChatGPT
subscriptions separately from metered **OpenAI GPT** API keys (`sk-...`):

- **Interactive Multi-Account ChatGPT OAuth**: Open
  `Settings → Plugins → Codex (ChatGPT) → Provider accounts` and click **Add or
  manage ChatGPT accounts** (also available inside the account selector when
  configuring a connection). Libre WebUI starts an official PKCE loopback
  OAuth flow (`http://localhost:1455/auth/callback` by default, configurable
  via `CODEX_OAUTH_CALLBACK_HOST` / `CODEX_OAUTH_CALLBACK_PORT`) and opens the
  OpenAI sign-in page so you complete login, MFA, and consent directly. Tokens
  stay AES-256-GCM encrypted on the server and are never shown in responses,
  logs, or the UI. Re-authenticating the same ChatGPT identity updates the
  existing record without duplicating accounts, and switching defaults requires
  explicit confirmation.
- **Follow Codex CLI Login (optional)**: When a server-local Codex CLI session
  exists (`~/.codex/auth.json` or `CODEX_HOME/auth.json`), administrators and
  solo deployments can choose **Follow Codex CLI login**, which displays the
  currently signed-in CLI account and pins each run to the CLI session captured
  when the run starts.
- **Models, Usage & Rate Limits**: The bundled provider exposes GPT-6.2 Astra
  (`gpt-6.2-astra`), GPT-6.2 Sol (`gpt-6.2-sol`), GPT-6 Astra, GPT-6.1 Sol
  (`gpt-6.1-sol`), GPT-6.1 Terra (`gpt-6.1-terra`), GPT-6 Sol, GPT-6 Luna,
  GPT-5.6 Sol, Terra, Luna, GPT-5.5, and GPT-5.3 Codex Spark. Libre WebUI
  tracks reported ChatGPT usage windows (`wham/usage` and `x-codex-*` headers)
  per account without fabricating missing values or spilling exhausted accounts
  onto sibling accounts.
- Hide the provider completely with `CODEX_OAUTH_MODELS_ENABLED=false` (required
  in `team` mode where node-local Codex CLI state cannot be used across durable
  workers).

## Amazon Bedrock

The bundled **Amazon Bedrock** provider takes a Bedrock API key, either
short-term or long-term, from the Amazon Bedrock console. Save it in the
provider's settings or set `AWS_BEARER_TOKEN_BEDROCK` on the server. It needs
no AWS SDK, access key pair, or IAM signing.

Libre WebUI talks to the Region's `bedrock-mantle.<region>.api.aws` endpoint and
lists every model the account can call there, the same way OpenRouter lists its
catalog. Models the account cannot use yet, for example because of its data
retention mode, are left out of the list. Pick the Region with the **Region**
setting. It only switches between Bedrock hosts, so the key can never be sent
anywhere else, and changing it keeps the saved key.

Claude models (`anthropic.*`) run through Bedrock's Anthropic Messages API, so
thinking, tools, and token ceilings behave as they do with the Anthropic
provider. Every other model uses Chat Completions. Bedrock serves some families
on a second Chat Completions route; Libre WebUI tries that route when Bedrock
says a model lives there and remembers it. Chat, Work, and the Strands engine
can all use these models, and usage appears under the provider in analytics.

In commercial Regions, AWS serves Claude Haiku 5.5 and Claude Sonnet 5.5 only
on `bedrock-runtime`, through cross-Region inference profiles, so Mantle's model
list never includes them. The catalog adds
`global.anthropic.claude-haiku-5-5` and `global.anthropic.claude-sonnet-5-5`,
and any Claude inference profile ID (`global.`, `us.`, `eu.`, `au.`, or `jp.`)
is sent with the same API key to the selected Region's
`bedrock-runtime.<region>.amazonaws.com/anthropic/v1/messages`. The key still
only goes to that Region's two Bedrock hosts. Your account still needs access
to the model in Amazon Bedrock.

## Modal

The bundled **Modal** provider calls Modal's shared inference router,
`https://inference.us-west.modal.direct/v1`, with Chat Completions. It reaches
the Shared Endpoints in your Modal workspace, which Modal bills per token.

1. Create a Shared Endpoint for each model you want, from the **Endpoints** tab
   in the Modal dashboard or with
   `modal endpoint create --shared --model moonshotai/Kimi-K3`.
2. Create a proxy token in the Modal dashboard's settings or with
   `modal workspace proxy-tokens create`.
3. Join the token ID and secret with a period, `wk-<id>.ws-<secret>`, and save
   the result as the provider's API key, or set `MODAL_PROXY_TOKEN` on the
   server.

Libre WebUI then lists every endpoint the token can reach from the router's
`/v1/models`, with its context window and whether it reasons. The router knows
a model only by its endpoint's hostname, such as
`acme--ep-muse-spark-open-816b-a42b-server.us-west.modal.direct`, so that is
the model ID Libre WebUI sends; the model picker shows it by the endpoint's
name, here "Muse Spark Open 816B A42B". A model with no endpoint in your
workspace answers `unknown inference model`.

Every request of one conversation carries the same `Modal-Routing-Affinity-Key`,
derived from the model and the conversation's first message, so Modal routes it
to the container that already holds the conversation's prompt in its cache.
Work does the same for every step of a run's agent loop. Cached input tokens
cost a fraction of the normal rate. When compaction rewrites the history, the
key changes, as Modal recommends.

To call one endpoint directly, set the provider's **Full API endpoint URL** to
its URL (`modal endpoint info <name>` shows it as `service_url`) followed by
`/v1/chat/completions`. That is how a Dedicated Endpoint is reached; there the
model keeps its Hugging Face name, such as `moonshotai/Kimi-K3`, which is also
how the bundled list names Modal's shared models before a token is saved.
Shared Endpoints limit concurrent requests per model and answer `429` above the
limit.

OpenCode in Work can use the same token. With `MODAL_PROXY_TOKEN` set on the
server, or a Modal login saved with `opencode auth login`, a `modal/…` model
runs in the sandbox, and the token is only ever sent to
`inference.us-west.modal.direct`.

## Baseten

The bundled **Baseten** provider calls Baseten's Model APIs,
`https://inference.baseten.co/v1`, with Chat Completions. Baseten hosts the
models and bills per token, so there is nothing to deploy first.

1. Create a personal API key in the Baseten dashboard under **Settings > API
   keys**.
2. Save it as the provider's API key, or set `BASETEN_API_KEY` on the server.

Libre WebUI then lists the Model APIs catalog from `/v1/models`, with each
model's context window and whether it reasons. Baseten's decision models
(`decision-models/…`) answer only Baseten's System One API, so they are listed
as decision models instead of chat models; see
[Decision Models](./68-DECISION_MODELS.md). Models keep Baseten's slugs, such as `zai-org/GLM-5.3` or `moonshotai/Kimi-K3`; the picker
shows them as "GLM 5.3" by Z.ai and "Kimi K3" by Moonshot AI. A **Fast**
variant runs the same weights on dedicated capacity at its own price.

Most of these models reason by default. The chat's thinking control sets
Baseten's `reasoning_effort`: **Low** and **High** are sent as they are, the
middle setting leaves the model at its own default depth, and **Off** sends
`none`. **Extra high** sends `high`, because Baseten's models disagree on the
level above it: some take `xhigh`, some only `max`, and some neither. Baseten documents a few exceptions: Muse Spark Open and Beam always
reason, and GLM 5.3 still reasons lightly with `none`. Earlier reasoning is sent
back as `reasoning_content`, which Beam requires on every earlier answer.

Every request of one conversation carries the same `x-session-affinity` key,
derived from the model and the conversation's first message, so Baseten routes
it to the replica that already holds the conversation's prompt in its cache.
Work does the same for every step of a run's agent loop. When compaction
rewrites the history, the key changes.

To call a dedicated deployment instead, set the provider's
**Full API endpoint URL** to
`https://model-<model id>.api.baseten.co/environments/production/sync/v1/chat/completions`.
The same API key works there.

OpenCode in Work can use the same key. With `BASETEN_API_KEY` set on the
server, or a Baseten login saved with `opencode auth login`, a `baseten/…`
model runs in the sandbox, and the key is only ever sent to
`inference.baseten.co`.

## Choose a Bundled or Imported Provider

Libre WebUI includes definitions for OpenAI, Anthropic, Gemini, Groq, Mistral,
DeepSeek, Meta, Modal, Baseten, Amazon Bedrock, OpenRouter, Kimi Code by
Moonshot AI, Hugging Face, GitHub Models, local MLX LM, and other model or media
services.
Start with a bundled entry when its protocol and authentication contract match
the service you want to use.

For another compatible service, an administrator can import a plugin JSON
definition. This minimal example describes an OpenAI-compatible gateway:

```json
{
  "id": "private-ai-gateway",
  "name": "Private AI Gateway",
  "type": "completion",
  "endpoint": "http://ai-gateway:8080/v1/chat/completions",
  "api_mode": "chat_completions",
  "auth": {
    "header": "Authorization",
    "prefix": "Bearer ",
    "key_env": "PRIVATE_AI_GATEWAY_API_KEY"
  },
  "model_map": ["gateway-chat"]
}
```

Import the file from **Settings > Plugins**, activate it, and save the API key
for the account that will use the connection. Add connection variables to the
definition when administrators need editable Base URL, path, discovery, or
capability-specific endpoint fields. The bundled
[`plugins/openai.json`](https://github.com/libre-webui/libre-webui/blob/main/plugins/openai.json)
is a complete example.

For an intentionally authless gateway on a trusted network, set both
`auth.header` and `auth.key_env` to empty strings and omit `auth.prefix`. Libre
WebUI then does not require or send an API key for that plugin.

## Choose Chat Completions or Responses

OpenAI-compatible completion plugins can use either API mode:

| API mode           | Default request path | Typical request field |
| ------------------ | -------------------- | --------------------- |
| `chat_completions` | `/chat/completions`  | `messages`            |
| `responses`        | `/responses`         | `input`               |

The bundled OpenAI provider exposes **API Mode** in its configuration. Libre
WebUI maps completed and streamed Responses output back into Chat and Work,
including bounded replay state for reasoning and tool calls.

OpenAI's reasoning models, GPT-5 and later and the o-series, take no sampling
settings. For those models the bundled OpenAI provider leaves Temperature, Top
P, and the frequency and presence penalties out of the request in either mode,
and sends **Max Tokens** as `max_completion_tokens` (Chat Completions) or
`max_output_tokens` (Responses). Older GPT models still receive every setting.

Changing the mode affects the default operation path. It does not change the
protocol spoken by the upstream server, so select Responses only when that
server implements compatible Responses request and event shapes.

## Configure a Base URL or Full Endpoint

Libre WebUI resolves a completion route in this order:

1. A non-default full `endpoint` override.
2. `base_url` plus an optional `api_path`.
3. The endpoint declared by the plugin definition.

Use **Base URL** for the API root:

```text
https://gateway.example/v1
```

With no custom path, Chat Completions mode sends requests to:

```text
https://gateway.example/v1/chat/completions
```

Responses mode instead sends them to:

```text
https://gateway.example/v1/responses
```

Use **API Path** when the provider exposes a compatible operation at another
path relative to that root. Use **Legacy Full Endpoint** only when you need to
provide the complete operation URL; a genuine full endpoint takes precedence
over Base URL and API Path.

Known `/chat/completions`, `/completions`, and `/responses` endpoint suffixes
also identify the request semantics. A custom, unrecognized operation path
keeps the explicitly selected API mode.

After a route or API-key change, save the provider again before testing Chat.
When the plugin declares authentication, a custom connection route requires a
credential saved by the same account. An intentionally authless plugin can
leave both authentication fields empty. Libre WebUI does not send an
operator-managed environment key to a user-defined destination; environment
fallback is reserved for the trusted bundled route.

## Discover or Maintain Model IDs

Select an active chat provider and use **Refresh models** to run discovery.
Libre WebUI reloads both the selected provider's catalog and Chat's model list.

Discovery also runs without being asked: an active provider's catalog is
rediscovered when it is missing or has aged past
`PLUGIN_MODEL_DISCOVERY_TTL_MS`, so the models you see follow the provider
rather than the moment you activated it. **Refresh models** forces a check
immediately and reports what happened:

| Result                      | Meaning                                                                     |
| --------------------------- | --------------------------------------------------------------------------- |
| Catalog updated             | The provider answered and its model list differs from the stored one        |
| Catalog already up to date  | The provider answered with the same list                                    |
| API key needed              | No usable key, so no request was made — the previous catalog is still shown |
| Catalog could not be loaded | The provider was unreachable or returned nothing usable                     |

A key set only in the environment is not used for a provider that runs an
installed definition instead of the bundled one; the message says so when that
applies. Speech, image, and embedding models found in a provider's catalog are
listed here with their capability labels, but are kept out of the chat model
picker.

For an OpenAI-compatible route, discovery chooses the model-list URL as
follows:

- a route ending in `/models` is used as-is;
- a known operation suffix such as `/chat/completions`, `/completions`,
  `/responses`, `/embeddings`, or `/messages` is replaced with `/models`; and
- otherwise, `/models` is appended to the route.

For example, both of these completion routes derive the same discovery URL:

```text
https://gateway.example/v1/chat/completions
https://gateway.example/v1/responses

-> https://gateway.example/v1/models
```

When derivation cannot produce the correct full URL, expose
`models_endpoint` in the plugin's `variables` array:

```json
{
  "name": "models_endpoint",
  "type": "string",
  "label": "Models Endpoint",
  "default": "https://gateway.example/v1/models"
}
```

The inherited default or administrator-saved value takes precedence over the
derived address. A top-level `models_endpoint` manifest property is not read.
Discovery expects an OpenAI-compatible response with model objects in a `data`
array:

```json
{
  "data": [{ "id": "gateway-chat" }, { "id": "gateway-code" }]
}
```

Discovered IDs are stored per user and do not rewrite the shared plugin file.
If the provider does not implement compatible discovery, maintain fallback
model IDs in the plugin JSON `model_map`. The catalog in Provider connections
is read-only; capability labels describe which plugin route lists a model and
are not health checks.

Model IDs are not globally unique. Chat stores the raw model ID together with
its exact Ollama or plugin provider identity, so an Ollama model and multiple
plugins can safely expose the same name. If the saved provider becomes
unavailable, Libre WebUI shows that selection as unavailable instead of
silently routing the request to another provider.

## Configure Image Generation Separately

The bundled OpenAI provider exposes image generation through
`https://api.openai.com/v1/images/generations` and currently defaults new
configurations to `gpt-image-2`. Older GPT Image IDs remain in its fallback
catalog for compatible existing deployments.

Chat and image routes are intentionally isolated. A custom Chat Base URL does
not automatically receive image requests. Leave `image_endpoint` blank to use
the image endpoint declared by the plugin, or set it to the complete compatible
Image API operation URL when your provider supplies one.

Image choices are provider-qualified, just like Chat choices. If two active
plugins expose the same image model ID, Libre WebUI sends the request only to
the provider selected in the image panel.

## Connect an HTTP Gateway Safely

Provider endpoints can use absolute HTTP or HTTPS URLs. HTTP is useful for a
self-hosted gateway on a trusted LAN, Tailscale network, or private container
network, but it sends API keys, prompts, tool results, and generated content
without transport encryption. Prefer HTTPS whenever the route crosses a
network boundary or the gateway supports TLS.

Requests originate from the Libre WebUI backend, not from the browser. Choose
an address that is reachable from that backend:

| Backend location              | Example provider root                 |
| ----------------------------- | ------------------------------------- |
| Native process, same machine  | `http://127.0.0.1:8081/v1`            |
| Docker Compose service        | `http://ai-gateway:8080/v1`           |
| Container to supported host   | `http://host.docker.internal:8081/v1` |
| Trusted LAN or Tailscale host | `http://192.168.1.20:8081/v1`         |

Inside a container, `localhost` identifies the Libre WebUI container itself.
It does not identify another Compose service or automatically reach the host.

Libre WebUI accepts only HTTP and HTTPS provider URLs, validates the final
destination before selecting a credential, and does not follow redirects for
provider or discovery requests. Configure the final operation URL directly.

## Verify the Gateway Before Activating It

Test model discovery from the machine or container that runs the Libre WebUI
backend:

```bash
curl http://ai-gateway:8080/v1/models \
  -H 'Authorization: Bearer YOUR_GATEWAY_KEY'
```

Then test the operation matching the selected API mode.

Chat Completions:

```bash
curl http://ai-gateway:8080/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_GATEWAY_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gateway-chat",
    "messages": [{"role": "user", "content": "Reply with: ready"}],
    "stream": false
  }'
```

Responses:

```bash
curl http://ai-gateway:8080/v1/responses \
  -H 'Authorization: Bearer YOUR_GATEWAY_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gateway-chat",
    "input": "Reply with: ready",
    "store": false
  }'
```

After both calls work, configure the same route, mode, credential, and model ID
in Provider connections. Activate the provider, select **Refresh models**, and
then choose its provider-qualified model in Chat. Work can also use it when the
model reliably supports tool calling.

## OAuth Accounts vs API-Key Plugins

Libre WebUI separates subscription OAuth credentials from metered API keys:

- **Settings → Accounts (`Tài khoản`)** manages multi-account OAuth, CLI-delegated, and snapshot providers matching CC Switch's Auth Center:
  - **Codex (ChatGPT)** (`codex-oauth`) — PKCE loopback sign-in on `http://localhost:1455/auth/callback` plus optional administrator-only **Follow Codex CLI login** (`~/.codex/auth.json`).
  - **Claude (Claude Code)** (`claude-oauth`) — CLI-delegated sign-in (`claude auth login --claudeai`), isolated per-account `CLAUDE_CONFIG_DIR`, `/usage` quota parsing, local `~/.claude` import, and headless CLI Chat (`CLAUDE_CLI_PATH` override supported).
  - **Antigravity (`agy`)** (`antigravity-oauth`) — CLI-delegated sign-in (`agy acp --login`), `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, isolated `--gemini-dir`/`--app-data-dir`, 5-bucket `/usage` quotas, local snapshot import, and headless CLI Chat (`AGY_CLI_PATH` override supported).
  - **GitHub Copilot** (`github-copilot`) — GitHub OAuth Device Flow + automatic short-lived Copilot session token refresh and quota snapshots (`/copilot_internal/user`).
  - **Gemini CLI (OAuth)** (`gemini-oauth`) — Isolated `GEMINI_CLI_HOME` profile login/import (`~/.gemini/oauth_creds.json`) and `gemini` CLI execution (`GEMINI_CLI_PATH`, `GEMINI_LOCAL_DIR`).
  - **xAI (Grok OAuth)** (`xai-oauth`) — OIDC discovery + OAuth Device Flow (`auth.x.ai`).
  - **Kimi Code (OAuth)** (`kimi-oauth`) — OAuth Device Flow for **Mainland CN** (`auth.kimi.com`) and **Global** (`auth.kimi.ai`) regions + usage quota tracking.
  - **DeepSeek (OAuth)** (`deepseek-oauth`) — PKCE S256 loopback against DeepSeek Platform (`auth-api/v0/dsh/auth_init|auth_exchange`) and wallet balance monitoring.
  - **Qoder (OAuth)** (`qoder-oauth`) — Region-aware **Global** (`qoder` / `QODER_CONFIG_DIR`) and **Mainland CN** (`qodercn` / `QODERCN_CONFIG_DIR`) CLI login & status sync.
  - **CodeBuddy (OAuth)** (`codebuddy-oauth`) — Local credential snapshot import (`CODEBUDDY_AUTH_DIR`) and read-only billing quota checks strictly on allowlisted Tencent Cloud CodeBuddy domains (never rotates client refresh tokens).
  - **WorkBuddy (Desktop)** (`workbuddy-account`) — Local WorkBuddy desktop snapshot import (`WORKBUDDY_AUTH_DIR`, `WORKBUDDY_DATA_DIR`), preserving `$wbEncrypted` opaque envelopes untouched.
  - _One-Click CLI Installation & Docker vs. Native Host note_: Pure-HTTP providers (`codex-oauth`, `github-copilot`, `xai-oauth`, `kimi-oauth`, `deepseek-oauth`) run directly inside standard Docker images. For CLI-backed providers (`claude-oauth`, `antigravity-oauth`, `gemini-oauth`, `qoder-oauth`, `codebuddy-oauth`), when a CLI binary is not yet detected in the runtime, administrators can click **Install `<cli>`** directly in **Settings → Accounts** to download, cryptographically verify (SHA256/SHA512), and extract the official CLI into persistent `<DATA_DIR>/cli-tools/` inside the container or host without modifying images (opt out with `CLI_AUTO_INSTALL_ENABLED=false`).
- **Settings → Plugins** focuses on API-key and custom providers (OpenAI API, Anthropic Claude API, Gemini API, DeepSeek API, Kimi Code API key, etc.).

## Multi-Account Registry, Isolation & Quota Pools

Libre WebUI supports multiple independent accounts per provider via **Settings → Accounts** (for OAuth), **Settings → Plugins** (for API keys), and `/api/provider-accounts`:

- **Billing & Plan Separation**: Each account declares both an authentication
  mechanism (`api_key`, `oauth`, `device_login`, `local_cli`, `gateway`) and an
  explicit billing boundary (`cli_subscription`, `api_usage`, `local`,
  `gateway`), keeping subscription CLI plans separated from metered pay-as-you-go
  API keys.
- **Account Operations & 10-Minute Auto-Sync**: Add accounts through official OAuth flows (without copying tokens manually), switch the default account manually without new logins overriding the active default, or delete credentials. The backend scheduler (`providerAccountAutoSyncService`) refreshes model catalogs and provider quota windows every 10 minutes automatically.
- **Hierarchical Catalog**: Models synced to an account resolve through a strict
  hierarchy: `Provider → Account → Model deployment → Reasoning profile → Quota pool`.
  Canonical model deployment IDs follow `${pluginId}:${accountId}:${modelId}` so
  identically named models on different accounts or providers never collide.
- **Account Isolation & Fail-Closed Quotas**: Per-account OAuth token refreshes
  serialize under an `accountId`-scoped lock without blocking sibling accounts,
  secrets remain encrypted server-side and bound to the configured upstream routing
  fingerprint, usage events record `account_id`, errors redact bearer tokens/API
  keys, and rate-limited or exhausted accounts fail closed with HTTP `429` rather
  than silently spilling traffic onto another account.
- **Expiring Credentials**: Accounts with expiring or expired tokens surface
  warning badges and a **Re-login** action when an OAuth account reports an error or expiration.

## Troubleshooting

| Symptom                                     | Check                                                                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Requests still reach the bundled endpoint   | Remove a stale full endpoint override, then save the intended Base URL and API Path.                                    |
| The provider receives the wrong payload     | Match API Mode to the upstream Chat Completions or Responses protocol and verify the final suffix.                      |
| Refresh models returns no IDs               | Test `/models`, verify the `data[].id` shape, expose/configure the `models_endpoint` variable, or maintain `model_map`. |
| A previous model remains after a route edit | Save the connection change; Libre WebUI clears that user's obsolete discovered catalog before refreshing.               |
| The API key is reported missing             | Save a per-user credential for the custom route; bundled environment fallback does not follow overrides.                |
| A Docker deployment cannot reach localhost  | Use the gateway's Compose service name, a supported host alias, or a reachable private-network address.                 |
| Chat works but image generation does not    | Configure the separate complete `image_endpoint` and select a model exposed by that image capability.                   |
| Chat works but Work rejects the model       | Confirm the model supports compatible tool calls; ordinary text completion is not sufficient.                           |
| The provider returns a redirect             | Configure the final validated URL directly; Libre WebUI intentionally does not follow provider redirects.               |

For detailed routing, credential, replay-state, and authorization behavior,
read [Plugins](./PLUGIN_ARCHITECTURE). For deployment-specific failures, see
[Troubleshooting](./TROUBLESHOOTING).

## Community Acknowledgment

This guide and Libre WebUI 0.16.0's Provider connections experience were
shaped by [ZhengJin (@fangzhengjin)](https://github.com/fangzhengjin), whose
detailed third-party-provider feedback and AI-assisted UX concept in
[#163](https://github.com/libre-webui/libre-webui/issues/163) helped define the
workflow.

## Related Docs

- [Plugins](./PLUGIN_ARCHITECTURE)
- [Working with Models](./WORKING_WITH_MODELS)
- [MLX LM on Apple Silicon](./MLX_APPLE_SILICON)
- [Work: Isolated Workspaces](./WORKSPACES)
- [Troubleshooting](./TROUBLESHOOTING)

## Auto routing in Chat

When an outdated quota window is the only available Codex route's blocker, Libre can refresh the configured account and retry selection once. A complete provider snapshot replaces the previous Codex windows. Exhausted or restricted quotas still block the route.

**Auto routing** appears above the provider groups in the Chat model picker. Click an open provider header to collapse it, or click a different provider to open that group.

Select **Auto routing** in the Chat model picker to use the current Ollama model list and the PF03 provider/account catalog. The router checks capability, approximate context size, account status, all relevant reported quota windows, and concurrency before ranking candidates. Local models are preferred and are required for private chats and Chat requests with retrieved document context. Remote routes require fresh, measured quota, use the configured default account unless an account was explicitly pinned, and preserve the last compatible subscription route in the session. Normal execution still checks the selected account and acquires its concurrency slot when one is configured. If no route qualifies, Chat returns an error so the user can try again after quota refresh or select a model explicitly.

The routing policy follows the eligibility and deployment-health concepts in [LiteLLM Router](https://github.com/BerriAI/litellm/blob/main/litellm/router.py), the explicit provider ordering in [CC Switch](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/4-proxy/4.3-failover.md), and the task-fit distinction in [RouteLLM](https://github.com/lm-sys/RouteLLM).

### Knowledge profiles

The model catalog groups rows by provider. Within each provider, stars put visible models first and hidden models appear at the bottom. The chat model picker and Auto Routing exclude hidden models, including for administrators.

After enabling Web Search, an administrator can turn on **Automatically hide retired or superseded models**. Auto Routing selects a model to summarize public evidence without requiring fresh quota measurements for this background task. Execution still enforces provider restrictions and rate limits. Libre reviews connected models for a confirmed shutdown or a same-tier replacement within the same provider with an official description of the upgrade and comparable published prices. For Codex, a newer model in the same named tier qualifies when the official credit rates are lower. For standard local Qwen models, Libre compares versions with the same size or variant tag. Evidence must match the billing channel and the exact model IDs. Replacement deployments must cover the original capabilities and context for the configured accounts. Open a hidden model's profile to see the supporting sources. Use the eye button to keep a model visible, or turn off automatic hiding to restore the automatically hidden entries without changing manual hides.

Automatic review uses recognized official sources for the bundled OpenAI, Anthropic, Gemini, DeepSeek, Mistral, and xAI connections. Local models, custom providers, and gateway prices are excluded. A replacement decision expires after 14 days without renewed evidence.

An administrator can open **Settings → Models**, edit a catalog entry, and enter comma-separated strengths and weaknesses. Use terms that describe the tasks and language the exact model was trained or tested on. For example, a private fine-tune can list `pháp luật Việt Nam, hợp đồng lao động` as strengths. These declarations describe fit. To measure Vietnamese legal reasoning, benchmark the exact checkpoint against a source such as [VLegal-Bench](https://github.com/CMC-OPENAI/VLegal-Bench). Public [Qwen3 results](https://arxiv.org/abs/2505.09388) apply only to the evaluated checkpoints.

Auto adds up to 45 points for the closest matching strength and deducts up to 20 for the closest matching weakness. The calculation uses sparse cosine similarity over normalized words and word pairs from the current request and the catalog phrases. It runs locally after the capability and quota checks. The existing preference for eligible local models still takes priority.

The catalog includes profiles for the exact bundled Codex model IDs described by public [OpenAI model documentation](https://developers.openai.com/api/docs/guides/model-selection). These profiles retain their source links. The Auto Routing evaluator receives public search excerpts for catalog entries, and Web Search receives model identifiers. The background sweep reviews up to three identities per cycle and keeps previously saved profiles. Local checkpoints use the Ollama digest to detect changed weights. An entry without matching public evidence earns zero knowledge points unless curated manually. AI-generated profiles are interpretations of public evidence, and a benchmark link alone does not establish that a private fine-tune was evaluated.

## Setup Assistant

**Auto routing** is the default for new Chat, Setup Assistant, Work, Strands, Automations, evaluation runs, and model requests in Channels. It is also the initial choice for the default, vision, and title model settings. Saved selections and an operator's explicit default model take precedence. Work and Strands choose a local model with tool support. Automatic OCR chooses a local vision model. In Channels, use the assistant button to request a reply with the selected model. In Arena, choose a second model to compare with Auto.

Open **Setup Assistant** from Home or the new tab menu. Use the model picker beside Send to choose a model. Enabled OAuth providers appear in chat pickers when their account is usable. Auto routing can use a connected provider when it finds an eligible route. Avoid pasting passwords, tokens, or API keys into chat.

Describe what you want to change in natural language. The assistant can ask for clarification and use earlier turns to interpret your answer. It applies supported language, theme, and chat display changes immediately and offers **Undo**. It can also open common settings pages and start sign-in for Antigravity, Claude, Gemini, and Codex. Select the sign-in button in chat to open the provider's authorization page. For Antigravity, Libre can install the CLI first if the administrator has enabled installation. If Google gives you an authorization code or callback URL, paste it into the pending sign-in form in Accounts.
