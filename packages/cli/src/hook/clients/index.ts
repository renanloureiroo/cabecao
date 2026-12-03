// Os clientes de IA cujos hooks o `cabecao hook` entende (`--client <id>`). Um cliente novo é um módulo ao lado deste,
// com a tradução da entrada e da saída dele, e uma entrada aqui (e em `install-hooks/targets.ts`, para instalar).
//
// O Antigravity tem hooks (`~/.gemini/config/hooks.json`), num formato próprio (`injectSteps`, `decision: "continue"`);
// ficou de fora porque a documentação consultada em 02/12/2026 não diz qual é a saída vazia válida da parada (o campo
// `decision` é obrigatório nela) nem tem um evento de pedido que injete contexto.
import { claudeCode } from './claude-code.ts';
import { codex } from './codex.ts';
import { cursor } from './cursor.ts';
import { gemini } from './gemini.ts';
import type { HookClient } from './types.ts';

export const DEFAULT_HOOK_CLIENT = 'claude-code';

export const HOOK_CLIENTS: Readonly<Record<string, HookClient>> = {
  [claudeCode.id]: claudeCode,
  [codex.id]: codex,
  [cursor.id]: cursor,
  [gemini.id]: gemini,
};

export function hookClientOf(id: string): HookClient | null {
  return Object.hasOwn(HOOK_CLIENTS, id) ? (HOOK_CLIENTS[id] ?? null) : null;
}
