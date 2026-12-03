// A edição segura do arquivo de hooks de um cliente: acrescenta, atualiza ou tira SÓ as entradas do Cabeção, mexendo só
// no trecho delas (comentários, ordem e formatação do resto ficam), com a cópia `.bak` na primeira alteração, a
// gravação atômica e a recusa de arquivo somente leitura do `install-client` (`editFile`). Rodar duas vezes não
// duplica nada.
//
// Uma entrada é do Cabeção quando o programa que o comando dela lança é o Cabeção, seguido de `hook <evento>` e de um
// `--client` válido (`install-hooks/command.ts`): é por isso que a remoção e a atualização acham só as nossas, e nunca
// um hook do usuário que só tem "cabecao" no nome. No formato com `matcher` (Claude Code, Codex, Gemini CLI), o grupo
// inteiro é nosso só quando todos os comandos dele são nossos.
//
// Na instalação, só as entradas nossas do MESMO cérebro (`--brain` igual, ou as sem `--brain` quando a nova também não
// tem) são trocadas; as de outro cérebro ficam. Na remoção (`install-hooks --remove` e `uninstall`), saem todas as
// nossas, de qualquer cérebro.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { CliError } from '../errors.ts';
import { editFile } from '../install-client/files.ts';
import type { JsonArrayNode, JsonObjectNode, JsonValue } from '../install-client/jsonc.ts';
import {
  appendArrayItem,
  applyEdits,
  deepEqual,
  findProp,
  insertProp,
  isPlainObject,
  JsoncError,
  parseJsonc,
  removeArrayItem,
  removeEntry,
  replaceArrayItem,
  setEntry,
  toValue,
} from '../install-client/jsonc.ts';
import type { HookCommandInfo } from './command.ts';
import { handlerCommand, hookCommandOf, sameBrain, shellWords } from './command.ts';
import type { HookTarget } from './targets.ts';

/** O que aconteceu com os hooks num arquivo. */
export type HookOutcome = 'installed' | 'updated' | 'unchanged' | 'removed' | 'absent';

export interface HookFileChange {
  readonly path: string;
  readonly status: HookOutcome;
  /** Cópia de segurança criada nesta execução. */
  readonly backup?: string;
}

/** O comando (uma linha de shell) é um hook do Cabeção. */
export function isCabecaoHookCommand(text: string): boolean {
  return hookCommandOf(shellWords(text)) !== null;
}

/** Os handlers de uma entrada: o grupo com `hooks`, ou o próprio handler no formato do Cursor. */
function handlersOf(target: HookTarget, entry: unknown): unknown[] {
  if (target.layout === 'flat') return [entry];
  if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) return [];
  return entry.hooks as unknown[];
}

/** Os comandos do Cabeção de uma entrada, ou `null` quando ela não é (inteira) do Cabeção. */
function entryCommands(target: HookTarget, entry: unknown): HookCommandInfo[] | null {
  const handlers = handlersOf(target, entry);
  if (handlers.length === 0) return null;
  const infos = handlers.map(handlerCommand);
  return infos.every((info): info is HookCommandInfo => info !== null) ? infos : null;
}

/** A entrada (um grupo com `hooks`, ou um handler direto no formato do Cursor) é do Cabeção. */
export function isCabecaoEntry(target: HookTarget, entry: unknown): boolean {
  return entryCommands(target, entry) !== null;
}

/**
 * Qual das nossas entradas conta numa edição: `undefined` = todas (a remoção); senão, só as do cérebro `brain` (todos
 * os comandos da entrada com o mesmo `--brain`).
 */
type BrainFilter = string | null | undefined;

function isOurs(target: HookTarget, entry: unknown, brain: BrainFilter): boolean {
  const infos = entryCommands(target, entry);
  if (infos === null) return false;
  return brain === undefined || infos.every((info) => sameBrain(info.brain, brain));
}

/** O cérebro das entradas desejadas (todas apontam para o mesmo). */
function brainOfDesired(target: HookTarget, desired: ReadonlyMap<string, JsonValue>): string | null {
  for (const entry of desired.values()) {
    const [info] = entryCommands(target, entry) ?? [];
    if (info !== undefined) return info.brain;
  }
  return null;
}

function parseDocument(path: string, text: string): JsonObjectNode {
  let root: ReturnType<typeof parseJsonc>;
  try {
    root = parseJsonc(text);
  } catch (error) {
    if (!(error instanceof JsoncError)) throw error;
    throw new CliError(`${path} não é JSON válido: ${error.message}. Nada foi gravado.`, {
      code: 'ECLIENTCONFIG',
      hint: 'Corrija o arquivo e rode de novo, ou use --print e cole a configuração à mão.',
      cause: error,
    });
  }
  if (root.type !== 'object') {
    throw new CliError(`${path} deveria conter um objeto JSON. Nada foi gravado.`, { code: 'ECLIENTCONFIG' });
  }
  return root;
}

function hooksObject(path: string, root: JsonObjectNode): JsonObjectNode | undefined {
  const prop = findProp(root, 'hooks');
  if (prop === undefined) return undefined;
  if (prop.value.type !== 'object') {
    throw new CliError(`em ${path}, "hooks" deveria ser um objeto. Nada foi gravado.`, { code: 'ECLIENTCONFIG' });
  }
  return prop.value;
}

function eventArray(path: string, hooks: JsonObjectNode | undefined, native: string): JsonArrayNode | undefined {
  const prop = hooks === undefined ? undefined : findProp(hooks, native);
  if (prop === undefined) return undefined;
  if (prop.value.type !== 'array') {
    throw new CliError(`em ${path}, "hooks.${native}" deveria ser uma lista. Nada foi gravado.`, {
      code: 'ECLIENTCONFIG',
    });
  }
  return prop.value;
}

/** As entradas do Cabeção em cada evento do documento (com `brain`, só as daquele cérebro). */
export function cabecaoEntries(
  target: HookTarget,
  document: JsonValue,
  brain: BrainFilter = undefined,
): Map<string, JsonValue[]> {
  const out = new Map<string, JsonValue[]>();
  const hooks = isPlainObject(document) ? document.hooks : undefined;
  if (!isPlainObject(hooks)) return out;
  for (const [native, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const ours = entries.filter((entry) => isOurs(target, entry, brain)) as JsonValue[];
    if (ours.length > 0) out.set(native, ours);
  }
  return out;
}

/**
 * O documento sem as entradas do Cabeção que a edição pode mexer, para comparar o antes e o depois: listas e o objeto
 * `hooks` que ficam vazios contam como ausentes, e o `version` que o Cabeção acrescenta no Cursor também.
 */
function withoutOurs(target: HookTarget, document: JsonValue, addedVersion: boolean, brain: BrainFilter): JsonValue {
  if (!isPlainObject(document)) return document;
  const copy: Record<string, JsonValue> = { ...(document as Record<string, JsonValue>) };
  if (addedVersion) delete copy.version;
  if (isPlainObject(copy.hooks)) {
    const hooks: Record<string, JsonValue> = {};
    for (const [native, entries] of Object.entries(copy.hooks as Record<string, JsonValue>)) {
      if (!Array.isArray(entries)) {
        hooks[native] = entries;
        continue;
      }
      const rest = entries.filter((entry) => !isOurs(target, entry, brain));
      if (rest.length > 0) hooks[native] = rest;
    }
    if (Object.keys(hooks).length > 0) copy.hooks = hooks;
    else delete copy.hooks;
  }
  return copy;
}

/** Última barreira antes de gravar: só as entradas que a edição pode mexer mudaram, e elas são exatamente as desejadas. */
function assertOnlyOursChanged(
  target: HookTarget,
  path: string,
  before: JsonValue,
  edited: string,
  desired: ReadonlyMap<string, JsonValue> | undefined,
  addedVersion: boolean,
  brain: BrainFilter,
): void {
  const after = toValue(parseJsonc(edited));
  const ours = cabecaoEntries(target, after, brain);
  const expected = new Map([...(desired ?? new Map<string, JsonValue>())].map(([native, entry]) => [native, [entry]]));
  const same =
    ours.size === expected.size &&
    [...expected].every(([native, entries]) => deepEqual(ours.get(native), entries)) &&
    deepEqual(withoutOurs(target, after, addedVersion, brain), withoutOurs(target, before, false, brain));
  if (!same) throw new Error(`a edição de ${path} alteraria outras partes do arquivo; nada foi gravado`);
}

/** Um documento novo, só com as nossas entradas. */
function freshDocument(target: HookTarget, desired: ReadonlyMap<string, JsonValue>): string {
  const hooks = Object.fromEntries([...desired].map(([native, entry]) => [native, [entry]]));
  const document = target.version === undefined ? { hooks } : { version: target.version, hooks };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Aplica as entradas desejadas (ou tira todas as nossas, de qualquer cérebro, com `desired` indefinido) no texto do
 * arquivo. Na instalação, só as nossas do mesmo cérebro das desejadas contam: as de outro cérebro ficam.
 */
function editHooks(
  target: HookTarget,
  path: string,
  current: string,
  desired: ReadonlyMap<string, JsonValue> | undefined,
): { text: string; hadOurs: boolean; addedVersion: boolean } {
  const brain: BrainFilter = desired === undefined ? undefined : brainOfDesired(target, desired);
  let text = current;
  let root = parseDocument(path, text);
  const before = toValue(root);
  const hadOurs = cabecaoEntries(target, before, brain).size > 0;
  let addedVersion = false;
  if (target.version !== undefined) {
    const version = findProp(root, 'version');
    if (version !== undefined && !deepEqual(toValue(version.value), target.version)) {
      throw new CliError(
        `${path} usa a versão ${JSON.stringify(toValue(version.value))} do formato de hooks, e o Cabeção só conhece a ${target.version}. Nada foi gravado.`,
        { code: 'ECLIENTCONFIG', hint: 'Use --print e ajuste o arquivo à mão.' },
      );
    }
    if (version === undefined && desired !== undefined) {
      text = applyEdits(text, insertProp(text, root, 'version', target.version));
      root = parseDocument(path, text);
      addedVersion = true;
    }
  }
  const hooks = hooksObject(path, root);
  const natives = new Set([...(desired?.keys() ?? []), ...(hooks?.props.map((prop) => prop.key) ?? [])]);
  for (const native of natives) {
    const want = desired?.get(native);
    // cada mudança relê o texto: as posições do resto continuam valendo
    const reread = () => {
      root = parseDocument(path, text);
      return eventArray(path, hooksObject(path, root), native);
    };
    let array = reread();
    if (array === undefined) {
      if (want !== undefined) text = setEntry(text, root, 'hooks', native, [want]);
      continue;
    }
    const oursAt = () =>
      (array as JsonArrayNode).items.flatMap((item, index) => (isOurs(target, toValue(item), brain) ? [index] : []));
    let ours = oursAt();
    if (want !== undefined) {
      const [first] = ours;
      if (first === undefined) {
        text = applyEdits(text, appendArrayItem(text, array, want));
        continue;
      }
      if (!deepEqual(toValue(array.items[first] as never), want)) {
        text = applyEdits(text, replaceArrayItem(text, array, first, want));
        array = reread() as JsonArrayNode;
      }
      // repetidas (de uma edição à mão, ou de outro Node do mesmo cérebro): fica só a primeira
      for (ours = oursAt(); ours.length > 1; ours = oursAt()) {
        text = applyEdits(text, removeArrayItem(text, array, ours.at(-1) as number));
        array = reread() as JsonArrayNode;
      }
      continue;
    }
    if (ours.length === 0) continue;
    for (; ours.length > 0; ours = oursAt()) {
      text = applyEdits(text, removeArrayItem(text, array, ours.at(-1) as number));
      array = reread() as JsonArrayNode;
    }
    // a lista ficou vazia por nossa causa: sai o evento inteiro
    if (array.items.length === 0) text = removeEntry(text, root, 'hooks', native);
  }
  if (text !== current) assertOnlyOursChanged(target, path, before, text, desired, addedVersion, brain);
  return { text, hadOurs, addedVersion };
}

/**
 * Instala (`desired`) ou tira (`undefined`) os hooks do Cabeção no arquivo `path` do cliente. Um arquivo que não
 * existe é criado só na instalação. A instalação troca só as entradas do mesmo cérebro; a remoção tira as de todos.
 */
export async function applyHooks(
  target: HookTarget,
  path: string,
  desired: ReadonlyMap<string, JsonValue> | undefined,
): Promise<HookFileChange> {
  const state: { status: HookOutcome } = { status: 'unchanged' };
  const change = await editFile(path, (current) => {
    if (current === undefined || current.trim() === '') {
      if (desired === undefined) {
        state.status = 'absent';
        return undefined;
      }
      state.status = 'installed';
      return freshDocument(target, desired);
    }
    const edited = editHooks(target, path, current, desired);
    if (desired === undefined) state.status = edited.hadOurs ? 'removed' : 'absent';
    else if (edited.text !== current) state.status = edited.hadOurs ? 'updated' : 'installed';
    return edited.text === current ? undefined : edited.text;
  });
  return { path, status: state.status, ...(change.backup === undefined ? {} : { backup: change.backup }) };
}

/** O texto do arquivo como ficaria, sem gravar (o `--print` mostra só a parte do Cabeção). */
export function previewDocument(target: HookTarget, desired: ReadonlyMap<string, JsonValue>): string {
  return freshDocument(target, desired);
}

/** Situação dos hooks do Cabeção num arquivo. */
export type HookState =
  /** Os hooks do Cabeção estão lá, exatamente como o `install-hooks` gravaria agora (para um dos jeitos de rodar). */
  | 'current'
  /** Há hooks do Cabeção, mas diferentes: outro cérebro, outro caminho, versão antiga, eventos faltando ou a mais. */
  | 'different'
  /** O arquivo não existe ou não tem hooks do Cabeção. */
  | 'missing'
  /** O arquivo existe, mas não deu para ler. */
  | 'unreadable';

/** Como um hook do Cabeção lança a CLI pelo Node e pelo arquivo do bin (o que o `doctor` confere rodando). */
export interface HookLaunch {
  readonly program: string;
  readonly bin: string;
  readonly client: string;
}

export interface HookFileState {
  readonly path: string;
  readonly state: HookState;
  /** Os eventos (nomes do cliente) com hook do Cabeção. */
  readonly events: readonly string[];
  /** Caminhos absolutos dos comandos do Cabeção que não existem mais (o Node, o arquivo do bin). */
  readonly gone?: readonly string[];
  /** As formas Node + bin dos hooks do Cabeção no arquivo, sem repetir. */
  readonly launches?: readonly HookLaunch[];
}

const absolutePath = (path: string): boolean => isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path);

/** Os comandos do Cabeção de todas as entradas. */
function commandsIn(target: HookTarget, entries: Map<string, JsonValue[]>): HookCommandInfo[] {
  return [...entries.values()].flat().flatMap((entry) => entryCommands(target, entry) ?? []);
}

/** Os caminhos das entradas do Cabeção que não existem mais. */
function goneOf(target: HookTarget, entries: Map<string, JsonValue[]>): string[] {
  const gone = new Set<string>();
  for (const info of commandsIn(target, entries)) {
    for (const path of [info.program, ...(info.bin === null ? [] : [info.bin])]) {
      if (absolutePath(path) && !existsSync(path)) gone.add(path);
    }
  }
  return [...gone];
}

/** As formas Node + bin, sem repetir. */
function launchesOf(target: HookTarget, entries: Map<string, JsonValue[]>): HookLaunch[] {
  const seen = new Map<string, HookLaunch>();
  for (const info of commandsIn(target, entries)) {
    if (info.bin === null) continue;
    const key = `${info.program}\0${info.bin}\0${info.client}`;
    if (!seen.has(key)) seen.set(key, { program: info.program, bin: info.bin, client: info.client });
  }
  return [...seen.values()];
}

/**
 * Lê, sem alterar nada e sem executar nenhum programa, os hooks do Cabeção no arquivo do cliente. `variants` são as
 * entradas aceitas como em dia (o caminho direto e o `npx`, para este cérebro). Com `brain`, só as entradas daquele
 * cérebro contam para "em dia" (as de outro cérebro são de outra instalação e ficam); `events` traz todas as nossas.
 */
export async function readHookState(
  target: HookTarget,
  path: string,
  variants: readonly ReadonlyMap<string, JsonValue>[],
  brain?: string,
): Promise<HookFileState> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { path, state: 'missing', events: [] };
  }
  if (text.trim() === '') return { path, state: 'missing', events: [] };
  let document: JsonValue;
  try {
    document = toValue(parseJsonc(text));
  } catch {
    return { path, state: 'unreadable', events: [] };
  }
  const all = cabecaoEntries(target, document);
  const events = [...all.keys()];
  if (all.size === 0) return { path, state: 'missing', events };
  const ours = brain === undefined ? all : cabecaoEntries(target, document, brain);
  const current =
    ours.size > 0 &&
    variants.some(
      (desired) =>
        desired.size === ours.size && [...desired].every(([native, entry]) => deepEqual(ours.get(native), [entry])),
    );
  const gone = current ? [] : goneOf(target, all);
  const launches = launchesOf(target, all);
  return {
    path,
    state: current ? 'current' : 'different',
    events,
    ...(gone.length > 0 ? { gone } : {}),
    ...(launches.length > 0 ? { launches } : {}),
  };
}
