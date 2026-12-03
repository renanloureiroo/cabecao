// Peças comuns aos módulos dos clientes. Claude Code, Codex e Gemini CLI mandam a entrada com os MESMOS nomes de campo
// (`session_id`, `cwd`, `prompt`, `stop_hook_active`, `source`, `reason`): a leitura deles é uma só. O Cursor tem a
// dele (`cursor.ts`).
import { jsonRecord, pathField, shortField } from '../input.ts';
import type { HookEvent, HookEventInput } from './types.ts';
import { EMPTY_EVENT_INPUT } from './types.ts';

/** Do texto do pedido, só isto vai para a busca (o resto do pedido não muda o que a palavra-chave acha). */
export const PROMPT_SEARCH_MAX_CHARS = 1_000;

/** O texto do pedido para a busca, cortado; `null` fora do evento de pedido ou quando não é texto. */
export function promptField(event: HookEvent, value: unknown): string | null {
  return event === 'prompt' && typeof value === 'string' ? value.slice(0, PROMPT_SEARCH_MAX_CHARS) : null;
}

/** A entrada no formato do Claude Code (que o Codex e o Gemini CLI repetem). */
export function parseClaudeStyle(event: HookEvent, text: string | null): HookEventInput {
  const record = jsonRecord(text);
  if (record === null) return EMPTY_EVENT_INPUT;
  return {
    sessionId: shortField(record.session_id),
    cwd: pathField(record.cwd),
    prompt: promptField(event, record.prompt),
    stopHookActive: event === 'stop' && record.stop_hook_active === true,
    source: event === 'start' ? shortField(record.source) : null,
    reason: event === 'end' ? shortField(record.reason) : null,
  };
}

const SHORT_FIELD = /^[\w.:@-]{1,200}$/;

/**
 * O identificador da sessão (`key`) a partir do começo da entrada do hook de ação. Os clientes mandam os campos comuns
 * antes dos da ferramenta; um `key` que aparecesse só depois de um dos campos da ferramenta (`toolKeys`) seria texto
 * da ferramenta e é recusado.
 */
export function sessionFromPrefixBy(prefix: string, key: string, toolKeys: readonly string[]): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,200})"`).exec(prefix);
  if (match === null) return null;
  for (const toolKey of toolKeys) {
    const at = prefix.indexOf(`"${toolKey}"`);
    if (at !== -1 && at < match.index) return null;
  }
  const id = match[1] ?? '';
  return SHORT_FIELD.test(id) ? id : null;
}

/** `{"hookSpecificOutput":{"hookEventName":...,"additionalContext":...}}`, o formato do Claude Code e do Codex. */
export function additionalContextOutput(eventName: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } });
}
