// Tradução dos hooks do Claude Code (code.claude.com/docs/en/hooks, conferido em 02/12/2026).
//
// Entrada (JSON no stdin): `session_id`, `transcript_path`, `cwd`, `hook_event_name` e os campos do evento (`prompt` no
// UserPromptSubmit, `stop_hook_active` no Stop, `tool_input`/`tool_response` no PostToolUse...). O `transcript_path`
// NUNCA é aberto, e a entrada e a saída das ferramentas nunca são lidas.
//
// Saída (stdout com código 0; só é lida como JSON se for um único objeto JSON, sem nada em volta):
// - UserPromptSubmit e SubagentStart: `{"hookSpecificOutput":{"hookEventName":...,"additionalContext":"..."}}`;
// - Stop: `{"decision":"block","reason":"..."}` impede a parada (o `reason` vai para o modelo);
// - PreCompact: texto puro, que vira instrução para o resumo da compactação;
// - nada a fazer: `{}` (ou vazio, no PreCompact).
import { parseHookInput } from '../input.ts';
import type { HookClient, HookEvent, HookEventInput, HookOutcome } from './types.ts';
import { EMPTY_EVENT_INPUT } from './types.ts';

/** Do texto do pedido, só isto vai para a busca (o resto do pedido não muda o que a palavra-chave acha). */
export const PROMPT_SEARCH_MAX_CHARS = 1_000;

const EVENT_NAMES: Readonly<Record<HookEvent, string>> = {
  prompt: 'UserPromptSubmit',
  stop: 'Stop',
  tool: 'PostToolUse',
  compact: 'PreCompact',
  subagent: 'SubagentStart',
};

const SHORT_FIELD = /^[\w.:@-]{1,200}$/;

function parse(event: HookEvent, text: string | null): HookEventInput {
  if (text === null || text.trim() === '') return EMPTY_EVENT_INPUT;
  const base = parseHookInput(text);
  let record: Record<string, unknown> = {};
  try {
    const value: unknown = text === null ? null : JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) record = value as Record<string, unknown>;
  } catch {
    // já tratado por parseHookInput: segue sem os campos do evento
  }
  const prompt =
    event === 'prompt' && typeof record.prompt === 'string' ? record.prompt.slice(0, PROMPT_SEARCH_MAX_CHARS) : null;
  return {
    sessionId: base.sessionId,
    cwd: base.cwd,
    prompt,
    stopHookActive: event === 'stop' && record.stop_hook_active === true,
  };
}

/**
 * O `session_id` do começo da entrada do PostToolUse. O Claude Code manda os campos comuns antes dos da ferramenta;
 * um `"session_id"` que aparecesse só depois de `"tool_input"` ou `"tool_response"` seria texto da ferramenta e é
 * recusado.
 */
function sessionFromPrefix(prefix: string): string | null {
  const match = /"session_id"\s*:\s*"([^"\\]{1,200})"/.exec(prefix);
  if (match === null) return null;
  for (const key of ['"tool_input"', '"tool_response"']) {
    const at = prefix.indexOf(key);
    if (at !== -1 && at < match.index) return null;
  }
  const id = match[1] ?? '';
  return SHORT_FIELD.test(id) ? id : null;
}

function render(event: HookEvent, outcome: HookOutcome): string {
  switch (outcome.kind) {
    case 'none':
      return event === 'compact' ? '' : '{}';
    case 'context':
      return JSON.stringify({
        hookSpecificOutput: { hookEventName: EVENT_NAMES[event], additionalContext: outcome.text },
      });
    case 'block':
      return JSON.stringify({ decision: 'block', reason: outcome.reason });
    case 'instructions':
      return outcome.text;
  }
}

export const claudeCode: HookClient = { id: 'claude-code', parse, sessionFromPrefix, render };
