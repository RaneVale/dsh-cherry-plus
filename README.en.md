# dsh-cherry-plus

Sign in to **Cherry Plus** (Cherry Studio's subscription account) inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) and use the Cherry Cloud models available to that account as a native DSH LLM provider.

[中文文档](./README.md)

## Features

- **Cherry Plus sign-in inside DSH**: open Settings → **Cherry Plus** and click "Log in to Cherry Plus". Your browser opens Cherry's official account authorization page; after approval it returns to a loopback callback on this machine and establishes a Cherry Cloud device session. The Cherry Studio desktop app is not required.
- **Works on desktop, NAS and Docker images**: on a local DSH the callback completes automatically; when DSH runs on a NAS, in a Docker image or on a remote server, the browser is redirected to an unreachable `127.0.0.1` address after approval — paste the full URL from the address bar back into the panel to finish signing in.
- **Native LLM provider `cherry-plus`**: once signed in, the plugin fetches your account's model catalog, keeps only chat models your active entitlements can use, and exposes them as a standard provider in DSH's model picker.
- **Both cloud protocols**: each model is called through OpenAI Chat Completions (`/v1/chat/completions`) or Anthropic Messages (`/v1/messages`) based on its `endpoint_type`, with streaming text, reasoning content, tool calls (including parallel calls and tool results), image input (for models with `image-recognition`) and usage accounting.
- **Session handling**: access tokens are refreshed before expiry (single-flight, rotated tokens persisted), inference requests carry an `Idempotency-Key`, an `AUTH_REQUIRED` response triggers one refresh-and-replay, and quota, rate-limit, context-overflow and expired-session errors map to DSH's standard failure codes.
- **Settings panel**: shows the account, plan, quota windows, session expiry and available models, with refresh and logout actions (logout best-effort revokes the remote session).
- **Device signatures**: each DSH state directory gets an Ed25519 device key; requests are signed per Cherry Cloud's `cherry-device-signature-v2` scheme. The machine code is derived one-way from the system UUID; when no system UUID is readable (containers, minimal Linux systems), a random machine id is generated once and persisted as `machine-id` in the state directory, staying stable across restarts and upgrades.

## Requirements

- DeepSeek Harness `>=0.2.0-rc.1` (declared in `engines.dsh`)
- Node.js `>=20`
- A Cherry Studio account with Cherry Plus or account-provided quota
- A browser, either on the same machine as DSH or reaching a DSH running on a NAS / Docker / remote server (in the remote case, finish sign-in by pasting the callback URL into the panel)

## Install

Installing through the plugin marketplace is recommended (see below; it can be updated in place), or use a spec pinned to a full commit:

```sh
dsh plugin --profile web add github:RaneVale/dsh-cherry-plus#582811d912146edbe749f0cacb73d1250f32a580
```

You can also install without a commit (tracks the latest commit on the default branch, but the marketplace will not treat that copy as updatable):

```sh
dsh plugin --profile web add github:RaneVale/dsh-cherry-plus
```

Restart `dsh web` (or reopen DSH) to activate. Uninstall with:

```sh
dsh plugin --profile web remove dsh-cherry-plus
```

### Plugin marketplace and updates

This repository ships a DSH custom plugin index (format 1, every version pinned to a full-commit Git source):

`https://raw.githubusercontent.com/RaneVale/dsh-cherry-plus/main/market/index.json`

In DSH open **Plugins → Discover → Index sources → Add index source**, paste the address above, and search for `dsh-cherry-plus` / `Cherry Plus` (the index lists all historical versions: 1.0.0, 1.0.1, 1.0.2).

- **Install from the marketplace**: click **Install** on the Discover entry. The index installs from a Git spec pinned to a full 40-character commit (`git+https://github.com/RaneVale/dsh-cherry-plus.git#<commit>`), which is what makes it updatable from the marketplace.
- **Update from the marketplace**: after a new release is published here and `market/index.json` lists it, refresh Discover (the index is cached for about 10 minutes) and click **Update**; confirming removes the old copy and installs the new one, restoring the old copy if the update fails. Copies installed from the marketplace or from a full-commit spec keep updating there.
- **Update requirements**: DSH only updates a Git install pinned to a full 40-character commit. A copy installed with `dsh plugin add github:RaneVale/dsh-cherry-plus` (no commit pin) is not treated as updatable from the marketplace; uninstall it and reinstall through the marketplace or with a full-commit spec first.
- The plugin was also submitted to the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/28716) curated list (category `model`). That list's generated DSH marketplace index only lists plugins published on npm, so until an npm package is published this plugin is absent from that index and cannot be updated through it (use the custom index above for in-marketplace install and update).

For maintainers releasing a new version: bump `package.json` → commit → add the new commit to `versions` in `market/index.json` (descending SemVer, keeping old versions) → push.

## Usage

1. Start DSH Web, open **Settings** and select **Cherry Plus** in the sidebar.
2. Click **Log in to Cherry Plus**. Your browser opens `https://auth.cherryai.com.cn` (if the popup is blocked, the panel shows a clickable login link and a copy button).
3. Finish signing in to your Cherry account.
   - **DSH and browser on the same machine**: the browser returns to the callback page and shows "Cherry Plus 登录成功"; you can close it, and the DSH panel switches to the signed-in view with plan, quota and models.
   - **DSH on a NAS / Docker / remote server**: the browser is redirected to an unreachable `http://127.0.0.1:<port>/cloud-auth/callback?...` address (connection refused is expected). Copy the **full URL** from the address bar, paste it into the "登录后没有自动回到这里？" field in the Cherry Plus panel and click **完成登录** (or press Enter). The panel switches to signed in right away.
4. Pick a model under the **Cherry Plus** provider in DSH's model picker and chat.

> The login link is valid for about 10 minutes. Clicking "Cancel login" closes the callback port. Credentials live in the DSH state directory; on a NAS make sure `~/.dsh` (or `DSH_HOME`) is mounted on a persistent volume so container recreations do not require signing in again.

## Configuration

No configuration is required. Override settings on the `id: dsh-cherry-plus` row in your profile's `cordis.patch.yml`:

| Key | Default | Description |
| --- | --- | --- |
| `stateDir` | `$DSH_HOME/cherry-plus` (`~/.dsh/cherry-plus` by default) | Directory holding the device key and session; also overridable via `DSH_CHERRY_PLUS_STATE_DIR` |
| `clientVersion` | `2.2.12` | Cherry Studio client version announced when entering Cherry Cloud |

## Credentials and privacy

- The device private key and session tokens are stored only in `credentials.json` (mode 0600) inside the local state directory and are never sent anywhere except Cherry Cloud's official origins (`cloud.cherryai.com.cn` / `cloud.cherryai.com`).
- The plugin never reads Cherry Studio's local configuration. Sign-in uses Cherry's official `@cherryinternal/accounts-portal` SDK with OAuth + PKCE, and the device identity is generated independently by this plugin.
- The browser panel talks to the plugin over local HTTP routes that require the custom `x-dsh-cherry-plus: 1` header and reject cross-site `Origin`s, so other web pages cannot read status or trigger login/logout.
- Logout clears local state first and then best-effort calls `DELETE /api/v1/product-sessions/current` to revoke the remote session.

## How it works

- The settings page (`client/client.js`) is a hand-written lazy CJS browser module mounted through the `settings.section` slot.
- The backend (`src/`) registers an `LlmAdapter` with DSH's LLM service under the provider ID `cherry-plus` and serves local `/dsh-cherry-plus/api/*` endpoints through `webServer`.
- The cloud client implements device signatures, session refresh and replay, a model catalog cache (60 s TTL, synced after sign-in), and translation from both the OpenAI and Anthropic streaming protocols into DSH's `StreamChunk` protocol.

## Development and tests

```sh
npm install
npm test                # unit tests: signatures, callback, routes, cloud client, protocol translation (25 tests)
npm run check:client    # smoke check of the browser bundle
```

Tests never touch the real Cherry Cloud: `test/cloud.test.mjs` runs a local HTTP mock that verifies every request's device signature, `test/auth.test.mjs` covers both the automatic callback and the pasted-callback flow with a fake account SDK, and `test/routes.test.mjs` covers the plugin HTTP routes.

## Troubleshooting

- **Login says it cannot reach the Cherry Plus sign-in service**: make sure the environment running DSH can reach `https://config.cherry-ai.com` and `https://auth.cherryai.com.cn`. If `HTTP_PROXY` / `HTTPS_PROXY` is set in the environment where DSH runs, DSH routes its own network requests through that proxy; make sure it works and allows Cherry's domains.
- **The browser does not open**: allow popups for the DSH page, or copy the login link shown in the panel into a browser; with a local DSH the callback still returns to the loopback port.
- **After signing in the browser shows "This site can't be reached" for 127.0.0.1**: expected when DSH runs on a NAS, in Docker or on a remote machine. Copy the full URL from the address bar (including `code` and `state`) and paste it into the panel's input, then click "完成登录".
- **`system machine id not found` on a NAS / Docker**: update to 1.0.2 or later. When no system UUID is readable the plugin creates a stable `machine-id` in the state directory, so it no longer depends on the host's DMI / `machine-id`.
- **The panel says signed out although a credentials file exists**: the session expired or was revoked server-side; simply sign in again.

## License

MIT © RaneVale
