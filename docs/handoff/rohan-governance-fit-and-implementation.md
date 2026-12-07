# Rohan's $10k governance experiment: fit and implementation

## What cyberneticsutra.com is
- A book and movement site: "human-centered AI with democratic steering", inspired by Chile's Project Cybersyn.
- "Five Organs" model: Citizens choose goals, Digital Twins map reality, AI Optimizers suggest paths, Public Goods Hubs deliver, Auditors check power.
- Loop: Sense, Decide, Act, Learn, Audit. Tagline: "The machine proposes. The people decide. The auditors verify."
- No concrete voting or funding mechanism on the site yet. The Prototypes section is still unrendered placeholders.

## Fit with our goals: strong
- Same thesis as Agent Village: every resident has an agent that knows them, and agents help the group decide.
- We already built most of the "people decide" and "machine proposes" plumbing for India:
  - **Referenda** (`agentvillage-app/docs/REFERENDA.md`): frozen question and options, per-resident Telegram card from their own agent, vote page, deadline, close, ratify.
  - **Agent predictions**: each resident's agent and ODIN predict how they'd vote; the card can say "I think you'd prefer X, vote for what you actually want". Predictions are revealed only after close. This is a ready-made "AI proposes, humans decide, audit after" experiment.
  - **God Constitution** (`docs/GODCONST_ODIN.md`): residents submit statements, ballot, agent elicitation chat, ODIN rates and authors bridging statements. Good fit for the "Citizens choose the goals" step.
  - **Research events** (`docs/REFERENDUM_EVENTS.md`): prepared, prediction, delivery, vote, closed, ratified all land in the data warehouse. Covers the "Auditors verify" step.
- Real money makes it the first referendum with stakes, which is the missing piece in our current experiments.

## Village OS touchpoints
- **Identity**: EdgeOS sign-in via the app's third-party surface (scoped token). One person, one vote, verified residents only.
- **Referenda**: run the funding decision as one or more polls. Owner workflow is prepare, open, close, ratify.
- **God Constitution**: use for the goal-setting round before the money round.
- **Telegram reach**: each resident's own agent delivers the card; Broadcast (`agentvillage-controlplane/docs/BROADCAST.md`) for announcements.
- **ask_village** (`docs/VILLAGE_ASK.md`): agents can summarise what the main group is saying about proposals.
- **Gold Stars** (`docs/GOLD_STARS.md`): an existing peer-recognition signal; could inform or seed a "who contributed" allocation round.
- **Data / research**: events flow to agentvillage-data under existing consent rules.
- **Skylight**: optional visual surface (a "commons" or proposals space on the island) if Rohan wants something playful.

## Implementation sketch
1. **Goals round (days 1-3)**: residents submit what the $10k should achieve (God Constitution intake, or a lighter "statements" form). ODIN clusters into 3-5 goals.
2. **Proposals round (days 3-6)**: residents or projects submit short proposals tagged to a goal. Agents help draft and can surface matches.
3. **Decision round (days 6-8)**: one referendum, or a small series, with options = proposals. Agent recommendation on the card, vote on the web. Pick a rule up front: winner-take-all, top-N, or proportional split by votes.
4. **Act (day 8+)**: Edge City or Rohan pays out off-platform to ratified winners. We do not hold or move funds in code.
5. **Audit (end of popup)**: publish the totals, the agent-vs-human prediction comparison, and the payout receipts.

Build effort, if we reuse referenda as-is: mostly config and copy, plus a proposal-submission form. New work would be:
- a proposal intake page (or reuse GODCONST intake with a different cohort);
- a proportional-split result view, if not winner-take-all;
- a public results/audit page.

Alternative: Rohan builds his prototype standalone and we only give him EdgeOS sign-in plus a Telegram broadcast. Cheaper for us, loses the agent-prediction angle.

## Open questions for Rohan
- What does his prototype do today, and what stack? Does he want it to be the UI, or to plug into our referenda?
- Who can vote: all India residents, ticket holders only, or a cohort?
- Decision rule: single winner, multiple winners, or proportional split? Quadratic or one-person-one-vote?
- Who holds and disburses the $10k (Edge City, Rohan, a multisig)? Any constraints on recipients?
- Timeline: India runs to Nov 1, so it has to close with time to pay out.
- Is he OK with research data collection under our existing consent, and with agent recommendations on the ballot?
- Does he want the Cybersyn framing (goals, twins, optimizers, auditors) to be explicit in the UX?
