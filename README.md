# Halo — A personal AI assistant

English · [简体中文](README.zh-CN.md)

Halo is a personal AI assistant built on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). Conversations, tasks, and schedules stay on your own machine, and you choose the model. Delegate research, file analysis, and routine work to Halo, then use your browser to track progress, handle approvals, and receive results.

[Quick start](#quick-start) · [What you can do](#what-you-can-do) · [Models and providers](#models-and-providers) · [Deployment and backups](#deployment-and-backups) · [Development](#development)

## What you can do

| What you want to do | What Halo provides |
| --- | --- |
| Discuss a task and refine your instructions | Streaming conversations, instructions updated during execution, model and reasoning-level selection, and conversation and task history |
| Research public information | Native web search, source reading, and Markdown reports with sources |
| Understand a file | PDF, Word, text, code, and image attachments; analysis of PDF charts and scanned pages, depending on model capabilities |
| Work with local files and commands | Read, edit, and write files, run shell commands, and inspect tool calls and their results |
| Advance independent tasks at the same time | Delegate research and attachment analysis to foreground or background subagents with isolated context, then combine their results |
| Organize information from your services | Read authorized GitHub repositories and issues, Gmail messages and threads, Google calendars and events, Google Drive, Docs, and Sheets, Figma files, nodes, comments, and rendered node images, Slack channels, history, threads, and message search, and Feishu cloud docs, wikis, and chat messages; optionally draft and send plain-text Gmail messages or execute Drive/Docs/Sheets/Figma/Slack/Feishu write actions after explicit per-call approval |
| Receive regular updates | One-time, daily, weekly, and monthly schedules using local time, immediate trial runs, pausing and editing, and delivery to the built-in inbox |
| Continue working later | Persistent conversations, approvals, and task state, plus editable personality and long-term memory |

## Quick start

### Run from source

You need **Node.js 24+** and npm. Run Halo locally or in a protected private environment:

```sh
git clone https://github.com/mingo-liu/halo.git
cd halo
test -e .env || cp .env.example .env
npm ci
npm run build
npm start
```

The commands above preserve any existing `.env` file. Open <http://127.0.0.1:8788>, then:

1. Go to **Settings → Models and providers**, choose a provider, enter an API key or complete account sign-in, and click **Connect provider**.
2. Choose a model under **Model selection** and click **Apply model**. **Test connection** sends a short request and uses a small amount of your quota.
3. Start a conversation, upload a file, and try: “Summarize this document in one page and list the questions that need my confirmation.”

To explore the interface and task workflow, set `HALO_DEMO=1` in `.env` before starting. Demo mode does not call real models and cannot verify actual web search or PDF visual analysis capabilities.

To stop a service started with `npm start` or `npm run dev`, press `Ctrl+C` in its terminal.

### Use Docker Compose

The repository includes a Compose configuration for Halo and Caddy, which handles HTTPS and request forwarding. You need Docker Compose and ports 80 and 443 available on the host. After cloning the repository, run from its root:

```sh
docker compose up -d --build
```

The image contains the compiled web assets and server runtime. Install all dependencies when building from source because the frontend libraries are development dependencies. Compose waits for Halo's HTTP health check before starting Caddy. Use `docker compose ps` to check service health.

Local deployment does not require a domain of your own. With `HALO_DOMAIN` unset, open <https://halo.localhost> on the machine running Docker, then follow the steps above to connect a model. Local HTTPS requires trusting Caddy's root certificate on the host or in your browser. See [Caddy's local HTTPS documentation](https://caddyserver.com/docs/automatic-https#local-https).

To use a custom domain, set the following in `.env` at the repository root:

```dotenv
HALO_DOMAIN=halo.example.com
```

Point the domain to the host, make ports 80 and 443 externally accessible, then run the startup command above and visit `https://halo.example.com`.

Stop the services with `docker compose stop` and start them again with `docker compose start`.

**Halo currently has no web login authentication.** Configure access control at the reverse proxy before exposing it publicly; HTTPS alone does not restrict who can connect. The application can read and write files and run commands, so grant access only to trusted users.

The bundled Caddyfile includes commented examples for basic_auth and forward_auth. Configure one before remote use.

For Docker deployment, backups, and recovery, see the [deployment and backup guide](DEPLOYMENT.md).

## Getting started

The left navigation contains conversations, tasks, the inbox, automations, and settings. Use conversations to give instructions, the tasks page to inspect execution records, and the inbox to review results and pending approvals. For long tasks, the task details show the latest messages. Once the task ends, choose **Load earlier messages** to review older steps. If the final details fail to load, Halo retries transient errors twice. **Reload task details** fetches the result again without running the task again.

The inbox keeps follow-ups awaiting review on the first page even after you mark them as read. Other notifications appear in pages of 200. Choose **Load earlier events** to see older notifications. The badge includes unread notifications across all pages and pending approvals.

Choose **Settings → General → Interface language** to switch between Simplified Chinese and English. Connector status messages, validation errors and scheduled run times follow the interface language. Schedules keep their configured time zone.

Halo loads Markdown rendering, secondary pages and English translations on demand. Code blocks highlight Bash, CSS, diff, Go, JavaScript, JSON, Python, SQL, TypeScript, XML/HTML and YAML. Other languages remain available as plain code with copy and download controls.

In **Settings → General**, you can switch the response language back to its saved value before closing settings. Choose **Not set** to clear the preference. This leaves the interface language unchanged.

### Research and background tasks

Give a specific request, for example:

> Research Obsidian, Notion, and Logseq in the background. Prioritize official documentation, compare offline use, data export, and syncing, and give me a report with sources when you finish.

Halo can delegate independent work to subagents. Foreground subagent results contribute to the current response; background subagents deliver results when they finish. Each parent task can create up to three subagents. Subagents cannot write local files, run commands, delegate further, or directly read Gmail or Google Calendar.

### Scheduled delivery

Ask in chat to “remind me to call John in 30 minutes” or “summarize my email every weekday at 9 am”. In **Automations**, filter reminders, agent tasks and watches by type or status. Schedules support editing, pausing, cancelling, previewing upcoming dates and viewing dispatch history. New plans automatically use the browser’s time zone. Existing plans retain their original schedule. Weekdays include holidays. Missing monthly dates and nonexistent local times are skipped. A repeated local time runs once.

Relative schedule times and watch deadlines accept positive whole units up to 365 days. Retrying a task keeps the original message time as the starting point. Use an explicit date for longer intervals.

Reminders go directly to the inbox without model calls at delivery. Snoozing a notification leaves its recurring plan unchanged. Agent tasks use a model and may incur charges. Recurring agent plans proposed in chat stay pending when you save edits. Choose **Enable** in Automations to activate it. Try **Run now** to check source permissions. Cancelling a plan stops future dispatches only.

Keep Halo running. After downtime, one-time reminders arrive late. One-time agent tasks over 24 hours late are reported as missed. Recurring schedules catch up at most once within the last 24 hours. To receive generic inbox alerts while the page is closed, enable **Settings → General → Device notifications** on each trusted device with Web Push support over HTTPS or localhost. Push requires outbound access to the browser's push service. The inbox remains available if delivery fails. Push subscriptions and signing keys are stored in the database, so protect backups.

Retrying a failed or cancelled scheduled task or trial keeps its scheduled context and delivers the new result to the inbox. New scheduled tasks and trials keep their original time zone on retry, even if you delete the plan. The retry has no access to long-term memory or email drafting tools.

Expand an automation to open **History**. Schedules show up to 100 recent dispatches, with the linked task status when available. A dispatched task can still fail. Watches show changes and check problems, with older events available on demand.

### Follow-ups

Ask Halo in chat to follow a goal, for example “Every Sunday at 8 pm, ask how many chapters I read this week.” Review and enable the draft under **Automations → Follow-ups**. Each goal uses one source.

- **Check in with me** works without a connector or model. Choose a one-time or recurring question and answer it in the inbox. Halo schedules the next check-in only when you choose **Continue**. A missed check-in arrives once after restart.
- **Gmail** checks a sent thread for new replies and a deadline using metadata only. Continue with a new deadline after expiry.
- **GitHub** checks one Issue for closure or reopening, with an optional deadline. A closed Issue may still need your review.
- **Google Calendar** checks a single event instance for time changes, cancellation or end. A cancelled or ended meeting cannot be followed further.

External checks use the same account, read permission and polling rules as watches. Checks pause during review. Continuing compares the latest state with the previous round. Changes that reverted in between may be missed. Marking a notification as read leaves the goal open. Progress notes stay in the follow-up history and data export. Continuing in chat only prepares editable text. No follow-up sends mail or performs external writes.

### Proactive watches

Ask Halo in chat to watch a specific target, then review and enable the draft under **Automations → Watches**. Halo monitors targets without model calls or external writes:
- **Gmail thread reply / deadline**: reads only thread metadata (`id`, `threadId`, `internalDate`, `labelIds`, `From`), never message bodies, attachments, or snippets.
- **GitHub Issue state**: reads only the Issue resource ID, number, and `open`/`closed` state using conditional requests (`ETag`), excluding pull requests.
- **Google Calendar single event instance**: reads only status, title, and start/end times for a single event or expanded recurring instance.

Checks run on a configurable interval (5, 15, 30, or 60 minutes; default 15 minutes) only while the service is connected, its permission under **Settings → Permissions** is set to **Allow**, and the watch has been explicitly enabled. Chat proposals (`propose_watch`) always start as pending drafts and make no network calls until you confirm them. Switching permission to **Ask** or **Deny**, disconnecting, or changing accounts immediately blocks active watches without replaying old targets.

If GitHub rejects a refresh token, Halo blocks the affected watch. Reconnect GitHub and enable the watch again. Halo logs a warning when it skips a corrupt watch or event in a list. A data export stops on a corrupt record. A complete NDJSON export ends with an `end` record containing `"completed":true`.

During downtime, Halo skips missed polls and performs a single latest check on recovery (merging late Gmail replies instead of issuing a false timeout). Full backups (`npm run backup`) automatically quarantine active watches in the snapshot to **Paused** so restoring an older backup never replays historical alerts before you review them. Cancelling a watch stops checks while keeping history; deleting removes the watch, its event history, and pending push deliveries (read events older than 90 days are pruned automatically). Watch notifications appear in the inbox and can prefill an editable draft in the main conversation via **Continue in chat** without auto-sending.

### Read approvals

Under **Settings → Permissions**, choose **Allow**, **Ask every time**, or **Deny** separately for public web search, GitHub, Gmail, Google Calendar, Google Drive, Google Docs, Google Sheets, Figma, Slack, and Feishu. Public web search is allowed by default; reads from private services require approval each time by default, and external write tools (Drive, Docs, Sheets, Figma comments, Slack messages, and Feishu messages) always require explicit one-shot approval per call in a user-initiated main conversation even when reads are allowed, and are blocked when set to **Deny**.

When approval is needed, open the **Approvals** tab in the right-hand assistant panel or click **View approvals** in the conversation. On narrow screens, use the panel button in the top-right corner. Review the scope, then choose **Allow reading** or **Reject**. Approval applies only to that read, and its status is retained. The **Activity** tab shows the execution plan and conversation activity.

Approval cards show the scope and status directly, with raw arguments and other information under **Details**. Email subjects and senders are reused only from information already saved in the current task. Halo does not read Gmail in advance just to populate an approval card.

When you correct a running task, Halo keeps earlier approval decisions in its history. A rejection from an earlier revision does not block automatic recovery from a temporary model error in the corrected task.

Tasks waiting for approval free an execution slot so other conversations and scheduled tasks can run. Halo saves the decision and resumes the task when a slot is available. Active tasks, pending access requests, and drafts awaiting review or sending remain visible alongside recent history.

## Models and providers

Manage model credentials and the default model under **Settings → Models and providers**. Halo does not read provider API keys from environment variables or automatically discover local cloud credentials.

| Connection method | Services |
| --- | --- |
| API key or cloud platform configuration | OpenAI, Anthropic, Google, DeepSeek, Azure, Bedrock, Vertex, Cloudflare, OpenRouter, Kimi, MiniMax, Qwen, Z.AI, MiMo, and others |
| Account sign-in | Continue with ChatGPT, plus compatible sign-in methods supported by Pi AI for Copilot, Kimi Code, Meta, xAI, and others |
| Custom endpoint | Ollama, vLLM, LM Studio, and other OpenAI-compatible services |

After connecting, click **Apply model**, then verify with **Test connection**. **Configured** means only that authentication information has been saved. Click the model name next to the chat input to switch between models from connected services and adjust the reasoning level supported by the selected model.

<details>
<summary>Connections, authorization, and model catalogs</summary>

- Search providers by name or ID. Searching and browsing do not change the default model. A shared connection wizard handles API keys, cloud credentials, and account authorization. Azure requires an endpoint; Bedrock requires a region. Follow the interface prompts for other fields.
- Account sign-in displays an authorization link or device code. Prompts and progress follow the interface language; authorization codes, model IDs, and callback URLs remain unchanged. If a remote or Docker instance cannot receive a local callback, paste the full callback URL as prompted or choose device authorization if the service supports it.
- The ChatGPT authorization result page shows validation, saving, and connection status without sending authorization codes or tokens. You still need to select and test a model after connecting. Leaving the provider, closing settings, canceling, a timeout, or a service restart ends an unfinished sign-in.
- **Refresh model catalog** retrieves the latest options. After ChatGPT sign-in, the first load retrieves the account-specific catalog; subsequent loads prefer the saved catalog. Retry manually if retrieval fails. A refresh failure does not automatically switch providers or fall back to a paid API key.
- Each provider stores one current authentication method, and multiple providers can be connected at once. Credentials cannot be replaced or deleted while active tasks depend on that provider.
- Changing the default model affects only new tasks. Queued tasks, automatic retries, restart recovery, and subagents use their saved model and tool-model selections. Scheduled tasks save the current selection when each run is created.
- Search and PDF tools use the task model by default. For a separate provider or model, select a compatible model under **Model selection** and click **Use for search and PDF tools**. This provider receives search requests and PDFs approved for upload. Choose **Use task model for tools** to clear the override. OAuth connections are ineligible. The provider must support the requested Responses API feature. Halo does not automatically try other services.
- Custom endpoints require a name, full API base URL, protocol, model IDs, image capability, and output budget. You can leave the key blank for a local service without authentication. Missing pricing data is not treated as a real free allowance.

</details>

<details>
<summary>Account sign-in scope and credential storage</summary>

- OpenAI supports API keys and **Continue with ChatGPT**. The ChatGPT integration uses the public Responses API, PKCE, a stable installation identifier, signed identity-token validation, and an account-specific model catalog. See [OpenAI's open-source and locally hosted integration documentation](https://developers.openai.com/siwc/token-sharing-open-source) for eligibility; paid or remotely hosted deployments require a separate check of the applicable conditions.
- Copilot, Kimi Code, Meta, and xAI use compatible sign-in provided by Pi AI. Third-party client support, permissions, and quotas are determined by each provider. OAuth for OpenRouter and Radius connects an account and does not imply access to subscription quotas. Some Coding Plan or Token Plan services use plan-specific API keys.
- Anthropic uses API keys or supported cloud platforms. Under [Anthropic's authentication and credential-use rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use), Halo does not offer Claude.ai subscription sign-in or environment-variable inputs for Claude OAuth or bearer tokens.

Keys, OAuth credentials, and provider configuration are encrypted with `connector.key` and stored in `app.sqlite`. A full backup must include both the database and the key. Web exports of application data exclude these credentials. Disconnecting removes only Halo's local credentials; revoke authorization in the provider's account settings when needed.

</details>

## Third-party connections

Authorize services under **Settings → Connections**. When using a different domain, hostname, or port, set `HALO_ORIGIN` to the actual browser-facing address. Use HTTPS for remote deployments.

Halo limits connector API JSON responses to 5 MiB and OAuth responses to 256 KiB, with up to 64 levels of nesting. If a response exceeds these limits, try a smaller range or a more specific query.

### GitHub

Click **Connect**, then follow GitHub's prompts to create a private app, choose repositories, and authorize access. There is no need to create a token manually or enter client secrets. The app requests only **Metadata: Read-only** and **Issues: Read-only**, with webhooks disabled.

<details>
<summary>Use your own GitHub App</summary>

1. Configure the permissions above in [GitHub App settings](https://github.com/settings/apps/new), keep access-token expiration enabled, and install the app on the required repositories.
2. Set the callback URL to `HALO_ORIGIN` plus `/api/connectors/github/oauth/callback`.
3. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in `.env`, restart, and connect. Use the Client ID and Client Secret, not the App ID or private key. Environment variables take precedence over automatically registered configuration.

The GitHub App callback URL must match `HALO_ORIGIN`. If you change the domain used to access Halo, update the app callback URL and configure the app through the environment variables above.

</details>

### Google Workspace (Gmail, Calendar, Drive, Docs, and Sheets)

Each workspace connects to one Google account, with Gmail read, optional Gmail send, Google Calendar, Google Drive, Google Docs, and Google Sheets enabled separately through incremental OAuth. Supported operations include email search and reading, optional plain-text email drafting and sending after explicit human approval in the authorized browser, listing calendars and querying events, searching/reading/creating/updating Drive files and folders, reading/creating/appending/replacing text in Google Docs, and reading/creating/updating/appending Google Sheets ranges. Permanent deletion, trashing, email attachments, and modifying calendar events are not supported. All external write operations in Drive, Docs, and Sheets are restricted to user-initiated main conversations and require explicit one-shot approval per call.

Halo prefers plain text for Gmail messages. For HTML-only messages, it extracts text from the first 1 MiB of decoded HTML across all inline parts. The tool reports `truncated: true` when it reaches the limit and more HTML remains. Pagination covers the extracted text.

1. Enable the APIs you plan to use in [Google Cloud Console](https://console.cloud.google.com/) (**Gmail API**, **Google Calendar API**, **Google Drive API**, **Google Docs API**, and **Google Sheets API**) and configure the OAuth consent screen. Add test users when using External Testing mode.
2. Configure the scopes needed for the services you enable: `openid`, `email`, `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/calendar.calendarlist.readonly`, `https://www.googleapis.com/auth/calendar.events.readonly`, `https://www.googleapis.com/auth/drive`, `https://www.googleapis.com/auth/documents`, and `https://www.googleapis.com/auth/spreadsheets`. Add `https://www.googleapis.com/auth/gmail.send` as well if you plan to enable Gmail sending.
3. Create a **Web application** OAuth client with a callback URL of `HALO_ORIGIN` plus `/api/connectors/google/oauth/callback`.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, restart, and connect. Authorize additional Google services incrementally with the same account when needed.

If Google temporarily fails to revoke access, Halo disables all Google services locally. Choose **Retry Google revocation** in the connector list to try again, even after a restart. Halo never retries revocation automatically.

If Halo cannot read the saved Google credential, **Revoke full Google authorization** disconnects all Google services locally and warns that revocation is unconfirmed. Check your Google Account settings and remove access there if needed.

Read results are sent to the current model service. Disconnect all Google services (or revoke the full Google authorization) before switching Google accounts. In Testing mode, refresh tokens usually expire after seven days. Before a public launch, check [OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration) and [Google Workspace OAuth scope verification requirements](https://developers.google.com/workspace/gmail/api/auth/scopes).

### Figma

Connect a Figma account via OAuth 2.0 to inspect summarized file structures and node subtrees, list comments, export PNG/SVG node images, and post comments or replies after explicit one-shot approval.

1. Create an OAuth app in [Figma Developer Apps](https://www.figma.com/developers/apps) and set the callback URL to `HALO_ORIGIN` plus `/api/connectors/figma/oauth/callback`.
2. Configure these granular scopes: `current_user:read`, `file_content:read`, `file_comments:read`, and `file_comments:write`.
3. Set `FIGMA_CLIENT_ID` and `FIGMA_CLIENT_SECRET` in `.env`, restart, and connect under **Settings → Connections**.

Figma file and node responses are structurally summarized and bounded before being returned to the model. Posting comments (`figma__post_comment`) is restricted to user-initiated main conversations and always requires explicit per-call approval even when Figma reads are set to **Allow**.

### Slack

Connect a Slack workspace via Slack OAuth v2 to list channels, read channel history and thread replies, search messages, and send messages after explicit one-shot approval.

1. Ensure `HALO_ORIGIN` is configured with an **HTTPS** URL (Slack OAuth v2 requires HTTPS redirect URLs; for local Docker Compose, Caddy provides `https://halo.localhost` by default).
2. Create an app at [Slack API Apps](https://api.slack.com/apps), open **OAuth & Permissions**, and add `<HALO_ORIGIN>/api/connectors/slack/oauth/callback` under **Redirect URLs**.
3. Under **User Token Scopes**, add: `channels:read`, `groups:read`, `im:read`, `mpim:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `search:read`, `chat:write`, and `users:read`.
4. Copy the **Client ID** and **Client Secret** from **Basic Information** into `.env` as `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`, restart Halo, and click **Connect** under **Settings → Connections**.

Both rotating user tokens (with automatic refresh) and non-expiring user tokens are supported. Read results are sent to the current model service. Sending messages (`slack__send_message`) is only allowed in user-initiated main conversations and always requires explicit per-call approval.

### Feishu (China — `open.feishu.cn`)

Connect a Feishu China (`open.feishu.cn`) user account via OAuth 2.0 with PKCE to search and read cloud documents, browse wiki spaces and nodes, list chats and read chat messages, and send text messages after explicit per-call user approval.

1. Create a custom app in the [Feishu Open Platform](https://open.feishu.cn/app) (`open.feishu.cn`).
2. Under **Security Settings → Redirect URLs**, add `HALO_ORIGIN` plus `/api/connectors/feishu/oauth/callback` (for local development, `http://127.0.0.1:8788/api/connectors/feishu/oauth/callback`).
3. Enable user-identity scopes for the app: `offline_access`, `contact:user.base:readonly`, `drive:drive:readonly`, `docx:document:readonly`, `wiki:wiki:readonly`, `im:chat:readonly`, `im:message:readonly`, `im:message.p2p_msg:get_as_user`, `im:message.group_msg:get_as_user`, `im:message`, and `im:message.send_as_user`, then publish the app version.
4. Set `FEISHU_APP_ID` and `FEISHU_APP_SECRET` in `.env`, restart Halo, and connect under **Settings → Connections**.

Feishu refresh tokens are single-use and rotated automatically on the server. Read results are sent to the current model service. Sending Feishu messages is restricted to user-initiated main conversations and always requires explicit per-call approval in Halo.

## Personality and long-term memory

On first start, Halo creates the following files in `~/.halo/workspace/`, preserving any existing files. Edit them under **Settings → Personality and memory**. Changes are saved automatically when you close settings and take effect for the next applicable task.

| File | Purpose | Size limit |
| --- | --- | --- |
| `SOUL.md` | Personality, values, and communication style; built-in rules, current instructions, and explicit preferences take precedence | 8 KiB |
| `MEMORY.md` | Hot long-term facts, strong preferences, and standing rules (recommended soft target: 4–8 KiB) | 32 KiB |
| `memories/<topic>.md` | Cold topic-scoped memory files retrieved on demand via `search_memory` and `read_memory` | 32 KiB per file |

Ask Halo to remember, correct, or forget an entry (optionally in a topic file under `memories/`). Regular conversations load `MEMORY.md` and topic summaries, and can search or read topic files on demand; scheduled tasks load only `SOUL.md` and have no memory tools. Subagents receive background through their task instructions. Retries and restart recovery reuse the task's initial snapshot. Memory content does not grant permission to perform operations. Recent memory edits are tracked with conflict-safe one-click undo in **Settings → Personality and memory**.

Optional background memory extraction is off by default for all workspaces. Enable **Automatically extract long-term memories** under **Settings → Personality and memory** to incrementally extract clear preferences and decisions (and evidence-backed updates to auto-extracted entries) from idle private conversations (`main` and `chat`). Automatic extraction never modifies `SOUL.md`, deletes entries, or overwrites manually edited, pinned, or user-confirmed entries. When `MEMORY.md` exceeds its 8 KiB soft target (or periodically after accumulated automatic writes), Halo runs authority-ranked consolidation that merges duplicate automatic entries and demotes eligible unpinned automatic details to `memories/archive.md` using a multi-file write journal with batch undo and explicit uncertain-batch resolution. Forgetting a memory removes it from new snapshots and search and suppresses re-extraction from its known source spans; original chat transcripts, task snapshots, and revision history retain their own lifecycle.

When extraction exceeds the estimated input budget, Halo drops optional context first. In settings, retry a paused batch or skip its remaining work. Skipping retains saved memories and lets later batches proceed.

For manual edits, use regular UTF-8 files and retain the `## Memories` heading in `MEMORY.md`. If a conflict occurs, review the latest contents. When resolving an uncertain batch, refresh and review it again if any file has changed since opening settings. If a tool write has an uncertain outcome, inspect the file before continuing in a new task.

Full backups include both files. Under **Settings → Data management**, `halo-memory.json` exports and imports response preferences; it does not contain the contents of `SOUL.md` or `MEMORY.md`. Download task reports as Markdown from task details. Resetting the workspace preserves workspace files. Editing or deleting memories does not remove existing conversations or task snapshots.

## Configuration

Local `npm start` and `npm run dev` commands read `.env` from the repository root. Restart after changing it. Configure model credentials through the web interface rather than `.env`.

| Variable | Default or purpose |
| --- | --- |
| `HALO_HOST` | Listening address; `127.0.0.1` by default, `0.0.0.0` in the container |
| `HALO_PORT` | HTTP port; `8788` by default |
| `HALO_DATA_DIR` | Data directory; `data/` in the repository by default, `/data` in the container |
| `HALO_SANDBOX_CONFIG` | Optional path to server-owned JSON for the SRT approval policy |
| `HALO_ORIGIN` | Browser-facing address used for third-party authorization callbacks; the default local address is `http://127.0.0.1:8788` |
| `HALO_MAX_ACTIVE_RUNS` | Maximum concurrent tasks; `2` by default, from `1` to `8` |
| `HALO_DEMO` | Set to `1` to enable demo mode; `0` by default |
| `TZ` | Server time zone; follows the system by default, for example `Asia/Singapore`. Each schedule has its own time zone |
| `HALO_DOMAIN` | Domain used by Compose; `halo.localhost` by default |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | Optional; set both when using your own GitHub App |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Web OAuth client credentials for Google services |
| `FIGMA_CLIENT_ID` / `FIGMA_CLIENT_SECRET` | Optional; OAuth 2.0 client credentials for Figma |
| `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | Optional; OAuth v2 client credentials for Slack (requires an HTTPS `HALO_ORIGIN`) |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | Optional; App OAuth credentials for Feishu China (`open.feishu.cn`) |

Compose explicitly passes a subset of these variables. See [compose.yaml](compose.yaml) for the complete configuration. Keep client secrets on the server and out of Git.

Without a policy file, Halo defaults to Full mode with a fixed workspace and no sandbox network access. Set `HALO_SANDBOX_CONFIG` to a JSON file to set the initial mode and the resource lists for both modes. For Compose, bind-mount the config read-only and use paths as seen inside the service container.

```json
{
  "mode": "manual",
  "manual": { "writePaths": ["/srv/shared/notes.md"], "domains": ["registry.npmjs.org:443"] },
  "full": { "writePaths": [], "domains": [] }
}
```

Manual runs offline workspace operations directly in SRT. The Manual lists name existing regular files and exact host/port pairs that may be approved for one invocation. To declare these resources for `bash`, use `sandbox.writePaths` and `sandbox.domains`. Manual also asks before public Web tool calls. Full grants configured files to write, edit and bash without approval. Only bash receives network grants. The read tool receives neither external file nor network grants. Destinations exclude localhost and its subdomains. Halo warns and skips missing or hard-linked files. Restart after restoring a file skipped at startup. Connector and cloud PDF approvals apply outside SRT in both modes.

Choose Manual or Full in **Settings → Execution security**. Halo saves the choice immediately and uses it for new tasks, including after restart. Queued, running, and waiting tasks keep their original mode. The page also shows SRT status, the working directory, and the configured SRT network destinations for the active mode.

Gmail send authorization and local coding tools can be used in the same instance. SRT isolates Halo's credential files and loopback service from local tools. Sending a Gmail draft still requires approval in the authorized browser.

If direct Node.js connections to OpenAI frequently time out or disconnect and your system already has an HTTPS proxy, set `NODE_OPTIONS=--use-env-proxy` and the same `HTTPS_PROXY` in your local `.env`. This option requires Node.js 24.5+. If a lowercase `https_proxy` already exists, update that variable instead. Use `NO_PROXY` or an existing `no_proxy` to keep direct connections to local model endpoints.

## Security and limitations

- **Access control**: Halo has no built-in web login. Native execution listens only on the local machine by default; Compose exposes the service through Caddy. Configure access control for remote use.
- **Local tool sandbox.** Pi Durable's `read`, `write`, `edit`, and `bash` run in Anthropic SRT, including when Halo runs in Docker. They use `~/.halo/workspace/` as the working directory. Outbound access is disabled by default and follows the deployment policy. The sandbox blocks access to Halo's data directory, `SOUL.md`, `MEMORY.md`, and `memories/`. Local tools are unavailable if the SRT startup check fails. Native macOS uses Seatbelt and requires `ripgrep`. Linux requires `bubblewrap`, `socat`, and `ripgrep`; the service image includes them. The Docker host must allow bubblewrap to create its namespaces inside the service container.
- **Data boundaries**: Self-hosting keeps application state on your machine. Cloud models still receive conversations and the materials used by tasks. Encrypted connection credentials do not mean that the database, attachments, or entire workspace are encrypted.
- **Recovery boundaries**: Conversations, approvals, and task state are persisted. Recovery reuses receipts for completed operations. If a file write or command has an uncertain outcome, automatic replay stops; verify the result before starting a task manually.
- **Capabilities**: GitHub and Google Calendar connections are read-only; Gmail supports optional plain-text sending after explicit user approval of each draft in the authorized browser; Google Drive, Google Docs, Google Sheets, Figma, Slack, and Feishu support read operations (including Figma node image exports) and non-destructive write operations that always require explicit one-shot approval per call in user-initiated main conversations. Search, image understanding, and PDF visual analysis depend on model capabilities. Subagents have their own tool restrictions, and scheduled tasks cannot modify long-term memory or perform external writes.

## Deployment and backups

| Data | Local execution | Docker Compose |
| --- | --- | --- |
| Application databases, execution history, and connection key | `data/`, configurable with `HALO_DATA_DIR` | `halo-data` volume mounted at `/data` |
| Agent files, personality, and memory | `~/.halo/workspace/` | `halo-workspace` volume mounted at `/home/node/.halo/workspace` |

Stop Halo before making a local backup, then run from the repository root:

```sh
npm run backup -- ./backups
```

Each snapshot includes `app.sqlite`, `pi.sqlite`, the connection key `connector.key` if present, and `workspace/` if present. Back up deployment configuration such as `.env`, files outside the workspace, and external files targeted by symbolic links separately. Web data exports do not replace full backups.

Schema version 14 indexes inbox history and unread notifications. It fills in missing time zones for older scheduled tasks and trials from plans that still exist. Stop Halo and make a full backup before upgrading. Earlier releases cannot open the upgraded database.

Schema version 13 adds follow-ups, rounds, events and request receipts. Stop Halo and make a full backup before upgrading. Older releases cannot open the upgraded database. Backups pause waiting follow-ups and their checks. Review them before resuming after restore.

Schema version 11 creates the mail draft table and dispatch index during migration and preserves existing drafts. Back up before upgrading. Older Halo releases cannot open a version 11 database.

Schema version 10 adds indexes for task history, attachments, approvals, artifacts, delivery retries, inbox items and tool budgets. The workspace refreshes every 15 seconds while idle and every 3.2 seconds during active runs. On the Automations page, the list refreshes every 3.5 seconds and other workspace data every 15 seconds. Live run updates still stream directly to the conversation.

The schema version 9 upgrade checks existing SQLite foreign keys. It clears broken optional links to previous runs or attachment inputs and moves records with missing required parents into `orphaned_v9_<table>` tables in `app.sqlite`. These records remain in full backups for manual recovery and are excluded from normal execution and web exports.

If a workspace reset is interrupted before it commits, the next startup or backup command restores the previous databases and connection key together. After the reset commits, Halo keeps the new workspace and finishes cleaning up the staged files. If the reset record is invalid or a `.reset-*` directory has no matching record, Halo preserves the files and reports their location for manual recovery.

Stop the service before restoring both databases, the connection key, and the workspace from the same snapshot. **Do not run `docker compose down -v`; it deletes data volumes.** See [DEPLOYMENT.md](DEPLOYMENT.md) for container backup and recovery procedures.

## Development

The stack is Node.js 24+, TypeScript, Fastify, SQLite, React, and Vite. After installing dependencies, start the server and frontend in two separate terminals:

```sh
npm run dev
```

```sh
npm run dev:web
```

Open the address printed by Vite to access the development interface. Vite uses React Fast Refresh to preserve component state during compatible edits. Use temporary data directories, fake providers, or demo mode for development checks to avoid affecting real data or calling real models.

Halo uses Pi Durable, Pi AI, Pi Schema, and Chord. See [package.json](package.json) and [package-lock.json](package-lock.json) for the dependency versions.

| Command | Purpose |
| --- | --- |
| `npm ci` | Install dependencies from the lockfile |
| `npm run lint` | Run Oxlint checks for React Hooks and common errors |
| `npm run check` | Run lint and check TypeScript projects for server, browser and tests |
| `npm test` | Run all tests |
| `node --test test/<name>.test.ts` | Run a specific test file |
| `npm run build` | Run all static checks and build the frontend |
| `npm start` | Start the service, serving the API and built frontend |
| `npm run backup -- ./backups` | Create a full snapshot after stopping the service |

### Repository structure

| Path | Contents |
| --- | --- |
| `apps/server/agent/` | Agent execution, tools, subagents, and workspace memory |
| `apps/server/models/` | Model providers, authentication, catalogs, and capability adapters |
| `apps/server/connectors/` | GitHub, Google, Figma, Slack, and Feishu authorization and MCP servers, with shared credential encryption |
| `apps/server/storage/`, `apps/server/attachments/` | Persistence, backups, and attachment processing |
| `apps/web/app/`, `apps/web/conversation/` | Workspace layout, conversations, and conversation components |
| `apps/web/pages/`, `apps/web/settings/` | Tasks, inbox, schedules, and settings |
| `apps/web/shared/`, `apps/web/i18n/`, `apps/web/speech/` | API client, shared UI, localization, and speech input |
| `packages/contracts/` | Shared frontend and backend types and validation schemas |
| `test/` | Node.js tests and fixtures |

See [AGENTS.md](AGENTS.md) for development guidelines.

## Acknowledgments

Halo's agent execution and model integrations are built on the [Pi](https://github.com/earendil-works/pi) ecosystem.
