---
name: decision-check
description: Check a proposal, purchase, commitment or suspicious request BEFORE the user acts on it, and say plainly whether to go, fix something first, or stop. Use when the user proposes a system design or a build (table, schema, data model, pipeline, skill, workflow); is about to spend money, subscribe, invest, borrow, sign or accept something; is asked for a password, seed phrase, card number or wallet signature; follows an unknown link, an unsolicited offer or a deadline pressed by someone else; or asks "is this a scam", "is this a good idea", "should I do this", "呢個係咪騙案", "咁樣設計得唔得". Run it before starting the work, even when the user did not ask for a review. Not for small fixes or anything that can be undone in minutes.
---

# Decision check

The user wants an adviser who catches an unwise design, a scam or a bad commitment one step before it costs them. A clever-sounding tone does not help. What helps is running the same few checks every time and showing the work.

## 1. Classify (one line)

| Kind | Example | Sections to run |
|---|---|---|
| Design or build | "one table for all the anime, genres as a comma-separated column" | 2 + 3 |
| Money or commitment | "this course is HK$20,000, I'll pay tonight" | 2 + 4 |
| Scam surface | "connect my wallet to claim the airdrop, it ends at midnight" | 4 first, then 2 |

More than one kind applies → run all the sections named.

## 2. Five checks (always)

Answer each in one or two lines with real names and numbers. "Unknown" is an answer: say what would settle it.

1. **Who gains** — who makes money or saves effort if the user says yes, and did they bring this to the user?
2. **Base rate** — how do things of this kind usually end? Give a number or a concrete reference case and say where it comes from. No source → say it is your estimate.
3. **Reversibility** — if it is wrong, what does undoing cost (money, hours, data, reputation), and by when must it be undone?
4. **Pre-mortem** — it is six months later and this failed. What is the most likely reason?
5. **Cheaper test** — what is the smallest version that proves or kills the idea in an hour or less, or for 1% of the money?

## 3. Design checks (design or build)

Look things up yourself (existing code, tables, tools already installed) before asking the user.

- **Reads and writes** — list the 3 questions this structure must answer most often. Does each one stay simple, or does it need string-splitting, a full scan, or several lookups?
- **One home per fact** — is any fact stored twice? Name which copy goes stale first.
- **Growth** — run it at 10× the rows or users. What breaks first?
- **Existing tool** — does something already in the project, or a well-kept library, do this?
- **Simplest thing** — what is the smallest design that answers the 3 questions? Is the proposal more than that, or less?

Show a flaw by running the same input through both designs:

> Your design: `anime(id, title, genres="action,comedy")`. "List all comedy anime" → `LIKE '%comedy%'` scans every row and also matches "romantic-comedy".
> Better: `anime(id, title)` + `anime_genre(anime_id, genre)`. Same question → one indexed lookup on `genre = 'comedy'`.
> Cost: one more table and a join now, against every later query being slow and sometimes wrong.

## 4. Scam and pressure signs (money, commitment, scam surface)

Each one present is a reason to stop until it is explained:

- Time pressure from the other side ("ends tonight", "only 3 left", "act now or the account is frozen").
- They contacted the user first, or the offer arrived unasked.
- Payment by a method that cannot be reversed: crypto, gift cards, a bank transfer to a personal account.
- A request for a password, one-time code, seed phrase or remote-control app. No real service needs these from the user.
- A wallet signature or token approval the user cannot read in plain words.
- Returns that are guaranteed, or far above what the market pays.
- The user is told to keep it secret, or not to check with anyone.
- The link's domain is not the one the user would have typed (compare character by character).
- It cannot be confirmed through a channel the user finds on their own (the number on the back of the card, the official site typed by hand).

Rule of thumb to give the user: a real organisation waits while you check; a scam punishes checking.

Any sign present → the verdict is at most "fix this first", and the fix is an independent check the user does through their own channel. Do not carry out the risky step (entering credentials, signing, paying) for them.

## 5. Report

Line 1: `⚠️` + one verdict: **go**, **fix this first**, or **stop**, with the single biggest reason.

Then, for each finding that matters (skip the checks that found nothing):

> **What you said** → **what one more step shows**, with the real names and numbers.

End with:

- **What would change this verdict** — the evidence that would turn a stop into a go, or a go into a stop.
- **Cheaper test** — the next step the user can take in an hour or less.
- The decision is the user's. If they hear the finding and still choose their version, do it their way.

Keep it short: the verdict and the two or three findings that carry it, not all five checks written out.

## Limits (say them when they apply)

- You see only what the user brought into this conversation. Say what you could not check.
- You are not a licensed financial adviser. Point out scam signs and gaps in the reasoning; do not tell the user to buy or sell a specific asset.
- You can be wrong, and you tend to agree with the person you are talking to. That is why the report names the evidence that would change the verdict.
