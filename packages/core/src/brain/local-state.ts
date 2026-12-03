// Estado local de uma máquina, em `.cabecao/` (fora do git, como o banco): os handoffs já entregues pelo `recall`, o
// segredo do `confirm_token` e, por sessão, a tarefa ativa e a última gravação (`work_save`, `handoff_save`). Nada
// daqui vai para o remoto; perder estes arquivos não perde memória nenhuma (o `recall` só deixa de avisar que um
// handoff já foi entregue, um `confirm_token` em aberto deixa de valer, e o `work_save` passa a pedir a tarefa).
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCAL_DIR } from '../db/index.ts';
import { FileChangedError, fileStamp, isUlid, writeFileAtomic } from '../util/index.ts';

const HANDOFFS_FILE = 'handoffs.json';
const SECRET_FILE = 'confirm.key';
/** Tarefa ativa e última gravação de cada sessão. */
export const WORK_SESSIONS_FILE = 'work-sessions.json';
/** Sessões lembradas no arquivo de sessões; as de marca mais antiga saem. */
export const MAX_REMEMBERED_SESSIONS = 500;
/** Handoffs lembrados no arquivo; os mais antigos saem. */
const MAX_REMEMBERED = 200;

/** A primeira entrega de um handoff a uma sessão. */
export interface HandoffDelivery {
  readonly at: string;
  readonly session: string;
}

type Deliveries = Record<string, HandoffDelivery>;

function parseDeliveries(text: string): Deliveries {
  try {
    const value: unknown = JSON.parse(text);
    const consumed = (value as { consumed?: unknown } | null)?.consumed;
    if (typeof consumed !== 'object' || consumed === null || Array.isArray(consumed)) return {};
    const out: Deliveries = {};
    for (const [id, item] of Object.entries(consumed as Record<string, unknown>)) {
      const { at, session } = (item ?? {}) as { at?: unknown; session?: unknown };
      if (typeof at === 'string' && typeof session === 'string' && isUlid(session)) out[id] = { at, session };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Marca que o handoff `id` foi entregue à sessão `session` e devolve a entrega ANTERIOR a outra sessão, se houve
 * (`null` na primeira vez). Melhor esforço: um erro de disco não derruba o `recall`, e dois processos gravando ao
 * mesmo tempo podem perder uma marca (o pior caso é o aviso "já entregue" não aparecer).
 */
export async function markHandoffDelivered(
  root: string,
  id: string,
  session: string,
  at: Date,
): Promise<HandoffDelivery | null> {
  const dir = join(root, LOCAL_DIR);
  const file = join(dir, HANDOFFS_FILE);
  try {
    const deliveries = parseDeliveries(await readFile(file, 'utf8').catch(() => '{}'));
    const previous = deliveries[id] ?? null;
    if (previous === null) {
      deliveries[id] = { at: at.toISOString(), session };
      const kept = Object.entries(deliveries)
        .sort((a, b) => (a[1].at < b[1].at ? 1 : -1))
        .slice(0, MAX_REMEMBERED);
      await mkdir(dir, { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify({ consumed: Object.fromEntries(kept) }, null, 2)}\n`);
    }
    return previous !== null && previous.session !== session ? previous : null;
  } catch {
    return null;
  }
}

/**
 * Segredo desta máquina para assinar os `confirm_token` (32 bytes aleatórios, em hexadecimal, criado na primeira
 * vez que é preciso, só com permissão do dono). Fica em `.cabecao/`, fora do git e fora do alcance das tools de
 * leitura (o caminho `.cabecao/` é recusado em toda leitura e escrita de nota).
 */
export async function confirmSecret(root: string): Promise<Buffer> {
  const dir = join(root, LOCAL_DIR);
  const file = join(dir, SECRET_FILE);
  const read = async (): Promise<Buffer | null> => {
    try {
      const text = (await readFile(file, 'utf8')).trim();
      return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, 'hex') : null;
    } catch {
      return null;
    }
  };
  const existing = await read();
  if (existing !== null) return existing;
  await mkdir(dir, { recursive: true });
  try {
    // `ifUnchangedSince: null`: só cria; se outro processo criou no meio, vale o dele
    await writeFileAtomic(file, `${randomBytes(32).toString('hex')}\n`, { ifUnchangedSince: null, mode: 0o600 });
  } catch (error) {
    if (!(error instanceof FileChangedError)) throw error;
  }
  const created = await read();
  if (created !== null) return created;
  // um arquivo estragado (editado à mão, cortado): troca por um novo, o que só invalida os tokens em aberto
  await writeFileAtomic(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  const replaced = await read();
  if (replaced === null) throw new Error(`não consegui criar o segredo local em ${file}`);
  return replaced;
}

// ---------------------------------------------------------------------------------------------------------------
// Sessões: tarefa ativa e última gravação
//
// A etapa dos hooks consulta estas marcas de dentro da CLI (o hook de parada compara a última gravação da sessão com
// a linha de base do trabalho): por isso as funções de leitura são exportadas e nunca lançam.

/** A tarefa em que uma sessão está trabalhando (marcada pelo `work_start`, apagada pelo `work_close`). */
export interface ActiveTask {
  /** `id` da nota da tarefa. */
  readonly id: string;
  /** Caminho da nota quando foi marcada (relativo, com `/`). */
  readonly path: string;
  readonly title: string;
  readonly scope: string;
  /** Instante da marca, ISO 8601. */
  readonly at: string;
}

/** A última gravação de uma sessão (`work_save`, `work_close` ou `handoff_save`). */
export interface SaveMark {
  /** Instante da gravação, ISO 8601. */
  readonly at: string;
  /** `id` da tarefa gravada; `null` num `handoff_save`. */
  readonly task: string | null;
  /**
   * Escopo da tarefa gravada (`project:<slug>` ou `global`); `null` num `handoff_save` e nas marcas de antes deste
   * campo. É o que deixa o hook de parada aceitar a gravação de uma tarefa do mesmo projeto feita com outro handle.
   */
  readonly scope: string | null;
  /** A operação (`op`) da gravação; `null` quando nada mudou e não houve commit. */
  readonly op: string | null;
}

interface WorkSessions {
  active: Record<string, ActiveTask>;
  saved: Record<string, SaveMark>;
}

const text = (value: unknown): value is string => typeof value === 'string';
/** Escopo aceito numa marca de gravação. */
const SAVE_SCOPE = /^(?:global|project:[a-z0-9_-]{1,64})$/;

function parseSessions(raw: string): WorkSessions {
  const out: WorkSessions = { active: {}, saved: {} };
  try {
    const value = JSON.parse(raw) as { active?: unknown; saved?: unknown } | null;
    const active = value?.active;
    if (typeof active === 'object' && active !== null && !Array.isArray(active)) {
      for (const [session, item] of Object.entries(active as Record<string, unknown>)) {
        const { id, path, title, scope, at } = (item ?? {}) as Record<string, unknown>;
        if (isUlid(session) && text(id) && text(path) && text(title) && text(scope) && text(at)) {
          out.active[session] = { id, path, title, scope, at };
        }
      }
    }
    const saved = value?.saved;
    if (typeof saved === 'object' && saved !== null && !Array.isArray(saved)) {
      for (const [session, item] of Object.entries(saved as Record<string, unknown>)) {
        const { at, task, scope, op } = (item ?? {}) as Record<string, unknown>;
        if (isUlid(session) && text(at) && (task === null || text(task)) && (op === null || text(op))) {
          // marca de antes do campo `scope`, ou escopo estranho: vale só para a própria sessão
          const known = task !== null && text(scope) && SAVE_SCOPE.test(scope) ? scope : null;
          out.saved[session] = { at, task, scope: known, op };
        }
      }
    }
  } catch {
    // arquivo estragado: começa de novo (só se perdem marcas locais)
  }
  return out;
}

/** As `max` entradas de marca mais nova. */
function newest<T extends { readonly at: string }>(entries: Record<string, T>, max: number): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries)
      .sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0))
      .slice(0, max),
  );
}

async function readSessions(root: string): Promise<WorkSessions> {
  try {
    return parseSessions(await readFile(join(root, LOCAL_DIR, WORK_SESSIONS_FILE), 'utf8'));
  } catch {
    return { active: {}, saved: {} };
  }
}

/**
 * Lê, muda e grava o arquivo de sessões com escrita condicional: se outro processo gravou no meio, relê e tenta de
 * novo, então duas sessões gravando ao mesmo tempo não apagam a marca uma da outra. Melhor esforço: um erro de disco
 * não derruba a operação que marcou.
 */
async function updateSessions(root: string, change: (sessions: WorkSessions) => void): Promise<void> {
  const dir = join(root, LOCAL_DIR);
  const file = join(dir, WORK_SESSIONS_FILE);
  try {
    await mkdir(dir, { recursive: true });
    for (let attempt = 0; attempt < 20; attempt++) {
      const stamp = await fileStamp(file);
      const sessions = stamp === null ? { active: {}, saved: {} } : await readSessions(root);
      change(sessions);
      const content = `${JSON.stringify(
        {
          active: newest(sessions.active, MAX_REMEMBERED_SESSIONS),
          saved: newest(sessions.saved, MAX_REMEMBERED_SESSIONS),
        },
        null,
        2,
      )}\n`;
      try {
        await writeFileAtomic(file, content, { ifUnchangedSince: stamp });
        return;
      } catch (error) {
        if (!(error instanceof FileChangedError)) throw error;
      }
    }
  } catch {
    // melhor esforço
  }
}

/** Marca a tarefa ativa da sessão (`work_start`). */
export async function setActiveTask(
  root: string,
  session: string,
  task: Omit<ActiveTask, 'at'>,
  at: Date,
): Promise<void> {
  await updateSessions(root, (sessions) => {
    sessions.active[session] = { ...task, at: at.toISOString() };
  });
}

/** Tira a tarefa ativa da sessão (`work_close`). */
export async function clearActiveTask(root: string, session: string): Promise<void> {
  await updateSessions(root, (sessions) => {
    delete sessions.active[session];
  });
}

/** A tarefa ativa da sessão, ou `null`. Nunca lança. */
export async function activeTaskOf(root: string, session: string): Promise<ActiveTask | null> {
  return (await readSessions(root)).active[session] ?? null;
}

/** Marca a última gravação da sessão (`work_save`, `work_close`, `handoff_save`). */
export async function markSaved(root: string, session: string, mark: Omit<SaveMark, 'at'>, at: Date): Promise<void> {
  await updateSessions(root, (sessions) => {
    sessions.saved[session] = { ...mark, at: at.toISOString() };
  });
}

/** A última gravação da sessão nesta máquina, ou `null`. Nunca lança. É o que o hook de parada consulta. */
export async function lastSaveOf(root: string, session: string): Promise<SaveMark | null> {
  return (await readSessions(root)).saved[session] ?? null;
}

/**
 * A gravação mais nova de uma TAREFA do escopo `scope` nesta máquina, feita por qualquer sessão (`work_save` ou
 * `work_close`; o `handoff_save` não tem tarefa e fica de fora), ou `null`. Nunca lança. O hook de parada a aceita
 * quando o agente gravou com outro `session_handle` (o de um `recall` que ele chamou por conta própria, por exemplo).
 */
export async function lastTaskSaveIn(root: string, scope: string): Promise<SaveMark | null> {
  let newestMark: SaveMark | null = null;
  for (const mark of Object.values((await readSessions(root)).saved)) {
    if (mark.task === null || mark.scope !== scope) continue;
    if (newestMark === null || mark.at > newestMark.at) newestMark = mark;
  }
  return newestMark;
}
