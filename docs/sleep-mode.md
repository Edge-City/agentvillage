# Sleep mode (v3): the overlay on a box that is stopped most of the day

In Agent Village v3 a resident's box is suspended or stopped when idle and woken on demand. On such a box Hermes's own cron ticker would decide the bill: the 30-minute knowledge sync alone is 48 firings a day, and every job left on the ticker fires while the box is awake for a message and catches up missed slots at every wake. Sleep mode moves that schedule to the control plane.

**Switch:** `AV_SLEEP_MODE`. On only for `1`, `true`, `yes` or `on` (the process environment when present there, even blank, else `$HERMES_HOME/.env`). Unset or anything else is off, and every step behaves exactly as before. Today's Railway boxes do not set it.

## What changes under sleep mode

| Step | Off (today) | On |
|---|---|---|
| `platforms.telegram.extra.drop_pending_on_cold_boot` | Written `false` only when absent | Forced `false`, over a hand-set value too, and in a top-level `telegram:` block, which Hermes reads first; a YAML merge key (`<<`) on that path is first folded into plain keys as Hermes's PyYAML merges it: the message that woke a stopped box is pending at its cold start. No router `base_url` is written: Hermes keeps polling Telegram |
