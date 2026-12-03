---
title: Hooks
description: Cabeção's hooks bring the briefing at session start, search the brain on every request, and ask the agent to save before stopping. What each one does, what it reads, how much it costs, and how to install it in Claude Code, Codex, Cursor, and Gemini CLI.
sidebar_position: 9
---

A **hook** is a command the AI client runs on its own at a moment of the session: when it starts, when you send a request, when the agent is about to stop. Cabeção's hooks use these moments to **prompt** the agent: the brain's briefing at the start, what the brain already knows about the request, and a checkpoint that asks to save the work before stopping. The hooks prompt; the agent is the one that saves, through the tools.

Without hooks, Cabeção works the same way: the MCP server instructions and the skills tell the agent when to look things up and when to save. The hooks take that out of the model's memory and put it into the flow of the session.

## The hooks

| Hook | When it runs | What it does |
| --- | --- | --- |
| Session start | The session starts (also when resuming, after `/clear`, and after compacting) | Puts the usage rules and the brain's briefing (rules, tasks in progress, latest handoff, preferences, gotchas, project memories) in the context, marked as data. Saves the session state |
| Request | You send a request | Searches the brain, by keyword, for the request's meaningful terms and puts up to 3 snippets (2,500 characters) in the context, only the ones that match at least two terms |
| Action | After each agent action, in the background | Adds one action to the session counter |
| Stop | The agent finishes an answer | The checkpoint: if there was work since the last save, asks once to save before stopping |
| Compaction | Before compacting the context | Instructions for the summary to keep the `session_handle`, the open task, and what has not been saved yet |
| Subagent | A subagent starts | A short context: the summarized rules, the `session_handle`, and the parent session's task |
| Session end | The session ends | Starts the sync in the background and returns right away |

They all run `cabecao hook <event>` (start and end, in the Claude Code plugin, run `cabecao recall --hook` and `cabecao sync --hook`, which do the same). The full reference, with each client's formats, is in [`cabecao hook`](../referencia/cli.md#cabecao-hook).

### The checkpoint

At the end of each answer, the stop hook checks whether there was work since the last save to the brain:

- **the project files changed**: the repository fingerprint (`HEAD`, `git status --porcelain`, and the size and time of each listed file; the content is never read) differs from the baseline's. In the clients that count actions (Claude Code and Codex), this only counts if the agent took at least one action since the baseline (or since the last prompt): a log or a build that changes on its own does not ask for a save every turn; or
- **there were 20 tool actions**, in the clients that count actions.

A save newer than the baseline moves the baseline forward and nothing is asked: a `work_save`, `work_close`, or `handoff_save` with the session's `session_handle`, or a `work_save` or `work_close` on a task of the same project with another `session_handle`. With unsaved work, the hook makes the agent continue **once**, and it receives:

```text
Cabeção, ponto de controle: houve trabalho nesta sessão desde a última gravação no cérebro (os arquivos do projeto mudaram). Antes de encerrar, grave o que precisa sobreviver a esta sessão:
- Abra a tarefa com `work_start` (session_handle "01M8WXWHEVBJ3XX6R39R4DD8RZ", scope "project:atlas", um `title` curto) e grave com `work_save`: `state` (onde o trabalho está), `done` (o que foi feito), `next` (o próximo passo) e `findings` (o que descobriu).
- `remember` do que for durável e não óbvio (preferência ou correção do usuário, decisão e o porquê, armadilha).
Se não houve trabalho que precise continuar em outra sessão, encerre normalmente: este aviso não se repete para o mesmo estado.
```

(The text is in Portuguese, like the rest of the CLI output: there was work in this session since the last save; open a task with `work_start` and save with `work_save`; `remember` what is durable; if there was no work that needs to continue, end normally, this notice is not repeated for the same state.)

With an open task in the session, the first item asks for `work_save` on it instead of opening one. The hook never asks:

- twice for the same state;
- in a continuation of its own request (`stop_hook_active`; in Cursor, an automatic continuation or an answer that did not finish normally);
- when the session is in the brain's own folder;
- without the session state (the session start did not run, or the client did not send the session id);
- with `CABECAO_HOOK_CHECKPOINT=off`.

Where to save: the [work area](./area-de-trabalho.md).

## What the hooks read and what they do not

- **The prompt hook uses the request text only to search the brain and does not save it.**
- **No hook reads the conversation transcript or the tools' inputs and outputs.** The client passes the transcript path; Cabeção never opens it. The action hook reads only the beginning of the input, up to the session id.
- From the project repository, the checkpoint sees only what is above: `HEAD`, the `git status` list, and the size and time of the listed files.
- What the hooks save is only the session state, in `<brain>/.cabecao/sessions/`, outside git: the `session_handle`, the project folder and scope, the work baseline, the last request to save, the ids of the notes already put in the context, and the action counter. Files that go 14 days without changing are deleted in passing.
- Nothing they put in the context goes outside the marked data block: the text of a note cannot pass itself off as an instruction from Cabeção.
- No network, besides the session end sync (`git fetch` and `git push` to your remote).

See also [Security](../seguranca.md#hooks).

## How much they cost

Each hook is a `node` process that starts, does one thing, and exits. Measured on one machine (macOS on Apple Silicon, median of 15 runs of each hook):

| Hook | Time |
| --- | --- |
| Action | 51 ms |
| Request | 79 ms |
| Stop | 111 ms |
| Session start | 137 ms |

These are that machine's numbers: on a slower computer, a bigger brain, or a busy disk, they go up. The action hook runs in the background (the agent does not wait for it) and does not open the database. Each event has a deadline (from 1 to 5 s): past it, the hook returns the empty output. **Every hook exits with 0**: with no brain, a busy database, invalid input, or any error, the output is the client's empty one and the reason goes to standard error. A session never breaks or hangs because of a hook.

## What each client covers

| | Claude Code | Codex | Gemini CLI | Cursor |
| --- | --- | --- | --- | --- |
| Session start | Yes | Yes | Yes | Yes, but there are reports that the context does not reach the model |
| Request | Yes | Yes | Yes (`BeforeAgent`) | No: `beforeSubmitPrompt` does not inject context |
| Action (counter) | Yes | Yes | No: `AfterTool` is not documented as asynchronous | No: `postToolUse` is not documented as asynchronous |
| Stop (checkpoint) | Yes | Yes | Yes (`AfterAgent`) | Yes: the request to save becomes the next prompt (`followup_message`) |
| Compaction | Yes | No: `PreCompact` ignores the output (after compacting, the session start delivers the task again) | No: `PreCompress` only shows a message | No: `preCompact` only shows a message |
| Subagent | Yes | Yes | No: there is no such event | No: `subagentStart` does not inject context |
| Session end (sync) | Yes | Yes | Yes | Yes |
| How to install | The [plugin](./claude-code.md), or `install-hooks claude-code` | `install-hooks codex` | `install-hooks gemini` | `install-hooks cursor` |

Without the action counter (Gemini CLI and Cursor), the checkpoint goes only by the project files, and any change in them counts (including a log that changes on its own): a session that only talks and looks things up is not asked to save.

**What was checked and what was not.** Each client's module translates the hooks' input and output according to that client's documentation. The Codex, Cursor, and Gemini CLI ones were checked against **each client's official documentation on 2026-12-02, not against the client running**: no Cabeção test runs these clients. On Windows, the command goes in double quotes through cmd.exe (Codex and Gemini CLI) and in single quotes through PowerShell (Cursor), which was not checked in any client either. If something does not work, tell us in the [issues](https://github.com/renanloureiroo/cabecao/issues) which client and version.

**Left out:** **Antigravity** has hooks in its own format, but the documentation consulted does not say what the valid empty output of the stop is, nor does it have a request event that injects context; it is not covered. Claude Desktop and VS Code have no equivalent hooks. In those, the MCP server instructions and the [skills](./skills.md) apply.

## Install

### Claude Code

The [Cabeção plugin](./claude-code.md) brings all the hooks; nothing else is needed. The checkpoint hooks reach the plugin in the Cabeção version that brings them (the plugin follows the published versions).

Without the plugin (with the server registered by `install-client`), install the same hooks in `~/.claude/settings.json`:

```bash
cabecao install-hooks claude-code
```

With the plugin enabled, this command skips Claude Code: the hooks would run twice.

### Codex, Cursor, and Gemini CLI

```bash
cabecao install-hooks
```

Without a name, it installs in the clients detected on this machine; for just one, give the name (`cabecao install-hooks codex`). Real output, in a test `HOME`:

```text
$ cabecao install-hooks codex gemini
Codex: hooks instalados em ~/.codex/hooks.json (SessionStart, UserPromptSubmit, Stop, PostToolUse, SubagentStart, SessionEnd)
  não cobre: compactação: o PreCompact do Codex ignora a saída (depois de compactar, o início de sessão roda de novo e reentrega a tarefa)
  falta você: No Codex, revise e confie nos hooks com /hooks: ele não roda um hook novo ou alterado sem isso (e de novo a cada atualização do Cabeção que mudar o comando).
Gemini CLI: hooks instalados em ~/.gemini/settings.json (SessionStart, BeforeAgent, AfterAgent, SessionEnd)
  não cobre: contador de ações: o AfterTool não é documentado como assíncrono (o ponto de controle segue pelos arquivos do projeto)
  não cobre: compactação: o PreCompress só mostra uma mensagem ao usuário
  não cobre: subagente: o Gemini CLI não tem esse evento
  aviso: o Gemini CLI deixou de atender contas pessoais em 18/06/2026 e foi substituído pelo Antigravity: se é o seu caso, use "cabecao install-client antigravity"
  falta você: Abra uma sessão nova do Gemini CLI (os hooks ficam ligados por padrão; "hooksConfig.enabled": false desliga).
```

What to do next, per client:

- **Codex:** open Codex and trust the hooks with `/hooks`. It does not run a new or changed hook without that, and asks again on every change to the command (a Cabeção update that changes the program path, for example).
- **Cursor:** restart Cursor.
- **Gemini CLI:** open a new session.

Where each one lives:

| Client | File |
| --- | --- |
| `claude-code` | `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`), `hooks` key |
| `codex` | `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) |
| `cursor` | `~/.cursor/hooks.json` |
| `gemini` | `~/.gemini/settings.json`, `hooks` key |

Each entry runs `cabecao hook <event> --client <id> --brain <folder>`, through the direct path of Node and of Cabeção (or through `npx` with the version pinned, with `--npx`). Only Cabeção's entries are touched: your hooks, the comments, and the rest of the file stay, running it again duplicates nothing, and the first change leaves a `.bak` copy of the file next to it. Installing replaces only the entries of the same brain: installing for another brain (`--brain`) adds its entries and keeps the ones already there. `--print` shows what would be written, without writing.

In Codex, Cursor, and Gemini CLI, the command is a shell line, and it ends so that any failure becomes exit code 0 (`|| exit 0`; on Windows, `|| exit /b 0` in cmd.exe and `; exit 0` in PowerShell): a Node that is gone or a CLI older than the hooks does not block the agent's request or stop. A path that cannot be safely quoted in the client's shell (a `%` in cmd.exe, double quotes in PowerShell, a line break in any of them) makes that client be refused (`unsafe_hook_path`, exit code `1`), and the others go on: move the folder, or look at the line with `--print` and write the hook by hand.

`install-hooks` only runs with you, in a terminal: it writes commands the clients run on their own at every session, and that is your decision. An agent that tries it exits with code 4.

### Check

`cabecao doctor` shows the hooks per client and warns about a duplicate hook (plugin and `settings.json`), about one that points to a Node or a Cabeção that no longer exists, and about one that runs a Cabeção CLI that does not accept `hook --client <id>` (a global install downgraded to a version older than the hooks):

```text
ok     Hooks do Cabeção         instalados e em dia
                                - Claude Code: /Users/voce/.claude/settings.json: não instalados
                                - Codex: /Users/voce/.codex/hooks.json: em dia (SessionStart, UserPromptSubmit, Stop, PostToolUse, SubagentStart, SessionEnd); o Codex só os roda depois de confiados em /hooks
                                - Gemini CLI: /Users/voce/.gemini/settings.json: em dia (SessionStart, BeforeAgent, AfterAgent, SessionEnd)
```

After updating Cabeção (or changing the Node version), run `cabecao install-hooks` again: the entries are replaced in place. In Codex, trust them again with `/hooks`.

## Turn off and remove

- **Only the checkpoint:** set `CABECAO_HOOK_CHECKPOINT=off` in the environment the client runs in. The stop hook stops asking, and the action counter stops. The briefing and the search on every request continue.
- **One client's hooks:** `cabecao install-hooks --remove codex` removes only Cabeção's entries (yours stay):

  ```text
  $ cabecao install-hooks --remove codex
  Codex: hooks removidos em ~/.codex/hooks.json
    original guardado em ~/.codex/hooks.json.bak
  ```

- **From all clients:** `cabecao install-hooks --remove`. `cabecao uninstall` also removes them. Both remove Cabeção's entries for every brain, not only for the default brain.
- **In the Claude Code plugin:** the hooks are part of it. To have none, disable or remove the plugin (`/plugin uninstall cabecao@cabecao`) and use the server through `install-client`.

## Problems

| Symptom | What to do |
| --- | --- |
| The agent was asked to save and there was nothing to save | The checkpoint sees that the project files changed (including by you, or by a build; in Claude Code and Codex, only with an agent action in between) or that there were 20 actions, not what was done. The agent can end without saving, and the request is not repeated for the same state. If it bothers you, `CABECAO_HOOK_CHECKPOINT=off` |
| The Codex hooks do not run | Codex only runs trusted hooks: open `/hooks` in Codex and trust Cabeção's, again on every change to the command. `cabecao doctor` reminds you of this |
| In Cursor, the agent does not get the briefing | There are reports that the `sessionStart` context does not reach the model. The MCP server instructions still ask for `recall`; so do the [skills](./skills.md) |
| The hooks run twice in Claude Code | The plugin and `install-hooks claude-code` at the same time: `cabecao install-hooks --remove claude-code` |
| A hook does nothing | Run it by hand and read standard error: `echo '{}' \| cabecao hook stop`. Without the session state, it does not ask to save |
| `doctor` says a hook points to a Node that does not exist | You changed the Node version: run `cabecao install-hooks` again |
| `doctor` says the hooks run a CLI that does not accept the written command | The Cabeção install became older than the hooks: update Cabeção or run `cabecao install-hooks` with the current version |
| `install-hooks` refused a client (`unsafe_hook_path`) | The path to the brain, to Node, or to Cabeção has a character that the client's shell cannot quote safely: move the folder, or write the hook by hand from the `--print` output |
