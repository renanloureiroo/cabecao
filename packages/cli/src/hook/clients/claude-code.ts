// Tradução dos hooks do Claude Code (code.claude.com/docs/en/hooks, conferido em 02/12/2026).
//
// Entrada (JSON no stdin): `session_id`, `transcript_path`, `cwd`, `hook_event_name` e os campos do evento (`source` no
// SessionStart, `prompt` no UserPromptSubmit, `stop_hook_active` no Stop, `tool_input`/`tool_response` no
// PostToolUse, `reason` no SessionEnd...). O `transcript_path` NUNCA é aberto, e a entrada e a saída das ferramentas
// nunca são lidas. A pasta do projeto também vem em `CLAUDE_PROJECT_DIR`.
//
// Saída (stdout com código 0; só é lida como JSON se for um único objeto JSON, sem nada em volta):
// - SessionStart, UserPromptSubmit e SubagentStart: `{"hookSpecificOutput":{"hookEventName":...,"additionalContext":"..."}}`;
// - Stop: `{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"..."}}`: o texto vai para o modelo e a
//   conversa continua (o cliente marca `stop_hook_active` na parada seguinte, como no bloqueio). NÃO usamos
//   `{"decision":"block","reason":"..."}`: ele também continua a conversa, mas o Claude Code mostra ao usuário o aviso
//   "stop hook problem" a cada cobrança, como se o hook tivesse falhado. Conferido em sessões reais do Claude Code
//   2.1.329, em 03/12/2026 (modo `-p`). Numa versão do cliente que ignore o contexto do Stop, a cobrança só não acontece;
// - PreCompact: texto puro, que vira instrução para o resumo da compactação;
// - SessionEnd: nada (o hook só dispara o sync em segundo plano);
// - nada a fazer: `{}` (ou vazio, no PreCompact e no SessionEnd).
import { additionalContextOutput, parseClaudeStyle, sessionFromPrefixBy } from './common.ts';
import type { HookClient, HookEvent, HookOutcome } from './types.ts';

export { PROMPT_SEARCH_MAX_CHARS } from './common.ts';

const EVENT_NAMES: Readonly<Record<HookEvent, string>> = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  stop: 'Stop',
  tool: 'PostToolUse',
  compact: 'PreCompact',
  subagent: 'SubagentStart',
  end: 'SessionEnd',
};

function render(event: HookEvent, outcome: HookOutcome): string {
  switch (outcome.kind) {
    case 'none':
      return event === 'compact' || event === 'end' ? '' : '{}';
    case 'context':
      return additionalContextOutput(EVENT_NAMES[event], outcome.text);
    case 'block':
      return event === 'stop' ? additionalContextOutput(EVENT_NAMES.stop, outcome.reason) : '{}';
    case 'instructions':
      return outcome.text;
  }
}

export const claudeCode: HookClient = {
  id: 'claude-code',
  label: 'Claude Code',
  events: EVENT_NAMES,
  projectDirEnv: ['CLAUDE_PROJECT_DIR'],
  cwdIsSession: true,
  parse: parseClaudeStyle,
  sessionFromPrefix: (prefix) => sessionFromPrefixBy(prefix, 'session_id', ['tool_input', 'tool_response']),
  render,
};
