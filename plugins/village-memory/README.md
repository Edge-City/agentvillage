# `village-memory` plugin (D3)

A Hermes **memory provider** (`kind: exclusive`), activated by `memory.provider: village-memory`
(the installer writes it on every run; `install/village_memory.ts`). It is never listed in
`plugins.enabled`. The built-in USER.md / MEMORY.md store stays on beside it.

```
plugins/village-memory/
  plugin.yaml   manifest (kind: exclusive)
  __init__.py   register(ctx) -> ctx.register_memory_provider(VillageMemoryProvider())
  tests/        pytest; one test drives the real Hermes v2026.9.24 discovery when a Hermes tree is present
```

## What it does

| Surface | Behaviour |
|---|---|
| `system_prompt_block()` | `$HERMES_HOME/knowledge/agentvillage/_profile.md` (the control plane is its only writer, see D3-CONTRACT), read fresh at every prompt build, line 1 (the manifest) stripped and its sha checked. |
| `resident_profile()` | The same file read now, with the same caps. |
| `resident_context(query)` | Keyword search over `knowledge/agentvillage/*.md` (`_profile.md` included, other `_`/dot files skipped). A scan, no index, nothing written. Hits are `{ref, snippet, score}`, `ref` = `knowledge/agentvillage/<file>:<lines>`. |
| `prefetch`, `sync_turn`, `on_memory_write` | No-ops. |

## Caps and sessions

- **Private session** (a DM, or no chat type on cli / tui / desktop / local): with `model.context_length`
  of 200,000 or more, the whole profile, at most 80,000 code points. On a smaller or unknown window,
  only the sections before `## Shared on the Context page`, within 8% of the window at 3.5 chars per
  token (25,200 on a 90K box). Both tools.
- **Shared chat, room or cron run** (audit #3): only the profile's lines tagged Edge City India 2026, in
  cp#487's three forms (`- t (marker; Edge City India 2026)`, an app line `- t (Edge City India 2026)`,
  `Summary (Edge City India 2026): t`; the tag is the line's last parenthesis), under their section and
  card headings, read only from the claim sections (Context tags, From the village group, the mini-app
  `## From <app> (saved by your agent with <app>; ...)` sections). Never a raw section (Setup profile,
  Shared on the Context page), an untagged line, a Private line or an unknown section. Classified on the
  raw decoded text, whole lines: a line holding an invisible code point, a control character (`\r`
  included) or a fence tag never opens a section or counts as shared. cp's order is enforced: a claim
  heading after a raw heading, or an app heading (exactly cp's, one name twice) before Shared on the
  Context page, stops the read there. **Fail closed:** a
  file without cp#487's `(Private: ...)` line under both raw headings, or with no shared line, gives no
  block. Capped like the reduced block (8% of the window). The note says "Share only lines tagged Edge
  City India 2026". No tools; a tool called there answers `unavailable in group sessions`. A provider
  not yet initialised gets this block too.
- **The share rule in a private session:** when the file tags its lines (`profile_tagged`), the block's note
  says that whatever leaves the chat (a zzz.bot room, a group, ODIN, the village, Index, another agent) uses
  only lines tagged Edge City India 2026; an untagged file gets no rule.
- **The box's community** (v3 O2a, `community_audience` in the USER.md gate block): "Edge City India 2026"
  and `agentvillage/edgecityindia2026` above are the default. A v3 box image's root supervisor writes the
  control plane's community record to `/opt/av-box/community.json` (root's file, which the agent cannot
  write, unlike `.env`). When it names another community, that community's sharing label and audience id
  take their place: in the shared lines, both notes, and the tags entry's Shape I mark. With no file (every
  Railway box) nothing changes. If the file is there but unusable (not root's regular file, writable by
  others, or misshapen), nothing is shared: no block outside a private session, no share rule, no item of
  the USER.md tags entry outside a private session (an entry with no marks included), and no stated goal,
  interest or preference to Index (`stated_goals`, `statedItems`).
- **The built-in USER.md** (review-b L32588, ov#558 S1/S2, the context seat on N3): Hermes core puts
  `memories/USER.md` into every session's prompt. What a person tells their agent in the private chat does not
  reach a group: the private chat gets the file byte for byte, and any other session (a group, a scheduled run, an
  unknown chat type) gets an **allowlist** of two entry kinds (`shared_entry`), each known by its own exact shape
  and added by a private session alone:
    - the app's tags entry, as its own line allowlist keeps it (below);
    - the control plane's `[Village vote, kept by the Agent Village app]` note, line for line, without its
      `Your recommendation:` line (`vote_note_shared`).

  Every other entry is the agent's own note, a name included, and stays in the private chat. So does any entry
  or tags item with the **Private mark** in its words, whatever its kind (`private_marked`: the Agent Village app's explicit-mark rule,
  `src/lib/village/private-mark.ts`, row for row; "privately" or "a private dinner" is no mark). Two entries are
  Private by their own marks too (`PRIVATE_ENTRY_MARKS`, cp memory-entry.js CP_ENTRY_MARKS): the app's raw setup
  profile `[Edge City profile, written at setup]` and the control plane's
  `[God Constitution conversation, kept by the Agent Village control plane]` note. The gate is ONE block of code, byte-identical
  here and in `av-events/_user_md_gate.py` (a test holds them together), installed by both plugins'
  `register()`, so it never depends on this provider loading:
  - **The seam:** it wraps `agent.system_prompt._memory_parts` once per process. A session that is not
    private gets the USER.md block with the allowlist's entries (the header stays; a block left with nothing,
    or in a shape the gate does not know, is dropped whole, and so is every block when the gate fails). A private session gets it byte for byte. The provider decides only once `initialize` bound the
    session (`session_known()`); an agent with no initialised provider is judged on Hermes's own init facts.
  - **MEMORY.md** is part of the prompt in the member's private chat only, as `workspace/AGENTS.md` says. The
    same seam: the private chat's prompt holds the block byte for byte; the prompt of any other session (a
    group, a scheduled run, an unknown chat type), and of a session the gate has no verdict on, holds no
    MEMORY.md block.
  - **A restored prompt** (one Hermes takes from the session store) follows both rules: outside a private session
    av-events has it built through this gate once in each process, whatever `AV_PROMPT_REFRESH` says, and every
    turn's prompt has no MEMORY.md block and has USER.md as the gate renders it there.
  - **Fail closed:** a Hermes without that seam gets the store gate instead: `MemoryStore.format_for_system_prompt`
    keeps the allowlist's entries alone in the USER.md block for EVERY session (the DM still has the setup text
    under `_profile.md` "## Setup profile"). The store cannot tell the session, so MEMORY.md is part of no
    prompt there. One WARNING.
  - **The app's tags entry** (lead L32765 R1, `[Context tags, kept in the Agent Village app]`): outside a
    private session it is rebuilt from an ALLOWLIST of line shapes (`tags_entry_shared`), the opposite of
    closed ov#560's denylist. Lines are split as the Index readers split them (`\r\n`, `\r` folded) and
    matched whole:
    - **Shape S**, kept: the mark, the app's header and either sections note (render.ts, byte for byte), a
      card heading or `Removed by you:` (any case, as Index compares it), a blank line.
    - **Shape I**, the only item a marked entry keeps: `- <words> (<setup|you|telegram>[, intros chat
      <12 hex>], <public|village|agentvillage/edgecityindia2026>)`, the tail lower case as the writers
      print it. Words, here and in Shape U: any character but a parenthesis, a line break, a control
      character or U+FEFF (Index judges visibility on the tail alone, which is printable ASCII).
    - **Unmarked mode** (Index's B3: an entry with no mark reads as before): when EVERY line is Shape S,
      Shape U (`- <words>` with an optional `(<setup|you|telegram|guess|chat>[, intros chat <hex>][,
      guess])`), a gift line (`- <words> (gift <hex>)`), a group post (`- <words> (group <12 hex>)`) under
      `From the village group:` (and that heading), or a `Summary:` line (any words, no line break) or the
      "Summary removed by you" line, and no line is a sections note, the entry keeps its `setup`, `you`
      and `telegram` items with no `, guess`, and its gift lines under `Can offer:` (Index takes those there
      as stated items). In either mode an item with the Private mark in its words goes. Summary and group lines are never kept. Any other line anywhere, a tail that is not
      one of those exact parentheses included, makes the entry marked (no third mode, no "mark attempt"
      test).
    - An item stays only under a card heading, never beside its own removal ("Removed by you" lines go:
      Index never takes them); after a line that is not printable
      ASCII and not an item line, nothing is kept until the next heading (a reader may read a heading
      there that the gate does not). A heading stays only over a kept item; an entry left with no item
      keeps its mark, header and note. So nothing kept is wider than Index's `statedItems` on the same
      entry (a property test over the app's and the cp's goldens and generated lines, which also counts
      the read loss: 7 of the goldens' 1,121 stated lines).
    - What the entry keeps depends on its own lines alone, never on the fingerprint set (what other
      sessions saw marked), so no shared prompt tells whether a line is Private elsewhere (security review
      of 00a03e01).
    - Every dropped line of 24 characters or more is fingerprinted, at load too, so a memory result or an
      agent note quoting one is judged as one quoting a Private entry; a memory-tool result's tags entry
      that the allowlist would change is left out whole (a shorter dropped line has no fingerprint). A
      failing gate leaves the tags entry out, as it does the Private entries. A private session never
      runs any of it.
  - **The memory tool** (av-events hooks), outside a private session only. The write check is keyed on
    the call's target and action and on the Private marks (public constants), never on a fingerprint
    (review-b ov#563 S1-d): `pre_tool_call` refuses a USER.md change or removal (a replace, a remove, a
    batch on USER.md or with an op naming it that holds anything but adds) with one message, "Your
    human's profile notes (USER.md) can only be changed or removed in your private chat with them. You
    can still add a new note here."; a USER.md add and every MEMORY.md write go through (ov#565 N1-r3: a
    group, a cron run and Hermes's background review after a group turn can add a note about the human
    again), unless the text it writes (`content` or `new_text`, of the call or a batch op) holds a Private
    mark: then "That text carries a private-entry mark; only your private chat can write it." The mark is
    a constant the session itself supplied, so the refusal answers nothing about the Private text; it
    stops a forged setup entry and a whole reproduced one (Hermes would answer "Entry already exists").
    The same refusal meets a USER.md add whose text has a line that opens (after Python's and
    JavaScript's whitespace) with the app's tags mark, the setup mark or the vote note's mark (`opens_app_entry`,
    R2): only a private session adds an entry of a kind the allowlist keeps. For the tags entry besides, Hermes
    would append it, and the Index readers take the LAST entry starting with the mark (as the app and the
    cp keep it), so the appended one would stand as the app's tags entry. A note naming the mark inside a line goes
    through. A text on either target that holds Hermes's block separator or a block title (`MEMORY (your
    personal notes)`, `USER PROFILE (who the user is)`) is refused with "That text carries a heading of the
    memory blocks themselves. Write the note without it." A call or a batch op with a text in both of its text
    fields is refused with "That call carries two texts (content and new_text). Send the note once, in content."
    Every other unmarked MEMORY.md write goes through.
    A USER.md note added there is read in the private chat's prompt, and in no other.
    `transform_tool_result`
    leaves Private entries out of every result (`current_entries`, `replaced_entry`, `removed_entry`,
    `replaced_entries`, ...), USER.md and MEMORY.md alike, by marks and fingerprints,
    except a self-written entry (below), and makes an add's reply the same whether or not Hermes found
    the text already stored (ov#565 S1-r4 (a)): "Entry already exists (no duplicate added)." reads
    "Entry added.", and `usage`, `entry_count` and the current char count in Hermes's text are left out
    of every result, so no later result shows by the store's size whether an add was deduped (dropped,
    not set to a constant: no figure is better than a wrong one; only Hermes's ACP display shows them,
    and only when present). A call whose target is unknown counts as USER.md; the result of a call whose
    arguments cannot be read is held to the MEMORY.md rule too. A DM keeps
    Hermes's own tool. "Private" needs positive evidence: a direct chat type or an explicit local surface
    from Hermes's session context, else Hermes's own session row for the session id; empty or unknown
    (`thread`, `forum`, `supergroup`, anything else) is not private, and cron never is.
  - **Stored entries in the memory tool's answers:** outside a private session a USER.md result holds the entries
    the allowlist keeps unchanged and no other, whoever wrote it and whatever the call carries. A MEMORY.md result
    holds the entries such a session stored itself (below), and one that a replace or a remove named whole to find
    it, and no other, `current_entries` in the order of their text and not of the file. A list leaves the others
    out, a single entry reads "[left out: a MEMORY.md entry; this is not a private chat with your human]"
    (USER.md: "a private USER.md entry"). An answer that `old_text` fits more than one entry says so and names no
    entry (Hermes's `matches` is left out). Adds, replaces and removes on MEMORY.md all work there.
  - **Fingerprints:** an entry this process has seen marked (load_from_disk, the prompt gate) is still
    Private after its mark is gone, for the prompt gate and every memory-tool result (not the write
    check): each line of 24 characters or more, by sha256, in memory only. One set per process, on
    Hermes's `MemoryStore` class (`village_private_line_digests`), read by both copies of the gate
    (ov#563 N4-d).
  - **Self-written entries:** once Hermes answers that it stored a MEMORY.md text for a session that is not
    private, the result filter records the digest of that WHOLE text, stripped as Hermes stores an entry
    (`village_self_written_digests`, on the same class, at most 65,536, oldest dropped). Only the text Hermes
    stores counts (`stored_texts`: `content`, or `new_text` when there is no `content`; of a batch its adds and
    replaces alone), and none of a call that failed or waits for approval. A text Hermes found stored already is
    recorded like a new one, so no later answer tells the two apart. A MEMORY.md entry is compared whole, never
    line by line, so an entry of the private chat that holds such a text beside other words stays out, and an
    identical one shows only what the group itself typed. Hermes's own text in a result (an error that echoes
    `old_text`) is judged with the call's texts cut out. No prompt but the private chat's holds such a note, a
    group's own included. The USER.md prompt header outside a private session counts only the entries it shows.
  - **Residuals:**
    - Restart: the record is in memory only, so after a restart the texts a group wrote earlier are left out of
      its results, each alike.
    - MEMORY.md substring edits (N2-r4, round-1 S4, owned by data, since v2.1.23): a group's MEMORY.md
      replace or remove whose `old_text` is part of a DM-made MEMORY.md entry succeeds (and changes that
      entry) where a wrong guess finds no match. The entry itself stays out of the result.
    - Capacity: an add of a text already stored never fails for room, a new one can; so a group that
      first fills USER.md to the brim with its own notes can tell a deduped add from a new one. It
      needs USER.md filled with junk the human sees in a private chat.
    - The record's bound: past 65,536 later writes a group's older text is left out again, as
      after a restart, whatever it says.
  - **Release canary:** `scripts/check-user-md-gate.py` (run with Hermes's interpreter and source against
    the box's HERMES_HOME) prints `user_md_gate provider=<seam|snapshot|none> av-events=<...>`; exit 0 only
    when both are `seam`.
  - `AV_VILLAGE_MEMORY` does not turn any of it off. F1 renders USER.md and MEMORY.md through the same gate
    (`village_user_gate`, `village_memory_gate`), and for a filtered session reads the prompt as stale while a
    Private mark is in or after its USER.md block, or another entry follows the gated block.
  - **Limits:** fingerprints do not survive a restart; the allowlist needs none of them.
- A file over 400,000 bytes, a symlink, a hard link, a non-regular file, or one that is not UTF-8
  gives an empty block. Nothing ever raises into Hermes.
- Every output loses Hermes's `INVISIBLE_CHARS`, C0/C1 controls (not tab or newline) and
  `<memory-context>` fence tags. Logs carry codes and counts only.

## Switches

- `AV_VILLAGE_MEMORY=0|false|no|off` (process environment, else `$HERMES_HOME/.env`, read per call):
  empty block, tools unavailable. `is_available()` stays true with no I/O.
- F1 (`av-events/_prompt_refresh.py`, D7) hashes the same file and rebuilds and persists a live
  session's prompt when the profile changes (reason `profile_md`).

## Hermes facts relied on (v2026.9.24)

- Discovery: `plugins/memory/__init__.py:64-71` (the words `MemoryProvider` / `register_memory_provider`
  in the first 8 KB), `:90-136` (user dir `$HERMES_HOME/plugins/<name>/`), `:332-358` (`register(ctx)`).
- The general manager skips `kind: exclusive`: `hermes_cli/plugins_discovery.py:253-257`.
- Activation: `agent/agent_init.py:1298-1331`; init kwargs (`hermes_home`, `platform`, `agent_context`,
  `chat_type`): `:1221-1251, 2303-2306`.
- Block joined uncapped into the volatile tier: `agent/memory_manager.py:432-436`,
  `agent/system_prompt.py:515-540, 776`.
- Tools: schemas read before and after `initialize` (`memory_manager.py:363-405, 112-158`), dispatched
  by the manager (`agent/tool_executor.py:1634-1641`), never deferred by `tool_search`
  (`tools/tool_search.py:149-162`).
- USER.md and MEMORY.md reach the prompt only through `agent/system_prompt.py` `_memory_parts` (:515-525),
  called by bare name at :776; each block is `MemoryStore._render_block` (`tools/memory_tool_store.py:20-23`):
  separator, `USER PROFILE (who the user is) [usage]` or `MEMORY (your personal notes) [usage]`, separator,
  entries joined by `\n§\n`.
- Hermes executes every top-level `*.py` of the directory (`plugins/plugin_loader.py:117-125`): keep
  the runtime in `__init__.py`.
