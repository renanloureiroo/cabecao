// Tradução dos hooks do Cursor. Conferido em 02/12/2026 contra a documentação oficial: cursor.com/docs/hooks
// redireciona (308) para docs.grok.com/build/agents-window/hooks, que documenta o `~/.cursor/hooks.json` e as variáveis
// `CURSOR_*`. NÃO conferido contra o Cursor rodando: nenhum teste daqui o executa.
//
// Entrada (JSON no stdin, campos em snake_case): `conversation_id` (em todos os eventos; é a chave da sessão aqui),
// `generation_id`, `hook_event_name`, `workspace_roots` (a pasta do projeto é a primeira), `transcript_path` (nunca
// aberto) e os do evento: `stop` traz `status` (`completed`, `aborted`, `error`) e `loop_count` (quantas continuações
// automáticas este hook já pediu nesta conversa). Não há `cwd` comum nem `prompt` útil: o `beforeSubmitPrompt` não
// injeta contexto (só deixa ou não o pedido seguir). A pasta do projeto também vem em `CURSOR_PROJECT_DIR`. Os hooks do
// usuário rodam a partir de `~/.cursor/`: a pasta do processo NÃO é a da sessão.
//
// Saída (stdout com código 0, JSON):
// - sessionStart: `{"additional_context":"..."}` ("contexto inicial da conversa"; há relatos no fórum de que não chega
//   ao modelo, e o hook roda sem o agente esperar);
// - stop: `{"followup_message":"..."}` vira o próximo pedido do usuário, enviado sozinho; só com `status` `completed` e
//   `loop_count` 0 o Cabeção cobra (um pedido interrompido pelo usuário nunca vira cobrança);
// - nada a fazer: `{}`.
// Fora: pedido (não injeta), ação (o `postToolUse` não é documentado como assíncrono: um processo a cada ação), a
// compactação (o `preCompact` só mostra mensagem ao usuário) e subagente (o `subagentStart` não injeta contexto).
import { jsonRecord, pathField, shortField } from '../input.ts';
import { sessionFromPrefixBy } from './common.ts';
import type { HookClient, HookEvent, HookEventInput, HookOutcome } from './types.ts';
import { EMPTY_EVENT_INPUT } from './types.ts';

const EVENT_NAMES = {
  start: 'sessionStart',
  stop: 'stop',
  end: 'sessionEnd',
} as const satisfies Partial<Record<HookEvent, string>>;

function parse(event: HookEvent, text: string | null): HookEventInput {
  const record = jsonRecord(text);
  if (record === null) return EMPTY_EVENT_INPUT;
  const roots = Array.isArray(record.workspace_roots) ? record.workspace_roots : [];
  const loops = record.loop_count;
  const status = shortField(record.status);
  return {
    sessionId: shortField(record.conversation_id),
    cwd: pathField(roots[0]),
    prompt: null,
    // a parada que não terminou normalmente, ou que já é uma continuação pedida por hook: nunca cobra
    stopHookActive:
      event === 'stop' &&
      (status !== 'completed' || !(typeof loops === 'number' && Number.isSafeInteger(loops) && loops === 0)),
    source: null,
    reason: event === 'end' ? shortField(record.reason) : null,
  };
}

function render(event: HookEvent, outcome: HookOutcome): string {
  if (outcome.kind === 'context' && event === 'start') return JSON.stringify({ additional_context: outcome.text });
  if (outcome.kind === 'block' && event === 'stop') return JSON.stringify({ followup_message: outcome.reason });
  return '{}';
}

export const cursor: HookClient = {
  id: 'cursor',
  label: 'Cursor',
  events: EVENT_NAMES,
  projectDirEnv: ['CURSOR_PROJECT_DIR', 'CLAUDE_PROJECT_DIR'],
  cwdIsSession: false,
  parse,
  sessionFromPrefix: (prefix) => sessionFromPrefixBy(prefix, 'conversation_id', ['tool_input', 'tool_output']),
  render,
};
