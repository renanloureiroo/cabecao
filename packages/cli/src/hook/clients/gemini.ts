// Tradução dos hooks do Gemini CLI. Conferido em 02/12/2026 contra a documentação oficial (geminicli.com/docs/hooks/,
// /hooks/reference/ e /reference/configuration/), NÃO contra o Gemini CLI rodando: nenhum teste daqui o executa. O
// Gemini CLI deixou de atender contas pessoais em 18/06/2026 (o sucessor é o Antigravity, que tem hooks num formato
// próprio e não é coberto aqui); continua para licenças Gemini Code Assist e chaves pagas de API.
//
// Entrada (JSON no stdin): os nomes do Claude Code: `session_id`, `transcript_path` (nunca aberto), `cwd`,
// `hook_event_name`, `timestamp` e os do evento (`source` no SessionStart, `prompt` no BeforeAgent, `stop_hook_active`
// no AfterAgent, `reason` no SessionEnd). A pasta do projeto também vem em `GEMINI_PROJECT_DIR` (e em
// `CLAUDE_PROJECT_DIR`, por compatibilidade).
//
// Saída (stdout com código 0, lido como JSON; texto que não é JSON vira `systemMessage`):
// - SessionStart e BeforeAgent: `{"hookSpecificOutput":{"additionalContext":"..."}}` (no BeforeAgent, o texto vai junto
//   do pedido só neste turno);
// - AfterAgent: `{"decision":"deny","reason":"..."}` rejeita a resposta e força uma nova tentativa, com o `reason` como
//   pedido; `stop_hook_active` diz que já é uma nova tentativa (aí o Cabeção nunca cobra);
// - nada a fazer: `{}`.
// Fora: o AfterTool (a documentação não diz que ele roda sem esperar: um processo a cada ação atrasaria o agente; o
// ponto de controle segue pela impressão digital do repositório), o PreCompress (só mostra mensagem ao usuário) e
// subagente (não há evento). O SessionEnd roda sem o Gemini CLI esperar: só dispara o sync.
import { parseClaudeStyle, sessionFromPrefixBy } from './common.ts';
import type { HookClient, HookEvent, HookOutcome } from './types.ts';

const EVENT_NAMES = {
  start: 'SessionStart',
  prompt: 'BeforeAgent',
  stop: 'AfterAgent',
  end: 'SessionEnd',
} as const satisfies Partial<Record<HookEvent, string>>;

function render(event: HookEvent, outcome: HookOutcome): string {
  if (outcome.kind === 'context' && (event === 'start' || event === 'prompt')) {
    return JSON.stringify({ hookSpecificOutput: { additionalContext: outcome.text } });
  }
  if (outcome.kind === 'block' && event === 'stop') {
    return JSON.stringify({ decision: 'deny', reason: outcome.reason });
  }
  return '{}';
}

export const gemini: HookClient = {
  id: 'gemini',
  label: 'Gemini CLI',
  events: EVENT_NAMES,
  projectDirEnv: ['GEMINI_PROJECT_DIR', 'CLAUDE_PROJECT_DIR'],
  cwdIsSession: true,
  parse: parseClaudeStyle,
  sessionFromPrefix: (prefix) => sessionFromPrefixBy(prefix, 'session_id', ['tool_input', 'tool_response']),
  render,
};
