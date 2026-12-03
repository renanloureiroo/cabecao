# Plugin do Claude Code

O plugin liga o Cabeção ao Claude Code sem configuração manual. Ele traz cinco coisas:

- **o servidor MCP do Cabeção, embutido**: as 20 tools (`recall`, `search`, `remember`, `handoff_save`...), mais o `ask` quando você ativa um provedor, sobem com `node`, a partir do bundle que vem dentro do plugin, sem `npx` e sem rede (0,05 s por início, contra 1,4 s do `npx`);
- **o hook de início de sessão**: roda `cabecao recall --hook` e põe no contexto do agente as regras de uso e o briefing do cérebro (suas regras, as tarefas em andamento, o último handoff, preferências, armadilhas e memórias do projeto), marcado como dado e abaixo de 10 mil caracteres;
- **os hooks de cobrança** (`cabecao hook <evento>`): a cada pedido, as notas do cérebro que casam com ele; ao fim de uma resposta com trabalho não gravado, um ponto de controle que pede para gravar antes de parar; antes de compactar, instruções para o resumo não perder a sessão; e um contexto curto para cada subagente;
- **o hook de fim de sessão**: roda `cabecao sync --hook`, que dispara o sync num processo em segundo plano e volta na hora (o Claude Code dá só 1,5 s a esse hook);
- **as skills do Cabeção** (fonte: [`integrations/skills/`](../skills/)), copiadas para `skills/` no passo de versão: o plugin corresponde à versão publicada.

O hook de pedido usa o texto do pedido só para buscar no cérebro e não o grava em lugar nenhum; nenhum hook lê a transcrição da conversa nem as entradas e saídas das ferramentas. O que entra no cérebro é só o que o agente grava pelas tools, como sem o plugin: os hooks cobram, quem grava é o agente.

## Instalar

Antes: Node.js 22.16 ou mais novo no `PATH` e um cérebro nesta máquina (`npx cabecao init <url>`, ou uma pasta de cérebro que você vai informar).

Dentro do Claude Code:

```text
/plugin marketplace add renanloureiroo/cabecao
/plugin install cabecao@cabecao
```

No Claude Code 2.1.275 ou mais novo, um passo só também funciona: `/plugin install cabecao --marketplace renanloureiroo/cabecao`. Pelo terminal: `claude plugin marketplace add renanloureiroo/cabecao` e `claude plugin install cabecao@cabecao`.

### Pasta do cérebro

O plugin tem uma opção, `brain_dir`. Vazia, vale o cérebro padrão desta máquina (o que o `cabecao init` gravou em `~/.config/cabecao`). Para outra pasta:

```bash
claude plugin install cabecao@cabecao --config brain_dir=/caminho/do/cerebro
```

ou, depois de instalado, `/plugin configure cabecao@cabecao` dentro do Claude Code.

### Se você já usou `cabecao install-client claude-code`

O plugin registra o próprio servidor MCP (`plugin:cabecao:cabecao`). Tire o registro antigo para não ter as tools em dobro:

```bash
cabecao install-client --remove claude-code
```

Do mesmo jeito, se você instalou os hooks do Cabeção direto no Claude Code (`cabecao install-hooks claude-code`, para quem usa sem o plugin), tire-os para eles não rodarem em dobro: `cabecao install-hooks --remove claude-code`.

## O que os hooks fazem

| Quando | Comando | O que acontece |
|---|---|---|
| A sessão começa (também em `resume`, `clear` e `compact`) | `cabecao recall --hook` | Lê o JSON da sessão, deriva o escopo `project:<pasta>` da pasta do projeto e devolve o briefing em `hookSpecificOutput.additionalContext`. Grava o estado da sessão em `<cérebro>/.cabecao/sessions/` (fora do git): o `session_handle`, o escopo e a linha de base do trabalho. Depois de `resume` e `compact`, mantém o mesmo `session_handle` e lembra a tarefa aberta. |
| O usuário manda um pedido | `cabecao hook prompt` | Busca por palavra-chave (sem embeddings, prazo de 2 s) com o texto do pedido, no escopo do projeto e no global, e põe até 3 trechos (2.500 caracteres) no bloco de dados, só os que casam com pelo menos dois termos do pedido (um só, quando o pedido tem um termo só), sem as palavras vazias. Nada para pedido curto (menos de 12 caracteres), para comando (`/...`) ou sem resultado; uma nota já posta na sessão não volta. O pedido não é gravado. |
| Depois de cada ação do agente (em segundo plano) | `cabecao hook tool` | Acrescenta uma marca ao contador de ações da sessão. Não lê a entrada nem a saída da ferramenta e não abre o banco. |
| O agente termina uma resposta | `cabecao hook stop` | O ponto de controle: se o repositório do projeto mudou (`HEAD`, `git status --porcelain` e o tamanho e a hora de cada arquivo listado; o conteúdo nunca é lido) ou houve 20 ações desde a última gravação (`work_save`, `work_close` ou `handoff_save` desta sessão), faz o agente continuar uma vez (a mudança no repositório só conta com pelo menos uma ação do agente no meio: um log que muda sozinho não cobra) e pede `work_save` (ou `work_start` antes) e `remember` do que for durável; o agente pode encerrar se não houve trabalho a continuar. Nunca cobra duas vezes o mesmo estado, nem na pasta do cérebro. `CABECAO_HOOK_CHECKPOINT=off` desliga. |
| Antes de compactar | `cabecao hook compact` | Instruções para o resumo preservar o `session_handle`, a tarefa aberta e o que ainda não foi gravado. |
| Um subagente começa | `cabecao hook subagent` | Contexto curto: as regras de uso resumidas, o `session_handle` e a tarefa da sessão pai. |
| A sessão termina | `cabecao sync --hook` | Dispara `cabecao sync --log` num processo destacado, que sobrevive ao Claude Code fechar, e volta em milissegundos. O resultado vai para `<cérebro>/.cabecao/logs/sync.log`. |

Todo hook sai com 0: sem cérebro, com o banco ocupado, no prazo estourado ou em qualquer erro, a saída é vazia (`{}`) e o motivo vai para o stderr. Uma sessão nunca quebra nem trava por causa de um hook.

O que eles **não** fazem: não leem a transcrição da conversa nem as entradas e saídas das ferramentas; não gravam o texto dos pedidos; não gravam nada no cérebro (quem grava é o agente, pelas tools); não usam rede além do `git push`/`pull` do próprio sync.

## Como o bundle chega ao plugin

O Claude Code instala um plugin de marketplace clonando o repositório e copiando a pasta do plugin, sem passo de build, e não copia nada de fora dela. Por isso o bundle da CLI (`packages/cli/dist`) vai **commitado** em `server/`, gerado por:

```bash
pnpm build:plugin   # build da CLI + scripts/build-plugin.mjs
```

O script copia os arquivos, grava `server/build.json` (versão e SHA-256 de cada arquivo) e acerta a `version` do `.claude-plugin/plugin.json` com a do pacote `cabecao`. Ele roda sozinho no PR "Version Packages" (`pnpm version-packages`, chamado pelo workflow `release`), então o plugin da `main` é sempre o da última versão. O teste `packages/cli/test/plugin.test.ts` falha quando o bundle fica com outra versão que a do pacote ou quando algum arquivo não bate com o `build.json`. Como a `version` muda a cada versão do pacote, o `/plugin update` só oferece atualização quando sai uma versão nova.

O que descreve o comportamento do plugin (os hooks em `hooks/hooks.json`, o `.claude-plugin/plugin.json` e este README) também mora fora da pasta do plugin, em [`integrations/claude-code-source/`](../claude-code-source/), e o script o copia no mesmo passo: um hook novo só chega ao plugin junto com o bundle que tem o comando dele. Edite lá, nunca na pasta do plugin.

## Testar localmente

```bash
pnpm build:plugin
claude plugin validate .                      # marketplace e plugin
claude --plugin-dir integrations/claude-code  # uma sessão com o plugin, sem instalar
```

Para não mexer na sua configuração do Claude Code, use uma pasta de configuração temporária: `CLAUDE_CONFIG_DIR=$(mktemp -d) claude plugin marketplace add .` e `... claude plugin install cabecao@cabecao`.

## Problemas

- O servidor não conecta (`claude mcp list` mostra `plugin:cabecao:cabecao ... Failed to connect`): rode `cabecao doctor`; confira se o `node` do `PATH` é 22.16 ou mais novo e se `brain_dir` aponta para um cérebro.
- O briefing não aparece: rode à mão `echo '{}' | node <pasta do plugin>/server/cabecao.mjs recall --hook`; o motivo sai no stderr. Os outros hooks também: `echo '{}' | node <pasta do plugin>/server/cabecao.mjs hook stop`.
- O ponto de controle cobra demais: `CABECAO_HOOK_CHECKPOINT=off` no ambiente do Claude Code desliga só ele.
- O sync do fim de sessão: veja `<cérebro>/.cabecao/logs/sync.log`.
