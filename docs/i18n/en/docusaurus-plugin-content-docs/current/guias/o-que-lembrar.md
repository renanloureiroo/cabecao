---
title: What to remember (and what not to)
description: Good practices for a brain that helps instead of getting in the way.
sidebar_position: 8
---

A useful brain is small and reliable. Each memory takes up room in the `recall` briefing and can mislead an agent if it is wrong or stale. The brain's `AGENTS.md` passes these guidelines to agents; they apply to you too.

## Durable memory and work area

Cabeção keeps two things apart:

| | Durable memory | Work area |
| --- | --- | --- |
| What it holds | What holds beyond the task: preferences, decisions and the why, gotchas, facts | The progress of a task: state, plan, next step, findings, journal, and temporary files |
| Where | `memory/` and `wiki/` | `work/<project>/<task>/` |
| How it is saved | `remember` (and `write_page`, `patch_page`) | `work_start`, `work_save`, `work_close` |
| Criterion | Curated: only what is durable and not obvious | Everything the next session, or another agent, needs to carry on |
| How long it lasts | Until it is superseded or forgotten | Until the task closes; the temporary files leave the tree 30 days later |

The "not worth remembering" rules below are for durable memory. In the work area, the criterion is different: if the next session needs to know it to carry on, save it. When the task closes, the agent gets its findings, decisions, and gotchas and saves with `remember` only what is durable. The rest stays in the task's history. See [Work area](./area-de-trabalho.md).

## Worth remembering

| What | Type | Example |
| --- | --- | --- |
| A preference of yours | `preference` | "I prefer PR reviews in short bullet points, by severity." |
| A correction you made to the agent | `preference` or `gotcha` | "In this project, tests run with `pnpm test`, not `npm test`." |
| A decision **and the why** | `decision` | "We moved to SQS because of operating cost; our own queue took 6 hours a month." |
| A gotcha you discovered | `gotcha` | "Integration tests fail if the local database is not cleaned first." |
| A step-by-step that repeats | `procedure` | "How to publish a new version." |
| A fact that changes over time, with the date | `fact` | "Bruno has led Atlas since 2026-09-01." |
| Where the session stopped, with no open task | `handoff`, with the `handoff_save` tool | "I reviewed the PR; the rounding test still needs checking." |
| The progress of a task that continues | `task`, with `work_save` | "Three consumers left; start with the billing one." |
| An outside source (article, meeting notes) | in `raw/`, with `ingest` | "The article on queue costs on AWS." |

## Not worth remembering

In durable memory:

- **What is already in the code, in git, or in the documentation.** The agent reads it at the source, which is always up to date.
- **Details that only matter to the current conversation.** If they matter for the task to carry on, they go to the work area.
- **Secrets.** Passwords, tokens, keys, the contents of a `.env`. Never, not even summarized. Cabeção blocks the known formats (see [Security](../seguranca.md)), but it does not recognize everything.
- **Other people's personal data** without a need for it.

## Habits that help

- **Open a task for work that lasts more than one session.** "Open a task for this in Cabeção" makes the agent call `work_start`; at each step forward, it saves with `work_save`, and the next session (with any agent) gets the state and the next step in the briefing. With an open task, `work_save` is the handoff. When you are done, ask it to close the task (`work_close`).
- **With no task, ask for a handoff at the end.** "Before you stop, leave a handoff" makes the agent call `handoff_save`, and the next session starts where this one stopped. The handoff is valid for 30 days (`expires_at`) and the next one for the same project supersedes the previous one, because a stale handoff only confuses.
- **Let `remember` handle repetition.** Before writing, it looks for similar memories in the same scope and type: the same one is not written again, one that adds updates the existing one, and a fact that changed supersedes the old one, which stays in history. When the rule cannot decide, the agent gets the candidates and chooses. Still, ask for a search before saving something important.
- **Run `lint` now and then.** [`cabecao lint`](../referencia/cli.md#cabecao-lint) points out facts that contradict each other, broken links, memories nobody confirmed for months, expired notes, and open tasks idle for more than 30 days. For old memories: confirm the ones that hold (`confirmed` with today's date) and forget the ones that do not with [`cabecao forget`](../referencia/cli.md#cabecao-forget). An old memory never confirmed already loses weight in search.
- **Do not delete what changed: supersede it.** When a decision changes, the new note carries `supersedes: ["[[decisão-antiga]]"]`. The old one stays there, expired, and answers questions about the past with `--as-of`.
- **Use project scope.** What only applies to one project goes with `scope: project:<nome>`, so it does not show up in the others.
- **Review now and then.** `cabecao undo --list` shows what agents wrote. Undo or fix whatever is wrong.
- **Rules are few and yours.** See [Create rules](./regras.md).
