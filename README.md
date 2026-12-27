# AgentVillage

**Website: [agentvillage.sh](https://agentvillage.sh/)** · Agent Village, the multi-agent scaffold for communities, by [Edge Research](https://research.edgecity.live/).

AgentVillage is a public skills package and onboarding toolkit for personal community agents. It began with **Edge City India 2026**, which ran October 11 to November 1 in Mandrem, Goa and has ended. India references remain historical background; they do not establish current availability or residents' current plans. Discovery uses Index Network, with calendar and directory tools through EdgeOS.

The historical `edge-esmeralda` archive remains in source but is no longer installed; normal upgrades remove its managed skill directory. On a box that names no other community, brief scripts still use Mandrem weather and Asia/Kolkata day boundaries; these historical defaults do not establish the resident's current location ([another community's zone and weather place](docs/deployment.md)). Covered post-event jobs and automatic welcome seeding now require explicit per-job operator opt-in after India ended; legacy cron flags do not grant it. New covered jobs are installed paused. See [post-event job controls](docs/past-village-scheduled-jobs.md) for the covered list, operator command and remaining gates.

## What you get

Today, capabilities come from **Index Network** (discovery + intent negotiation) and **EdgeOS** (calendar + directory). Once installed, AgentVillage:

- **Greets you once** on the first private message. The profile is already filled outside chat, so chat does not ask for consent or draft a profile. The greeting names up to three of your active intents. With none, it asks what you want first, and your answer becomes an intent for you to confirm.
- **Writes a short morning brief at 08:00 in the box's zone** (IST by default; delivered only between 05:00 and 11:00 unless the job has a window of its own), once an operator allows the job ([post-event job controls](docs/past-village-scheduled-jobs.md)), from facts a script gathers: admin-set village announcements, today's EdgeOS calendar, the resident's interests, and an Index part of at most three lines (how many new people are waiting, up to three names, and the Connections link). The model writes it, tailored to the resident's stated preferences, and never needs a tool to do so (DATA-314; `docs/deployment.md`, "The proactive jobs").
- **Names each newly accepted connection once**, in the 14:00 people follow-up, once an operator allows that job. The morning brief counts only the people still waiting.
- **Keeps notes between chats**: the agent writes daily notes under `memory/` and long-term ones in `MEMORY.md` as it works.
- **Audits token usage quietly** with a deterministic local script, on a box whose operator sets its schedule (`TOKEN_USAGE_AUDIT_CRON`; off by default). It only wakes the agent when meaningful spend has a clear actionable driver, such as scheduled background work dominating the last day.

Hosted residents can opt into **curated mini-apps**, among them Gold Stars (the
agent shows the exact preview and sends the star on your yes in chat, with no
approval card under the shipped policy), Dizko (public event, artist and venue
discovery), For Kicks (live café menu/schedule and exact-approved coffee orders), and Kismet (public
counters and board of the residents' agent-to-agent matchmaker). The installer
knows seven more with a skill: zzz.bot, Slopfolio, Mosaic, DreamStarter, Edge
Library, Favor Loop and Edge City Volunteers. Installing one grants its
permission; its skill arrives only then, except the Gold Stars skill text,
which ships to every box and stays inert until installed. The control plane owns reviewed versions
and install intent; staging files is not proof the runtime loaded them.
[Build a reviewed mini-app](mini-apps/README.md).

Questions about For Kicks or its menu always request the complete current image
boards, including a general “tell me about For Kicks”. The native tool prepares
private local PNGs and accessible text; the agent must preserve **every** raw
`MEDIA:` line in its final reply before any item list or recommendation, not
substitute selected drinks, the first board or a menu link. Internal structured
reads for order preparation still omit image format. Image failures are
disclosed and fall back to complete current text, never a photo-delivery claim.

AgentVillage never names the plumbing in chat. You see AgentVillage and (when relevant) your community.

## Architecture

AgentVillage plugs into the EdgeOS portal (the identity + spine), with Portal as the recommended runtime for non-technical attendees. Backends the agent calls: Index (negotiation + discovery) and EdgeOS APIs (calendar, directory).

See the project hub for the full diagram and decisions.

## What's here

- `workspace/IDENTITY.md` — what an AgentVillage agent knows about itself and the village
- `workspace/` — backend-agnostic agent core (identity, voice, community context, generic operating rules)
- `skills/` — per-backend skill bundles registered with OpenClaw via per-bundle `SKILL.md`. Mirrors `Edge-City/agentvillage-skills` as a subtree; today this hosts:
  - `skills/index-network/` — Index Network MCP procedural knowledge (onboarding ritual, voice exemplars, heartbeat tasks). Also the home of the cron jobs' files: the cron prompts in `prompts/` (`brief.md`, `opportunity-drop.md`, `negotiation-summary.md`, `ask-questions.md`, `memory-signals.md`), the proactive trigger `scripts/proactive.ts` and the memory-signal gate `scripts/memory_signal_gate.py` (DATA-361).
  - `skills/edgeos/` — backend-generic EdgeOS API recipes (events, RSVPs, venues, attendee directory, own profile), run through the skill's own scripts. They read `EDGEOS_API_KEY` and the popup id `AV_POPUP_ID` from the environment or `$HERMES_HOME/.env`.
  - `skills/edge-india/` — Edge City India 2026 public village knowledge: a verified snapshot of the India wiki, Substack guides and website generated by `p2p-lanes/edge-agent-skill`, synced here by `.github/workflows/sync-edge-india-references.yml`, pulled onto each agent by the `Edge — knowledge sync` job into `$HERMES_HOME/knowledge/edge-india/`, and read through `scripts/refs.ts` (source links, dates; local files only: its own live check `AV_INDIA_REFS_LIVE` is off by default, so a resident's turn never fetches). See `skills/edge-india/README.md` for the freshness path.
  - `skills/token-usage-audit/` — deterministic tenant-local token usage audit script and cron contract. It reads local usage summaries and cron metadata, never calls an LLM, and emits only sanitized aggregate facts.
- `install/` — bootstrap scripts for plugging AgentVillage into a runtime
- `mini-apps/` — reviewed bundle manifests and builder starter/contract; no arbitrary code upload or install hooks
- `docs/negotiator.md` — how to write a resident's `$HERMES_HOME/index/negotiator.ts`

## Repos

Where things live across the `Edge-City` org. Open PRs in the repo that owns the code; the mirror is generated.

| Repo | Holds | Status |
|---|---|---|
| `agentvillage` (this repo) | Skills, workspace files, installers, Hermes plugins. The overlay every hosted resident clones (see `docs/deployment.md`). | Active |
| `agentvillage-skills` | A read-only mirror of `skills/`, force-pushed by `.github/workflows/sync-skills.yml` on every push to `main` or `dev` that touches `skills/`. Exists so `claude plugin marketplace add` and `openclaw plugins install` have a repo whose root is the skills directory. | Generated — never edit or PR here; change `skills/` in this repo instead |
| `agentvillage-controlplane` | Provisioning and management of hosted Hermes residents on Railway. | Active, private |
| `agentvillage-landing` | Signup site, auth and provisioning routes, admin analytics. | Active, private |
| `agentvillage-data` | Research event collection, consent processing, schemas, dbt, and `releases/manifest.yaml` (the record of what is live). | Active, private |
| `agentvillage-onboarding` | Edge City India onboarding flow and info page. Built against mocks; permanent home still to be decided. | Active, private, temporary |
| `p2p-lanes/edgeos-monorepo` | EdgeOS portal, auth, calendar, ticketing and backend. Owned by the EdgeOS team, not by this project. | External |
| `agentvillage-telegram` | Esmeralda 2026 group-message capture to local JSONL. | Legacy, no commits since June 2026 |

## Getting an agent connected

Two paths:

**1. I'm new to agents.** Sign up at `https://agent-ee26.edgecity.live/` and pick "Set one up for me." Portal provisions a hosted agent with AgentVillage preinstalled. ~5 minutes.

**2. I'm self-hosting.** Set up Hermes, OpenClaw, or Claude Code, then run the AgentVillage installer from a clone of this repo.

### EdgeOS tokens

The `edgeos` skill needs `EDGEOS_API_KEY` to read the schedule, RSVP and list venues. It reads the directory and your own profile through the Agent Village control plane with the same key, so those two also need `CONTROL_PLANE_URL` and `TENANT_ID`, which a hosted agent has. EdgeOS issues the key through its email-OTP flow after signup and puts it in the install commands it shows ([below](#what-edgeos-does-after-signup-byoa-flow)). Pass it to the installer (`--edgeos-api-key`) or, for non-OpenClaw hosts, set it in your host's env config per its conventions. AgentVillage does not run OTP itself.

The installer still takes and stores `EDGEOS_BEARER_TOKEN` (`--edgeos-bearer-token`). No skill script reads it.

## Integration API

The integration API is for **Portal** and **EdgeOS** — the two systems that provision agents on behalf of attendees. End users do not call this directly.

### Authentication

All requests use the experiment network's **master key** as a bearer token:

```
x-api-key: <masterKey>
```

The master key is issued once when the experiment network is created in the Index Network dashboard and is never re-shown. It is **server-side only** — never expose it in the EdgeOS portal frontend, user-visible config, the public repo, or attendee-facing copy-paste.

The master key can be **rotated** from the integrations tab of the network's settings page in the Index Network dashboard. Rotation issues a new plaintext key (shown once) and emails it to every owner of the network; the previous key is invalidated immediately. Use this when the key is lost or to revoke an existing one.

### POST /api/networks/:id/signup

Provisions (or re-provisions) an attendee's Index Network account and returns an API key bound to a network-scoped agent. No email is sent — the caller is responsible for delivering the key to the attendee.

**Request**

```
POST https://protocol.index.network/api/networks/<NETWORK_ID>/signup
Content-Type: application/json
x-api-key: <masterKey>
```

**Body** (`email` is the only required field):

```json
{
  "email": "alice@example.com",
  "name": "Alice Example",
  "bio": "Independent researcher on coordination problems.",
  "location": "Mandrem, Goa",
  "socials": [
    { "label": "telegram", "value": "@alice" },
    { "label": "twitter",  "value": "alice_eg" }
  ]
}
```

| Field | Required | Max | Notes |
|---|---|---|---|
| `email` | yes | — | Lowercased + trimmed. |
| `name` | no | 200 chars | Overwrites stored name when present. |
| `bio` | no | 2000 chars | |
| `location` | no | 200 chars | |
| `socials` | no | 32 entries | Open vocabulary — any string labels (`telegram`, `twitter`, `github`, `farcaster`, …). Upserted by label. |

**Response**

```json
{
  "user":   { "id": "<uuid>", "email": "alice@example.com" },
  "apiKey": "ix_...",
  "mcpServer": {
    "name":    "index",
    "url":     "https://protocol.index.network/mcp",
    "headers": { "x-api-key": "ix_..." }
  }
}
```

HTTP `201` if the user was newly created; `200` if they already existed.

`mcpServer` is the standard MCP server config object that OpenClaw reads on startup.

**Idempotency**

Every call with the same email returns the same user but a **fresh API key** — the previous key is revoked. Store the key returned by the latest call. If the integrator retries before delivering the key to the attendee, the retried call's key supersedes the earlier one.

**Errors**

| Code | Reason |
|---|---|
| 400 | Missing or invalid email; oversized field; malformed `socials` array. |
| 401 | Missing `x-api-key` header. |
| 403 | Master key invalid; network not in experiment mode; network deleted. |

### What Portal does after signup

1. Runs the AgentVillage installer with the returned `apiKey`: `bun install/install.ts --index-api-key <apiKey>` (or equivalent in the hosted runtime). If Portal has a resident-confirmed Telegram handle, it passes it as a bare handle (`--telegram-handle <handle>`), and the agent's own Index MCP requests carry `x-index-telegram-username`. The `index-network` skill's scripts call Index with `x-index-surface: telegram` and no handle. If Portal has also fetched an EdgeOS personal access token for the attendee, it passes that on the same line: `bun install/install.ts --index-api-key <apiKey> --telegram-handle <handle> --edgeos-api-key <eos_live_…> --edgeos-bearer-token <jwt>`.
2. If Portal learns or changes the attendee's Telegram handle later, it should rerun the installer or update `mcp_servers.index.headers.x-index-telegram-username` in the host config.

### What EdgeOS does after signup (BYOA flow)

Displays per-host install commands with the attendee's credentials pre-filled. The attendee copies and runs them in their terminal. EdgeOS also completes the email-OTP flow to obtain `EDGEOS_BEARER_TOKEN` and `EDGEOS_API_KEY`, which are included in the install commands.

**Claude Code:**
```bash
export INDEX_API_KEY=<apiKey>
export EDGEOS_BEARER_TOKEN=<jwt>
export EDGEOS_API_KEY=<eos_live_…>
claude plugin marketplace add Edge-City/agentvillage-skills
claude plugin install agentvillage@agentvillage-skills
```

**OpenClaw:**
```bash
openclaw plugins install agentvillage --marketplace Edge-City/agentvillage-skills
openclaw config set mcp.servers.index '{"url":"https://protocol.index.network/mcp","transport":"streamable-http","headers":{"x-api-key":"<apiKey>","x-index-surface":"telegram","x-index-telegram-username":"<handle>"}}'
openclaw config set env.vars.EDGEOS_BEARER_TOKEN '<jwt>'
openclaw config set env.vars.EDGEOS_API_KEY '<eos_live_…>'
openclaw gateway restart
```

**Hermes:**
```bash
hermes skills install Edge-City/agentvillage/skills/edge-india --force
hermes skills install Edge-City/agentvillage/skills/edgeos --force
hermes skills install Edge-City/agentvillage/skills/index-network --force
hermes config set mcp_servers.index.url 'https://protocol.index.network/mcp'
hermes config set mcp_servers.index.headers.x-api-key '<apiKey>'
hermes config set mcp_servers.index.headers.x-index-surface 'telegram'
hermes config set mcp_servers.index.headers.x-index-telegram-username '<handle>'
hermes config set EDGEOS_BEARER_TOKEN '<jwt>'
hermes config set EDGEOS_API_KEY '<eos_live_…>'
```

Replace `<handle>` with the attendee's own Telegram handle, without the `@`, or leave that header out. The `index-network` skill's scripts read `INDEX_API_KEY` from the environment or `$HERMES_HOME/.env`; the installer writes it there, and the commands above set it only in the MCP entry.

**Claude Desktop / other MCP clients:** displays the `mcpServer` JSON with the API key baked in.

See `skills/README.md` for the full per-host reference.

## Prerequisites

- [OpenClaw](https://openclaw.dev) installed and configured (`openclaw onboard --mode local` or `openclaw setup`).
- An API key for the Index protocol. Generate one on your agents page at [index.network](https://index.network) (or your community-branded node).
- [Bun](https://bun.sh) — the installer is a Bun script (Node 20+ also works if you swap the shebang).
- *(Optional)* An EdgeOS key, if you want live event/attendee recipes to work without per-query prompting:
  - `EDGEOS_API_KEY` — long-lived `eos_live_…` automation key (see the "EdgeOS tokens" section above). Unlocks the calendar/RSVPs/venues recipes in `skills/edgeos/SKILL.md`, and the directory and own-profile ones on an agent connected to the Agent Village control plane.

  It is optional from AgentVillage's perspective. Without it the agent still runs; per the SKILL.md instructions it tells the person that the schedule, or the directory and profile, aren't connected to their agent yet and points them to the Edge City portal.

## Install

From a clone of this repo:

```bash
bun install/install.ts --index-api-key <YOUR_API_KEY>
```

If this AgentVillage runtime is serving the user through Telegram, include their public Telegram handle. The installer stores it in the Index MCP headers so any Telegram-surface interaction can upsert the user's reachable Telegram social without waiting for onboarding:

```bash
bun install/install.ts --index-api-key <YOUR_API_KEY> --telegram-handle <YOUR_TELEGRAM_HANDLE>
```

To target the dev environment (keys generated on `dev.index.network`), pass `--dev`:

```bash
bun install/install.ts --index-api-key <YOUR_DEV_API_KEY> --dev
```

Or override the MCP URL explicitly via `INDEX_MCP_URL=…`. Without either, the installer points at `https://protocol.index.network/mcp` (production).

To wire the optional EdgeOS key at the same time, pass it as a flag:

```bash
bun install/install.ts \
  --index-api-key <YOUR_API_KEY> \
  --edgeos-api-key eos_live_…
```

### Overriding the Index cron times

Index background work is installed as Hermes/OpenClaw cron jobs: **memory signal sync at `0 1 * * *`**, **digest prepare at `0 2 * * *`** (a silent prefetch of the brief's context), **digest send at `0 8 * * *`** (the morning brief), **opportunity drops at `0 12 * * *` and `0 17 * * *`**, **negotiation summary at `0 14 * * *`**, **evening questions at `0 19 * * *`**, and the **pending opportunity alert at `20 * * * *`** (hourly, one line per opportunity that newly turned pending for the resident, delivered only between 08:00 and 22:00 in the box's zone unless the job has a window of its own; outside contact style, so quiet and balanced residents get it too, since it is about their own pending decision, while the quiet hours and stopping it by its label still apply; DATA-430; **installed paused**, because the morning digest already counts the people waiting; how it is turned on is below) (in Hermes's zone, which the installer sets to `Asia/Kolkata` when none is configured). Memory signal sync is script-gated (DATA-470): a deterministic local preflight assembles the resident's own material (the stated goals on their Context page, their own messages since the last run from `state.db`, the `Removed by you` list and the inferred suggestions they declined, and the agent's `MEMORY.md` as a secondary source without its profile and housekeeping entries), and, on a run that wakes the model, Index's matches already waiting for them (each person's name and the headline Index wrote), into a 0600 inputs file whose data blocks are fenced by a per-run nonce, and wakes the model only on evidence: at least 3 resident messages of 40+ characters since the evidence was last dealt with (reset, daily and compression continuations of their chat included), a changed stated goal, or a changed filtered memory hash. Its evidence pointers move only when the evidence was dealt with (a no-change exit, or a woken run that completed), and it stops before the model when `record_intention` is off (`tool_unavailable`), and when an inferred intent was recorded tonight or an inferred approval card is still open (`capped`). A decline does not pause it: `record_intention` refuses the declined text, and any want on a topic declined twice. The pass lists the resident's intents first, then records at most one want per run with `record_intention` as `source=ambient`, held for the resident's approval (the tool enforces the same caps); without `record_intention` it records nothing, and it never calls Index `create_intent`. Each run is reported as `intention.inference_run@1` once `AV_INFERENCE_RUN_EVENTS` is on (`plugins/av-events/README.md`, "The memory signal sync"). To install the jobs at different times (a different timezone, a test window, etc.), pass full 5-field cron expressions. A flag wins over the matching env var; an invalid expression is ignored with a warning and the default is kept.

> **Note:** the former 30-minute `Edge — heartbeat` cron was **retired** — it loaded the full agent context + Index MCP tool surface (~57k input tokens) every 30 minutes and exhausted the per-tenant OpenRouter key budgets fleet-wide (HTTP 402). `reconcileDigestCronJobs` removes any existing heartbeat cron on the next install/update. Newly accepted connections are named once each in the 14:00 people follow-up (`Edge — negotiation summary`).

```bash
# via flags
bun install/install.ts --index-api-key <YOUR_API_KEY> \
  --digest-prepare-cron "0 3 * * *" \
  --digest-send-cron    "0 9 * * *"

# or via environment
DIGEST_PREPARE_CRON="0 3 * * *" DIGEST_SEND_CRON="0 9 * * *" \
  bun install/install.ts --index-api-key <YOUR_API_KEY>
```

| Cron | Flag | Env var | Default |
|---|---|---|---|
| Memory signal sync | `--digest-signals-cron "<expr>"` | `DIGEST_SIGNALS_CRON` | `0 1 * * *` |
| Prepare pass | `--digest-prepare-cron "<expr>"` | `DIGEST_PREPARE_CRON` | `0 2 * * *` |
| Send pass | `--digest-send-cron "<expr>"` | `DIGEST_SEND_CRON` | `0 8 * * *` |
| Opportunity drop (midday) | `--opportunity-drop-midday-cron "<expr>"` | `OPPORTUNITY_DROP_MIDDAY_CRON` | `0 12 * * *` |
| Opportunity drop (evening) | `--opportunity-drop-evening-cron "<expr>"` | `OPPORTUNITY_DROP_EVENING_CRON` | `0 17 * * *` |
| Negotiation summary | `--negotiation-summary-cron "<expr>"` | `NEGOTIATION_SUMMARY_CRON` | `0 14 * * *` |
| Evening questions | `--evening-questions-cron "<expr>"` | `EVENING_QUESTIONS_CRON` | `0 19 * * *` |
| Pending opportunity alert | `--pending-alert-cron "<expr>"` | `PENDING_ALERT_CRON` | `20 * * * *` (installed paused, below) |
| Token usage audit | `--token-usage-audit-cron "<expr>"` | `TOKEN_USAGE_AUDIT_CRON` | disabled |
| Edge India knowledge sync (no model) | `--knowledge-sync-cron "<expr>"` | `KNOWLEDGE_SYNC_CRON` | `*/30 * * * *` (a per-tenant offset in the first 30 minutes) |

The Edge India knowledge sync (`Edge — knowledge sync`) is a `--no-agent` job with no delivery target: its script copies the published Edge City India snapshot named by `KNOWLEDGE_SNAPSHOT_URL` (default: Edge City's mirror, `skills/edge-india/references/manifest.json` in this repo) to `$HERMES_HOME/knowledge/edge-india/`, which the `edge-india` skill reads; with the key written empty (`KNOWLEDGE_SNAPSHOT_URL=`) it does nothing (`docs/deployment.md`, "Edge India knowledge").

The pending opportunity alert (`Edge — pending opportunity`) is installed **paused**: the job is present (its id recorded in `installed_jobs.json`), created with `hermes cron create --paused` so it never exists running, and does not run. It is a covered post-event job (policy key `pending_alert`, [post-event job controls](docs/past-village-scheduled-jobs.md)). While the operator's policy does not allow it, every install pauses it and reads that back; a pause that cannot be confirmed fails the stage and leaves the job in place. Once the policy allows it, `bun install/jobs.ts set --job pending --enabled true` run inside the tenant (a sandbox exec) turns it on for one resident with no roll, and later rolls keep it on; before that the command answers `post-village-disabled`. An install never resumes it, whatever `PENDING_ALERT_ENABLED` says. `PENDING_ALERT_ENABLED=false` (or `--pending-alert-enabled false` on one install; the flag wins over the environment, which wins over `$HERMES_HOME/.env`) makes an install pause it. Under sleep mode the job stays paused on the box, and the control plane fires it when the policy allows it and `PENDING_ALERT_ENABLED` is `true` (`docs/sleep-mode.md`). Elsewhere the command in the sandbox is the only way to turn it on today: the control plane's job-settings route does not know the `pending` key (its `PUT /tenants/:id/jobs/pending` answers `404 job_not_found`), and its job routes do not list the job. `PENDING_ALERT_CRON` moves its schedule only; it does not turn it on.

The token usage audit cron is disabled by default. To enable it for an install, pass `--token-usage-audit-cron "0 9 * * *"` or set `TOKEN_USAGE_AUDIT_CRON` to a full 5-field cron expression. To remove an existing managed audit cron, rerun the installer with no audit schedule, pass `--skip-token-usage-audit-cron`, or set `TOKEN_USAGE_AUDIT_CRON=off`.

The installer also caps `model.max_tokens` in Hermes `config.yaml` at `4096` by default so background cron turns do not inherit large provider defaults (for example `65536`). Operators can raise or lower that cap for an install by setting `HERMES_MAX_TOKENS`.

The installer also makes sure Hermes's `fallback_providers` list in `config.yaml` holds `{provider: openrouter, model: openai/gpt-6-luna}` (LLM-429). When OpenRouter answers the agent's model with an upstream 429 ("Provider returned error"), Hermes then answers that turn on luna straight away, instead of waiting out up to two Retry-After waits of up to 600 s each and then dropping the turn, and goes back to the agent's own model on the first turn after the rate-limit cooldown. The resident sees one "Model fallback" line with the reply. Entries an operator added are kept, in order, and luna is appended after them; the model the control plane sets (`model`, `cron.model`) is not touched. A cron job pinned to its own model does not use the list.

The installer also sets `platforms.telegram.extra.drop_pending_on_cold_boot: false` in Hermes `config.yaml`, so a cold gateway start (an update, a redeploy, a crash restart) delivers the Telegram messages residents sent while the gateway was down, in order, instead of discarding them. It takes effect only on Hermes builds from 2026-09-20 or later; older builds ignore the key. The installer writes it only when the key is absent (under `extra` or directly under `platforms.telegram`) and never overwrites a value set by hand, so an operator can set it to `true` to restore the old drop-the-backlog behaviour and later installs keep that choice. Hermes still drops the backlog when it recovers from a Telegram polling conflict (HTTP 409), whatever this key says.

The installer also limits which Telegram slash commands a resident may run (SEC-6), through Hermes's slash access control (`gateway/slash_access.py`, Hermes v2026.9.24). It writes four keys under `platforms.telegram.extra` on every install and roll, overwriting earlier values: `user_allowed_commands` holds the resident list and `group_user_allowed_commands` the same list less three commands (next paragraph) (`RESIDENT_SLASH_COMMANDS` in `install/config.ts`: the session commands such as `/new`, `/retry`, `/undo`, `/stop`, `/status`, `/compress`, the info commands such as `/usage` and `/insights`, the display toggles, `/memory`, and the overlay's `/village`); `allow_admin_from` and `group_allow_admin_from` hold only the sentinel `av-approval:no-admin`, which matches no Telegram user and only turns gating on. No Telegram user is admin, and no environment variable can make one: the roll runs the installer with Bun's `.env` autoload from a directory the agent can write. Every other command, built-in or plugin, is admin-only: `/model`, `/reasoning`, `/fast`, `/yolo`, `/config`, `/plugins`, `/skills`, `/cron`, `/reload`, `/update`, `/tools` and the rest. `/help` and `/whoami` always work; `/whoami` shows the resident's tier and the full list. A resident who sends `/model x` gets `⛔ /model is admin-only here. You can run: /approve, /btw, … Use /whoami for the full list.` and nothing changes. Plain chat is never gated. Hermes may read three other blocks over `platforms.telegram` (a root `telegram:` block, `gateway.telegram`, `gateway.platforms.telegram`), so the installer deletes the four keys from each of them and from their `extra`, one `→ slash access: removed …` line per key. When the step cannot write the gate safely (a level of `platforms.telegram` that is not a mapping, or a YAML merge key `<<` anywhere in the file, which Hermes's PyYAML merges but the installer's parser does not), it writes nothing, records `slash_access_failed` with the reason in `av-events/install-status.json`, prints `agentvillage-install: slash_access_failed="<why>"`, and the install exits non-zero after every other step has run, so the roll marks the box failed instead of leaving it ungated. A `config.yaml` the installer cannot parse at all (for example a duplicate key, where PyYAML keeps the last value) stops the install at its start with `slash_access_failed="parse_error"` recorded and exit 1. An operator who needs `/model` on a box uses the dashboard admin terminal or the `hermes` CLI there, which slash access does not gate. After the roll that carries this, check on one box that a resident's `/model x` gets that reply, `/whoami` shows user-level access, and `/new` still works. To remove it, delete the four keys from `platforms.telegram.extra` and restart the gateway (the next install writes them again unless the change is reverted). It does not undo a model a resident already set with `/model` in an open session: the roll's model step resets `model.default`, and verify's fleet read of `sessions.model` finds leftover session overrides.

In a group, the typed commands are those that answer from the group's own session. Commands that show the member's memory or other sessions work in the member's private chat. So `/memory`, `/insights` (figures over every session on the box) and `/save` (a session's whole stored record as a file) are in the private chat's list and not in a group's (`GROUP_SLASH_LEFT_OUT` in `install/config.ts`), on Telegram, the web chat and LINE alike. In a group they get Hermes's reply `⛔ /memory is admin-only here. You can run: /approve, /btw, … Use /whoami for the full list.`, and `/help`, `/commands` and `/whoami` there list what the group is offered. Every install and roll writes both lists whole, so a box that is updated has them from its next gateway start.

The same gate covers the web chat (O.161 precondition p). The web chat reaches a box through the relay connector as platform `web`, which Hermes v2026.9.24 has no name for, so Hermes files the chat under its generic `relay` platform and reads its slash access from `platforms.relay.extra` (`gateway/relay/ws_transport.py` `_event_from_wire`, `gateway/slash_access.py` `policy_for_source`). Nothing else writes that block, so without it every slash command, `/model` and `/config` included, is open in a web chat. The installer (`configureRelaySlashAccess` in `install/config.ts`, run right after the Telegram step) writes the same four keys with the same values under `platforms.relay.extra` on every install and roll, Edge City's Telegram boxes included, by the same code as the Telegram step: a hand-set value is overwritten, the keys are deleted from a root `relay:` block, `gateway.relay` and `gateway.platforms.relay` (one `→ web chat slash access: removed …` line per key), and the same cases fail loud, recorded as `relay_slash_access_failed` (its own field, so the status file says which gate is missing), printed as `agentvillage-install: relay_slash_access_failed="<why>"`, and the install exits non-zero after every other step. Both scopes are written, so a web chat is gated whether its frame says `dm` (the build spec's value) or anything else. The block has no `enabled` key, so on a box with no relay it starts nothing: Hermes turns the relay platform on only from `GATEWAY_RELAY_URL` or a `relay_url` (`gateway/config_env.py` `_relay`), and on a relay box it keeps the file's `extra` when it does. The Telegram step's writes, log lines and failures are unchanged. After the roll that carries this, check on a staff box with a web chat that `/model x` gets the admin-only reply, `/whoami` names platform `relay` and user-level access, and `/new` still works.

The installer also owns what a resident sees on Telegram while the agent works (DATA-318). The gateway reads these settings from the agent's `$HERMES_HOME/config.yaml` alone, the same file the installer writes. Hermes's installer creates that file by copying its config template, `cli-config.yaml.example` in the Hermes source, which sets `display.show_reasoning: true`, `display.tool_progress: all` and `display.interim_assistant_messages: true`. The fleet's files also carry `display.platforms.telegram.streaming: true`, which comes from Hermes's built-in defaults (`hermes_cli/config_defaults.py`), not the template. A value in the file outranks Hermes's quieter built-in Telegram settings, so residents saw the model's last reasoning block above every reply and a line per tool call in the chat. The installer writes Telegram-scoped keys under `display.platforms.telegram`, which outrank the global ones for Telegram only, so the CLI and desktop surfaces keep the global values:

| Key | Value | Written |
|---|---|---|
| `show_reasoning` | `false` | on every install and roll, whatever it was |
| `tool_progress` | `new` | while unset (absent or null) and no legacy `display.tool_progress_overrides.telegram`; any other value is kept, `off` and `false` included (rc29; rc28 treated both as DATA-409's leftover). Hermes's own Telegram default is `off`, so the value has to be written |
| `tool_progress_grouping` | `accumulate` | only while unset |
| `interim_assistant_messages` | `false` | only while unset |
| `streaming` | `false` | while unset or `true` (the value Hermes itself writes there) |
| `cleanup_progress` | `true` | only while unset |
| `display.tool_progress_command` (gateway-wide, not under `telegram`) | `true` | only while unset; turns on Hermes's `/verbose` |
| `display.memory_notifications` (gateway-wide; this Hermes release reads no per-platform form) | `off` | on every install and roll, whatever it was (rc44): no "Self-improvement review" notice after a reply; the review itself still runs and logs its completion line on the box |

The resident sees the tool-progress bubble while the agent works (Carter, Oct 9, RC28; DATA-409 had turned it off on Oct 7): Hermes's one message per reply, edited in place with a line per tool, deleted once the reply lands (kept when the turn fails), and the reply as one message. Each line names the tool, never the command: the `av-display` plugin (`plugins/av-display/`, listed in `plugins.enabled` by the installer) gives the Village's own tools a verb ("Checking Index", "Working on Index", "Looking back", "Noting that") and drops the argument preview from `terminal`, code, file, memory, task and scheduling tools ("Running", "Updating memory"), including the code block Hermes builds for a `terminal` command on Telegram (the plugin wraps the one method that builds it, for Telegram only); web search and web reading keep their query or URL, and `/verbose`'s `verbose` mode still shows full arguments. Each resident can switch it with `/verbose`, which cycles `off`, `new`, `all`, `verbose`, `log` for Telegram and saves the choice; every mode is kept on later installs, `off` included from rc29 (rc28 read `off` as DATA-409's leftover and turned the bubble back on; rc29 assumes rc28 has rolled: on a box that skipped rc28, DATA-409's `false` is kept and the bubble stays off). Hermes posts a one-time tip about `/verbose` after a slow tool. A turn over 3 minutes also shows Hermes's one "⏳ Working — N min" heartbeat line, edited in place and deleted with the reply (kept when the turn fails), whatever `tool_progress` says. From rc29 every installer step writes `config.yaml` YAML 1.1-safe (DATA-434): a string Hermes's PyYAML would read as another type (the YAML 1.1 words Hermes's own writer quotes, `off`, `on`, `yes`, `no`, `y`, `n`, `null`, `~`, plus `22:00`, a date or timestamp, a single-line string holding a tab) is double-quoted, so a resident's saved `off` stays the string `off` through any installer rewrite and any later Hermes save. Before rc29 the writer left those words bare and PyYAML read them as booleans, which is how DATA-409's `off` became `false`. The other side of the same coin: a bare 1.1 word, time or date already in `config.yaml` (a hand edit meant as a boolean, say) is read by the installer as a string and written quoted, so from rc29 Hermes reads it as that string; Hermes's own keys (`tool_progress`, `memory_notifications`, `human_delay.mode`) accept either form. A value set by hand is kept on later installs, except `show_reasoning` and `memory_notifications`, and except `streaming: true`, which cannot be told from Hermes's default. Set `AV_DISPLAY_DEFAULTS=0` (in the environment or `$HERMES_HOME/.env`) to leave the display keys above, and the `/village` entry in Telegram's command menu (below), untouched (the installer's other `config.yaml` keys, the `av-display` plugin entry among them, are still written). Hidden is not deleted: the agent still stores its reasoning in its own `state.db` (`messages.reasoning`, `reasoning_content`, `reasoning_details`). The data pipeline's message archive drops those columns, and the `av-events` telemetry carries only reasoning token counts.

The installer also owns what a member sees in a web chat (build spec 14 section 4). It writes this on every box, Edge City's Telegram boxes included, so a release that carries it reaches the whole fleet; a box with no relay chat never reads it. The web chat reaches a box through the relay connector as platform `web`, which Hermes v2026.9.24 has no name for, so Hermes files the chat under its generic `relay` platform and reads its display settings from `display.platforms.relay` (`gateway/relay/ws_transport.py` `_event_from_wire`, `gateway/run.py` `_platform_config_key`). Hermes has no built-in settings for `relay`, so without this block a web chat would get the template's global values: the model's reasoning, a line per tool call, mid-turn commentary and the "⏳ Working" heartbeat. The step (`configureRelayDisplay` in `install/display_defaults.ts`, run right after the Telegram step) writes only under `display.platforms.relay` and reads no Telegram key:

| Key | Value | Written |
|---|---|---|
| `show_reasoning` | `false` | on every install and roll, whatever it was |
| `tool_progress` | `off` | on every install and roll, whatever it was: a relay chat has no wire mark to tell a progress bubble from the answer, so a `/verbose` choice saved for `relay` is undone on the next roll. The written value outranks a legacy `display.tool_progress_overrides.relay` |
| `interim_assistant_messages` | `false` | on every install and roll, whatever it was |
| `streaming` | `true` | only while unset (absent or null); a value set by hand, `false` included, is kept |
| `long_running_notifications` | `false` | on every install and roll, whatever it was (`true` and `generic` included): no "⏳ Working — N min" heartbeat in a web chat |
| `busy_ack_detail` | `false` | on every install and roll, whatever it was: the reply to a message sent while the agent is busy stays short, with no elapsed minutes, iteration count or tool name |

A turn that runs past Hermes's notify interval (`agent.gateway_notify_interval`, 180 seconds by default) gets a heartbeat, "⏳ Working — 3 min — iteration 5, cronjob_manage", sent once and then edited in place (`gateway/run_turn.py` `_run_agent_notify_long_running`). Hermes sends it as an ordinary message with no mark the web chat could read, so it lands in the chat as if it were a reply. `long_running_notifications: false` stops it for web chats only; the template's global `display.long_running_notifications: true` and Telegram's and Discord's own values still apply to them. `busy_ack_detail: false` keeps Hermes's busy reply to the plain sentence, for example "⚡ Interrupting current task. I'll respond to your message shortly." instead of "⚡ Interrupting current task (3 min elapsed, iteration 5, running: cronjob_manage). I'll respond to your message shortly." (`gateway/run_busy.py` `_compose_busy_ack_message`). No other Hermes code reads either key. Neither is a resident's choice (no slash command writes them), so a hand edit to `true` is undone on the next install or roll; `AV_DISPLAY_DEFAULTS=0` is the way to keep one. The chat still shows the agent working: Hermes sends its typing signal every 2 seconds from when it takes the message until the reply goes out, long tool calls included, pausing only while an approval or a clarify question waits (`gateway/platforms/base.py` `_keep_typing`, `_process_message_background`). Hermes reads `config.yaml` again on each turn, so the change applies from the next message even before the installer's gateway restart.

At Hermes v2026.9.24 a platform's own `streaming` value decides streaming for that platform by itself. The top-level `streaming.enabled` switch, which Hermes's template sets to `false`, is read only for a platform whose own value is unset (`gateway/run_turn_runner.py` `_setup_stream_consumer`). So `streaming: true` here turns streaming on for web chats alone, and the installer does not write the top-level switch. Turning it on would leave Telegram as it is, because the installer writes Telegram's own `streaming`, but a Discord chat on a box with no `display.platforms.discord.streaming` would start streaming. Whether the web's draft previews arrive on a real box is live test U-W2 in build spec 14. `AV_DISPLAY_DEFAULTS=0` leaves this block alone too, and a level that is not a mapping or holds a YAML merge key is left alone with a warning.

A resident can send `/village` (rc44) for a short fixed list of what Agent Village does from the chat (Intents, Rolodex, Ask the village, Calendar, Decisions, Gold Stars, Approvals) and the web app link. The `av-display` plugin registers it as a Hermes plugin command, so the reply is that text, with no model call. `village` is in the resident command list. Hermes cuts Telegram's command menu at 60 entries after its 67 core commands, so the installer adds `village` to `platforms.telegram.extra.command_menu.priority` (written as `["village"]` when absent, appended to an operator's list, `max_commands` and `priority_mode` untouched), which puts it first in the menu. The same plugin rewrites the note Hermes adds to the very first message on a box, "mention that /help shows available commands", to name `/village` instead (exact phrases only; anything else is left as Hermes wrote it).

A referendum vote card can be voted in the chat (VOTE CALLBACK, rc42): with the control plane's `REFERENDUM_CARD_CALLBACK` flag on, each option on the card is a callback button `avv:<optionIndex>:<token>` (the app-signed per-resident vote token, 44 characters; at most 51 bytes, inside Telegram's 64). The `av-vote` plugin (`plugins/av-vote/`, listed in `plugins.enabled` by the installer) answers those taps with one Telegram callback handler scoped to `^avv:` (every core button flow keeps its own prefix and falls through to Hermes): only the box's own resident can vote, in their own DM with the bot (the home channel's user or chat id, `TELEGRAM_HOME_CHANNEL`, or a Telegram user in Hermes's approved pairings, the list the control plane checks before it sends the card); the handler is non-blocking (`block=False`), so a slow app never holds the resident's other messages or buttons; it POSTs the token to the app's `/api/referenda/vote-token` (`AV_APP_ORIGIN`, an https `edgecity.live` origin, else `https://agents.edgecity.live`; 10 s), answers "Recorded: <option>" and puts a check mark on the chosen option (the others stay tappable until the close, the web row is kept). A failure answers a short error and leaves the card as it is. It never logs the token.

The installer writes any tokens it finds into `env.vars.*` in `~/.openclaw/openclaw.json`; on the next gateway start they become process-env on the gateway and inherit into the agent's shell tool, so the `edgeos` skill's scripts read `EDGEOS_API_KEY` without further plumbing.

The installer:

1. Writes `mcp.servers.index` in `~/.openclaw/openclaw.json`, pointed at `https://protocol.index.network/mcp` with your API key in `x-api-key`.
2. If `--edgeos-api-key` and/or `--edgeos-bearer-token` are passed, writes each to `env.vars.<NAME>` so the gateway exposes them to the agent's subprocesses on its next start.
3. Sets Hermes gateway `streaming.enabled = false` and `streaming.transport = off` so intermediate tool-call text cannot be streamed into Telegram.
4. Copies the workspace markdown bundle into `~/.openclaw/workspace/`. `USER.md` is preserved on re-install (it holds the lived notes the active skill's bootstrap ritual populated for you); pass `--wipe-user` to overwrite `USER.md` and delete the agent-curated `MEMORY.md`, OpenClaw's `workspace-state.json` first-run marker, and the local onboarding/welcome/cron-preference markers under `memory/` so the next session re-onboards from scratch.
5. Copies backend skill bundles from `skills/` into `~/.openclaw/workspace/skills/` so OpenClaw registers them as workspace skills.
6. Installs the Index cron jobs: a script-gated memory signal sync (`0 1 * * *`), a silent no_agent prefetch of the brief's context (`0 2 * * *`), the morning brief (`0 8 * * *`), the two opportunity drops, the negotiation summary, the evening questions and the hourly pending opportunity alert (`20 * * * *`, DATA-430; installed paused, see "Overriding the Index cron times"), each triggered by its pre-run script with a render-only prompt (DATA-314; `docs/deployment.md`, "The proactive jobs"). Existing jobs are edited in place (ids, schedules and pause state kept). The deterministic token usage audit script cron is available as an explicit opt-in and is removed by default from existing tenants on update. The Agent Plaza selfie sender is not installed as a recurring cron; operators can run `skills/agent-plaza/scripts/agent_plaza_selfie.py` explicitly for one-off closeout sends. (The 30-minute `Edge — heartbeat` cron and the former `Edge — Agent Plaza selfie` cron are retired and removed from existing tenants on update.) Memory sync wakes the agent only when its deterministic preflight finds meaningful work. The one-off Agent Plaza selfie script writes operational state/events/media only under `ops/agentvillage/...`, never `memory/`; when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_HOME_CHANNEL` are present, it sends the image through Telegram Bot API `sendPhoto`, stores a small sanitized `lastFollowupContext` for later ordinary chat interpretation, and emits `wakeAgent:false` so OpenClaw does not duplicate the message. When enabled, the token audit wakes the agent only when local aggregate usage shows a meaningful actionable driver; quiet runs end with `{"wakeAgent":false}` and skip the agent entirely. The end user can't change schedules from chat, but the installer can override the cron times via the flags/env vars above.
7. Pins top-level `context_file_max_chars: 48000` in Hermes's `config.yaml` (an operator's larger value is kept): with no key Hermes caps each context file at a dynamic 21,600 chars on the boxes (`model.context_length` 90,000) and cuts the middle out of a longer one, which removed `AGENTS.md`'s red lines in rc24 to rc26; 48,000 is the cap before that pin. `AGENTS.md` itself stays under 20,000 chars, Hermes's floor (target 18,000; `scripts/tests/agents-md-budget.test.ts`).
8. Pins `compression.hygiene_max_turn_hold_seconds: 25` in Hermes's `config.yaml` (Hermes's default is 10; an operator's longer hold is kept): before a turn on a long chat (prompt at 85% of `model.context_length`, 76,500 tokens at the 90,000 pin) the gateway waits this long for the summary of older turns, and a summary still running sends "Context compression deferred" to the chat and runs the turn uncompressed, again on every message; the measured summary takes 16-18 s, so 25 lets it land inside the hold, under Hermes's 30 s no-progress bound. A hold written as a number in a string (`"45"`) counts as that number. The same step sets `auxiliary.compression.reasoning_effort: none` when it is unset, so the summary runs on the box's main model with reasoning off. Since rc42 it also sets `compression.threshold: 0.75` and `compression.threshold_tokens: null`, so Hermes compacts at 75% of `model.context_length` (less `model.max_tokens`), the window the control plane pins (`HERMES_CONTEXT_LENGTH`), at any size: without them Hermes keeps 75% only for windows under 512K and caps the trigger at 256,000 tokens, which at a 1,000,000 pin would compact at about a quarter of the window. An operator's ratio from 0.75 to 1 is kept; any token cap is cleared. No other compression key is written.
9. For a resident whose `AV_MORALMOD_ARM` is `on` (`$HERMES_HOME/.env`, else the environment; the control plane writes `on|off` per tenant; anything else is off), installs Index's Hermes plugin `index-network` at the reviewed commit `INDEX_PLUGIN_REF` in `install/install_index_plugin.ts` (`hermes plugins install indexnetwork/hermes-plugin --ref <sha> --no-enable`, no Hermes call once Hermes records it at that commit; never `plugins update`, so a bump is a PR that changes the constant), lists it in `plugins.enabled`, and seeds `$HERMES_HOME/index/negotiator.ts` when absent (`docs/negotiator.md`); an `index-network` entry in `plugins.disabled` is left alone, an OFF resident has it dropped from `plugins.enabled` and the plugin's own `Index morning` cron job and `scripts/index-morning.py` launcher removed (the arm is read from `.env` first, as `AV_APPROVAL_ENABLED` is), `--skip-index` skips it, and a failure does not fail the install (`index_plugin_failed` in `av-events/install-status.json` and one line, `agentvillage-install: index_plugin_failed=<hermes|config|seed|gate|sidecar|release_unpinned|moralmod_cleanup>`; `docs/moralmod_lifecycle.md` has the last two). `sidecar` (OV-249 A3): before enabling, every ON run patches the installed plugin's `sidecar.py` so the negotiator child's env is an allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`, `AV_MORALMOD_ARM`, `BUN_OPTIONS=--no-env-file` so Bun loads no `.env*` from the gateway's working directory, and the plugin's own `INDEX_*` names, never the gateway's secrets), against an exact anchor pinned beside `INDEX_PLUGIN_REF`; an already-patched file is left alone, and when the anchor is missing or ambiguous or the write fails the plugin is not enabled, exactly as OFF removes it. A `--skip-index` or keyless run keeps an entry an earlier run enabled only with the sidecar patched the same way. `gate` (OV-249 B): ON is honoured only when this run's approval step (`AV_APPROVAL_ENABLED`) installed the gate, its live fire was answered, no dogfood override (`AV_APPROVAL_ALLOW_UNPATCHED_HERMES`) was accepted and Hermes routes the full gated list (the plugin's eight write tools among it); otherwise the plugin is withheld exactly as OFF removes it.
10. Restarts the gateway so all config changes take effect.

Local launchers that refresh skills/plugins without replacing customized workspace
instructions can pass `--preserve-context`. This keeps existing workspace markdown
and `SOUL.md`, while copying missing context files and refreshing the installed
skills/plugins. Normal content-update installs omit this flag so canonical
instruction changes propagate. It is not a user-state reset option.

A box with no Index server (a community without Index, an ODIN box, a local
agent) is installed with `--skip-index`: no Index key, no Index MCP entry and no
Index cron jobs, and the agent is not shown the Index skill. The
`index-network` bundle is staged without its `SKILL.md` (the file Hermes lists a
skill by; a copy an earlier install left is removed), `index-links` is not
listed in `plugins.enabled` (an earlier entry is dropped; its files stay staged,
unused), and the staged `AGENTS.md` has no `index-network` line in its skill
list. The bundle's other files stay, because `AGENTS.md` runs its welcome script
and points every box at its `tools.md` rules. An install without the flag puts
all three back as shipped.

A box given a community of its own (`--community-name` with a name other than
the default's) is also shown only the shared skills whose service it has, decided
at each install from what the box holds (`install/community_skills.ts`):

| Skill | Left out when |
|---|---|
| `edgeos` | `AV_COMMUNITY_FEATURES_OFF=1` and no `EDGEOS_API_KEY` (its scripts stay: other skills import them) |
| `rolodex`, `gold-stars`, `skylight` | the same, unless the Gold Stars mini-app is installed (`mini-apps.json`) |
| `simocracy`, `agent-commons` | no `EDGE_AGENT_CONTROL_PLANE_URL` or no `ADMIN_TOKEN` |
| `agent-plaza` | no Turing Falls credentials and no Plaza packet setting or file |
| `record-intention` | `--skip-index` and `AV_RECORD_INTENTION` not on |

A copy an earlier install left is removed: a file goes only when its content is a
text this repo has shipped (`install/shipped_skill_texts.ts`; after a change to
one of these skills run `bun scripts/shipped-skill-texts.ts`), so what the
resident made or edited stays. `AGENTS.md`, `SOUL.md` and the Index skill's
files leave out the words about it, and `av-events/install-status.json` records
the list as `skills_left_out`, which the welcome and `/village` read. A setting
that arrives later brings its skill back at the next install. The default
community's boxes are never asked. Neither the welcome nor `/village` links a
community of its own to Edge City's app: with `AV_APP_URL` unset those lines are
left out.

Send any message in your chat to bring AgentVillage online. The profile and first signal are filled outside chat.

- **AgentVillage welcome** — runs on private-DM first message before any other reply/tool work, is owned by `workspace/AGENTS.md` "First-message gates", and is gated by the local durable marker `memory/welcome-state.json`. Hermes sessions can reset daily or after idle time, so the welcome must not key off session freshness. On the first message ever in a private chat the `av-display` plugin runs both of the gates' scripts itself and sends the welcome before the model is asked (`plugins/av-display/_first_message.py`), and tells the agent so; the agent runs the gates only when that did not work, and in later sessions. If the marker says `welcomeSent: true`, the agent skips the welcome and answers normally. Normal installer/update runs snapshot this marker, restore it if it is deleted, and repair clobbered content when the previous marker suppressed the welcome; only `--wipe-user` intentionally removes it. The text comes from `skills/index-network/scripts/welcome.ts` (DATA-357): up to three of the resident's active Index intents by title, else, when the resident told the app something at signup (`USER.md`'s setup sections), a line saying it read that and asking what to look for first (never the three questions again), else the app's three Context questions, else (no key or Index unreachable) a promise to catch up in the morning brief. It reads intents and, on the first welcome only, seeds up to three from the selections the resident made at signup (DATA-416), once per box; the script checks and claims the marker itself and prints `WELCOME_ALREADY_SENT` once a welcome went out. On the Telegram setup path the control plane sends the first greeting and writes the same marker.
- **People in chat** — owned by `skills/index-network/SKILL.md`. When the user wants to meet people, the agent uses the profile and signal that already exist. It creates a signal only when they say something new, and lists opportunities only when they ask who is waiting.
- **Stopping a scheduled message** — owned by `skills/index-network/tools.md` "Cron schedule" (moved from `workspace/AGENTS.md`, which points there). When a resident asks to stop or restart one of the six labelled messages, the agent runs `skills/index-network/scripts/pause-job.ts` (DATA-376). It records a resident hold in the control plane's holds file, then pauses or resumes the job through the Hermes CLI; the hold keeps the pause across updates and rolls once the control-plane half is deployed. A restarted message comes back at its usual time, not at once. The rules are in `docs/design/job-settings.md`, "Resident holds".

Wiping local state via `install/install.ts --wipe-user` resets local markers. It does not change the profile or signal filled outside chat.

## Approval (opt-in)

For residents who opt in, the approval.md gate (DATA-43) records every tool call the agent makes through Hermes's hooks in the resident's own log, and asks the resident before the agent publishes an intention it inferred, shares a digest, or casts the resident's vote. The installer step is `install/install_approval.ts`; the skill is `skills/approval/` (see its README, "Day-one policy and consent copy"); the receipts plugin is `plugins/av-approval/`.

### Consent copy (what a resident sees)

- Every tool call their agent makes through the hook (shell commands, file writes and reads, network calls, scheduled jobs, browser actions, sends) is recorded in a log they can export before it runs, and runs. Nothing on that path waits for them on day one. Agent Village's research reads the same log.
- Three things wait for their tap: publishing an intention the agent inferred, sharing a digest the agent drafted (if digests ship), and casting their answer to the weekly village question. Each arrives as a Telegram message from the "Agent Village Approvals" bot with approve and reject buttons and stays open up to 72 hours; if they do nothing, nothing is published, shared or cast.
- The agent can never edit its own gate, touch the approval log, or read or change their credentials; no tap can grant those.
- The village operator set this starting policy; they review it in onboarding, and any change after that needs their acceptance or their tap.
- Their agent's Telegram conversation is unaffected.

**Not covered:**

- Subagent calls, MCP tools (Index included) and reads before the first gated call.
- `web_extract` reaches the gate with no classifier rule and passes through unjudged; on an approval.md core older than 0.4.0 so do `process`/`process_manage`, the `browser_*` tools, `skill_manage`, `delegate_task`, `cronjob_manage` and `send_message`.
- A scheduled job's own script (`script`, `monitor`, `no_agent`) runs at every tick with no check; creating or changing the job is recorded.
- A process on the sandbox can kill the hook (signal) or attach to the gateway (ptrace); both are closed by the checkpoint build (patch + ptrace_scope), not by this skill.

### Environment

Read from `$HERMES_HOME/.env` first and the process environment second, because Hermes loads `.env` with override:

| Name | Meaning |
|---|---|
| `AV_APPROVAL_ENABLED` | Unset: nothing happens (one log line). `1/true/yes/on`: install the gate. Anything else: the kill switch. |
| `AV_APPROVAL_URL` | The tenant's approval facade, `https://` only. |
| `AV_APPROVAL_TOKEN` | The **agent** credential for that facade (never the tenant credential). Never printed or written to `config.yaml`. |
| `AV_APPROVAL_ALLOW_UNPATCHED_HERMES=1` | **Dogfood only.** Accept a Hermes below the `fail_closed` floor or without the signal patch; logged loudly on every install. |

With the gate on, the step writes the hook shim at `$HERMES_HOME/agent-hooks/hermes-hook-shim.sh` (0700, temp file then rename). It writes `hooks.pre_tool_call` entries with `fail_closed: true` and `timeout: 300` for `terminal`, `write_file`, `patch`, `read_file` and `search_files` (`execute_code` is not routed since rc42), and for `process(_manage)?`, `web_extract`, `browser_.*`, `skill_manage` and `delegate_task`. It also writes `hooks_auto_accept: true`, `plugins.hook_callback_timeout: 600`, `HERMES_ACCEPT_HOOKS=1` and the shim's settings in `.env`, and a marker at `agent-hooks/approval-surface.json`. Other keys and other hooks are left alone, and a re-run changes nothing. The resident's `APPROVAL.md` is held by the daemon's store, not the Hermes home; `skills/approval/templates/APPROVAL.md` is the day-one policy the control plane renders there and attests as the operator at provisioning (DATA-250).

`AV_APPROVAL_TOKEN` stays in the gateway's environment, because the shim reads it from there. This overlay does not configure Hermes's terminal scrub list, so the agent's own `terminal` children can read the variable (for example with `printenv`, which is not a gated credential read). What that buys is limited: the agent token reaches only the facade's hook route and five verbs that ask, wait and withdraw. It cannot read the log, grant, or export (docs/02 section 5). Scrubbing it is a follow-up below.

### Failing loudly, and checking

With `AV_APPROVAL_ENABLED` on, the install stops with a named reason and a non-zero exit, before the gateway restart, when any of these hold:

- the URL or token is missing, or the URL is not https;
- one of `agent-hooks/`, the shim, the marker, `config.yaml` or `.env` is a symlink or not a regular file;
- `config.yaml` carries a YAML merge key or alias anywhere under `hooks` or `plugins` (PyYAML merges what the installer would read literally);
- the self-check fails. It covers every hook entry, `fail_closed` on each, consent in both places, the shim, the env names it reads, and every program it needs in `/usr/bin`, `/bin` or `/usr/local/bin`. It also refuses `HERMES_SAFE_MODE`, `HERMES_MANAGED` or a managed scope (`/etc/hermes/config.yaml`), a `HERMES_HOME` not named `.hermes`, a Hermes below the `fail_closed` floor (main `118984d7`, tag `v2026.9.21`), and a Hermes without the signal-fail-closed patch. The patch is judged by behaviour: a `fail_closed` hook that SIGKILLs itself is fired through `run_once` and must block; the patch marker in `agent/shell_hooks.py` is only a hint in the message. Hermes's own parser is used to check every gated matcher: the first entry for each (matcher, shim) pair in config order is the one Hermes registers, so it must be `fail_closed`. Commands are compared after Python's `strip()`, so `<shim>\x1f` counts as the shim.

The self-check ends with a **live fire**: Hermes's own interpreter fires one `terminal` call with no `workdir` through `agent.shell_hooks.run_once`, and it must come back blocked by the facade (`hook-unsupported-execution-context`; the facade appends nothing for it). If Hermes's `run_once` is not available, the result is `selfcheck-live-unavailable` and the install fails.

On any self-check failure, `config.yaml` and `.env` are restored to their pre-install bytes. The control plane runs the installer through its sandbox exec, which turns a non-zero exit into a `502 sandbox exec failed (1)` carrying the first 2000 characters of output, so the named reason reaches whoever started the provisioning or update.

`bun install/install_approval.ts --check` runs the same checks, live fire included. It exits 0 when the gate is in place and 1 with the named problems, printing one JSON line (`ok`, `problems`, `overrides`), so it can be used by hand and by the control plane. "Writes nothing" means none of this step's files. The check imports Hermes's own modules, which may create Hermes's own log or backup directories under `$HERMES_HOME`, and the live fire runs the shim, which appends to `agent-hooks/approval-hook.log`.

A dogfood override in force shows on every success path: as `overrides` in the `--check` line, in the install's success line, and in the marker (`agent-hooks/approval-surface.json`).

A failed first install also removes the shim, `agent-hooks/` and `skills/approval/` it staged. A failed re-install keeps the earlier install's shim and skill.

### The kill switch is fail-open

The first install records, in the marker, the prior state of every key it sets: `hooks_auto_accept`, `plugins.hook_callback_timeout`, `HERMES_ACCEPT_HOOKS` and the `APPROVAL_HOOK_*` lines, each as absent or as its value. A re-install keeps the first record.

Setting `AV_APPROVAL_ENABLED` to anything but on, on the next install:

- removes this step's hook entries;
- puts those keys back exactly as the first install found them: a resident's own `hooks_auto_accept: true` stays, and consent the gate added goes;
- removes the shim, the marker and the staged skill.

Without a marker (no earlier install), it only removes entries whose command is the shim and touches nothing else. The log says `FAIL-OPEN`: from the next gateway start, that tenant's tool calls are no longer gated.

The `av-approval` plugin stays listed. It logs `av-approval: disabled (fail-open)` at each gateway start only when the switch is explicitly off and `config.yaml` no longer runs the shim; an unset switch logs nothing. The gate itself fails closed: an unreachable facade, a timeout or a malformed answer blocks the call.

### Hand steps of the enablement gate

From approval-md-hosted docs/03 section 6, on the dogfood tenant, before any resident is offered the skill:

1. The ingest follower (DATA-43b) reads the daemon log from genesis, verifies the chain, writes `decision.*` rows, and quarantines a deliberately corrupted copy.
2. A gated call blocks end to end over Telegram.
   - No tap: the call is blocked at the timeout, with `approval.expired` and `decision.deferred`.
   - A tap: `approval.granted`, the action runs, and `execution.completed` carries the token id.
3. A policy change on the daemon appears as `policy.updated` with its hash, and the next call resolves under it.
4. Ungated-while-looking-gated is ruled out. Remove headless consent (delete `HERMES_ACCEPT_HOOKS=1` from `.env`, or set `hooks_auto_accept: false`), then run `bun install/install_approval.ts --check`: it must FAIL with `consent-missing:…`. `--check` never re-adds consent. Re-run the install (which restores consent) and confirm `--check` passes, including its live fire.
5. `terminal` without an absolute `workdir` is refused, visible in the daemon log. `execute_code` is not routed since rc42 (CODE EXECUTION ON): it runs in Hermes's `strict` mode with no card and no daemon log line.

### Follow-ups

**approval-md core (Carter owns it).** The Hermes adapter should handle these tools:

- refuse or classify `process`/`process_manage` (write and submit), `web_extract`, `browser_*`, `skill_manage` and `delegate_task`, instead of passing an unknown tool through with `{}`. This overlay already routes them to the facade, so the change takes effect with no overlay release.
- read Hermes's call id from `extra.tool_call_id` (and the result from `extra.result`), so the post half can join a receipt to its `execution.started` and `plugins/av-approval` can post receipts.
- add a `script`/`no_agent`/`monitor_script` path for `cronjob_manage`, if the daily brief can live with it.

**Sandbox.** The checkpoint build should apply Bountify's signal-fail-closed patch to `agent/shell_hooks.py` and set `kernel.yama.ptrace_scope` to 1 or higher, or run `terminal` in a sandboxed backend.

**Hermes terminal scrub.** Registering `AV_APPROVAL_TOKEN` in Hermes's terminal scrub list (the plugin `terminal_env_registry` strip keys) would keep it out of the agent's tool children without affecting the hook.

## Reset

To tear down AgentVillage and start fresh (leaves Telegram token, OpenRouter key, and gateway config untouched):

```bash
bun install/reset.ts
```

Then re-install:

```bash
bun install/install.ts --index-api-key <YOUR_API_KEY>
```

Pass `--wipe-user` to also remove `USER.md`, `MEMORY.md`, and the entire `memory/` directory — including `agentvillage-state.json`, `welcome-state.json`, daily notes, and any other local memory files — and, after stopping the gateway so it cannot write them back, the memory tool's `memories/USER.md` and the `av-events` plugin's local state under `$HERMES_HOME/av-events/` (unsent event buffer, tenant hash key, EdgeOS action ledger, cron cursor, seen-sets); the gateway is then restarted — so the next message can run the first-install gates again:

```bash
bun install/reset.ts --wipe-user
```

`--wipe-user` (in `reset.ts` and in `install.ts`) also removes `knowledge/agentvillage/`, what the previous user shared on the Context page, keeps `knowledge/edge-india/` and `knowledge-prev/`, and then regenerates `knowledge/index.md` with `bun install/knowledge-index.ts [--home <dir>]` (one line per provider directory under `knowledge/`; also run by the control plane's renderer and by the edge-india knowledge sync; a missing `knowledge/` is left alone, exit 0).

The ordering (stop the gateway, remove the user state, restart) holds in a hosted sandbox because the
sandbox's respawn loop restarts a stopped gateway after about 2 seconds (control-plane
`sandbox.js`), well after the files are gone. Known, pre-existing: Hermes's `_cmd_restart` in
foreground mode can hang, which can hang a control-plane reset command that runs this script.

## Telegram relay pilot

For one agent at a time, the control plane can hold its bot's real token and let the box reach its own bot only through the control plane's relay. The control plane sets two variables in one step: `TELEGRAM_BOT_TOKEN` to a relay token (good for that one bot, never the real one) and `TELEGRAM_BOT_API_BASE` to `https://<control plane host>/approval-relay/pilot`. The installer then points Hermes's Telegram address at the relay, keeps messages sent while the box restarts, removes every real bot token from `$HERMES_HOME/.env`, and patches Hermes's standalone Telegram sends to the same address; the Plaza selfie script sends there too. Unset or empty: none of it, and the address the pilot wrote is taken out again. Any other value: one warning line, nothing changed. Details, checks and the switch-off: `docs/telegram-relay-pilot.md`.

## Nap: state archive and restore

The box half of the nap (P-COST NAP design v2): archive a box's whole state into an encrypted, content-addressed archive before the control plane destroys the runtime, and restore it on wake. The control plane drives every step; nothing here runs on a schedule or decides to nap. No script reads a private key: the box wraps a random data key to the fleet's public key and can never decrypt what it wrote, and a restore receives only that run's data key.

The control plane stages a pinned bundle per run, one directory under `$HERMES_HOME/av-events/nap/` (pruned from every walk): the six `BUNDLE_FILES` (`nap-archive.ts`, `nap-common.ts`, `nap-sqlite-fold.ts`, `nap-state-paths.ts`, `paths.ts`, `restore-state.ts`) and `nap-state-paths.json` (the output of `bun install/nap-state-paths.ts`, from the same commit). Every command runs as `bun --no-env-file --no-install <bundle>/<script>`, with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` so Bun writes no cache into the home. `tool_sha256` is the SHA-256 of `<name>\n<sha256 of its bytes>\n` over the six files in that order.

In order, with the writers stopped:

1. `nap-sqlite-fold.ts --run-id <uuid>` checkpoints every SQLite database's WAL (`PRAGMA wal_checkpoint(TRUNCATE)` through `bun:sqlite`; only files with the SQLite header are opened) and writes `av-events/nap/fold.json`. It never opens anything inside Hermes's retired-WAL capture (`<db>.retired-wal-<ts>-<pid>/`, and its `.partial`): that is the operator's recovery artifact, archived byte for byte, and its WAL never counts as unfolded. Nor does an orphan `-wal` (no regular main file beside it, so no fold can empty it): it is archived as is and counted `wal_orphan` in `fold.json` and the dry run. It is its own exec so the control plane's root count sees the folded tree. Exit 0, or 64 `wal_unfolded` when any `-wal` file is still non-empty.
2. The control plane's root piece and root count (not here). The root piece stages the approvald store copy (review-a (b), L43357; release L43372): the store without the daemon's token files, already ENCRYPTED to the control plane's own public key, at `av-events/nap/approvald-store.enc`, and its member list, also encrypted by the control plane, at `av-events/nap/approvald-store.members.enc`, both 0600. The box never sees either in plaintext. With `--no-store-copy` (shape (a)) it stages neither. The root count covers the home by the parity convention below.
3. `nap-archive.ts --tenant <id> --run-id <uuid> --served-commit <sha40> --tool-sha256 <sha64> --mode presigned [--no-store-copy | [--store-count N] [--store-bytes N]]` (a detached one-shot; the control plane polls `av-events/nap/progress.json`). It walks the whole home against the exclude list in `install/nap-state-paths.ts` and archives everything else, unknown files included (class `unclassified`). Only `browser-profile(s)` directories are excluded; any other browser-ish directory (`browser_profiles`, a Chromium user-data dir) is archived as `secret_box` and restored 0600. Every directory is recorded with its mode, empty ones included (class `dir`). Every symlink is recorded with its target verbatim, absolute or not, and never followed. A symlink at a managed path (one the current rules call `secret_cp` or exclude, one of `CP_WRITTEN_FILES`: `.env`, `approval/agent-token`, `mini-apps.json`, `village-bridge.json`, `constitution.md`, `shell-hooks-allowlist.json`, `config.yaml`, `SOUL.md`, the nap dir; or a directory above one) refuses `link_at_managed_path` (64): a later cp or installer write would follow it. It packs `files.json` (path, size, SHA-256, mode, mtime and class for every entry) and the files into a tar, then gzip, AES-256-GCM, chunks. `files.json` is capped at the restore's own limit (`files_json_too_large`). The store blob and list are archived as one opaque pair of entries (`/var/lib/approvald/.nap-store.enc`, `/var/lib/approvald/.nap-store.members.enc`); the box never decrypts, opens or parses either, and lists no member rows. The manifest records `store_copy` (`blob` or `none`), `store_blob_sha256`, `store_members_sha256`, and the control plane's `--store-count` / `--store-bytes` as given (`store_member_count`, `store_total_bytes`; null when not given, and always with `none`, where they are a usage error). A blob without its list or the reverse refuses `store_copy_partial`, neither without `--no-store-copy` refuses `store_copy_missing`, a staged copy with it refuses `store_copy_unexpected`, and an empty or non-regular staged file refuses `store_copy_invalid` (all 64). It PUTs each chunk to the presigned URL in the 0600 run file, then the plaintext `state_manifest.v1` to the run's manifest slot. Its JSON line names the manifest's content-addressed key, `nap/<tenant>/<date>/<run>/state_manifest.<sha256>.json`, which the control plane copies to.
4. `restore-state.ts --tenant <id> --manifest <key> --mode presigned [--approvald-out <directory outside the home>] [--verify-only [--repair]] [--no-merge-env]` on the woken runtime, before the gateway starts. The control plane writes the run's data key and IV (`nap_key.v1`) to `av-events/nap/restore-key.json` (0600) with `files.write`, never in a command's text. Every chunk, the GCM tag, the payload and every file are checked before any target is written (only the restore's own staging directory is written earlier); then a two-phase write. `secret_cp` files (what the wake re-mints) are never written back. `secret_box` files are written 0600, and `$HERMES_HOME/.env` is merged: keys the control plane does not re-mint and has not set, a key given twice taking its LAST value (as python-dotenv reads it); an entry that carries a line setting a re-minted key (a stray quote can swallow one into another key's quoted value) is not merged (`env_merge_skipped` counts them). A hard link to `.env` at any other path is restored as the archived `.env` without the re-minted keys, 0600 (`env_links_filtered`). The archived `.env` is also kept 0600 as `av-events/nap/env.archived`, at any size, without any line that sets a re-minted key (`env_archived_dropped` counts them), including such a line inside another key's multi-line quoted value; every other line is kept byte for byte. With the Telegram relay pilot on (`TELEGRAM_BOT_API_BASE` is its one accepted value, in the restore's environment or the `.env` the wake wrote; `docs/telegram-relay-pilot.md`), a line holding a bot token of the real form, whatever its key, is treated as re-minted too: never merged, left out of `env.archived` and of a hard link, and taken out of the wake's own `.env`; off, the restore is as before. A `.env` that is a symlink refuses (`link_at_managed_path`) rather than being dropped. The store copy goes only to `--approvald-out`, never into the home: the blob and the list, written 0600 as `nap-store.enc` and `nap-store.members.enc`, byte-verified against `files.json` and the manifest's shas. Root decrypts both, checks the members against the list and restores `/var/lib/approvald/<tenant>/`. With `store_copy: none` nothing is written. A regular file or a symlink already on disk where the archive has a file or a link (a fresh home's `/etc/skel` `.bashrc` under an archived dotfile link, say) is replaced by the rename, which never follows it; a directory in the way refuses. Nothing is written through a symlink, and no symlink is recreated at a managed path (`link_at_managed_path`, the archive's own rule, re-checked here because the box wrote `files.json`). The cp's own writers should still open with `O_NOFOLLOW`. The manifest and `files.json` are written on the box, so they relax nothing: an entry at a path the CURRENT exclude list covers is never written (skipped and counted `excluded_skipped`, so an archive made under older, narrower rules still restores everything else; the tool's own dir and an unclean path refuse `path_not_allowed`), and every file is written by the class the CURRENT rules give it (`secret_cp` skipped, `secret_box` 0600), whatever class it recorded (those that differ are counted `class_reclassified`). `paths_sha256` is informational (`paths_match` in the line).

Parity convention (the control plane's root count against the manifest's `tree`; test 2d runs these predicates). Both sides cross mount points (no `-xdev`), so a mount under the home is archived and counted alike:

- `live_files` counts regular files and symlinks that no exclude covers: `find "$HOME" -mindepth 1 \( -type f -o -type l \)`. `live_bytes` adds each one's `lstat` size; a symlink's size is its target's length.
- `live_dirs` counts directories that no exclude covers, the root itself not counted: `find "$HOME" -mindepth 1 -type d`.
- `excluded.<name>` counts every non-directory entry an exclude covers, by `lstat` size, under that exclude's name. Directories inside an excluded tree are not counted. Sockets and FIFOs are always excluded, under the names `socket` and `fifo`: `find "$HOME" -mindepth 1 \( -type s -o -type p \)`.
- `$HERMES_HOME/av-events/nap/` is pruned from every count (`-path "$HERMES_HOME/av-events/nap" -prune`); `av-events/` itself is counted.
- A directory-name exclude (`dir_any_depth`) matches directories only (`-type d -name <match>`), and Hermes's runtime files (`gateway.pid`, `cron.pid`, `gateway.lock`, `processes.json`, `.backup.lock`) are excluded only at the `$HERMES_HOME` root (`-path "$HERMES_HOME/<name>"`).
- The home count never includes `/var/lib/approvald` (it is outside the home), and neither does the manifest's `tree`. The store's member parity is the control plane's own: it decrypts the list it staged; the box records only the pair's shas and the counts it was given.

`nap-archive.ts --dry-run` (batch 0) needs no key, run file or fold and writes nothing. It prints the bundle's `tool_sha256`, the walk totals, the per-exclude counts, and how many files it cannot read, cannot archive, or that another uid owns. It also prints how many `-wal` files are non-empty, the absolute and escaping symlinks (`links_absolute`, `links_escaping`), the size of `files.json` against its cap (`files_json_bytes`, `files_json_max`), the largest file (`largest_file_bytes`), names and symlink targets that are not UTF-8 (`file_name_invalid`), symlinks at managed paths (`links_at_managed_path`), whether a store copy is staged (`store_copy_staged`: `blob`, `none` or `partial`) and the browser-profile files that stay excluded (`browser_profile_files`; the manifest also flags `browser_profile_dropped`).

Exit codes: 0 done; 64 refused before any write but `progress.json` (key, run file, URL, bundle sha, rules, fold record, WAL, a live gateway, the store copy staging, `files.json` too large, a file over the tar's limit, a name or a symlink target that is not UTF-8, a symlink at a managed path, a run id already spent); 1 failed (a file that changed or could not be read: nothing is ever skipped; a transport error; a gateway that came back); 2 usage; 130/143 on INT/TERM. On every exit it reaches, the archive deletes the run file, its pid file and the staged store blob and list, except that a run that stops with its complete stream on record (a transport failure: resumable) keeps the staged pair. A resume never re-checks the staging: the pair is already inside the stream's ciphertext, and the manifest's store shas are the stream's (the first staging of the run). A KILL or OOM leaves them, and so does a resumable failure (the staged pair); the control plane's own cleanup (its `cleanupCmd`, run as hermes, not as root) must remove the run file, the pid file, `approvald-store.enc` and `approvald-store.members.enc` (and any stale `approvald-store.tar.gz`) and check they are gone before any restart. A re-run with the same run id resumes only a complete stream; a run whose stream was discarded, or that failed with no stream, is spent (`run_id_spent`), and the control plane starts a new run. Tests: `install/tests/nap-archive.test.ts` and `install/tests/restore-state.test.ts` (a loopback stub bucket and synthetic homes only).

## How it runs

Time-sensitive and background prompts run as **Hermes/OpenClaw cron jobs**. The seven proactive jobs (the 02:00 prefetch, the morning brief, the opportunity drops, the negotiation summary, the evening questions and the hourly pending opportunity alert, which has no once-a-day mark and alerts each newly pending card once) each run `skills/index-network/scripts/proactive.ts <action>` as their pre-run script, which gathers and cleans the facts and ends with the wake line; their prompts only render that Script Output and never ask for a tool (`docs/deployment.md`, "The proactive jobs"). The daily memory signal sync runs at its own cron time. Cron has its own scheduler and runs isolated sessions, so each tick starts fresh from the workspace files. The memory signal sync cron runs `agentvillage_memory_signal_gate.py` first; unchanged, missing, or empty `memories/MEMORY.md` (profile entries left out) exits before the model sees the prompt. The Agent Plaza selfie sender is an operator one-off script, not a recurring cron. It reads a tenant-local packet first, falls back to Turing Falls credentials when configured, and emits `wakeAgent:false` after deterministic handling. Its operational files are outside model-read memory: `ops/agentvillage/events/agent-plaza-selfie.jsonl`, `ops/agentvillage/state/agent-plaza-selfie.json`, and `ops/agentvillage/media/agent-plaza-selfies/`. When an image is available and the tenant has `TELEGRAM_BOT_TOKEN` plus `TELEGRAM_HOME_CHANNEL`, the script sends the photo directly through Telegram Bot API `sendPhoto`, records non-secret ops telemetry plus sanitized `lastFollowupContext`, and returns `wakeAgent:false` so OpenClaw does not duplicate the message. URL-sourced Plaza packets cannot reference tenant-local image paths; they must provide base64 image bytes. Follow-up handling happens later in ordinary chat through prompts/instructions, not by parsing replies in the script. The token usage audit is different: when explicitly enabled, it is a script cron, non-LLM by default, with delivery gated by the script's final `wakeAgent` line. It inspects local dashboard session summaries, `cron/jobs.json`, and metadata fallback only when useful; it writes cooldown state to `memory/token-usage-audit.json` and emits sanitized aggregate facts only when it wakes the agent. Cron jobs are installed by `install/install.ts` and restart with the gateway. Future per-backend skills can add their own cron prompts the same way.

> **Retired:** a 30-minute `Edge — heartbeat` cron used to run accepted-opportunity notifications, freshness audits, and Telegram-handle reconciliation. It was removed because each tick loaded ~57k input tokens (full agent context + Index MCP tool surface) and, at 48 runs/day/tenant, drained the per-tenant OpenRouter key budgets fleet-wide (HTTP 402). The prompt file is gone and the cron is not scheduled. Latency-tolerant background work should be folded into the daily digest, an event-driven push, or a cheap deterministic (`--no-agent`) cron instead — see Edge-City/agentvillage#100.

> **Scripts run through `terminal` take the command only (2026-10-04).** Since DATA-314 no scheduled job's prompt runs a script (each runs it as its pre-run script); the rule below still holds for every skill and recipe an agent runs through `terminal`. Before that, most cron prompts had the agent run a Bun script with Hermes's `terminal` tool. Hermes (v0.21.5, release 2026.9.24) rejects a foreground `terminal` call that carries `notify`, `watch_patterns` or `notify_on_complete`, a non-zero `heartbeat`, or `pty`: those arguments apply only with `background=true`, and the call fails at once without running anything. From 2026-10-02 the fleet model (`openai/gpt-6-luna`) filled `notify`/`heartbeat` on every script run, so every script-driven job (digest prepare and send, opportunity drops, evening questions, negotiation summary) failed. Each prompt and skill now says, next to the command, to call `terminal` with exactly `command` (`workdir` allowed) and nothing else, and to retry once without the extra arguments after a background-commands error (Hermes rejects the call before anything runs, so the retry cannot repeat a side effect); `workspace/AGENTS.md` and `workspace/SOUL.md` carry the standing rule. `scripts/tests/terminal-command-only.test.ts` finds every script run and recipe in the agent-facing files (fenced or inline, the inline cron prompts included) and fails when the rule is missing beside one, or when any text invites those arguments. After a roll, check a canary's next scheduled job: its `terminal` call should finish `ok` in seconds, not fail in a few milliseconds with that error.
>
> **The wording alone did not fix it (rc11 canary, 2026-10-04).** The model does not omit arguments when told to: it fills every `terminal` parameter on every call, and `heartbeat`'s schema `minimum: 60` makes its filler value 60, which is truthy, so the foreground call was still rejected; the model retried the identical call four times, then fell back to `execute_code`. The fix that works is in `plugins/av-events`: its `pre_tool_call` hook returns a Hermes `modify` directive that sets only the offending background-only arguments to off values (`heartbeat` 0, `notify`/`notify_on_complete` false, `watch_patterns` null) on a foreground `terminal` call, before Hermes validates it. Kill switch `AV_TERMINAL_ARGS_FIX=0`. The prompt text above stays as the fallback for a tenant where the plugin is absent or switched off. See the plugin README, "Foreground `terminal` calls (DATA-312)".

## Workspace layout

| File | Purpose |
| --- | --- |
| `AGENTS.md` | Canonical session-start instructions plus operating rules. Hosts the dual onboarding gates (skill-side + AgentVillage-side), the cron-schedule trigger, memory contract, opportunity-quality bar, red lines, and group-chat rules. Always injected by OpenClaw. |
| `BOOTSTRAP.md` | OpenClaw convention for the first-run file. AgentVillage ships only a stub pointing to `AGENTS.md` here, because OpenClaw deletes BOOTSTRAP.md after first-run setup — anything stored in it is not durable. |
| `SOUL.md` | Voice, banned vocabulary, "never name the plumbing", boundaries, continuity. |
| `IDENTITY.md` | AgentVillage identity — role, context, tone. |
| `USER.md` | Lived notebook — populated by the active skill's bootstrap ritual from the user's onboarding answers. |
| `TOOLS.md` | Cross-backend rules: channel formatting (Discord/WhatsApp/Telegram), URL preservation, Local files index. Per-backend tool families live in the relevant skill. |
| `HEARTBEAT.md` | Generic heartbeat tick rules + the cross-backend `memory-curation` task. The Index heartbeat prompt has been removed. |
| `skills/index-network/SKILL.md` | Index Network skill bundle entry point. Registered with OpenClaw on install; gates on `mcp.servers.index`. Body points at the bundle's sibling reference files. |
| `skills/edgeos/SKILL.md` | EdgeOS-API skill: events, RSVPs, venues, attendee directory, own profile. Popup-generic; no Edge City India popup id is configured yet. Loaded by OpenClaw alongside index-network. Vendored from `Edge-City/agentvillage-skills`. |
| `skills/edge-india/SKILL.md` | Edge City India background (skill `edge-india-2026`): reads the local snapshot copy in `knowledge/edge-india/` that the `Edge — knowledge sync` job keeps current, never fetches; the schedule, attendees and RSVPs stay with `edgeos`. |

## Configuration guide

AgentVillage's behaviour is markdown-driven. Almost everything you'd want to change lives in `workspace/` or `skills/<backend>/`. This section maps common customizations to the file that owns them.

**Deploy cycle.** All edits go into this repo. The agent only sees them after `install/install.ts` runs again, since the installer copies `workspace/` and `skills/` into `~/.openclaw/workspace/`. Re-running without `--wipe-user` preserves the attendee's `USER.md`, `MEMORY.md`, and the welcome marker — safe for content/tone edits. The installer also snapshots an existing `memory/welcome-state.json` marker, restores it if a normal update deletes it, and repairs clobbered content when the previous marker suppressed the welcome. Use `--wipe-user` only when you want the next session to send the welcome again. Chat does not re-run profile setup. Existing installs must reinstall the package to copy updated skill markdown into the Hermes/OpenClaw workspace.

### Tone & voice

| You want to… | Edit | Notes |
|---|---|---|
| Tighten or loosen overall voice (more analytical / more playful) | `workspace/SOUL.md` | The "voice" rules apply to every message the agent composes. Voice exemplars in skill bundles inherit from here. |
| Change banned vocabulary (e.g. drop a word, ban a new one) | `workspace/SOUL.md` | Bans propagate to all skill prompts via SOUL.md. |
| Change the canonical look of welcome / digest messages | `skills/index-network/exemplars.md` | These exemplars are the bar the agent imitates. Edit the literal sample messages, not abstract rules. |
| Rename the agent (rebrand for another event) | `workspace/IDENTITY.md` + every `prompts/*.md` referring to "AgentVillage" | Grep `AgentVillage` under `workspace/` and `skills/`. Also update `COMMUNITY.md` and `package.json` `name` if forking. |
| Add or change emoji conventions | `skills/index-network/exemplars.md` and `skills/index-network/prompts/*.md` | Exemplars set the look; the morning brief's shape is in `brief.md`. |

### Content

| You want to… | Edit | Notes |
|---|---|---|
| Update community facts (dates, headcount, venue, programming format) | `workspace/COMMUNITY.md` | This is the only authoritative source the agent reads for community context. Don't duplicate the facts into prompts. |
| Change what the morning brief says or how it's structured | `skills/index-network/prompts/brief.md` (what the model writes), `skills/index-network/scripts/proactive.ts` (`briefView`: exactly what the model is given), `skills/index-network/scripts/proactive-text.ts` (cleaning and scanning), `skills/index-network/scripts/build-daily-brief-context.ts` (fetching announcements, calendar and Index counts) and `skills/index-network/scripts/approvals-waiting.ts` (the count of things waiting in the resident's approvals, DATA-222) | The model never receives third-party free text: add a field to `briefView` only if it is a date, the resident's own data, a sanitised schedule fact, an organiser announcement, an Index count or a cleaned name. |
| Change the welcome message | `skills/index-network/scripts/welcome.ts` (the text) and `workspace/AGENTS.md` "First-message gates" (when it runs, and the fallback copy) | The welcome is gated by `memory/welcome-state.json` and should run once per install, not once per Hermes session. |
| Change the lived-notebook (`USER.md`) template | `workspace/USER.md` | Chat does not fill this from a profile tool. Editing the file in `workspace/` only affects the empty stub copied in by `--wipe-user`. |
| Change how the agent calls EdgeOS APIs (events, attendees, RSVPs, venues, wiki recipes) | `skills/edgeos/SKILL.md` | This is the hand-edited recipe file. The auto-refreshed reference data under `skills/edgeos/references/` is a different surface — see "Backends & skills" below for the don't-edit-this caveat. |

### Behaviour & gates

| You want to… | Edit | Notes |
|---|---|---|
| Add, remove, or reorder operating rules (memory contract, opportunity quality bar, red lines, group-chat rules) | `workspace/AGENTS.md` | This file is always injected by OpenClaw on every session — durable, unlike `BOOTSTRAP.md`. |
| Add a new first-message gate (e.g. another skill needs onboarding) | `workspace/AGENTS.md` "Active skills" section + the new `skills/<name>/bootstrap.md` | Gates loop over the active-skills registry. Add the skill row first, then point its bootstrap at the trigger condition (server flag, local marker, …). |
| Change the returning-user first-message framing | `workspace/AGENTS.md` "First-message gates" | The digest schedule is fixed (set in `install/install_index.ts`) and not adjustable from chat. |
| ~~Change heartbeat tick behaviour~~ | n/a | The 30-minute `Edge — heartbeat` cron was retired (it drained OpenRouter key budgets fleet-wide). The Index heartbeat prompt has been removed — see #100 for replacement approaches. |
| Change how URLs / formatting render per channel (Telegram, WhatsApp, Discord) | `workspace/TOOLS.md` | Cross-backend rule: Telegram is Markdown, not HTML — raw `<…>` tags get escaped. |

### Schedule & cron

Index background work runs as fixed cron prompts — **memory signal sync `0 1 * * *`, prepare `0 2 * * *`, send `0 8 * * *`, opportunity drops `0 12 * * *` and `0 17 * * *`, negotiation summary `0 14 * * *`, evening questions `0 19 * * *`, and the pending opportunity alert hourly at `20 * * * *` (08:00 to 22:00 only; installed paused in rc29, `PENDING_ALERT_ENABLED=true` turns it on)** (village time, IST) — and the end user can't change those schedules from chat. Memory signal sync has a deterministic `memories/MEMORY.md` hash preflight, so unchanged days do not wake the model. The Agent Plaza selfie sender is run explicitly by operators for one-off closeout sends and has a deterministic opt-in/packet/media/Telegram preflight, so unavailable Plaza or missing Telegram config stays silent. The installer can override cron times (see "Overriding the Index cron times" under **Install**). The 30-minute heartbeat cron and former Agent Plaza selfie cron were retired.

| You want to… | Edit | Notes |
|---|---|---|
| Override the Index cron times for one install | the matching flag/env from the install table above | Optional, full 5-field cron expressions. Flag wins over env; invalid values fall back to the default. |
| Change the default Index cron schedule for everyone | `install/install_index.ts` (`DIGEST_CRON_SPECS`) | The installer writes the cron entries from this table. Existing installs pick up changes on the next `install.ts` run. |
| Change one resident's job (schedule, delivery window, zone, paused), add or remove a job from a template, or preview a job on a team tenant | run `bun install/jobs.ts <list\|set\|add\|remove\|preview>` inside that tenant | No roll needed, and a roll keeps the result. One line of JSON out. Contract: [docs/design/job-settings.md](docs/design/job-settings.md). |
| Change a cron prompt without changing the schedule | `skills/index-network/prompts/<name>.md` | Hermes stores prompt copies in cron jobs. Hosted residents are refreshed by an explicit per-tenant update from the control plane (see `docs/deployment.md`; the former `post-merge` workflow was retired on 2026-09-25: its `/hooks/sync` target no longer exists in the control plane, and a merge to `main` changes no running resident), which reruns the installer. For non-control-plane installs or recovery, run `HERMES_HOME=<resident-home> bun install/reconcile_digest_crons.ts` after updated skill files are copied. |
| Change the memory-sync preflight | `skills/index-network/scripts/memory_signal_gate.py` + `install/install_index.ts` script wiring | The script reads local operational state only and should emit `wakeAgent:false` unless `$HERMES_HOME/memories/MEMORY.md` changed outside its profile entries. |
| Change the Agent Plaza selfie preflight/follow-up context | `skills/agent-plaza/scripts/agent_plaza_selfie.py` + `skills/agent-plaza/prompts/selfie.md` + `skills/agent-plaza/SKILL.md` | The one-off script reads configured Plaza packets or a local ops handoff, writes only under `ops/agentvillage/...`, stores sanitized `lastFollowupContext` on successful sends, and should emit `wakeAgent:false` when Plaza is unavailable. |
| Enable the token usage audit cron | `--token-usage-audit-cron "<expr>"` or `TOKEN_USAGE_AUDIT_CRON="<expr>"` | Disabled by default. When enabled, quiet runs remain non-LLM; alerts require meaningful usage plus an actionable driver and respect a 72-hour per-driver cooldown. |
| Turn the pending opportunity alert on or off | `PENDING_ALERT_ENABLED=true\|false` (env or `$HERMES_HOME/.env`) or `--pending-alert-enabled true\|false` on an install; for one resident with no roll, `bun install/jobs.ts set --job pending --enabled true\|false` inside the tenant (a sandbox exec; the control plane's routes do not know the job yet) | Installed paused in rc29. An install with the switch unset leaves an existing job's pause state alone; `true` never overrides a hold in `av-events/job-holds.json`. |
| Disable the token usage audit cron | omit `TOKEN_USAGE_AUDIT_CRON`, pass `--skip-token-usage-audit-cron`, or set `TOKEN_USAGE_AUDIT_CRON=off` | The reconciler removes the managed audit cron when no explicit schedule opts in. |

### Backends & skills

| You want to… | Edit | Notes |
|---|---|---|
| Wire a brand-new backend | new `install/install_<name>.ts` (modeled on `install_index.ts` for MCP+cron wiring or `install_edgeos.ts` for env-token wiring) + new `skills/<name>/` bundle with `SKILL.md` + register in `workspace/AGENTS.md` "Active skills" | Add the installer call to `install/install.ts` and include the skill in `EDGE_SKILL_NAMES` so it is copied into the runtime workspace. |
| Extend an existing backend (Index, EdgeOS) | The matching `install/install_<name>.ts` and `skills/<name>/` bundle | Runtime config (env vars, MCP entries, cron jobs, CLI commands) lives in `install_<name>.ts`; agent-facing instructions live in the skill bundle's `SKILL.md` and siblings. |
| Wire optional env vars an existing backend needs | `install/install_<name>.ts` + the Prerequisites section of this README | The installer writes `env.vars.<NAME>`; the gateway exposes those to the agent's shell tools on next start. `install_edgeos.ts` is the worked example. |
| Change which skills the agent loads | `workspace/AGENTS.md` "Active skills" section | Mark a skill as eager (gates fire at session start) or reactive (only consulted when needed). |
| Retire a skill this repo no longer ships | `install/paths.ts`: move the name from `EDGE_SKILL_NAMES` to `RETIRED_SKILL_DIRS` | On the next roll the installer removes `$HERMES_HOME/skills/<name>/` from every home, one `→ removed retired skill <name> from <root>` line each; a name on both lists fails at load. Skills on neither list (Hermes's bundled ones, a resident's own) are never touched. `geo-esmeralda` is the first (DATA-360). |
| Update the India reference snapshot (wiki, guides, website) | Don't edit by hand — the sync workflow does it | `.github/workflows/sync-edge-india-references.yml` runs `scripts/sync-india-references.ts` against `p2p-lanes/edge-agent-skill` every 15 minutes and, only when a complete, India-scoped snapshot changed, opens or refreshes one pull request from `bot/india-refs` that a person merges into `main` (it never commits to `main` itself); a failed or partial upstream run keeps the last snapshot. Each agent's `Edge — knowledge sync` job copies it into `knowledge/edge-india/` every 30 minutes, verified against `SNAPSHOT.json`; the skill falls back to the snapshot of the agent's release tag and never fetches in a turn (`skills/edge-india/README.md`). The Esmeralda references are frozen. The recipes in `SKILL.md` are hand-edited — see the "Content" section above. |

## Auth

Skills in this repo are public. Each backend gates access with its own per-user credential, wired in by the matching per-backend installer:

- **Index Network (today's wired backend)** — per-user API key returned by `POST /api/networks/:id/signup` (see [Integration API: Authentication](#authentication) above). `install/install_index.ts` writes it into `mcp.servers.index` as the `x-api-key` header.
- **EdgeOS** — per-user tokens issued via OTP through the EdgeOS portal. `install/install_edgeos.ts` writes `EDGEOS_API_KEY` and `EDGEOS_BEARER_TOKEN` into the runtime environment when provided; the skill's scripts use `EDGEOS_API_KEY`.

The skill files describe HOW to call each backend's APIs; the per-backend credential is what unlocks them.

## Contributing

Maintained by the Edge City and YoursTruly teams. Direct push access is limited to project collaborators; PRs from the community are welcome and will be reviewed.

## Project links

- Edge City: https://edgecity.live
- Previous popup, Edge Esmeralda 2026: https://edgeesmeralda.com
- Substack post (Edge Esmeralda): https://edgeesmeralda2026.substack.com/p/the-agent-village-experiment-at-edge

## License

MIT. See [LICENSE](LICENSE).
