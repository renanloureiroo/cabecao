// A lógica dos hooks que precisam do núcleo (`cabecao hook start|prompt|stop|compact|subagent|end`). O hook de ação
// (`tool`) não passa por aqui: ele roda a cada ação do agente e fica em `commands/hook.ts`, sem carregar o núcleo. O
// início (`start`) e o fim (`end`) reusam a lógica de `recall --hook` e `sync --hook`.
//
// Cada função recebe a entrada já traduzida pelo módulo do cliente e devolve o que decidiu (`HookOutcome`); quem
// escreve a saída, com o prazo e a saída vazia em qualquer erro, é `commands/hook.ts`. Nenhuma delas lê a conversa: o
// pedido do usuário só serve para a busca (e não é gravado), e a entrada e a saída das ferramentas nunca chegam aqui.
import { activeTaskOf, lastSaveOf, lastTaskSaveIn } from '@cabecao/core';
import { homeDir, withBrain } from '../brain.ts';
import type { CommandContext } from '../types.ts';
import { hookBrainRoot } from './brain-root.ts';
import { renderPromptContext } from './briefing.ts';
import type { HookClient, HookEventInput, HookOutcome } from './clients/types.ts';
import { projectFingerprint } from './fingerprint.ts';
import { projectOf, sessionDir } from './project.ts';
import { matchedTerms, promptTerms, requiredTerms } from './relevance.ts';
import type { SessionState, WorkPoint } from './session.ts';
import { checkpointOff, countActions, newSession, readSession, searchablePrompt, writeSession } from './session.ts';
import { checkpointReason, compactInstructions, subagentContext, taskRef } from './texts.ts';

/** Ações de ferramenta desde a última gravação que, sozinhas, contam como trabalho. */
export const CHECKPOINT_ACTIONS = 20;
/** Resultados pedidos à busca: sobram para tirar os já injetados, os vencidos e as regras. */
const PROMPT_SEARCH_LIMIT = 15;

export interface HookDeps {
  /** Código aleatório da marca do bloco de dados. */
  readonly nonce: () => string;
  readonly now: () => Date;
}

const NONE: HookOutcome = { kind: 'none' };

/**
 * O `prompt`: as notas que casam com o pedido, só por palavra-chave, no escopo do projeto e no global. Busca só com os
 * termos significativos do pedido e só deixa entrar o trecho que casa com pelo menos dois deles (`relevance.ts`): na
 * dúvida, nada entra.
 */
export async function promptHook(
  ctx: CommandContext,
  client: HookClient,
  input: HookEventInput,
  deps: HookDeps,
): Promise<HookOutcome> {
  // pedido curto ou comando do cliente (/clear, /compact...): nada a buscar
  const prompt = searchablePrompt(input.prompt);
  if (prompt === null) return NONE;
  const terms = promptTerms(prompt);
  if (terms.length === 0) return NONE;
  const root = await hookBrainRoot(ctx);
  const state = input.sessionId === null ? null : await readSession(root, input.sessionId);
  let scope: string;
  if (state !== null && state.session_handle !== null) scope = state.scope ?? 'global';
  else {
    let home: string | null;
    try {
      home = homeDir(ctx);
    } catch {
      home = null;
    }
    const cwd = sessionDir(ctx.env, client, input.cwd, ctx.cwd);
    const project = cwd === null ? null : await projectOf(cwd, { brainRoot: root, home });
    scope = project === null ? 'global' : `project:${project.slug}`;
  }
  // só palavra-chave: o runtime de embeddings não é carregado
  const output = await withBrain(ctx, root, (brain) =>
    brain.search({ query: terms.join(' '), scope, mode: 'keyword', limit: PROMPT_SEARCH_LIMIT }),
  );
  const seen = new Set(state?.injected ?? []);
  const required = requiredTerms(terms);
  // vigentes, ainda não postas nesta sessão, que casam com termos bastantes do pedido; as regras do usuário já vêm no
  // briefing, e uma "regra" que não é dele não pode aparecer como regra
  const hits = output.hits.filter(
    (hit) =>
      hit.validity === 'current' &&
      hit.type !== 'rule' &&
      !seen.has(hit.id) &&
      matchedTerms(hit, terms, output.mode) >= required,
  );
  const context = renderPromptContext(hits, { nonce: deps.nonce(), notice: output.data_notice });
  if (context === null) return NONE;
  if (input.sessionId !== null) {
    const now = deps.now();
    const base = state ?? newSession({ client: client.id, cwd: input.cwd }, now);
    try {
      await writeSession(root, input.sessionId, {
        ...base,
        updated: now.toISOString(),
        injected: [...base.injected, ...context.ids],
      });
    } catch (error) {
      ctx.stderr.write(`cabecao hook prompt: não gravei as notas injetadas (${describeError(error)}).\n`);
    }
  }
  return { kind: 'context', text: context.text };
}

/**
 * O `stop`: cobra a gravação quando houve trabalho desde a linha de base (a impressão digital do repositório do projeto
 * mudou, ou houve `CHECKPOINT_ACTIONS` ações) e nenhuma gravação veio depois dela. Conta como gravação a desta sessão
 * (`work_save`, `work_close` ou `handoff_save` com o `session_handle` do briefing) e também a de uma TAREFA do mesmo
 * escopo da sessão feita com qualquer outro handle (o agente que chamou `recall` por conta própria recebe outro); um
 * `handoff_save` com outro handle não conta, porque não diz de que projeto é. Uma gravação mais nova faz a linha de
 * base andar. Nunca cobra duas vezes o mesmo estado (compara com a última cobrança), nunca com
 * `stop_hook_active`, nunca na pasta do próprio cérebro nem sem o estado da sessão.
 */
export async function stopHook(
  ctx: CommandContext,
  client: HookClient,
  input: HookEventInput,
  deps: HookDeps,
): Promise<HookOutcome> {
  if (checkpointOff(ctx.env)) return NONE;
  if (input.stopHookActive || input.sessionId === null) return NONE;
  const root = await hookBrainRoot(ctx);
  const state = await readSession(root, input.sessionId);
  if (state === null || state.in_brain || state.session_handle === null || state.baseline === null) return NONE;
  const now = deps.now();
  const current: WorkPoint = {
    at: now.toISOString(),
    fingerprint: state.project_root === null ? null : await projectFingerprint(ctx.exec, state.project_root),
    actions: await countActions(root, input.sessionId),
  };
  const own = await lastSaveOf(root, state.session_handle);
  const scoped = await lastTaskSaveIn(root, state.scope ?? 'global');
  const write = (next: Partial<SessionState>) =>
    writeSession(root, input.sessionId as string, { ...state, ...next, updated: current.at });
  const baselineAt = state.baseline.at;
  if ([own, scoped].some((save) => save !== null && save.at > baselineAt)) {
    // gravou depois da linha de base: o trabalho até aqui está no cérebro
    await write({ baseline: current, nagged: null });
    return NONE;
  }
  // a linha de base sem impressão digital (git lento no início) adota a de agora, sem cobrar por isso
  const adopted = state.baseline.fingerprint === null && current.fingerprint !== null;
  const baseline = adopted ? { ...state.baseline, fingerprint: current.fingerprint } : state.baseline;
  const reference = state.nagged ?? baseline;
  const referencePrint = reference.fingerprint ?? baseline.fingerprint;
  // num cliente que conta as ações (tem o evento `tool`: Claude Code e Codex), a mudança nos arquivos do projeto só
  // conta como trabalho do agente se houve pelo menos uma ação desde a referência: um log ou um build que muda
  // sozinho não pode cobrar uma gravação a cada turno. Nos que não contam (Cursor, Gemini CLI), fica como estava.
  const countsActions = client.events.tool !== undefined;
  const acted = !countsActions || current.actions - reference.actions >= 1;
  const filesChanged =
    acted && current.fingerprint !== null && referencePrint !== null && current.fingerprint !== referencePrint;
  const manyActions = current.actions - reference.actions >= CHECKPOINT_ACTIONS;
  if (!filesChanged && !manyActions) {
    if (adopted) await write({ baseline });
    return NONE;
  }
  const active = await activeTaskOf(root, state.session_handle);
  const reason = checkpointReason({
    sessionHandle: state.session_handle,
    task: taskRef(active?.path),
    scope: state.scope ?? 'global',
    filesChanged,
    actions: manyActions ? current.actions - baseline.actions : null,
  });
  // a cobrança só sai depois de anotada: se não der para anotar, não cobra (senão cobraria de novo o mesmo estado)
  await write({ baseline, nagged: current });
  return { kind: 'block', reason };
}

/** O `start`: o briefing do início de sessão (o mesmo do `recall --hook`), na saída do cliente. */
export async function startHook(
  ctx: CommandContext,
  client: HookClient,
  input: HookEventInput,
  deps: HookDeps,
): Promise<HookOutcome> {
  const { hookBriefing } = await import('../commands/recall.ts');
  const briefing = await hookBriefing(ctx, deps, input, client);
  return { kind: 'context', text: briefing.text };
}

/** O `end`: dispara o sync em segundo plano (o mesmo do `sync --hook`) e volta na hora. */
export async function endHook(ctx: CommandContext, client: HookClient, input: HookEventInput): Promise<HookOutcome> {
  const { hookSyncNote, startHookSync } = await import('../commands/sync.ts');
  await startHookSync(ctx, hookSyncNote(client.events.end ?? 'end', client.label, input.reason));
  return NONE;
}

async function sessionTask(
  root: string,
  input: HookEventInput,
): Promise<{ handle: string | null; task: string | null }> {
  const state = input.sessionId === null ? null : await readSession(root, input.sessionId);
  const handle = state?.session_handle ?? null;
  const task = handle === null ? null : taskRef((await activeTaskOf(root, handle))?.path);
  return { handle, task };
}

/** O `compact`: instruções para o resumo preservar o `session_handle`, a tarefa aberta e o que não foi gravado. */
export async function compactHook(
  ctx: CommandContext,
  _client: HookClient,
  input: HookEventInput,
): Promise<HookOutcome> {
  const { handle, task } = await sessionTask(await hookBrainRoot(ctx), input);
  return { kind: 'instructions', text: compactInstructions(handle, task) };
}

/** O `subagent`: regras resumidas, o `session_handle` e a tarefa da sessão pai. */
export async function subagentHook(
  ctx: CommandContext,
  _client: HookClient,
  input: HookEventInput,
): Promise<HookOutcome> {
  const { handle, task } = await sessionTask(await hookBrainRoot(ctx), input);
  return { kind: 'context', text: subagentContext(handle, task) };
}

export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const hint = (error as { hint?: unknown } | null)?.hint;
  return typeof hint === 'string' ? `${message} (${hint})` : message;
}
