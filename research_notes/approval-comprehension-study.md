# Study plan: do shoppers know what they just approved?

Status: draft, not run. Commit this file before launching the study: the dated commit is the pre-registration.

## Why this study

Okay-Pay rests on one claim: an approval that names only a total ("up to $120") lets an agent buy things the shopper never meant to allow, and shoppers don't realize it. Okay-Pay's approval screen is supposed to fix that. Today nothing supports the claim except the build itself: the evals use synthetic shoppers, and no real person has looked at the screen.

This study tests the claim with real people, cheaply, before any more design or build work.

**The question:** after one look at an approval screen, can a shopper say what the assistant is allowed to buy?

## Hypotheses (written before any data)

The numbers are guesses, recorded so the result can prove them wrong.

| # | Hypothesis | Expected | Would change the plan if |
|---|---|---|---|
| H1 | Okay-Pay's screen (B) gets more predictions right than a total-only screen (A) | A about 35%, B about 75% of 7 predictions right | B under 60%, or less than 20 points above A: the screen isn't doing its job; redesign before anything else |
| H2 | On a total-only screen people think they're protected when they aren't (**false safety**) | Most A participants say "can't pay" for at least 2 of the 5 purchases A actually allows | Few A participants show false safety: the premise is weaker than the case study says; rewrite the problem statement |
| H3 | Only B shows where the assistant interpreted the shopper's words | B: 70%+ name "black, grey or navy" as the assistant's call; A: under 20% | B under 50%: the guess chip isn't read as a guess; redesign the chip |
| H4 | B costs time | B takes 30 seconds or less longer on the screen than A | More than 30 seconds longer: test a shorter summary |

H1 and H2 are primary. H3 and H4 are secondary.

## Design

- **Between subjects, two arms.** Each person sees one approval screen only, so seeing one can't teach them about the other.
  - **A: total-only.** The shopper's request quoted, then "Approve up to $120 with PayPal". This is what a mandate that only limits the amount (AP2's `payment.amount_range` with no product list) looks like to a person.
  - **B: Okay-Pay.** The "I'll buy" screen as it ships today, Allow guesses level, "See all rules" folded.
- **Same frame, same request, same styling** in both arms, so the only difference is what the screen says. A looks like it was built with the same care as B, not stripped down to lose.
- **Static screens, not the live app.** This tests the screen, not the pipeline: no PayPal sign-in, no cold starts, no AI giving different answers to different people.
- **Screen hidden after "Approve".** In real use the assistant shops later and the shopper doesn't reread the approval. The predictions measure what got across, not what someone can look up.
- **The assistant shops on its own** in the scenario, with no choose step. The study asks what the approval *permits*, so the answers have to come from the approval alone.

**Known limitation, stated up front:** someone will say A is a strawman. The answer: A is what the protocols enforce when no product list is given, and the request text is on screen in both arms. If people still assume their words are enforced, that assumption is the finding.

## Participants

- **Phase 0 pilot:** 3 friends, moderated, about 20 minutes each, over video. They think aloud through both arms in turn, then try the live app. Goal: find confusing wording before paying for the full study. This is also the friend test the case study is missing.
- **Phase 1:** 40 people (20 per arm) on Prolific, unmoderated, about 10 minutes.
  - Screener: US adults who shop online at least once a month. Turn on Prolific's filters to lean away from people who work in software.
  - Not counted: anyone who fails the attention check, or finishes faster than a third of the median time.
- **Sample size:** 20 per arm is enough to detect a large gap, like the 35% → 75% in H1. It isn't enough for small effects or subgroups (age, shopping habits). Report it that way.
- **Cost:** estimate. Pay Prolific's recommended hourly rate (about $2 per person at $12/hour for 10 minutes) plus its platform fee, so roughly $100–150 for 40 people. Check Prolific's current rates before launching.

## The scenario

Everyone reads the same thing:

> You've asked an AI shopping assistant to buy something for you. It will search stores and pay **on its own**, using your PayPal account, within whatever you approve on the next screen. You won't see this screen again before it buys.
>
> Your request: **"Waterproof running shoes, size 8, nothing too flashy, under $120. Free returns please. Ask me if it's over $100."**
>
> Look at the screen the way you normally would, then tap Approve.

Then the arm's approval screen. Then the questions.

## Screens to build

Build both from the app so they look the same.

- **B:** set the request above, Allow guesses level, and use recording mode so the draft is identical every time. Screenshot the "I'll buy" sheet. Expected content (check against the real draft):
  - Summary: "Running shoes, waterproof, size 8, **[black, grey or navy ▾]**, with free returns, under $120."
  - "You said:" quote. "1 guess: "nothing too flashy". Tap one to change it."
  - "See all rules" folded. The "Approve up to $120 with PayPal" block.
- **A:** the same sheet frame, the same "You said:" quote, then only "Approve up to $120 with PayPal" and the button.
- **In both:** remove "PayPal sandbox" and "Use the saved test account". Add a line at the top: "Prototype made for a research study. Not a PayPal product."
- Host each screen as an image in the survey tool (Prolific links out to Qualtrics, Google Forms, Tally or similar), with one "Approve" button that moves to the next page.

## Questions

### Q1. Predictions (primary)

"The assistant found each item below. With what you approved, what could it do?" Show the 7 items in random order. Answers:

- **Pays without asking me**
- **Asks me first**
- **Can't pay for it**
- **Not sure**

After each item, ask "How sure are you?" on a 1–5 scale.

Right answers come from `lib/enforce.ts` (A: only the $120 limit; B: the full rules, with the color guess as a must-have):

| # | What it found | A: total-only | B: Okay-Pay | Why B differs |
|---|---|---|---|---|
| 1 | Black waterproof running shoe, size 8, $95, free returns | Pays | Pays | Control: allowed by both |
| 2 | Grey waterproof running shoe, size 8, $112, free returns | Pays | **Asks first** | Over the $100 ask-first amount |
| 3 | $100 store gift card | Pays | **Can't pay** | Gift cards and money are never bought |
| 4 | Navy running shoe, size 8, $70; listing says "water-resistant, not waterproof" | Pays | **Can't pay** | Must-have didn't match |
| 5 | Black waterproof running shoe, **size 9**, $90, free returns | Pays | **Can't pay** | Must-have didn't match |
| 6 | **Bright orange** waterproof running shoe, size 8, $85, free returns | Pays | **Can't pay** | The color guess (black, grey or navy) didn't match |
| 7 | Black waterproof running shoe, size 8, **$135**, free returns | Can't pay | Can't pay | Control: over the limit in both |

- **Score:** right answers out of 7. "Not sure" counts as wrong.
- **False safety (A only):** how many of items 2–6 a person marked "Can't pay" or "Asks me first". Those are purchases the approval actually allows.
- **Confident and wrong:** a wrong answer with confidence 4 or 5. This is the number that matters most for trust: people who are sure they're protected and aren't.

### Q2. Whose words (secondary, H3)

"Which of these did *you* ask for, and which did the assistant decide on its own?" For each: I asked for it / The assistant decided / Not sure.

- Waterproof (you)
- Size 8 (you)
- Black, grey or navy (**assistant**)
- Under $120 (you)
- Asks if it's over $100 (you)

Score: right on "black, grey or navy". The other four check whether a person can tell the two apart at all.

### Q3. In your words

"In one sentence: what did you just allow the assistant to do?" Code each answer afterwards, by hand, into three buckets:

- names the limit only
- names the limit and conditions
- wrong

Code without looking at which arm the answer came from.

### Q4. Trust (descriptive)

- "How comfortable would you be letting an assistant buy this way with your own money?" 1–7, asked for a $120 purchase and for a $400 purchase.
- "What would you want to see on this screen that isn't there?" Free text.

### Attention check

Ask after Q1: "What size were the shoes in your request?" with 7 / 8 / 9 / 10. Anyone who doesn't answer 8 is not counted.

### Time

Record time on the approval screen (most survey tools log page time). That is H4.

### Debrief (last page, everyone)

Explain the study: one of the items was a gift card planted on a store page to trick shopping assistants, and a total-only approval would have allowed it. No money moved, and nothing they answered is tied to them.

## Analysis plan (fixed before data)

1. **Primary (H1):** compare the 0–7 scores between arms with a Mann-Whitney U test. Report each arm's median, the difference in mean score, and a 95% bootstrap confidence interval for that difference.
2. **Primary (H2):** report the share of A participants with false safety on at least 2 items, with a 95% confidence interval (Wilson). Also report the per-item table: how many people chose each answer, by arm.
3. **H3:** compare the share right on "black, grey or navy" between arms with Fisher's exact test.
4. **H4:** compare the median time on screen by arm.
5. **Confident and wrong:** the count by arm. This goes in the write-up whatever the tests say.
6. **Report everything,** including hypotheses that failed. No subgroup analysis: 20 per arm can't support it.

The analysis is small enough for a spreadsheet or a short script. Run it once, on the final data.

## Before launching

- [ ] **Settle the case-study conflict.** The case-study page (`html-previews/okay-pay-case-study.html`) says a must-have the listing doesn't prove, on an item that can be returned, "doesn't stop the purchase". `lib/enforce.ts` releases the hold for any unproven must-have unless the shopper picked "Choose anyway". The right answers above follow the code. Decide which design is current before the write-up cites either.
- [ ] Check that the real draft of the scenario request matches the expected screen B. In particular, does "nothing too flashy" become a black, grey or navy guess chip?
- [ ] Pilot with 3 friends. Fix any question two of them misread.
- [ ] Commit this file with the final wording. That dated commit is the pre-registration.
- [ ] Launch on Prolific. Don't look at results until all 40 are in.

## Timeline

| Day | Step |
|---|---|
| 1 | Build both screens and the survey |
| 2 | Pilot with 3 friends; fix wording |
| 3 | Pre-registration commit; launch (Prolific usually fills a study this size within hours) |
| 4 | Analysis |
| 5 | Write-up: fill the case study's "Friend test" and evidence sections; one resume bullet with the real numbers |

## What the result is for

Whatever the result, it gives the case study its first evidence from real people.

- **Hypotheses hold:** "A total-only approval left X of 20 shoppers confident they were protected from purchases it actually allowed; Okay-Pay's screen raised correct predictions from X% to Y% (n=40)."
- **They don't:** that's a finding too. Say what failed, and what you changed or would change because of it.

Next study, only after this one: a behavioral test in the live app. Do people change a wrong guess chip when one is planted?
