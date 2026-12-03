// O que um cliente de IA precisa traduzir para os hooks do Cabeção: a entrada que ele manda no stdin e a saída que ele
// espera no stdout. A lógica dos hooks (`hook/events.ts`) só enxerga estes tipos; cada cliente tem o seu módulo.

/**
 * Eventos do `cabecao hook <evento>`. `start` (início de sessão) e `end` (fim) fazem o mesmo que `recall --hook` e
 * `sync --hook`, que o plugin do Claude Code continua usando.
 */
export const HOOK_EVENTS = ['start', 'prompt', 'stop', 'tool', 'compact', 'subagent', 'end'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** A entrada de um hook, já conferida campo a campo. O que não passa vira `null` (ou `false`). */
export interface HookEventInput {
  /** Identificador da sessão do cliente (não é o `session_handle` do Cabeção). */
  readonly sessionId: string | null;
  /** Pasta da sessão, absoluta. */
  readonly cwd: string | null;
  /** O texto do pedido (`prompt`), só para a busca; nunca é gravado. */
  readonly prompt: string | null;
  /** A parada já é a continuação de uma cobrança de hook (`stop`): nunca cobra de novo. */
  readonly stopHookActive: boolean;
  /** Como a sessão começou (`start`): `startup`, `resume`, `clear`, `compact`... */
  readonly source: string | null;
  /** Por que a sessão terminou (`end`), só para o log do sync. */
  readonly reason: string | null;
}

/** O que o hook decidiu, antes da tradução para o formato do cliente. */
export type HookOutcome =
  /** Nada a acrescentar. */
  | { readonly kind: 'none' }
  /** Contexto para o modelo (início de sessão, pedido, subagente). */
  | { readonly kind: 'context'; readonly text: string }
  /** O agente não para ainda: `reason` vai para o modelo e o turno continua (cada cliente tem a sua forma). */
  | { readonly kind: 'block'; readonly reason: string }
  /** Instruções para o resumo da compactação. */
  | { readonly kind: 'instructions'; readonly text: string };

export interface HookClient {
  /** Identificador do `--client` (`claude-code`, `codex`...). */
  readonly id: string;
  /** Nome do cliente para as mensagens. */
  readonly label: string;
  /**
   * O nome do evento no cliente, para cada evento do Cabeção que ele tem. O que falta aqui não existe nele (ou não
   * serve: não injeta contexto, não deixa bloquear, roda sem esperar): o `install-hooks` não o instala, e o comando,
   * se for chamado mesmo assim, devolve a saída vazia.
   */
  readonly events: Readonly<Partial<Record<HookEvent, string>>>;
  /** Variáveis de ambiente com a pasta do projeto que o cliente passa aos hooks, da mais confiável para a menos. */
  readonly projectDirEnv: readonly string[];
  /** O processo do hook roda na pasta da sessão (no Cursor, os hooks do usuário rodam em `~/.cursor/`). */
  readonly cwdIsSession: boolean;
  /** Interpreta a entrada do evento. Texto que não é o JSON esperado vira a entrada vazia. */
  parse(event: HookEvent, text: string | null): HookEventInput;
  /**
   * Só o identificador da sessão, a partir do COMEÇO da entrada do hook de ação: ele não lê (nem espera) o resto, que
   * traz a entrada e a saída da ferramenta.
   */
  sessionFromPrefix(prefix: string): string | null;
  /** O stdout exato para o evento (pode ser vazio). */
  render(event: HookEvent, outcome: HookOutcome): string;
}

export const EMPTY_EVENT_INPUT: HookEventInput = {
  sessionId: null,
  cwd: null,
  prompt: null,
  stopHookActive: false,
  source: null,
  reason: null,
};
