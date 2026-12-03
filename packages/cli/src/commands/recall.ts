import { randomBytes } from 'node:crypto';
import type { Brain, RecallOutput } from '@cabecao/core';
import { activeTaskOf } from '@cabecao/core';
import { homeDir, resolveBrain, withBrain } from '../brain.ts';
import { UsageError } from '../errors.ts';
import type { Briefing } from '../hook/briefing.ts';
import { EMPTY_HOOK_OUTPUT, recallText, renderHookBriefing, sessionStartOutput } from '../hook/briefing.ts';
import { claudeCode } from '../hook/clients/claude-code.ts';
import type { HookClient, HookEventInput } from '../hook/clients/types.ts';
import { EMPTY_EVENT_INPUT } from '../hook/clients/types.ts';
import { projectFingerprint } from '../hook/fingerprint.ts';
import { hookBrain, readHookInput } from '../hook/input.ts';
import type { Project } from '../hook/project.ts';
import { inside, nonEmptyAbsolute, projectOf, sessionDir } from '../hook/project.ts';
import type { SessionState } from '../hook/session.ts';
import { countActions, newSession, pruneSessions, readSession, writeSession } from '../hook/session.ts';
import { taskRef } from '../hook/texts.ts';
import type { CommandContext, CommandResult } from '../types.ts';

// `cabecao recall`: o briefing do cérebro. Para você, no terminal (`recall "<tarefa>"`); para o Claude Code, no hook de
// início de sessão (`recall --hook`), que precisa ser rápido e nunca pode falhar a sessão. O `cabecao hook start
// --client <id>` usa a mesma lógica (`hookBriefing`) com a entrada e a saída de outro cliente. Não carrega o servidor
// MCP nem o runtime de embeddings: o `recall` do núcleo busca só por palavra-chave.

/** Orçamento do núcleo no modo hook. Folgado: o corte fino é por caracteres, em `renderHookBriefing`. */
export const HOOK_BUDGET_TOKENS = 4_000;
/** Prazo do modo hook inteiro. Passou disso, a sessão segue sem o briefing (o hook do plugin tem prazo próprio). */
export const HOOK_DEADLINE_MS = 5_000;
/** Prazo do `git rev-parse` que descobre a branch da pasta do projeto. */
export const HOOK_BRANCH_TIMEOUT_MS = 1_000;

/** Nome de branch aceito vindo do git: uma linha curta, sem caractere de controle nem espaço. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: é justamente o que a validação recusa
const BRANCH_RE = /^[^\u0000-\u0020\u007f]{1,200}$/;

/**
 * A branch atual da pasta do projeto (`git rev-parse --abbrev-ref HEAD`, com prazo curto), ou `null`: fora de um
 * repositório, em HEAD solto ("HEAD"), sem git ou em qualquer erro. Nunca lança.
 */
export async function currentBranch(ctx: Pick<CommandContext, 'exec'>, dir: string): Promise<string | null> {
  try {
    const result = await ctx.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      timeoutMs: HOOK_BRANCH_TIMEOUT_MS,
    });
    const branch = result.code === 0 ? result.stdout.trim() : '';
    return branch !== 'HEAD' && BRANCH_RE.test(branch) ? branch : null;
  } catch {
    return null;
  }
}

export interface RecallDeps {
  deadlineMs: number;
  /** Código aleatório da marca do bloco de dados. */
  nonce: () => string;
}

const DEFAULT_DEPS: RecallDeps = {
  deadlineMs: HOOK_DEADLINE_MS,
  nonce: () => randomBytes(9).toString('hex'),
};

function count(output: RecallOutput): number {
  return (
    output.rules.length +
    output.work.length +
    (output.handoff === null ? 0 : 1) +
    output.preferences.length +
    output.gotchas.length +
    output.memories.length
  );
}

export { nonEmptyAbsolute };

/** Fontes do SessionStart em que a conversa continua a mesma: o `session_handle` e a linha de base continuam. */
const SAME_CONVERSATION = new Set(['resume', 'compact']);

/**
 * Grava o estado da sessão do cliente (`.cabecao/sessions/`): o `session_handle` entregue, a pasta, o escopo, a linha de
 * base do trabalho e as notas que o briefing pôs no contexto. Numa conversa que continua (`resume`, `compact`), a linha
 * de base e a última cobrança ficam: o trabalho de antes da compactação ainda não foi gravado. Melhor esforço: um erro
 * aqui só vai para o stderr, e o briefing sai igual.
 */
async function recordSession(
  ctx: CommandContext,
  root: string,
  input: HookEventInput,
  fields: {
    client: string;
    previous: SessionState | null;
    sameConversation: boolean;
    handle: string;
    cwd: string | null;
    project: Project | null;
    briefing: Briefing;
  },
): Promise<void> {
  const sessionId = input.sessionId;
  if (sessionId === null) return;
  try {
    const now = new Date();
    const { previous, project } = fields;
    const point = async () => ({
      at: now.toISOString(),
      fingerprint: project === null ? null : await projectFingerprint(ctx.exec, project.root),
      actions: await countActions(root, sessionId),
    });
    const keep = fields.sameConversation && previous !== null;
    const injected =
      keep && input.source === 'resume' ? [...previous.injected, ...fields.briefing.ids] : fields.briefing.ids;
    const state: SessionState = {
      ...(keep ? previous : newSession({ client: fields.client }, now)),
      session_handle: fields.handle,
      cwd: fields.cwd,
      project_root: project?.root ?? null,
      scope: project === null ? null : `project:${project.slug}`,
      in_brain: fields.cwd !== null && inside(fields.cwd, root),
      updated: now.toISOString(),
      baseline: keep && previous.baseline !== null ? previous.baseline : await point(),
      nagged: keep ? previous.nagged : null,
      injected: [...new Set(injected)],
    };
    await writeSession(root, sessionId, state);
    await pruneSessions(root, now);
  } catch (error) {
    ctx.stderr.write(`cabecao: início de sessão: não gravei o estado da sessão (${describe(error)}).\n`);
  }
}

/**
 * Briefing do início de sessão (`recall --hook` e `hook start`): escopo pela pasta do projeto e, se nesse escopo não
 * houver nada, todos os escopos. Grava o estado da sessão do cliente. `input` já vem traduzido pelo módulo do cliente.
 */
export async function hookBriefing(
  ctx: CommandContext,
  deps: Pick<RecallDeps, 'nonce'>,
  input: HookEventInput,
  client: HookClient,
): Promise<Briefing> {
  const root = await resolveBrain({ ...ctx, brain: hookBrain(ctx) });
  const cwd = sessionDir(ctx.env, client, input.cwd, ctx.cwd);
  let home: string | null;
  try {
    home = homeDir(ctx);
  } catch {
    home = null;
  }
  const previous = input.sessionId === null ? null : await readSession(root, input.sessionId);
  // a mesma conversa (retomada ou compactada) continua com o session_handle que já recebeu: as gravações e a tarefa
  // ativa estão nele
  const sameConversation =
    previous !== null &&
    previous.session_handle !== null &&
    input.source !== null &&
    SAME_CONVERSATION.has(input.source);
  return withBrain(ctx, root, async (brain: Brain) => {
    const project = cwd === null ? null : await projectOf(cwd, { brainRoot: brain.root, home });
    const task = project?.name ?? 'início de sessão';
    // a tarefa aberta ligada à branch da pasta vem primeiro na seção de tarefas
    const branch = project === null ? null : await currentBranch(ctx, project.root);
    const base = { task, budget_tokens: HOOK_BUDGET_TOKENS, ...(branch === null ? {} : { branch }) };
    let output: RecallOutput;
    let scopeNote: string;
    if (project === null) {
      output = await brain.recall(base);
      scopeNote = 'todos os escopos (a pasta da sessão não é de um projeto)';
    } else {
      const scope = `project:${project.slug}`;
      output = await brain.recall({ ...base, scope });
      scopeNote = `${scope}, pela pasta "${project.name}" (inclui o global)`;
      if (count(output) === 0) {
        output = await brain.recall(base);
        scopeNote = `todos os escopos (nada em ${scope} nem no global)`;
      }
    }
    const handle =
      sameConversation && previous?.session_handle != null ? previous.session_handle : output.session_handle;
    const active = sameConversation ? taskRef((await activeTaskOf(brain.root, handle))?.path) : null;
    const briefing = renderHookBriefing(
      { ...output, session_handle: handle },
      { nonce: deps.nonce(), scopeNote, source: input.source, activeTask: active },
    );
    await recordSession(ctx, brain.root, input, {
      client: client.id,
      previous,
      sameConversation,
      handle,
      cwd,
      project,
      briefing,
    });
    return briefing;
  });
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const hint = (error as { hint?: unknown } | null)?.hint;
  return typeof hint === 'string' ? `${message} (${hint})` : message;
}

/**
 * Modo hook: escreve em stdout exatamente o JSON que o SessionStart do Claude Code espera e sai com 0. Qualquer
 * problema (cérebro ausente, banco travado, prazo estourado, erro inesperado) vira a saída vazia `{}`, com o
 * diagnóstico só no stderr: a sessão sempre começa.
 */
async function runHook(ctx: CommandContext, deps: RecallDeps): Promise<CommandResult> {
  let written = false;
  const emit = (text: string): void => {
    if (written) return;
    written = true;
    ctx.stdout.write(`${text}\n`);
  };
  const fail = (message: string): void => {
    ctx.stderr.write(`cabecao recall --hook: ${message}. A sessão segue sem o briefing.\n`);
    emit(EMPTY_HOOK_OUTPUT);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deps.deadlineMs);
    timer.unref?.();
  });
  try {
    const briefing = async (): Promise<Briefing> => {
      const raw = await readHookInput(ctx);
      const input: HookEventInput = {
        ...EMPTY_EVENT_INPUT,
        sessionId: raw.sessionId,
        cwd: raw.cwd,
        source: raw.source,
      };
      return hookBriefing(ctx, deps, input, claudeCode);
    };
    const result = await Promise.race([briefing(), deadline]);
    if (result === 'timeout') {
      fail(`o briefing passou de ${deps.deadlineMs} ms`);
      // a operação pendurada (banco ocupado, disco lento) não pode prender o Claude Code
      ctx.exit?.(0);
      return { code: 0 };
    }
    emit(sessionStartOutput(result.text));
  } catch (error) {
    fail(describe(error));
  } finally {
    clearTimeout(timer);
  }
  return { code: 0 };
}

function budgetOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const budget = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || budget < 100 || budget > 50_000) {
    throw new UsageError('--budget deveria ser um número de tokens entre 100 e 50000');
  }
  return budget;
}

export async function runRecall(ctx: CommandContext, deps: RecallDeps = DEFAULT_DEPS): Promise<CommandResult> {
  if (ctx.values.hook === true) return runHook(ctx, deps);
  const task = ctx.positionals.join(' ').trim();
  if (task === '') throw new UsageError('diga a tarefa: cabecao recall "<tarefa>"');
  const scope = typeof ctx.values.scope === 'string' ? ctx.values.scope : undefined;
  const branch = typeof ctx.values.branch === 'string' ? ctx.values.branch : undefined;
  const budget = budgetOf(ctx.values.budget);
  const root = await resolveBrain(ctx);
  const output = await withBrain(ctx, root, (brain) =>
    brain.recall({
      task,
      ...(scope === undefined ? {} : { scope }),
      ...(branch === undefined ? {} : { branch }),
      ...(budget === undefined ? {} : { budget_tokens: budget }),
    }),
  );
  // o comando é dono do stdout (por causa do modo hook): escreve aqui o texto ou o JSON de `--json`
  ctx.stdout.write(
    ctx.json ? `${JSON.stringify({ ok: true, command: 'recall', data: output })}\n` : `${recallText(output)}\n`,
  );
  return { code: 0 };
}

export function run(ctx: CommandContext): Promise<CommandResult> {
  return runRecall(ctx);
}
