# Glossary

## 投委会 (Committee)

The product in this repo: a portfolio manager who convenes independent expert analysts and issues a decision. It gives advice only and never places an order.

## 工厂 (Factory)

The Tiny Software Factory: a software factory whose job is the Committee's codebase — maintaining it, fixing it and building new features. It does not make investment judgements and does not operate the Committee's daily runs.

_Avoid_: calling the Factory an "operator" or "secretary" of the Committee; it builds the Committee, it does not run it.

## AI Trading Workflow (ATW)

A feature of the Committee, built by the Factory: one durable, resumable pipeline that takes a question from signal through research, plan, risk and red-team review, decision, follow-up review and scorecard, recording every step. It never places a real order; at most it trades on paper.

_Avoid_: confusing it with the Factory's own AI Developer Workflow, which builds software rather than making trading decisions.

## 工作记录 (Work record)

What the Factory writes after each piece of work: what it did, the pull request, and the test results. Work comes from issues; the Factory never merges its own pull requests.
