// Tradução dos hooks do Codex CLI. Conferido em 02/12/2026 contra a documentação oficial
// (learn.chatgpt.com/docs/hooks, para onde developers.openai.com/codex/hooks redireciona), NÃO contra o Codex rodando:
// nenhum teste daqui executa o Codex.
//
// Entrada (JSON no stdin): os mesmos nomes do Claude Code: `session_id`, `transcript_path` (nunca aberto), `cwd`,
// `hook_event_name`, `model` e os campos do evento (`source` no SessionStart, `prompt` no UserPromptSubmit,
// `stop_hook_active` no Stop, `tool_input`/`tool_response` no PostToolUse). A documentação não diz em que ordem os
// campos chegam: se o `session_id` vier depois da entrada da ferramenta no PostToolUse, a ação simplesmente não é
// contada (o ponto de controle continua pela impressão digital do repositório).
//
// Saída (stdout com código 0):
// - SessionStart, UserPromptSubmit e SubagentStart: `hookSpecificOutput.additionalContext`, como no Claude Code (acima
//   de `additionalContextLimit`, 2.500 tokens por padrão, o Codex guarda o texto num arquivo e passa uma prévia);
// - Stop: exige JSON; `{"decision":"block","reason":"..."}` não rejeita o turno: o Codex continua com o `reason` como
//   pedido de continuação; nada a fazer: `{}`;
// - SessionEnd: nada.
// Fora: o PreCompact (o stdout é ignorado; não há como pôr instruções no resumo). O SessionStart roda de novo depois
// de compactar (`source: compact`), e o início de sessão reentrega a tarefa.
// O Codex só roda um hook que o usuário revisou e confiou (`/hooks`), e de novo a cada mudança no comando.
import { additionalContextOutput, parseClaudeStyle, sessionFromPrefixBy } from './common.ts';
import type { HookClient, HookEvent, HookOutcome } from './types.ts';

const EVENT_NAMES = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  stop: 'Stop',
  tool: 'PostToolUse',
  subagent: 'SubagentStart',
  end: 'SessionEnd',
} as const satisfies Partial<Record<HookEvent, string>>;

function render(event: HookEvent, outcome: HookOutcome): string {
  const name = (EVENT_NAMES as Partial<Record<HookEvent, string>>)[event];
  if (event === 'end' || name === undefined) return '';
  switch (outcome.kind) {
    case 'context':
      return event === 'start' || event === 'prompt' || event === 'subagent'
        ? additionalContextOutput(name, outcome.text)
        : '{}';
    case 'block':
      return event === 'stop' ? JSON.stringify({ decision: 'block', reason: outcome.reason }) : '{}';
    default:
      return '{}';
  }
}

export const codex: HookClient = {
  id: 'codex',
  label: 'Codex',
  events: EVENT_NAMES,
  projectDirEnv: [],
  cwdIsSession: true,
  parse: parseClaudeStyle,
  sessionFromPrefix: (prefix) => sessionFromPrefixBy(prefix, 'session_id', ['tool_input', 'tool_response']),
  render,
};
