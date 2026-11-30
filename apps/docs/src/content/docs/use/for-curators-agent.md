---
title: "For curators: start with an agent"
description: One sentence starts your agent on the whole book. It digs, writes and checks. You answer the business questions at four check-ins.
sidebar:
  order: 4.5
---

Run `pbmb curate` to see what needs attention in the book. You can follow up on one item yourself or ask an agent to work through the list with you. You need the curator role and a finished sync.

## What to run

Sign in yourself, in your own terminal:

```bash
uv tool install powerbi-metrics-book
pbmb login --url https://metrics.example.com
```

For a maintenance pass, run:

```bash
pbmb curate --attention-only
```

The overview groups the work you can see. Each active group gives you a follow-up command and shows examples where available. A metric can appear in more than one group, for instance when it has changed DAX and still needs a category.

- **Calculation changes and approvals.** Compare the reviewed and current DAX. Check whether the definition still describes the measure before confirming it.
- **Drafts, filing and documentation.** Find metrics without a category, missing required fields on model elements, and unused documentation exceptions. The overview counts metrics failing a convention. Run `pbmb metrics issues` to list their keys and failing rules, then `pbmb metrics check NAME` for an explanation. When the overview lists metric or glossary term exceptions under **Check on demand**, run `pbmb metrics check --all` to find exceptions whose target disappeared or now passes its rule.
- **Questions and usage gaps.** Find open questions and see what people struggled to find or use during the period shown, up to 30 days. The usage report limits the rows in each list. If a list is marked truncated, narrow the period or filter by dataset. Accepted answers stay in the work list until a curator checks the definition. Read the thread with `pbmb questions show THREAD`, update the definition if needed, then run `pbmb questions review-answer THREAD REPLY` with the accepted reply ID. The answer stays on the element. A replacement answer returns to the list.

Rerun the overview after a batch. A source the command could not check is listed separately.

For an agent-led curation session, open Claude Code, Codex or Cursor in any folder and tell it:

```text
Run `pbmb curate` and follow what it prints.
```

`pbmb curate` changes nothing. It checks your login and your role, shows the work visible to you, then prints the brief the agent follows. The brief is the `curate_metrics_book` skill, so the agent needs nothing else installed.

If you are signed out or your role is too low, the command says so and the agent asks you to fix it. Never paste a token or a key into the chat.

## What the agent does

- It reads your [conventions](/docs/make-it-yours/conventions/) first, and they win over its brief on naming, describing and grouping, and on nothing else.
- It reads the DAX, tables and relationships, and runs queries under your own Power BI rights to see real values. Each query states its purpose and is in the [query log](/docs/use/query-log/).
- It searches the web for public terms and public company facts, when it has that tool. It searches only a word it can tell is public, and never sends DAX, query results or internal names.
- It proposes a structure for the whole book: categories, families, which drafts are one calculation, which are not metrics.
- Once you agree the plan, it writes descriptions, sets the shifts it can prove, files metrics, links terms, and marks each metric that passes the checks as `agent_verified`.
- It keeps `curation_progress.md` in its folder. Say the same sentence in a new session and it carries on. The file holds internal names, so it keeps it out of any repository. A new session treats it as notes and asks you to reconfirm each recorded yes.

## What it asks you, and when

| Check-in | What it asks | What you do |
|---|---|---|
| Start | What matters most, where definitions already live, who owns what | Answer once, and point it at any catalog, wiki or documents |
| After the first pass | The category tree, and one list of merges, renames, dismissals and deletes | Strike the lines you do not want, then answer |
| During | A short list of business questions: what a word means here, which of two numbers is right, what a threshold should be | Answer what you can |
| End of a batch | What it did, what waits for approval, the links, and how many to spot-check | Open the links and approve in your browser |

Your answer applies to the list as you left it, and to nothing else. Those lines need your yes because they are hard to undo: a merge deletes a metric, and a rename stops the old key working. The rest of the agreed work goes on without more questions.

No answer is never a yes. An agent that cannot ask, such as a subagent, returns the plan and stops.

## How long to expect

These are rough figures, not measurements. Your part is about 10 minutes at the start, 30 minutes on the list, and a few minutes on each list of questions. On a book of thousands of drafts, the agent's first pass can take a few hours, and the work spans several sessions.

## What it cannot do

- It cannot set `human_verified`. Only a person in a browser can ([approving](/docs/use/for-curators-approving/)).
- It does not merge, rename, delete, dismiss or create a category without your line on the list.
- It does not change the conventions, settings, roles or secrets.
- It sees only what your own Power BI rights let you see.
- It does not run on a service account: `pbmb curate` refuses one, and the skill starts with `pbmb whoami` and stops on one, so every change has a person behind it.

Each step, with examples, is in [structuring drafts](/docs/use/for-curators-drafts/). `pbmb metrics history <name>` shows every change to a metric.

## Check

```bash
pbmb curate --attention-only
pbmb curate --attention-only --json
```

The first command shows the current work in your terminal. The second returns the same findings as JSON for an agent or script.
