// Os clientes de IA cujos hooks o `cabecao hook` entende (`--client <id>`). Um cliente novo é um módulo ao lado deste,
// com a tradução da entrada e da saída dele, e uma entrada aqui.
import { claudeCode } from './claude-code.ts';
import type { HookClient } from './types.ts';

export const DEFAULT_HOOK_CLIENT = 'claude-code';

export const HOOK_CLIENTS: Readonly<Record<string, HookClient>> = {
  [claudeCode.id]: claudeCode,
};

export function hookClientOf(id: string): HookClient | null {
  return Object.hasOwn(HOOK_CLIENTS, id) ? (HOOK_CLIENTS[id] ?? null) : null;
}
