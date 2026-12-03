---
title: Hooks
description: Os hooks do Cabeção trazem o briefing no início da sessão, buscam no cérebro a cada pedido e pedem ao agente para gravar antes de parar. O que cada um faz, o que lê, quanto custa e como instalar no Claude Code, no Codex, no Cursor e no Gemini CLI.
sidebar_position: 9
---

Um **hook** é um comando que o cliente de IA roda sozinho num momento da sessão: quando ela começa, quando você manda um pedido, quando o agente vai parar. Os hooks do Cabeção usam esses momentos para **cobrar** o agente: o briefing do cérebro no começo, o que o cérebro já sabe sobre o pedido, e um ponto de controle que pede para gravar o trabalho antes de parar. Os hooks cobram; quem grava é o agente, pelas tools.

Sem hooks, o Cabeção funciona do mesmo jeito: as instruções do servidor MCP e as skills dizem ao agente quando consultar e quando gravar. Os hooks tiram isso da memória do modelo e põem no fluxo da sessão.

## Os hooks

| Hook | Quando roda | O que faz |
| --- | --- | --- |
| Início de sessão | A sessão começa (também ao retomar, depois de `/clear` e depois de compactar) | Põe no contexto as regras de uso e o briefing do cérebro (regras, tarefas em andamento, último handoff, preferências, armadilhas, memórias do projeto), marcado como dado. Grava o estado da sessão |
| Pedido | Você manda um pedido | Busca no cérebro, por palavra-chave, os termos significativos do pedido e põe até 3 trechos (2.500 caracteres) no contexto, só os que casam com pelo menos dois termos |
| Ação | Depois de cada ação do agente, em segundo plano | Soma uma ação ao contador da sessão |
| Parada | O agente termina uma resposta | O ponto de controle: se houve trabalho desde a última gravação, pede uma vez para gravar antes de parar |
| Compactação | Antes de compactar o contexto | Instruções para o resumo preservar o `session_handle`, a tarefa aberta e o que ainda não foi gravado |
| Subagente | Um subagente começa | Um contexto curto: as regras resumidas, o `session_handle` e a tarefa da sessão pai |
| Fim de sessão | A sessão termina | Dispara o sync em segundo plano e volta na hora |

Todos rodam `cabecao hook <evento>` (o início e o fim, no plugin do Claude Code, rodam `cabecao recall --hook` e `cabecao sync --hook`, que fazem o mesmo). A referência completa, com os formatos de cada cliente, está em [`cabecao hook`](../referencia/cli.md#cabecao-hook).

### O ponto de controle

Ao fim de cada resposta, o hook de parada confere se houve trabalho desde a última gravação no cérebro:

- **os arquivos do projeto mudaram**: a impressão digital do repositório (`HEAD`, `git status --porcelain` e o tamanho e a hora de cada arquivo listado; o conteúdo nunca é lido) é outra que a da linha de base. Nos clientes que contam ações (Claude Code e Codex), isso só conta se o agente fez pelo menos uma ação desde a linha de base (ou desde a última cobrança): um log ou um build que muda sozinho não cobra uma gravação a cada turno; ou
- **houve 20 ações** de ferramenta, nos clientes que contam ações.

Uma gravação mais nova que a linha de base faz a linha de base andar e nada é cobrado: um `work_save`, `work_close` ou `handoff_save` com o `session_handle` da sessão, ou um `work_save` ou `work_close` numa tarefa do mesmo projeto com outro `session_handle`. Havendo trabalho não gravado, o hook faz o agente continuar **uma vez**, e ele recebe:

```text
Cabeção, ponto de controle: houve trabalho nesta sessão desde a última gravação no cérebro (os arquivos do projeto mudaram). Antes de encerrar, grave o que precisa sobreviver a esta sessão:
- Abra a tarefa com `work_start` (session_handle "01M8WXWHEVBJ3XX6R39R4DD8RZ", scope "project:atlas", um `title` curto) e grave com `work_save`: `state` (onde o trabalho está), `done` (o que foi feito), `next` (o próximo passo) e `findings` (o que descobriu).
- `remember` do que for durável e não óbvio (preferência ou correção do usuário, decisão e o porquê, armadilha).
Se não houve trabalho que precise continuar em outra sessão, encerre normalmente: este aviso não se repete para o mesmo estado.
```

Com uma tarefa aberta na sessão, a primeira linha pede `work_save` nela em vez de abrir uma. O hook nunca cobra:

- duas vezes o mesmo estado;
- numa continuação da própria cobrança (`stop_hook_active`; no Cursor, uma continuação automática ou uma resposta que não terminou normalmente);
- quando a sessão é na pasta do próprio cérebro;
- sem o estado da sessão (o início de sessão não rodou, ou o cliente não mandou o id da sessão);
- com `CABECAO_HOOK_CHECKPOINT=off`.

Onde guardar: a [área de trabalho](./area-de-trabalho.md).

## O que os hooks leem e o que não leem

- **O hook de pedido usa o texto do pedido só para buscar no cérebro e não o grava.**
- **Nenhum hook lê a transcrição da conversa nem as entradas e saídas das ferramentas.** O cliente passa o caminho da transcrição; o Cabeção nunca o abre. O hook de ação lê só o começo da entrada, até o id da sessão.
- Do repositório do projeto, o ponto de controle vê só o que está acima: `HEAD`, a lista do `git status` e o tamanho e a hora dos arquivos listados.
- O que os hooks gravam é só o estado da sessão, em `<cérebro>/.cabecao/sessions/`, fora do git: o `session_handle`, a pasta e o escopo do projeto, a linha de base do trabalho, a última cobrança, os ids das notas já postas no contexto e o contador de ações. Os arquivos que ficam 14 dias sem mudar são apagados de passagem.
- Nada do que eles põem no contexto vem fora do bloco de dados marcado: o texto de uma nota não consegue se passar por instrução do Cabeção.
- Nenhuma rede, além do sync do fim de sessão (`git fetch` e `git push` para o seu remoto).

Veja também [Segurança](../seguranca.md#hooks).

## Quanto custam

Cada hook é um processo `node` que sobe, faz uma coisa e sai. Medido numa máquina (macOS em Apple Silicon, mediana de 15 execuções de cada hook):

| Hook | Tempo |
| --- | --- |
| Ação | 51 ms |
| Pedido | 79 ms |
| Parada | 111 ms |
| Início de sessão | 137 ms |

São números dessa máquina: num computador mais lento, num cérebro maior ou com o disco ocupado, eles sobem. O hook de ação roda em segundo plano (o agente não espera por ele) e não abre o banco. Cada evento tem prazo (de 1 a 5 s): passado o prazo, o hook devolve a saída vazia. **Todo hook sai com 0**: sem cérebro, com o banco ocupado, com entrada inválida ou em qualquer erro, a saída é a vazia do cliente e o motivo vai para a saída de erro. Uma sessão nunca quebra nem trava por causa de um hook.

## O que cada cliente cobre

| | Claude Code | Codex | Gemini CLI | Cursor |
| --- | --- | --- | --- | --- |
| Início de sessão | Sim | Sim | Sim | Sim, mas há relatos de que o contexto não chega ao modelo |
| Pedido | Sim | Sim | Sim (`BeforeAgent`) | Não: o `beforeSubmitPrompt` não injeta contexto |
| Ação (contador) | Sim | Sim | Não: o `AfterTool` não é documentado como assíncrono | Não: o `postToolUse` não é documentado como assíncrono |
| Parada (ponto de controle) | Sim | Sim | Sim (`AfterAgent`) | Sim: a cobrança vira o próximo pedido (`followup_message`) |
| Compactação | Sim | Não: o `PreCompact` ignora a saída (depois de compactar, o início de sessão reentrega a tarefa) | Não: o `PreCompress` só mostra mensagem | Não: o `preCompact` só mostra mensagem |
| Subagente | Sim | Sim | Não: não há o evento | Não: o `subagentStart` não injeta contexto |
| Fim de sessão (sync) | Sim | Sim | Sim | Sim |
| Como instalar | O [plugin](./claude-code.md), ou `install-hooks claude-code` | `install-hooks codex` | `install-hooks gemini` | `install-hooks cursor` |

Sem o contador de ações (Gemini CLI e Cursor), o ponto de controle segue só pelos arquivos do projeto, e qualquer mudança neles conta (inclusive um log que muda sozinho): uma sessão que só conversa e consulta não é cobrada.

**O que foi conferido e o que não foi.** Os módulos de cada cliente traduzem a entrada e a saída dos hooks conforme a documentação dele. Os de Codex, Cursor e Gemini CLI foram conferidos contra a **documentação oficial de cada cliente em 02/12/2026, não contra o cliente rodando**: nenhum teste do Cabeção executa esses clientes. No Windows, o comando vai entre aspas duplas pelo cmd.exe (Codex e Gemini CLI) e entre aspas simples pelo PowerShell (Cursor), o que também não foi conferido em nenhum cliente. Se algo não funcionar, conte nas [issues](https://github.com/renanloureiroo/cabecao/issues) qual cliente e versão.

**Fora:** o **Antigravity** tem hooks num formato próprio, mas a documentação consultada não diz qual é a saída vazia válida da parada nem tem um evento de pedido que injete contexto; ele não é coberto. O Claude Desktop e o VS Code não têm hooks equivalentes. Nesses, valem as instruções do servidor MCP e as [skills](./skills.md).

## Instalar

### Claude Code

O [plugin do Cabeção](./claude-code.md) traz todos os hooks; não precisa de mais nada. Os hooks de cobrança chegam ao plugin na versão do Cabeção que os traz (o plugin acompanha as versões publicadas).

Sem o plugin (com o servidor registrado por `install-client`), instale os mesmos hooks no `~/.claude/settings.json`:

```bash
cabecao install-hooks claude-code
```

Com o plugin ligado, esse comando pula o Claude Code: os hooks rodariam em dobro.

### Codex, Cursor e Gemini CLI

```bash
cabecao install-hooks
```

Sem nome, instala nos clientes detectados nesta máquina; para um só, diga o nome (`cabecao install-hooks codex`). Saída real, num `HOME` de teste:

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

O que fazer depois, por cliente:

- **Codex:** abra o Codex e confie nos hooks com `/hooks`. Ele não roda um hook novo ou alterado sem isso, e pede de novo a cada mudança do comando (uma atualização do Cabeção que mude o caminho do programa, por exemplo).
- **Cursor:** reinicie o Cursor.
- **Gemini CLI:** abra uma sessão nova.

Onde cada um fica:

| Cliente | Arquivo |
| --- | --- |
| `claude-code` | `~/.claude/settings.json` (ou `$CLAUDE_CONFIG_DIR/settings.json`), chave `hooks` |
| `codex` | `~/.codex/hooks.json` (ou `$CODEX_HOME/hooks.json`) |
| `cursor` | `~/.cursor/hooks.json` |
| `gemini` | `~/.gemini/settings.json`, chave `hooks` |

Cada entrada roda `cabecao hook <evento> --client <id> --brain <pasta>`, pelo caminho direto do Node e do Cabeção (ou pelo `npx` com a versão fixada, com `--npx`). Só as entradas do Cabeção são tocadas: os seus hooks, os comentários e o resto do arquivo ficam, rodar de novo não duplica nada, e a primeira alteração deixa uma cópia `.bak` do arquivo ao lado. A instalação troca só as entradas do mesmo cérebro: instalar para outro cérebro (`--brain`) acrescenta as dele e mantém as que já estavam. `--print` mostra o que seria gravado, sem gravar.

No Codex, no Cursor e no Gemini CLI, o comando é uma linha de shell, e ela termina de modo que qualquer falha vire saída 0 (`|| exit 0`; no Windows, `|| exit /b 0` no cmd.exe e `; exit 0` no PowerShell): um Node que sumiu ou uma CLI mais antiga que os hooks não trava o pedido nem a parada do agente. Um caminho que não dá para citar com segurança no shell do cliente (um `%` no cmd.exe, aspas duplas no PowerShell, uma quebra de linha em qualquer um) faz aquele cliente ser recusado (`unsafe_hook_path`, saída `1`), e os outros seguem: mova a pasta, ou veja a linha com `--print` e escreva o hook à mão.

O `install-hooks` só roda com você, num terminal: ele grava comandos que os clientes rodam sozinhos a cada sessão, e isso é decisão sua. Um agente que o tente sai com o código 4.

### Conferir

O `cabecao doctor` mostra os hooks por cliente e avisa do hook em dobro (plugin e `settings.json`), do que aponta para um Node ou um Cabeção que não existe mais e do que roda uma CLI do Cabeção que não aceita `hook --client <id>` (uma instalação global rebaixada para uma versão anterior aos hooks):

```text
ok     Hooks do Cabeção         instalados e em dia
                                - Claude Code: /Users/voce/.claude/settings.json: não instalados
                                - Codex: /Users/voce/.codex/hooks.json: em dia (SessionStart, UserPromptSubmit, Stop, PostToolUse, SubagentStart, SessionEnd); o Codex só os roda depois de confiados em /hooks
                                - Gemini CLI: /Users/voce/.gemini/settings.json: em dia (SessionStart, BeforeAgent, AfterAgent, SessionEnd)
```

Depois de atualizar o Cabeção (ou de trocar a versão do Node), rode `cabecao install-hooks` de novo: as entradas são trocadas no lugar. No Codex, confie de novo com `/hooks`.

## Desligar e remover

- **Só o ponto de controle:** defina `CABECAO_HOOK_CHECKPOINT=off` no ambiente em que o cliente roda. O hook de parada passa a não cobrar, e o contador de ações para. O briefing e a busca a cada pedido continuam.
- **Os hooks de um cliente:** `cabecao install-hooks --remove codex` tira só as entradas do Cabeção (as suas ficam):

  ```text
  $ cabecao install-hooks --remove codex
  Codex: hooks removidos em ~/.codex/hooks.json
    original guardado em ~/.codex/hooks.json.bak
  ```

- **De todos os clientes:** `cabecao install-hooks --remove`. O `cabecao uninstall` também os tira. Os dois tiram as entradas do Cabeção de todos os cérebros, não só do cérebro padrão.
- **No plugin do Claude Code:** os hooks fazem parte dele. Para não ter nenhum, desative ou remova o plugin (`/plugin uninstall cabecao@cabecao`) e use o servidor por `install-client`.

## Problemas

| Sintoma | O que fazer |
| --- | --- |
| O agente foi cobrado e não havia nada a gravar | O ponto de controle vê que os arquivos do projeto mudaram (inclusive por você, ou por um build; no Claude Code e no Codex, só com uma ação do agente no meio) ou que houve 20 ações, não o que foi feito. O agente pode encerrar sem gravar, e a cobrança não se repete para o mesmo estado. Se incomoda, `CABECAO_HOOK_CHECKPOINT=off` |
| Os hooks do Codex não rodam | O Codex só roda hooks confiados: abra `/hooks` no Codex e confie nos do Cabeção, de novo a cada mudança do comando. `cabecao doctor` lembra disso |
| No Cursor, o agente não recebe o briefing | Há relatos de que o contexto do `sessionStart` não chega ao modelo. As instruções do servidor MCP continuam pedindo o `recall`; as [skills](./skills.md) também |
| Os hooks rodam em dobro no Claude Code | O plugin e o `install-hooks claude-code` ao mesmo tempo: `cabecao install-hooks --remove claude-code` |
| Um hook não faz nada | Rode-o à mão e leia a saída de erro: `echo '{}' \| cabecao hook stop`. Sem o estado da sessão, ele não cobra |
| O `doctor` diz que um hook aponta para um Node que não existe | Você trocou de versão do Node: rode `cabecao install-hooks` de novo |
| O `doctor` diz que os hooks rodam uma CLI que não aceita o comando gravado | A instalação do Cabeção ficou mais antiga que os hooks: atualize o Cabeção ou rode `cabecao install-hooks` com a versão atual |
| O `install-hooks` recusou um cliente (`unsafe_hook_path`) | O caminho do cérebro, do Node ou do Cabeção tem um caractere que o shell daquele cliente não cita com segurança: mova a pasta, ou escreva o hook à mão a partir do `--print` |
