// Leitura do comando de um hook, para saber se ele é do Cabeção e de que cérebro. O arquivo de hooks do cliente não
// guarda marca nenhuma além do próprio comando; "nosso" é decidido pelo PROGRAMA que o comando lança, e não por uma
// palavra em qualquer lugar da linha: um `~/bin/cabecao-notify hook stop --client slack` do usuário não é nosso.
//
// Um comando é do Cabeção quando:
// - o programa lançado é o Cabeção: o arquivo do bin (`cabecao.mjs`, `cabecao.js`, ou um `.mjs`/`.js` dentro da pasta
//   de um pacote `cabecao`) rodado por um Node em QUALQUER caminho (a troca de versão do nvm, fnm ou Volta muda o
//   caminho do Node e o hook continua nosso, para a atualização trocá-lo em vez de duplicar); o `npx`/`pnpx`/`bunx`
//   (ou `pnpm dlx`, `npm exec`) com o pacote `cabecao` ou `cabecao@<versão>`; ou o próprio `cabecao` no PATH;
// - o argumento seguinte é `hook`, depois um evento do Cabeção (`start`, `prompt`, `stop`...);
// - e o `--client` traz o id de um cliente que o `cabecao hook` conhece.
//
// A linha de shell (Codex, Cursor, Gemini CLI) é lida com as aspas que o `install-hooks` escreve em cada shell (simples
// do sh e do PowerShell, duplas do cmd.exe) e para no primeiro operador fora de aspas (`||`, `;`, `&&`, `|`), que é
// onde começa o `|| exit 0` do fim.
import { HOOK_CLIENTS } from '../hook/clients/index.ts';
import type { HookEvent } from '../hook/clients/types.ts';
import { HOOK_EVENTS } from '../hook/clients/types.ts';

/** O que um comando de hook do Cabeção diz. */
export interface HookCommandInfo {
  readonly event: HookEvent;
  readonly client: string;
  /** O `--brain` do comando; `null` quando não tem (o cérebro padrão da máquina). */
  readonly brain: string | null;
  /** Como o Cabeção é lançado: o programa e o arquivo do bin (`null` no `npx` e no `cabecao` do PATH). */
  readonly program: string;
  readonly bin: string | null;
}

/** Divide uma linha de shell em palavras, com as aspas que o `install-hooks` escreve; para no primeiro operador. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let current = '';
  let started = false;
  let i = 0;
  const push = (): void => {
    if (started) words.push(current);
    current = '';
    started = false;
  };
  while (i < line.length) {
    const char = line[i] as string;
    if (char === "'") {
      // aspas simples (sh e PowerShell): nada escapa dentro; '' é uma aspa (PowerShell)
      started = true;
      i++;
      while (i < line.length) {
        if (line[i] === "'") {
          if (line[i + 1] === "'") {
            current += "'";
            i += 2;
            continue;
          }
          break;
        }
        current += line[i];
        i++;
      }
      i++;
      continue;
    }
    if (char === '"') {
      // aspas duplas (cmd.exe e linhas antigas): \" é uma aspa; o resto, como está
      started = true;
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        current += line[i];
        i++;
      }
      i++;
      continue;
    }
    if (char === '\\' && /['" \\]/.test(line[i + 1] ?? '')) {
      // fora de aspas, no sh: \' \" \  e \\ (o `'\''` que sai e entra das aspas simples)
      started = true;
      current += line[i + 1];
      i += 2;
      continue;
    }
    if (/\s/.test(char)) {
      push();
      i++;
      continue;
    }
    if (
      char === ';' ||
      char === '|' ||
      (char === '&' && !(words.length === 0 && !started && /\s/.test(line[i + 1] ?? ' ')))
    ) {
      // operador fora de aspas: o comando acaba aqui
      break;
    }
    started = true;
    current += char;
    i++;
  }
  push();
  return words;
}

const baseName = (path: string): string => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);

/** O nome do programa, sem a pasta e sem `.exe`/`.cmd`/`.bat`/`.ps1`, em minúsculas. */
const programName = (path: string): string =>
  baseName(path)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1)$/, '');

/** O arquivo do bin do Cabeção: `cabecao.mjs`/`.js`/`.cjs`, ou um `.mjs`/`.js`/`.cjs` dentro da pasta de um pacote `cabecao`. */
export function isCabecaoBin(path: string): boolean {
  if (!/\.[cm]?js$/i.test(path)) return false;
  if (/^cabecao\.[cm]?js$/i.test(baseName(path))) return true;
  return path
    .split(/[\\/]/)
    .slice(0, -1)
    .some((segment) => segment.toLowerCase() === 'cabecao');
}

const PACKAGE_RE = /^cabecao(?:@[^\s/]+)?$/;

/** Os argumentos do Cabeção (a partir de `hook`), ou `null` quando o programa lançado não é o Cabeção. */
function cabecaoArgs(argv: readonly string[]): { args: string[]; program: string; bin: string | null } | null {
  let words = [...argv];
  if (words[0] === '&') words = words.slice(1);
  // `cmd /c ...` (o npx no Windows)
  if (words.length > 0 && programName(words[0] as string) === 'cmd') {
    words = words.slice(1);
    while (words[0] !== undefined && /^\/[a-z]$/i.test(words[0])) words = words.slice(1);
  }
  const [first, second] = words;
  if (first === undefined) return null;
  const program = programName(first);
  let rest: string[] | null = null;
  let bin: string | null = null;
  if (
    ['npx', 'pnpx', 'bunx'].includes(program) ||
    (program === 'pnpm' && second === 'dlx') ||
    (program === 'npm' && second === 'exec')
  ) {
    let at = program === 'pnpm' || program === 'npm' ? 2 : 1;
    while (words[at]?.startsWith('-') === true && words[at] !== '--') at++;
    if (words[at] === '--') at++;
    if (PACKAGE_RE.test(words[at] ?? '')) rest = words.slice(at + 1);
  } else if (program === 'cabecao') {
    rest = words.slice(1);
  } else if (second !== undefined && isCabecaoBin(second)) {
    rest = words.slice(2);
    bin = second;
  }
  return rest === null ? null : { args: rest, program: first, bin };
}

/** O valor de uma opção (`--nome valor` ou `--nome=valor`); `null` quando não tem. */
function optionValue(args: readonly string[], name: string): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === `--${name}`) return args[i + 1] ?? null;
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return null;
}

/** Lê um comando de hook já dividido em palavras (a forma sem shell: o programa e os argumentos). */
export function hookCommandOf(argv: readonly string[]): HookCommandInfo | null {
  const found = cabecaoArgs(argv);
  if (found === null) return null;
  const [command, event] = found.args;
  if (command !== 'hook' || !(HOOK_EVENTS as readonly string[]).includes(event ?? '')) return null;
  const client = optionValue(found.args, 'client');
  if (client === null || !Object.hasOwn(HOOK_CLIENTS, client)) return null;
  return {
    event: event as HookEvent,
    client,
    brain: optionValue(found.args, 'brain'),
    program: found.program,
    bin: found.bin,
  };
}

/** Lê o comando de um handler do arquivo do cliente: `command` (linha de shell) ou `command` + `args` (sem shell). */
export function handlerCommand(handler: unknown): HookCommandInfo | null {
  if (typeof handler !== 'object' || handler === null || Array.isArray(handler)) return null;
  const { command, args } = handler as { command?: unknown; args?: unknown };
  if (typeof command !== 'string') return null;
  if (Array.isArray(args)) {
    if (!args.every((arg) => typeof arg === 'string')) return null;
    return hookCommandOf([command, ...(args as string[])]);
  }
  return hookCommandOf(shellWords(command));
}

/** O mesmo cérebro: os dois sem `--brain`, ou o mesmo caminho (sem a barra do fim). */
export function sameBrain(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  const clean = (path: string): string => (path.length > 1 ? path.replace(/[\\/]+$/, '') : path);
  return clean(a) === clean(b);
}
