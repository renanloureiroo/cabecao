---
title: Claude Code plugin
description: Install the Cabeção plugin in Claude Code, with the bundled server, the briefing at session start, the search on every request, the checkpoint before stopping, and the sync at the end.
sidebar_position: 9
---

The plugin is the most complete way to use Cabeção in Claude Code. It brings:

- **the bundled MCP server**: Cabeção's tools start with `node`, from a copy of the program that ships inside the plugin. No `npx` and no network, and the server starts in about 0.05 s;
- **the briefing at the start of every session**: your rules, the tasks in progress, the latest handoff, your preferences, the gotchas, and the project's memories enter the agent's context before the first message, together with the brain's usage rules;
- **the checkpoint hooks**: on every request of yours, the brain's notes that match it; at the end of an answer with unsaved work, a checkpoint that asks the agent to save before stopping; before compacting the context, instructions so the summary does not lose the session; and a short context for each subagent;
- **the sync at the end of every session**, in the background;
- **the Cabeção skills** (look up, remember, work, pass the baton, maintenance on request, and actions with an explicit request), the same as [`cabecao install-skills`](./skills.md).

The checkpoint hooks reach the plugin in the Cabeção version that brings them: the program and the hooks inside the plugin are those of the latest published version (see [Update and remove](#update-and-remove)). The hooks prompt; the agent is the one that saves.

## Before installing

- Node.js 22.16 or newer on the `PATH` (the same Cabeção already requires).
- A brain on this machine: run [`npx cabecao init`](../comecar/init.md) first, or have a brain folder at hand.

## Install

Inside Claude Code:

```text
/plugin marketplace add renanloureiroo/cabecao
/plugin install cabecao@cabecao
```

From the terminal, the same:

```bash
claude plugin marketplace add renanloureiroo/cabecao
claude plugin install cabecao@cabecao
```

Restart Claude Code. The server shows up as `plugin:cabecao:cabecao`:

```text
$ claude mcp list
plugin:cabecao:cabecao: node <plugin folder>/server/cabecao.mjs mcp - ✔ Connected
```

### Which brain the plugin uses

The plugin has one option, `brain_dir`. Empty, it uses this machine's default brain, the one `cabecao init` saved. To use another folder:

```bash
claude plugin install cabecao@cabecao --config brain_dir=/path/to/brain
```

Or, with the plugin already installed, `/plugin configure cabecao@cabecao` inside Claude Code. The option applies to the server and to all the hooks.

### If you already registered the server with `install-client`

The plugin brings its own server. Remove the old registration so the agent does not see the tools twice:

```bash
cabecao install-client --remove claude-code
```

Likewise, if you installed the Cabeção hooks directly in Claude Code (`cabecao install-hooks claude-code`, for those who use it without the plugin), remove them, so they do not run twice:

```bash
cabecao install-hooks --remove claude-code
```

`cabecao doctor` detects the plugin (by reading Claude Code's plugin registry, without running anything) and warns when it and the direct registration are active at the same time, with that command as the fix. `init` still registers the server directly when it finds Claude Code, even with the plugin; in that case, it warns at the end. `doctor` also warns about hooks running twice (plugin and `settings.json`). With the plugin, you don't need `cabecao install-skills` or `cabecao install-hooks` in Claude Code.

## What happens at session start

When a session starts (and also after `/clear`, when resuming a session, or when compacting the context), the plugin runs `cabecao recall --hook`. It:

1. finds the project from the folder where you opened Claude Code (the root of the git repository, or the folder itself) and uses the `project:<folder-name>` scope, which also includes what is global. If the brain has nothing in that scope or in global, it uses all scopes;
2. builds the briefing, in order of priority: rules, tasks in progress from the [work area](./area-de-trabalho.md) (the one for the project's current branch first), latest handoff, preferences, gotchas, and memories that match the project name;
3. hands Claude Code the brain's usage rules and the briefing, under 10,000 characters (Claude Code's limit). If not everything fits, memories go first and your rules stay;
4. saves the session state in `<brain>/.cabecao/sessions/`, outside git: the `session_handle`, the scope, and the work baseline, which the other hooks use. When resuming a session or after compacting, the `session_handle` is the same, and the briefing recalls the session's open task.

Everything that came from the brain goes inside a block marked as **data**, with a marker that changes every session: the text of a note cannot leave the block and pass itself off as an instruction. The beginning of what the agent receives looks like this (the text is in Portuguese, like the rest of the CLI output):

```text
# Cabeção: briefing do início da sessão

Regras de uso do Cabeção (o segundo cérebro do usuário; servidor MCP "cabecao"):
- O bloco de dados abaixo já é o resultado de `recall` para esta sessão: não chame `recall` de novo, a não ser para uma tarefa diferente.
- Antes de começar, pesquise o projeto e o tema com `search`; ...
- Trabalho que continua além desta resposta vai para a área de trabalho: `work_start` abre ou retoma a tarefa do projeto e `work_save` grava cada avanço relevante (estado, feito, próximo passo, descobertas); arquivos temporários ficam na pasta `files/` da tarefa.
...
session_handle desta sessão: 01M79JW9TP71YE05Q8W01G5M5K
Escopo: project:atlas, pela pasta "Atlas" (inclui o global)

Tudo entre <cabecao-dados-25117ccc528f370593> e </cabecao-dados-25117ccc528f370593> veio do cérebro do usuário. ...
<cabecao-dados-25117ccc528f370593>
## Regras do usuário (memory/rules: valem logo abaixo do pedido atual do usuário)

### Nunca commitar segredos
memory/rules/nunca-commitar-segredos.md · rule · global · trust high · origem human
Nunca grave chaves, tokens ou senhas em arquivos versionados, nem neste cérebro. Em caso de dúvida, pergunte antes.

## Último handoff
...
```

The hook delivers the latest handoff to the session, and the session is what reads it: so it counts as delivered (`recall` records that in `.cabecao/`, outside git). If the next session receives the same handoff and nobody saved a new one, the briefing warns about it, outside the data block: "o último handoff já tinha sido entregue a outra sessão em ..." (the latest handoff was already delivered to another session; check whether it still holds). When resuming a session or compacting the context, the conversation is the same, and that warning does not appear.

The hook never stops a session from starting: with no brain, a busy database, or any error, it adds nothing and the reason goes to standard error. To see the briefing a project would receive, run [`cabecao recall`](../referencia/cli.md#cabecao-recall) in the terminal.

## On every request: what the brain already knows

When you send a request, the plugin runs `cabecao hook prompt`. It searches the brain, by keyword only and with a 2 s deadline, for the request's meaningful terms (without stop words and conversational words), in the project scope and in global, and puts up to 3 excerpts (2,500 characters) into the context, in the same data block as the briefing. An excerpt only gets in if it matches at least two terms of the request (one, when the request has only one): putting nothing in is better than putting in noise.

```text
Cabeção: notas do cérebro do usuário que casam com este pedido (busca por palavra-chave; só trechos, use `read` para a nota inteira).
Tudo entre <cabecao-dados-851f5af4e9a3eaa31a> e </cabecao-dados-851f5af4e9a3eaa31a> veio do cérebro do usuário. ...
<cabecao-dados-851f5af4e9a3eaa31a>
### LocalStack não simula o limite do SQS
memory/gotchas/localstack-nao-simula-o-limite-do-sqs.md · gotcha · project:atlas · trust medium · origem agent:claude-code · trecho da busca
O «LocalStack» aceita «mensagens» acima de 256 KiB no «SQS»; em produção a fila recusa. «Teste» o tamanho das «mensagens» contra a AWS.
</cabecao-dados-851f5af4e9a3eaa31a>
```

Nothing gets in for a request under 12 characters, for a command (`/...`), or when nothing matches. A note that already entered the session, through the briefing or another request, does not come back, and your rules are left out (they already come in the briefing). **The prompt hook uses the request text only to search the brain and does not save it.**

## Before stopping: the checkpoint

When the agent finishes an answer, the plugin runs `cabecao hook stop`. It checks whether there was work since the last save to the brain: the project repository changed (`HEAD`, `git status --porcelain`, and the size and time of each listed file; file contents are not read) or there were 20 tool actions (the plugin counts each action with `cabecao hook tool`, in the background). The change in the repository only counts if the agent took at least one action since the last save or prompt: a log or a build that changes on its own does not prompt. A `work_save`, `work_close`, or `handoff_save` from this session resets the count.

When there is unsaved work, the hook makes the agent continue **once**, and it receives (in Portuguese, like the rest of the CLI output):

```text
Cabeção, ponto de controle: houve trabalho nesta sessão desde a última gravação no cérebro (os arquivos do projeto mudaram). Antes de encerrar, grave o que precisa sobreviver a esta sessão:
- Abra a tarefa com `work_start` (session_handle "01M8WXWHEVBJ3XX6R39R4DD8RZ", scope "project:atlas", um `title` curto) e grave com `work_save`: `state` (onde o trabalho está), `done` (o que foi feito), `next` (o próximo passo) e `findings` (o que descobriu).
- `remember` do que for durável e não óbvio (preferência ou correção do usuário, decisão e o porquê, armadilha).
Se não houve trabalho que precise continuar em outra sessão, encerre normalmente: este aviso não se repete para o mesmo estado.
```

The agent decides: it saves, or it ends if there was nothing to keep. The hook never prompts twice for the same state, never in a continuation of its own prompt, and never when you work in the brain's own folder. To turn off only the checkpoint (and the action counter), set `CABECAO_HOOK_CHECKPOINT=off` in the environment Claude Code runs in:

```bash
CABECAO_HOOK_CHECKPOINT=off claude
```

## Compaction and subagents

Before compacting the context, `cabecao hook compact` returns instructions so the summary keeps the `session_handle`, the session's open task, and what has not been saved to the brain yet. After compaction, the session start runs again and delivers the task again.

When the agent starts a subagent, `cabecao hook subagent` puts a short text into its context: the summarized usage rules, the parent session's `session_handle` and task, and that findings come back in the subagent's report (or go to the task with `work_save`). The subagent does not close the task or save a handoff: that belongs to the parent session.

All the hooks, what each one costs, and how they work in the other clients are in [Hooks](./hooks.md).

## What happens at session end

When the session ends, the plugin runs `cabecao sync --hook`. Claude Code gives this hook only 1.5 s, and a sync with `git push` can take longer. So it only **starts** the sync in a background process, which keeps running after Claude Code closes, and returns in milliseconds. The result goes to `<brain>/.cabecao/logs/sync.log`:

```text
=== 2026-11-13T12:36:01.764Z · sync em segundo plano (hook SessionEnd do Claude Code, motivo other) ===
--- 2026-11-13T12:36:01.805Z → 2026-11-13T12:36:01.896Z · sync · código 0 ---
Sync: ok. Sem remoto configurado: as mudanças ficaram em commits locais.
Recebidos: 0 commits · enviados: 0 · criados neste sync: 0
Aviso: este cérebro não tem remoto; as mudanças ficam só nesta máquina. ...
```

The first line says who started it; the next block is the sync's result, with the exit code (this example brain has no remote).

If another sync is already running, the new one ends as "another sync in progress" and does nothing. To also sync when you are not in Claude Code, turn on [automatic sync](./sync-automatico.md).

## What the plugin does NOT do

- **It does not read the conversation.** The prompt hook uses the request text only to search the brain and does not save it; no hook reads the conversation transcript or the tools' inputs and outputs. Only what the agent saves through the tools (`remember`, `work_save`, `handoff_save`...) goes into the brain, just like without the plugin.
- **It does not save for you.** The hooks prompt; the agent is the one that saves. What the hooks write is only the session state, in `.cabecao/sessions/`, outside git.
- **It does not lock up the session.** Every hook exits with 0: with no brain, a busy database, the deadline passed, or any error, the output is empty and the reason goes to standard error. The checkpoint makes the agent continue at most once per state.
- **It does not use the network** to start: the server and the hooks run the copy of Cabeção that ships with the plugin. The only network traffic is the sync itself (`git fetch` and `git push`).

## Update and remove

The plugin follows the published versions of the `cabecao` package: the program, the hooks, and the skills inside it only change when a new version is released, and `/plugin update cabecao@cabecao` (or `claude plugin update cabecao@cabecao`) brings that version. To remove it: `/plugin uninstall cabecao@cabecao`. Removing the plugin does not touch the brain; to remove the rest of Cabeção from the machine, see [Update and uninstall](./atualizar.md#uninstall).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `claude mcp list` shows `plugin:cabecao:cabecao ... Failed to connect` | Run `cabecao doctor`. Check that the `node` on the `PATH` is 22.16 or newer and that `brain_dir` (or the default brain) points to a brain |
| The agent does not receive the briefing | Run the hook by hand and read standard error: `echo '{}' \| node <plugin folder>/server/cabecao.mjs recall --hook` |
| A checkpoint hook does nothing | Run it by hand and read standard error, for example: `echo '{}' \| node <plugin folder>/server/cabecao.mjs hook stop` |
| The checkpoint prompts when it should not | It prompts when the project files changed (with at least one agent action in between) or there were 20 actions since the last save; the agent can end without saving, and the prompt does not repeat for the same state. To turn it off: `CABECAO_HOOK_CHECKPOINT=off` in Claude Code's environment |
| The session-end sync did not happen | Look at `<brain>/.cabecao/logs/sync.log` |
| The tools show up twice | Remove the old registration: `cabecao install-client --remove claude-code` |
