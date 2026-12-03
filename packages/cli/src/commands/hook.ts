// `cabecao hook <evento> [--client <id>]`: os hooks do cliente de IA (o Claude Code pelo plugin ou pelo `install-hooks`,
// e o Codex, o Cursor e o Gemini CLI pelo `install-hooks`). O módulo de cada cliente (`hook/clients/`) só traduz a
// entrada e a saída; a lógica de cada evento é uma só.
//
// - `start` (início de sessão): o briefing do cérebro, o mesmo do `recall --hook`;
// - `prompt` (pedido do usuário): as notas que casam com o pedido, por palavra-chave, no bloco de dados;
// - `tool` (depois de cada ação, em segundo plano): uma marca no contador de ações da sessão;
// - `stop` (fim de uma resposta): o ponto de controle, que impede a parada uma vez quando houve trabalho não gravado;
// - `compact` (antes da compactação): instruções para o resumo preservar o `session_handle` e a tarefa;
// - `subagent` (início de um subagente): as regras resumidas e a sessão pai;
// - `end` (fim de sessão): dispara o sync em segundo plano, o mesmo do `sync --hook`.
//
// Um evento que o cliente não tem (`events` do módulo dele) devolve a saída vazia sem fazer nada.
//
// Todo hook: entrada não confiável (tamanho limitado, campo a campo), prazo próprio curto, SEMPRE sai com 0 e, em
// qualquer problema (sem cérebro, banco ocupado, erro, prazo), escreve a saída vazia do cliente e o motivo no stderr.
// Uma sessão nunca quebra nem trava por causa de um hook. Nenhum hook lê a transcrição da conversa.
//
// O `tool` é o mais barato possível: lê só o começo da entrada (o id da sessão), não abre o banco e não carrega o
// núcleo inteiro; o resto (`hook/events.ts`) só é carregado pelos outros eventos.
import { randomBytes } from 'node:crypto';
import { hookBrainRoot } from '../hook/brain-root.ts';
import { DEFAULT_HOOK_CLIENT, HOOK_CLIENTS, hookClientOf } from '../hook/clients/index.ts';
import type { HookClient, HookEvent, HookEventInput, HookOutcome } from '../hook/clients/types.ts';
import { EMPTY_EVENT_INPUT, HOOK_EVENTS } from '../hook/clients/types.ts';
import type { HookDeps } from '../hook/events.ts';
import { HOOK_STDIN_MAX_BYTES, HOOK_STDIN_TIMEOUT_MS } from '../hook/input.ts';
import { appendAction, checkpointOff, searchablePrompt } from '../hook/session.ts';
import type { CommandContext, CommandResult } from '../types.ts';

/** Prazo de cada evento, do começo ao fim (o do plugin, em `hooks.json`, é maior: é a rede de segurança). */
export const HOOK_DEADLINES_MS: Readonly<Record<HookEvent, number>> = {
  start: 5_000,
  prompt: 2_000,
  tool: 1_000,
  stop: 4_000,
  compact: 2_000,
  subagent: 2_000,
  end: 2_000,
};

/** Do stdin do hook de ação, só o começo: o id da sessão vem antes da entrada e da saída da ferramenta. */
export const TOOL_STDIN_PREFIX_BYTES = 16 * 1024;
/** Prazo da leitura da entrada do hook de ação. */
const TOOL_STDIN_TIMEOUT_MS = 500;

export interface HookCommandDeps extends HookDeps {
  readonly deadlines: Readonly<Record<HookEvent, number>>;
}

const DEFAULT_DEPS: HookCommandDeps = {
  deadlines: HOOK_DEADLINES_MS,
  nonce: () => randomBytes(9).toString('hex'),
  now: () => new Date(),
};

const isEvent = (value: string | undefined): value is HookEvent =>
  value !== undefined && (HOOK_EVENTS as readonly string[]).includes(value);

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const hint = (error as { hint?: unknown } | null)?.hint;
  return typeof hint === 'string' ? `${message} (${hint})` : message;
}

/** Lê a entrada do evento pelo cliente; qualquer problema vira a entrada vazia. */
async function readEventInput(ctx: CommandContext, client: HookClient, event: HookEvent): Promise<HookEventInput> {
  if (ctx.readStdin === undefined) return EMPTY_EVENT_INPUT;
  try {
    return client.parse(
      event,
      await ctx.readStdin({ maxBytes: HOOK_STDIN_MAX_BYTES, timeoutMs: HOOK_STDIN_TIMEOUT_MS }),
    );
  } catch {
    return EMPTY_EVENT_INPUT;
  }
}

/** O `tool`: uma marca no contador de ações da sessão. Não lê a entrada nem a saída da ferramenta. */
async function toolHook(ctx: CommandContext, client: HookClient): Promise<HookOutcome> {
  if (checkpointOff(ctx.env)) return { kind: 'none' };
  if (ctx.readStdin === undefined) return { kind: 'none' };
  const prefix = await ctx.readStdin({
    maxBytes: TOOL_STDIN_PREFIX_BYTES,
    timeoutMs: TOOL_STDIN_TIMEOUT_MS,
    prefix: true,
  });
  const sessionId = prefix === null ? null : client.sessionFromPrefix(prefix);
  if (sessionId === null) return { kind: 'none' };
  await appendAction(await hookBrainRoot(ctx), sessionId);
  return { kind: 'none' };
}

async function decide(
  ctx: CommandContext,
  client: HookClient,
  event: HookEvent,
  deps: HookCommandDeps,
): Promise<HookOutcome> {
  // evento que o cliente não tem: nada a fazer
  if (client.events[event] === undefined) return { kind: 'none' };
  if (event === 'tool') return toolHook(ctx, client);
  const input = await readEventInput(ctx, client, event);
  // pedido que não vale busca: sai antes de carregar o núcleo
  if (event === 'prompt' && searchablePrompt(input.prompt) === null) return { kind: 'none' };
  const events = await import('../hook/events.ts');
  switch (event) {
    case 'start':
      return events.startHook(ctx, client, input, deps);
    case 'end':
      return events.endHook(ctx, client, input);
    case 'prompt':
      return events.promptHook(ctx, client, input, deps);
    case 'stop':
      return events.stopHook(ctx, client, input, deps);
    case 'compact':
      return events.compactHook(ctx, client, input);
    case 'subagent':
      return events.subagentHook(ctx, client, input);
  }
}

export async function runHook(ctx: CommandContext, deps: HookCommandDeps = DEFAULT_DEPS): Promise<CommandResult> {
  const [name, ...extra] = ctx.positionals;
  const clientId = typeof ctx.values.client === 'string' ? ctx.values.client : DEFAULT_HOOK_CLIENT;
  const client = hookClientOf(clientId);
  const label = `cabecao hook ${name ?? ''}`.trim();
  if (client === null) {
    // sem saber o formato do cliente, a saída vazia é nada mesmo
    ctx.stderr.write(
      `${label}: cliente desconhecido "${clientId}" (conhecidos: ${Object.keys(HOOK_CLIENTS).join(', ')}). Nada foi feito.\n`,
    );
    return { code: 0 };
  }
  if (!isEvent(name) || extra.length > 0) {
    ctx.stderr.write(
      `${label}: diga um evento: ${HOOK_EVENTS.join(', ')} (por exemplo "cabecao hook stop"). Nada foi feito.\n`,
    );
    ctx.stdout.write(`${client.render('stop', { kind: 'none' })}\n`);
    return { code: 0 };
  }
  const event = name;
  let written = false;
  const emit = (outcome: HookOutcome): void => {
    if (written) return;
    written = true;
    const text = client.render(event, outcome);
    if (text !== '') ctx.stdout.write(`${text}\n`);
  };
  const fail = (message: string): void => {
    ctx.stderr.write(`${label}: ${message}. A sessão segue normalmente.\n`);
    emit({ kind: 'none' });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlineMs = deps.deadlines[event];
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([decide(ctx, client, event, deps), deadline]);
    if (outcome === 'timeout') {
      fail(`passou do prazo de ${deadlineMs} ms`);
      // a operação pendurada (banco ocupado, git lento) não pode prender o cliente
      ctx.exit?.(0);
      return { code: 0 };
    }
    emit(outcome);
  } catch (error) {
    fail(describe(error));
  } finally {
    clearTimeout(timer);
  }
  return { code: 0 };
}

export function run(ctx: CommandContext): Promise<CommandResult> {
  return runHook(ctx);
}
