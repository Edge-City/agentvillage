# Handoff: Special Projects [AV2 + Skylight]

Handoff note for the Claude project "Special Projects [AV2 + Skylight]", written 2026-12-07 when the project owner (Timour, `timkosters`) moved to a new Claude account. Use it to pick the work up from a new project.

## Scope
- A project for side work that touches Agent Village (AV2) and Skylight.
- Repositories attached:
  - `Edge-City/agentvillage`
  - `Edge-City/agentvillage-app`
  - `Edge-City/agentvillage-controlplane`
  - `Edge-City/agentvillage-data`
  - `Edge-City/agentvillage-onboarding`
  - `Edge-City/agentvillage-personalization`
  - `Edge-City/agentvillage-skills`
  - `Edge-City/agentvillage-telegram`
  - `Edge-City/skylight`

## Current state
- One piece of work was done: a fit check and implementation sketch for Rohan's $10k governance experiment (cyberneticsutra.com). Finished 2026-10-18.
- No code changes or pull requests came out of this project before this note.
- Project memory was empty. No other decisions were recorded.

## Rohan's governance grant idea
Full notes: [rohan-governance-fit-and-implementation.md](rohan-governance-fit-and-implementation.md) (copied from the project's shared folder).

### Verdict
- Strong fit. The site's loop ("the machine proposes, the people decide, the auditors verify") matches what Agent Village already built for India.
- Real money would make it the first referendum with stakes.

### Existing pieces it would reuse
- Referenda: `agentvillage-app/docs/REFERENDA.md`
- Agent and ODIN vote predictions, revealed after close (part of referenda)
- God Constitution intake and ballot: `agentvillage-app/docs/GODCONST_ODIN.md`
- Research events: `agentvillage-app/docs/REFERENDUM_EVENTS.md`
- `ask_village`: `agentvillage-app/docs/VILLAGE_ASK.md`
- Gold Stars: `agentvillage-app/docs/GOLD_STARS.md`
- Broadcast: `agentvillage-controlplane/docs/BROADCAST.md`

### Proposed flow
1. Goals round: residents submit what the $10k should achieve.
2. Proposals round: short pitches tagged to a goal.
3. Decision round: a referendum with agent recommendations on the card.
4. Payout: off-platform by Edge City or Rohan. Our code never holds funds.
5. Audit: publish results, agent-vs-human prediction comparison and payout receipts.

### New build needed
- Proposal intake page (or reuse God Constitution intake with a new cohort)
- Proportional-split results view, if not winner-take-all
- Public results and audit page

Cheaper alternative: Rohan builds standalone; we provide only EdgeOS sign-in and a Telegram broadcast. This loses the agent-prediction angle.

### Open questions (unanswered as of this note)
- What Rohan's prototype does, its stack, and whether it is the UI or plugs into referenda
- Who can vote: all residents, ticket holders, or a cohort
- Decision rule: single winner, several, or proportional; quadratic or one-person-one-vote
- Who holds and pays out the $10k
- Timing (the India popup ran to Nov 1, so this needs a new target event)
- Consent for research data and agent recommendations on the ballot
- Whether the Cybersyn framing should be explicit in the UX

## Open items
- Decide whether to pursue Rohan's experiment, and for which popup.
- If yes, get answers to the open questions above before building.

## Where things live
- This note and the governance notes: `Edge-City/agentvillage` at `docs/handoff/`
- Referenced design docs: paths listed above, in `agentvillage-app` and `agentvillage-controlplane`
