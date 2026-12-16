# Telegram relay pilot: the box's half

For one agent, the control plane becomes the only holder of the agent's Telegram bot token. The box reaches its own
bot only through the control plane's relay, with a relay token that works there for that one bot and nowhere else
(Telegram refuses it). This page is what the overlay does on the box. The relay itself, the webhook and the approval
cards are the control plane's.

## The switch

Two variables, set by the control plane in one step:

| Variable | Value on a pilot box | Otherwise |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | the relay token (letters, digits, `_` and `-`; no colon) | the bot's real token, as today |
| `TELEGRAM_BOT_API_BASE` | `https://<control plane host>/approval-relay/pilot`, exactly | unset or empty |

`TELEGRAM_BOT_API_BASE` is read from the installer's environment when it is set there (even empty), otherwise from
`$HERMES_HOME/.env`, as `AV_SLEEP_MODE` is. Its one accepted value is the control plane's host (the one the av-events
tools pin) with the path `/approval-relay/pilot`: https, no user, port, query, fragment, trailing slash or other
path, no surrounding spaces. Any other value is refused: the installer prints one warning line that names the
variable and never the value, and changes nothing (Telegram settings, `.env`, Hermes). The name, the path, the host and
the real token's form are one constant each, in `install/nap-state-paths.ts`; the Plaza selfie script holds a copy of
the name, path, host and token form that a test keeps equal, and reads `.env` by the installer's own rule (the last
assignment wins; `export`, quotes, comments, spaces around `=`, CRLF and a leading BOM read as the installer reads
them), one table of shapes run through both readers.

BotFather's form is `<bot id>:<secret>` with an id of at least 8 digits and a secret of at least 30 of
`A-Z a-z 0-9 _ -`: the floor Hermes itself uses when it redacts a bot token. A token with a shorter id counts as not
BotFather's, which is the safe side wherever the form decides: it is never sent to Telegram in place of the relay.

Hermes itself never needs the variable: it is not on the box image's list of variables Hermes may see
(`box-image/hermes-env.names`). The installer turns it into Hermes's own setting.

## What the installer does with it on

- Writes `platforms.telegram.extra.base_url` = `<base>/bot` and `base_file_url` = `<base>/file/bot` in
  `$HERMES_HOME/config.yaml`. python-telegram-bot appends the token, so every call goes to
  `<base>/bot<relay token>/<method>` and every file download to `<base>/file/bot<relay token>/<path>`.
- Forces `platforms.telegram.extra.drop_pending_on_cold_boot: false` in the pilot step itself (whatever sleep mode
  says), so messages sent while the box restarts are kept (the relay answers `deleteWebhook` without doing anything in
  any case).
- Removes from `$HERMES_HOME/.env` every line that holds a bot token of the real form (`<digits>:<secret>`, Hermes's
  own redaction pattern): any key, a token inside a longer value, a comment. Every other line keeps its bytes. Prints a
  count and the key names. A `.env` that is a symlink is left alone with a warning (replacing it would leave the token
  at its target).
- Warns, by name, when its own environment's `TELEGRAM_BOT_TOKEN` still holds a real-form token (the host sets that
  variable; the installer cannot change it).
- Patches Hermes's standalone Telegram sender (`tools/send_message_senders.py` `_telegram_bot`, used by the
  send_message tool and scheduled deliveries) so the Bot it builds uses the same address the gateway reads from
  `config.yaml`. With no address configured the Bot is upstream's. If the config cannot be read, a token of
  BotFather's form gets upstream's Bot and any other token's send is refused with one error, never made at
  Telegram's own address. The check line is
  `agentvillage-install: telegram_sends_patch=<applied|already-applied|anchor-missing|...>`; anything but the first two
  is a warning, and those sends then fail at Telegram (which refuses the relay token) until it is fixed.
- Prints `agentvillage-install: telegram_relay_pilot=on` (or `=invalid`).

Every step is idempotent: a second run changes no byte.

## Off

Unset or empty: none of the above runs, and the installer's output files are byte for byte what they were before this
feature (a test runs the installer's Telegram steps both ways over the same homes). If the pilot's address is still in
`config.yaml` from an earlier run, it is taken out (only an address of the pilot's form; one set by hand is never
touched). Switching off does not bring a real token back: the control plane writes the token it holds. A patched
`send_message_senders.py` stays patched and behaves as upstream once the address is gone.

## The Plaza selfie script

`skills/agent-plaza/scripts/agent_plaza_selfie.py` sends its photo to Telegram's own Bot API when the variable is
unset or empty and its token is of BotFather's form, to `<base>/bot<token>/sendPhoto` when it is the accepted value,
and nowhere at all otherwise: a refused value ends the run with the reason `telegram_api_base_invalid`, and a token not
of BotFather's form with the switch off ends it with `telegram_token_not_botfather_form`. A relay token is never sent
to Telegram. Neither reason line prints a value.

## Wake and restore

`TELEGRAM_BOT_API_BASE` is on the nap rules' re-minted keys (`CP_REMINTABLE.env_keys`), beside `TELEGRAM_BOT_TOKEN`:
an archived value is never merged back, so the wake alone decides whether the box comes back as a pilot box. With the
pilot on (the restore's environment, else the `.env` the wake wrote), the restore also never brings back a line
holding a real-form bot token: not merged, not kept in `env.archived` or a hard link to `.env`, and taken out of the
wake's own `.env`. Off, the restore is as before. The control plane must leave `TELEGRAM_BOT_API_BASE` unset, not
blank, in the restore's environment on a pilot wake: a blank name there reads as off, whatever the wake's `.env` says.

## Checks for someone with access to the box

Names and counts only; none of these prints a token. The sweeps cover `$HERMES_HOME/.env` (and, at a restore,
`env.archived` and a hard link to `.env`) only: a copy anywhere else (a `.env.bak`, `auth.json`, logs, sessions, shell
history) stays, so the switch-on sheet runs the home-wide count below and requires 0.

```sh
# The switch and the address Hermes reads (hosts and paths only).
grep -c '^TELEGRAM_BOT_API_BASE=' "$HERMES_HOME/.env"
grep -E '^\s+base_(file_)?url:' "$HERMES_HOME/config.yaml"
grep -E '^\s+drop_pending_on_cold_boot:' "$HERMES_HOME/config.yaml"
# Files under the home holding a real-form bot token: the count must be 0.
grep -rlE '(^|[^0-9])[0-9]{8,}:[A-Za-z0-9_-]{30,}' "$HOME" 2>/dev/null | wc -l
# The gateway's own environment (run as the box user): 1 means a real-form token is still there.
tr '\0' '\n' < /proc/"$(pgrep -f 'hermes gateway' | head -1)"/environ | grep -cE '^TELEGRAM_BOT_TOKEN=[0-9]+:'
# Hermes's standalone sender is patched: 1 (the Hermes checkout is $HERMES_HOME/hermes-agent on a checkpoint box).
grep -c "agentvillage overlay patch: Telegram sends at the gateway's Bot API address" \
  "$HERMES_HOME/hermes-agent/tools/send_message_senders.py"
```
