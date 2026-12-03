# Integrações

Cada pasta empacota o Cabeção para um cliente.

| Pasta | O que tem | Estado |
|---|---|---|
| [`claude-code/`](claude-code/) | Plugin do Claude Code: servidor MCP embutido, os hooks (briefing no início, busca no cérebro a cada pedido, ponto de controle antes de parar, compactação, subagente e sync em segundo plano no fim; os de cobrança chegam na versão que os traz) e as skills do Cabeção, copiados de `claude-code-source/` e de `skills/` no passo de versão. O marketplace fica em [`/.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | Pronto |
| [`claude-code-source/`](claude-code-source/) | A fonte do que descreve o plugin do Claude Code (os hooks em `hooks/hooks.json`, o `.claude-plugin/plugin.json` e o README), copiada para `claude-code/` no passo de versão, junto com o bundle que tem os comandos dos hooks | Fonte |
| [`skills/`](skills/) | As skills do Cabeção (fonte única): ensinam o agente a usar o cérebro pela CLI, sem o servidor MCP. Embutidas na CLI (`cabecao install-skills`) pelo build e copiadas para o plugin no passo de versão | Pronto |
| [`mcpb/`](mcpb/) | Manifesto do pacote `.mcpb` do Claude Desktop, com o servidor embutido; `pnpm build:mcpb` gera o pacote, e cada release do GitHub o traz anexado | Pronto; instalação no aplicativo não testada |
| [`obsidian/`](obsidian/) | Onde vive a integração com o Obsidian: `cabecao obsidian setup` (grafo, tipos de propriedade, painéis `.base`, modelo do Web Clipper) e `cabecao export canvas` | Pronto |

Os outros clientes (Claude Desktop sem o pacote, Codex, Cursor, VS Code, Antigravity, Gemini CLI) funcionam com `cabecao install-client <cliente>`, que registra o servidor MCP, e `cabecao install-hooks <cliente>`, que instala os hooks onde o cliente tem eventos equivalentes (Codex, Cursor, Gemini CLI e o Claude Code sem o plugin).
