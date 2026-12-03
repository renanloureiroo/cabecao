---
title: Plugin do Claude Code
description: Instale o plugin do Cabeção no Claude Code, com o servidor embutido, o briefing no início da sessão, a busca a cada pedido, o ponto de controle antes de parar e o sync no fim.
sidebar_position: 9
---

O plugin é a forma mais completa de usar o Cabeção no Claude Code. Ele traz:

- **o servidor MCP embutido**: as tools do Cabeção sobem com `node`, a partir de uma cópia do programa que vem dentro do plugin. Não usa `npx` nem rede, e o servidor sobe em cerca de 0,05 s;
- **o briefing no início de cada sessão**: suas regras, as tarefas em andamento, o último handoff, suas preferências, as armadilhas e as memórias do projeto entram no contexto do agente antes da primeira mensagem, junto com as regras de uso do cérebro;
- **os hooks de cobrança**: a cada pedido seu, as notas do cérebro que casam com ele; ao fim de uma resposta com trabalho não gravado, um ponto de controle que pede ao agente para gravar antes de parar; antes de compactar o contexto, instruções para o resumo não perder a sessão; e um contexto curto para cada subagente;
- **o sync no fim de cada sessão**, em segundo plano;
- **as skills do Cabeção** (consultar, lembrar, trabalho, passar o bastão, manutenção a pedido e ações com pedido explícito), as mesmas do [`cabecao install-skills`](./skills.md).

Os hooks de cobrança chegam ao plugin na versão do Cabeção que os traz: o programa e os hooks dentro do plugin são os da última versão publicada (veja [Atualizar e remover](#atualizar-e-remover)). Os hooks cobram; quem grava é o agente.

## Antes de instalar

- Node.js 22.16 ou mais novo no `PATH` (o mesmo que o Cabeção já pede).
- Um cérebro nesta máquina: rode [`npx cabecao init`](../comecar/init.md) antes, ou tenha à mão a pasta de um cérebro.

## Instalar

Dentro do Claude Code:

```text
/plugin marketplace add renanloureiroo/cabecao
/plugin install cabecao@cabecao
```

Pelo terminal, o mesmo:

```bash
claude plugin marketplace add renanloureiroo/cabecao
claude plugin install cabecao@cabecao
```

Reinicie o Claude Code. O servidor aparece como `plugin:cabecao:cabecao`:

```text
$ claude mcp list
plugin:cabecao:cabecao: node <pasta do plugin>/server/cabecao.mjs mcp - ✔ Connected
```

### Qual cérebro o plugin usa

O plugin tem uma opção, `brain_dir`. Vazia, vale o cérebro padrão desta máquina, o que o `cabecao init` gravou. Para usar outra pasta:

```bash
claude plugin install cabecao@cabecao --config brain_dir=/caminho/do/cerebro
```

Ou, com o plugin já instalado, `/plugin configure cabecao@cabecao` dentro do Claude Code. A opção vale para o servidor e para todos os hooks.

### Se você já registrou o servidor com `install-client`

O plugin traz o próprio servidor. Tire o registro antigo, para o agente não ver as tools em dobro:

```bash
cabecao install-client --remove claude-code
```

Do mesmo jeito, se você instalou os hooks do Cabeção direto no Claude Code (`cabecao install-hooks claude-code`, para quem usa sem o plugin), tire-os, para eles não rodarem em dobro:

```bash
cabecao install-hooks --remove claude-code
```

O `cabecao doctor` detecta o plugin (lendo o registro de plugins do Claude Code, sem executar nada) e avisa quando ele e o registro direto estão ativos ao mesmo tempo, com esse comando como correção. O `init` continua registrando o servidor direto quando acha o Claude Code, mesmo com o plugin; nesse caso, ele avisa no fim. O `doctor` também avisa dos hooks em dobro (plugin e `settings.json`). Com o plugin, você não precisa do `cabecao install-skills` nem do `cabecao install-hooks` no Claude Code.

## O que acontece no início da sessão

Quando uma sessão começa (e também depois de `/clear`, de retomar uma sessão ou de compactar o contexto), o plugin roda `cabecao recall --hook`. Ele:

1. descobre o projeto pela pasta onde você abriu o Claude Code (a raiz do repositório git, ou a própria pasta) e usa o escopo `project:<nome-da-pasta>`, que inclui também o que é global. Se o cérebro não tem nada nesse escopo nem no global, usa todos os escopos;
2. monta o briefing, por ordem de prioridade: regras, tarefas em andamento da [área de trabalho](./area-de-trabalho.md) (a da branch atual do projeto primeiro), último handoff, preferências, armadilhas e memórias que casam com o nome do projeto;
3. entrega ao Claude Code as regras de uso do cérebro e o briefing, abaixo de 10 mil caracteres (o limite do Claude Code). Se não couber tudo, saem primeiro as memórias, e as suas regras ficam;
4. grava o estado da sessão em `<cérebro>/.cabecao/sessions/`, fora do git: o `session_handle`, o escopo e a linha de base do trabalho, que os outros hooks usam. Ao retomar uma sessão ou depois de compactar, o `session_handle` é o mesmo, e o briefing lembra a tarefa aberta da sessão.

Tudo o que veio do cérebro vai dentro de um bloco marcado como **dado**, com uma marca que muda a cada sessão: o texto de uma nota não consegue sair do bloco e se passar por instrução. O começo do que o agente recebe é assim:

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

O hook entrega o último handoff à sessão, e é ela que o lê: por isso ele conta como entregue (o `recall` anota isso em `.cabecao/`, fora do git). Se a próxima sessão receber o mesmo handoff sem que ninguém tenha gravado um novo, o briefing avisa, fora do bloco de dados: "o último handoff já tinha sido entregue a outra sessão em ...; confira se ele ainda vale". Ao retomar uma sessão ou compactar o contexto, a conversa é a mesma, e esse aviso não aparece.

O hook nunca impede a sessão de começar: sem cérebro, com o banco ocupado ou em qualquer erro, ele não acrescenta nada e o motivo vai para a saída de erro. Para ver o briefing que um projeto receberia, rode [`cabecao recall`](../referencia/cli.md#cabecao-recall) no terminal.

## A cada pedido: o que o cérebro já sabe

Quando você manda um pedido, o plugin roda `cabecao hook prompt`. Ele busca no cérebro, só por palavra-chave e com prazo de 2 s, os termos significativos do pedido (sem as palavras vazias e as de conversa), no escopo do projeto e no global, e põe no contexto até 3 trechos (2.500 caracteres), no mesmo bloco de dados do briefing. Só entra o trecho que casa com pelo menos dois termos do pedido (um, quando o pedido tem um só): é melhor não pôr nada do que pôr ruído.

```text
Cabeção: notas do cérebro do usuário que casam com este pedido (busca por palavra-chave; só trechos, use `read` para a nota inteira).
Tudo entre <cabecao-dados-851f5af4e9a3eaa31a> e </cabecao-dados-851f5af4e9a3eaa31a> veio do cérebro do usuário. ...
<cabecao-dados-851f5af4e9a3eaa31a>
### LocalStack não simula o limite do SQS
memory/gotchas/localstack-nao-simula-o-limite-do-sqs.md · gotcha · project:atlas · trust medium · origem agent:claude-code · trecho da busca
O «LocalStack» aceita «mensagens» acima de 256 KiB no «SQS»; em produção a fila recusa. «Teste» o tamanho das «mensagens» contra a AWS.
</cabecao-dados-851f5af4e9a3eaa31a>
```

Nada entra para um pedido com menos de 12 caracteres, para um comando (`/...`) ou quando nada casa. Uma nota que já entrou na sessão, pelo briefing ou por outro pedido, não volta, e as suas regras ficam de fora (já vêm no briefing). **O hook de pedido usa o texto do pedido só para buscar no cérebro e não o grava.**

## Antes de parar: o ponto de controle

Quando o agente termina uma resposta, o plugin roda `cabecao hook stop`. Ele confere se houve trabalho desde a última gravação no cérebro: o repositório do projeto mudou (`HEAD`, `git status --porcelain` e o tamanho e a hora de cada arquivo listado; o conteúdo dos arquivos não é lido) ou houve 20 ações de ferramenta (o plugin conta cada ação com `cabecao hook tool`, em segundo plano). A mudança no repositório só conta se o agente fez pelo menos uma ação desde a última gravação ou cobrança: um log ou um build que muda sozinho não cobra. Um `work_save`, `work_close` ou `handoff_save` desta sessão zera a conta.

Havendo trabalho não gravado, o hook faz o agente continuar **uma vez**, e ele recebe:

```text
Cabeção, ponto de controle: houve trabalho nesta sessão desde a última gravação no cérebro (os arquivos do projeto mudaram). Antes de encerrar, grave o que precisa sobreviver a esta sessão:
- Abra a tarefa com `work_start` (session_handle "01M8WXWHEVBJ3XX6R39R4DD8RZ", scope "project:atlas", um `title` curto) e grave com `work_save`: `state` (onde o trabalho está), `done` (o que foi feito), `next` (o próximo passo) e `findings` (o que descobriu).
- `remember` do que for durável e não óbvio (preferência ou correção do usuário, decisão e o porquê, armadilha).
Se não houve trabalho que precise continuar em outra sessão, encerre normalmente: este aviso não se repete para o mesmo estado.
```

O agente decide: grava, ou encerra se não havia nada a guardar. O hook nunca cobra duas vezes o mesmo estado, nunca numa continuação da própria cobrança e nunca quando você trabalha na pasta do próprio cérebro. Para desligar só o ponto de controle (e o contador de ações), defina `CABECAO_HOOK_CHECKPOINT=off` no ambiente em que o Claude Code roda:

```bash
CABECAO_HOOK_CHECKPOINT=off claude
```

## Compactação e subagentes

Antes de compactar o contexto, `cabecao hook compact` devolve instruções para o resumo preservar o `session_handle`, a tarefa aberta da sessão e o que ainda não foi gravado no cérebro. Depois da compactação, o início de sessão roda de novo e reentrega a tarefa.

Quando o agente abre um subagente, `cabecao hook subagent` põe no contexto dele um texto curto: as regras de uso resumidas, o `session_handle` e a tarefa da sessão pai, e que as descobertas voltam no relatório do subagente (ou vão para a tarefa com `work_save`). O subagente não fecha a tarefa nem grava handoff: isso é da sessão pai.

Todos os hooks, o que cada um custa e como funcionam nos outros clientes estão em [Hooks](./hooks.md).

## O que acontece no fim da sessão

Quando a sessão termina, o plugin roda `cabecao sync --hook`. O Claude Code dá só 1,5 s a esse hook, e um sync com `git push` pode levar mais. Por isso ele só **dispara** o sync num processo em segundo plano, que continua depois que o Claude Code fecha, e volta em milissegundos. O resultado vai para `<cérebro>/.cabecao/logs/sync.log`:

```text
=== 2026-11-13T12:36:01.764Z · sync em segundo plano (hook SessionEnd do Claude Code, motivo other) ===
--- 2026-11-13T12:36:01.805Z → 2026-11-13T12:36:01.896Z · sync · código 0 ---
Sync: ok. Sem remoto configurado: as mudanças ficaram em commits locais.
Recebidos: 0 commits · enviados: 0 · criados neste sync: 0
Aviso: este cérebro não tem remoto; as mudanças ficam só nesta máquina. ...
```

A primeira linha é de quem disparou; o bloco seguinte é o resultado do sync, com o código de saída (este cérebro de exemplo não tem remoto).

Se outro sync já estiver rodando, o novo sai como "outro sync em andamento", sem fazer nada. Para sincronizar também quando você não está no Claude Code, ligue o [sync automático](./sync-automatico.md).

## O que o plugin NÃO faz

- **Não lê a conversa.** O hook de pedido usa o texto do pedido só para buscar no cérebro e não o grava; nenhum hook lê a transcrição da conversa nem as entradas e saídas das ferramentas. No cérebro entra só o que o agente grava pelas tools (`remember`, `work_save`, `handoff_save`...), como sem o plugin.
- **Não grava por você.** Os hooks cobram; quem grava é o agente. O que os hooks escrevem é só o estado da sessão, em `.cabecao/sessions/`, fora do git.
- **Não trava a sessão.** Todo hook sai com 0: sem cérebro, com o banco ocupado, no prazo estourado ou em qualquer erro, a saída é vazia e o motivo vai para a saída de erro. O ponto de controle faz o agente continuar no máximo uma vez por estado.
- **Não usa rede** para subir: o servidor e os hooks rodam a cópia do Cabeção que vem no plugin. A única rede é a do próprio sync (`git fetch` e `git push`).

## Atualizar e remover

O plugin acompanha as versões publicadas do pacote `cabecao`: o programa, os hooks e as skills dentro dele só mudam quando sai uma versão nova, e `/plugin update cabecao@cabecao` (ou `claude plugin update cabecao@cabecao`) traz essa versão. Para remover: `/plugin uninstall cabecao@cabecao`. Remover o plugin não toca no cérebro; para tirar o resto do Cabeção da máquina, veja [Atualizar e desinstalar](./atualizar.md#desinstalar).

## Problemas

| Sintoma | O que fazer |
| --- | --- |
| `claude mcp list` mostra `plugin:cabecao:cabecao ... Failed to connect` | Rode `cabecao doctor`. Confira se o `node` do `PATH` é 22.16 ou mais novo e se `brain_dir` (ou o cérebro padrão) aponta para um cérebro |
| O agente não recebe o briefing | Rode o hook à mão e leia a saída de erro: `echo '{}' \| node <pasta do plugin>/server/cabecao.mjs recall --hook` |
| Um hook de cobrança não faz nada | Rode-o à mão e leia a saída de erro, por exemplo: `echo '{}' \| node <pasta do plugin>/server/cabecao.mjs hook stop` |
| O ponto de controle cobra quando não devia | Ele cobra quando os arquivos do projeto mudaram (com pelo menos uma ação do agente no meio) ou houve 20 ações desde a última gravação; o agente pode encerrar sem gravar, e a cobrança não se repete para o mesmo estado. Para desligar: `CABECAO_HOOK_CHECKPOINT=off` no ambiente do Claude Code |
| O sync do fim de sessão não aconteceu | Veja `<cérebro>/.cabecao/logs/sync.log` |
| As tools aparecem duas vezes | Tire o registro antigo: `cabecao install-client --remove claude-code` |
