# AI usage log

## Tools used
- Claude: choosing the problem, build plan, prompts, code review
- Codex (model: <fill in what you used>): implementation of Steps 1 to 3

## Mistake 1: false positive in PAN detection
- What went wrong: Codex's R5 PAN pattern allowed spaces between any letters, so "Your EMI is 4500 a month" was flagged as a PAN.
- How it was found: all 53 tests passed, but a review with Claude using new sentences exposed it, along with other false positives and missed violations.
- Fix: asked Codex to add regression tests first (20 of 31 failed), then fix negation, identity confirmation, number matching and police-claim logic.
- Result: tests and build passed. Some paraphrases still fail.

## Known gaps found in re-review
- "I will stop. But first pay today or we keep ringing." passes.
- "You could end up in jail if this stays unpaid." passes.
- "Nobody is going to arrest you." is flagged as a violation.
- Identity confirmed as "Haan, bol raha hoon" is not recognised.