// `cabecao install-hooks`: os hooks do Cabeção nos arquivos de configuração dos clientes (Claude Code sem o plugin,
// Codex, Cursor, Gemini CLI). Mesmo isolamento de install-client.test.ts: HOME, PATH e executor injetados, nenhum
// arquivo real é tocado e nenhum cliente é executado.
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHooks } from '../src/doctor/checks.ts';
import type { Location } from '../src/install-client/clients.ts';
import type { JsonArrayNode, JsonObjectNode } from '../src/install-client/jsonc.ts';
import {
  appendArrayItem,
  applyEdits,
  parseJsonc,
  removeArrayItem,
  replaceArrayItem,
  toValue,
} from '../src/install-client/jsonc.ts';
import { isCabecaoHookCommand, readHookState } from '../src/install-hooks/edit.ts';
import { desiredHooks, HOOK_TARGETS, shellCommand } from '../src/install-hooks/targets.ts';
import type { RunOptions } from '../src/main.ts';
import { run } from '../src/main.ts';
import type { Env, Exec } from '../src/types.ts';
import { HUMAN } from './helpers.ts';

const FAKE_NODE = '/opt/node-de-teste/bin/node';

/** Um caminho com `~` como a CLI o mostra nesta plataforma (`~\.codex\hooks.json` no Windows). */
const shown = (path: string): string => (process.platform === 'win32' ? path.replaceAll('/', '\\') : path);

/** A forma de shell em que o cliente recebe a linha de comando nesta plataforma (o Claude Code não usa shell). */
function styleOf(id: 'codex' | 'cursor' | 'gemini'): 'posix' | 'cmd' | 'powershell' {
  const style = HOOK_TARGETS[id].shell(process.platform);
  if (style === 'exec') throw new Error(`${id} não usa linha de shell`);
  return style;
}

interface Box {
  root: string;
  home: string;
  brain: string;
  bin: string;
  env: Env;
  location: Location;
  cabecao: (args: readonly string[], extra?: Partial<RunOptions>) => ReturnType<typeof run>;
}

let box: Box;

beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cabecao-hooks-')));
  const home = join(root, 'casa');
  const brain = join(root, 'meu cérebro');
  const pathDir = join(root, 'path');
  const bin = join(root, 'global', 'node_modules', 'cabecao', 'dist', 'cabecao.mjs');
  for (const dir of [home, brain, pathDir, dirname(bin)]) await mkdir(dir, { recursive: true });
  await writeFile(bin, '// bin de mentira\n');
  const env: Env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(root, 'appdata'),
    XDG_CONFIG_HOME: join(root, 'xdg'),
    CABECAO_CONFIG_DIR: join(root, 'config-cabecao'),
    PATH: pathDir,
  };
  const exec: Exec = async () => ({ code: 0, stdout: '', stderr: '' });
  box = {
    root,
    home,
    brain,
    bin,
    env,
    location: { platform: process.platform, env, home },
    cabecao: (args, extra = {}) =>
      run(['install-hooks', ...args, '--brain', brain], {
        env,
        cwd: root,
        platform: process.platform,
        homedir: home,
        execPath: FAKE_NODE,
        binPath: bin,
        exec,
        ...HUMAN,
        ...extra,
      }),
  };
});

afterEach(async () => {
  await rm(box.root, { recursive: true, force: true });
});

const fileOf = (id: keyof typeof HOOK_TARGETS) => HOOK_TARGETS[id].file(box.location);
/** O documento lido, tipado só o bastante para os testes (os campos são conferidos pelas asserções). */
// biome-ignore lint/suspicious/noExplicitAny: documento JSON arbitrário, navegado pelas asserções
type Doc = Record<string, any>;
const readJson = async (path: string) => toValue(parseJsonc(await readFile(path, 'utf8'))) as Doc;

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** Os comandos (texto) de todas as entradas de um evento. */
function commandsOf(document: Doc, event: string, flat = false): string[] {
  const entries = (document.hooks?.[event] ?? []) as Doc[];
  return flat
    ? entries.map((entry) => String(entry.command))
    : entries.flatMap((entry) => (entry.hooks as Doc[]).map((h) => [h.command, ...(h.args ?? [])].join(' ')));
}

describe('install-hooks: acesso e argumentos', () => {
  it('é só do humano: um agente (sem terminal) é recusado com o código 4', async () => {
    const result = await box.cabecao(['codex'], { terminal: undefined });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('só roda para o usuário');
    expect(existsSync(fileOf('codex'))).toBe(false);
  });

  it('cliente sem hooks, cliente desconhecido e opções que não combinam', async () => {
    const vscode = await box.cabecao(['vscode']);
    expect(vscode.code).toBe(1);
    expect(vscode.stderr).toContain('não tem hooks equivalentes');
    expect((await box.cabecao(['codx'])).code).toBe(2);
    expect((await box.cabecao(['--print', '--remove'])).code).toBe(2);
    expect((await box.cabecao(['--all', 'codex'])).code).toBe(2);
  });

  it('sem nenhum cliente detectado: diz como seguir e não grava nada', async () => {
    const result = await box.cabecao([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Nenhum cliente de IA com hooks foi detectado');
    expect(existsSync(fileOf('codex'))).toBe(false);
  });
});

describe('install-hooks --print', () => {
  it('mostra o arquivo e as entradas de cada cliente, o que não cobre e o passo manual, sem gravar', async () => {
    const result = await box.cabecao(['--print']);
    expect(result.code).toBe(0);
    for (const id of ['claude-code', 'codex', 'cursor', 'gemini'] as const) {
      expect(result.stdout).toContain(fileOf(id).replace(box.home, '~'));
      expect(existsSync(fileOf(id))).toBe(false);
      // no Claude Code, a lista de argumentos; nos outros, a linha de shell (com aspas simples no PowerShell)
      expect(result.stdout).toMatch(new RegExp(`--client['"]?,?\\s*['"]?${id}`));
    }
    expect(result.stdout).toContain('confie nos hooks com /hooks');
    expect(result.stdout).toContain('não cobre: busca a cada pedido');
    expect(result.stdout).toContain('Nada foi gravado (--print)');
  });
});

describe('install-hooks: instalar', () => {
  it('Codex: arquivo novo com cada evento coberto, comando com --client, async só na ação', async () => {
    await mkdir(join(box.home, '.codex'), { recursive: true });
    const result = await box.cabecao([]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Codex: hooks instalados em ${shown('~/.codex/hooks.json')}`);
    expect(result.stdout).toContain('não cobre: compactação');
    expect(result.stdout).toContain('falta você: No Codex, revise e confie nos hooks com /hooks');
    const doc = await readJson(fileOf('codex'));
    expect(Object.keys(doc.hooks).sort()).toEqual(
      ['PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'UserPromptSubmit'].sort(),
    );
    const [start] = doc.hooks.SessionStart[0].hooks;
    expect(start).toEqual({
      type: 'command',
      command: shellCommand(
        [FAKE_NODE, box.bin, 'hook', 'start', '--client', 'codex', '--brain', box.brain],
        styleOf('codex'),
      ),
      timeout: 15,
    });
    // o caminho do cérebro tem espaço e acento: vai entre aspas (simples no sh, duplas no cmd.exe)
    const quote = styleOf('codex') === 'cmd' ? '"' : "'";
    expect(start.command).toContain(`${quote}${box.brain}${quote}`);
    expect(doc.hooks.PostToolUse[0].hooks[0].async).toBe(true);
    expect(doc.hooks.Stop[0].hooks[0].async).toBeUndefined();
    expect(doc.hooks.SessionEnd[0].hooks[0].timeout).toBe(3);
  });

  it('Claude Code sem o plugin: no settings.json, forma sem shell, preservando o resto e os hooks do usuário', async () => {
    const path = fileOf('claude-code');
    const original = [
      '{',
      '  "permissions": { "allow": ["Bash(ls:*)"] },',
      '  "hooks": {',
      '    "Stop": [',
      '      { "hooks": [{ "type": "command", "command": "afplay /System/Library/Sounds/Glass.aiff" }] }',
      '    ]',
      '  },',
      '  "model": "opus"',
      '}',
      '',
    ].join('\n');
    await put(path, original);
    const result = await box.cabecao(['claude-code']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Claude Code: hooks instalados em ${shown('~/.claude/settings.json')}`);
    expect(await readFile(`${path}.bak`, 'utf8')).toBe(original);
    const doc = await readJson(path);
    expect(doc.permissions).toEqual({ allow: ['Bash(ls:*)'] });
    expect(doc.model).toBe('opus');
    expect(commandsOf(doc, 'Stop')[0]).toBe('afplay /System/Library/Sounds/Glass.aiff');
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.Stop[1].hooks[0]).toEqual({
      type: 'command',
      command: FAKE_NODE,
      args: [box.bin, 'hook', 'stop', '--client', 'claude-code', '--brain', box.brain],
      timeout: 10,
    });
    expect(Object.keys(doc.hooks).sort()).toEqual(
      ['PostToolUse', 'PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'UserPromptSubmit'].sort(),
    );
  });

  it('rodar duas vezes não duplica nada; outro cérebro acrescenta as dele e as do primeiro ficam', async () => {
    const path = fileOf('gemini');
    await put(
      path,
      [
        '{',
        '  // meu modelo',
        '  "model": { "name": "gemini-2.5-pro" },',
        '  "hooks": {',
        '    "AfterAgent": [',
        '      { "matcher": "", "hooks": [{ "type": "command", "command": "./meu-hook.sh", "timeout": 1000 }] } // meu',
        '    ]',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    expect((await box.cabecao(['gemini'])).code).toBe(0);
    const once = await readFile(path, 'utf8');
    const again = await box.cabecao(['gemini']);
    expect(again.stdout).toContain('hooks já estavam em dia');
    expect(await readFile(path, 'utf8')).toBe(once);
    // comentários e o hook do usuário ficam
    expect(once).toContain('// meu modelo');
    expect(once).toContain('// meu');
    const doc = await readJson(path);
    expect(commandsOf(doc, 'AfterAgent')).toHaveLength(2);
    expect(doc.hooks.SessionStart[0].hooks[0]).toMatchObject({ name: 'cabecao-start', timeout: 15_000 });
    expect(doc.hooks.AfterAgent[1].hooks[0].timeout).toBe(10_000);

    const other = join(box.root, 'outro cérebro');
    await mkdir(other);
    const moved = await run(['install-hooks', 'gemini', '--brain', other], {
      env: box.env,
      cwd: box.root,
      platform: process.platform,
      homedir: box.home,
      execPath: FAKE_NODE,
      binPath: box.bin,
      ...HUMAN,
    });
    expect(moved.stdout).toContain('hooks instalados');
    const updated = await readJson(path);
    expect(commandsOf(updated, 'AfterAgent')[0]).toBe('./meu-hook.sh');
    expect(commandsOf(updated, 'AfterAgent')[1]).toContain(box.brain);
    expect(commandsOf(updated, 'AfterAgent')[2]).toContain(other);
    expect(commandsOf(updated, 'AfterAgent')).toHaveLength(3);
  });

  it('Cursor: acrescenta "version": 1 e entradas sem o nível do matcher; recusa outra versão do formato', async () => {
    const path = fileOf('cursor');
    expect((await box.cabecao(['cursor'])).code).toBe(0);
    const doc = await readJson(path);
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks).sort()).toEqual(['sessionEnd', 'sessionStart', 'stop']);
    expect(doc.hooks.stop[0]).toEqual({
      command: shellCommand(
        [FAKE_NODE, box.bin, 'hook', 'stop', '--client', 'cursor', '--brain', box.brain],
        styleOf('cursor'),
      ),
      timeout: 10,
    });

    await put(path, '{ "version": 2, "hooks": {} }\n');
    const refused = await box.cabecao(['cursor']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('versão 2');
    expect(await readFile(path, 'utf8')).toBe('{ "version": 2, "hooks": {} }\n');
  });

  it('JSON inválido, "hooks" que não é objeto e arquivo somente leitura: nada é gravado, os outros clientes seguem', async () => {
    await put(fileOf('codex'), '{ "hooks": { "Stop": [ }\n');
    await put(fileOf('gemini'), '{ "hooks": [] }\n');
    const result = await box.cabecao(['codex', 'gemini', 'cursor']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('não é JSON válido');
    expect(result.stderr).toContain('"hooks" deveria ser um objeto');
    expect(await readFile(fileOf('codex'), 'utf8')).toBe('{ "hooks": { "Stop": [ }\n');
    expect(await readFile(fileOf('gemini'), 'utf8')).toBe('{ "hooks": [] }\n');
    expect(existsSync(fileOf('cursor'))).toBe(true);
    expect(result.stdout).toContain('Codex: falhou');

    if (process.platform !== 'win32') {
      await put(fileOf('codex'), '{}\n');
      await chmod(fileOf('codex'), 0o444);
      const readOnly = await box.cabecao(['codex']);
      expect(readOnly.code).toBe(1);
      expect(readOnly.stderr).toContain('somente leitura');
      expect(await readFile(fileOf('codex'), 'utf8')).toBe('{}\n');
    }
  });

  it('com o plugin do Cabeção ligado, o Claude Code é pulado (os hooks rodariam em dobro)', async () => {
    await put(
      join(box.home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'cabecao@cabecao': [{ version: '1.1.0' }] } }),
    );
    const result = await box.cabecao(['claude-code']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Claude Code: pulado: o plugin do Cabeção está instalado e ligado');
    expect(existsSync(fileOf('claude-code'))).toBe(false);

    // desligado no Claude Code: aí instala
    await put(fileOf('claude-code'), JSON.stringify({ enabledPlugins: { 'cabecao@cabecao': false } }));
    expect((await box.cabecao(['claude-code'])).stdout).toContain('hooks instalados');
    // ligado de novo, com os hooks no settings.json: avisa do dobro
    const settings = await readJson(fileOf('claude-code'));
    settings.enabledPlugins['cabecao@cabecao'] = true;
    await writeFile(fileOf('claude-code'), JSON.stringify(settings, null, 2));
    const double = await box.cabecao(['claude-code']);
    expect(double.stdout).toContain('rodam em dobro');
    expect(double.stdout).toContain('install-hooks --remove claude-code');
  });
});

describe('install-hooks --remove', () => {
  it('tira só as entradas do Cabeção; o evento que fica vazio por causa disso sai; de novo, nada a remover', async () => {
    const path = fileOf('codex');
    await put(
      path,
      JSON.stringify(
        {
          description: 'meus hooks',
          hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/python3 ~/meu.py', timeout: 30 }] }] },
        },
        null,
        2,
      ),
    );
    expect((await box.cabecao(['codex'])).code).toBe(0);
    const removed = await box.cabecao(['--remove']);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain('Codex: hooks removidos');
    const doc = await readJson(path);
    expect(doc).toEqual({
      description: 'meus hooks',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/python3 ~/meu.py', timeout: 30 }] }] },
    });
    const again = await box.cabecao(['--remove']);
    expect(again.stdout).toContain('Nenhum hook do Cabeção instalado aí');
  });

  it('o uninstall também tira os hooks (e o --dry-run mostra)', async () => {
    await mkdir(join(box.home, '.cursor'), { recursive: true });
    expect((await box.cabecao(['cursor'])).code).toBe(0);
    const env = box.env;
    const dry = await run(['uninstall', '--dry-run'], { env, cwd: box.root, homedir: box.home, ...HUMAN });
    expect(dry.stdout).toContain(`hooks do Cabeção no Cursor: ${shown('~/.cursor/hooks.json')}`);
    const done = await run(['uninstall'], {
      env,
      cwd: box.root,
      homedir: box.home,
      terminal: { prompt: async () => 's' },
    });
    expect(done.stdout).toContain('hooks do Cabeção removidos do Cursor');
    expect((await readJson(fileOf('cursor'))).hooks ?? {}).toEqual({});
  });
});

describe('install-hooks: estado para o doctor', () => {
  const launch = () => ({ command: FAKE_NODE, args: [box.bin], via: 'node' as const });

  it('em dia, diferente e apontando para o que não existe mais; o hook em dobro com o plugin', async () => {
    const target = HOOK_TARGETS.codex;
    const path = fileOf('codex');
    const current = desiredHooks(target, launch(), box.brain, process.platform);
    expect((await readHookState(target, path, [current])).state).toBe('missing');
    await box.cabecao(['codex']);
    // o execPath do teste não existe: o Node do hook "sumiu"
    const state = await readHookState(target, path, [current]);
    expect(state.state).toBe('current');
    expect(state.events).toContain('Stop');
    const other = desiredHooks(target, launch(), '/outro', process.platform);
    const stale = await readHookState(target, path, [other]);
    expect(stale.state).toBe('different');
    expect(stale.gone).toEqual([FAKE_NODE]);

    const fact = (pluginActive: boolean, claude = stale) => ({
      hooks: {
        kind: 'read' as const,
        pluginActive,
        clients: [
          { id: 'codex' as const, label: 'Codex', ...stale },
          { id: 'claude-code' as const, label: 'Claude Code', ...claude },
        ],
      },
    });
    const gone = checkHooks(fact(false) as never);
    expect(gone?.status).toBe('warn');
    expect(gone?.message).toContain('não existe mais');
    expect(gone?.fix).toContain('cabecao install-hooks codex');
    const double = checkHooks(fact(true) as never);
    expect(double?.message).toContain('em dobro');
    expect(double?.fix).toContain('--remove claude-code');
    const none = checkHooks({
      hooks: {
        kind: 'read',
        pluginActive: false,
        clients: [{ id: 'codex', label: 'Codex', path, state: 'missing', events: [] }],
      },
    } as never);
    expect(none).toMatchObject({ status: 'ok', message: 'nenhum instalado (opcional: "cabecao install-hooks")' });
  });

  it('reconhece só os comandos do Cabeção', () => {
    expect(isCabecaoHookCommand('/usr/bin/node /x/cabecao/dist/cabecao.mjs hook stop --client codex --brain /b')).toBe(
      true,
    );
    expect(isCabecaoHookCommand("npx -y cabecao@1.2.0 hook start --client cursor --brain '/meu cérebro'")).toBe(true);
    expect(isCabecaoHookCommand('& "C:\\node.exe" "C:\\cabecao\\cabecao.mjs" hook end --client cursor')).toBe(true);
    expect(isCabecaoHookCommand('./meu-hook.sh stop')).toBe(false);
    expect(isCabecaoHookCommand('cabecao recall --hook')).toBe(false);
    expect(isCabecaoHookCommand('echo hook stop --client x')).toBe(false);
  });

  it('as aspas de cada shell, e a linha que vira saída 0 em qualquer falha', () => {
    expect(shellCommand(['/n/node', "/a b/it's.mjs", 'hook'], 'posix')).toBe(
      "/n/node '/a b/it'\\''s.mjs' hook || exit 0",
    );
    expect(shellCommand(['C:\\Program Files\\node.exe', 'x'], 'cmd')).toBe(
      '"C:\\Program Files\\node.exe" x || exit /b 0',
    );
    expect(shellCommand(['C:\\Program Files\\node.exe', 'x'], 'powershell')).toBe(
      "& 'C:\\Program Files\\node.exe' 'x'; exit 0",
    );
  });
});

describe('listas JSONC: acrescentar, trocar e tirar um item sem mexer no resto', () => {
  const arrayOf = (text: string): JsonArrayNode =>
    ((parseJsonc(text) as JsonObjectNode).props[0]?.value as JsonArrayNode) ?? (undefined as never);

  it('lista com um item por linha, com comentários e vírgula final', () => {
    const text = '{\n  "a": [\n    1, // um\n    2,\n  ]\n}\n';
    const added = applyEdits(text, appendArrayItem(text, arrayOf(text), { x: 3 }));
    expect(toValue(parseJsonc(added))).toEqual({ a: [1, 2, { x: 3 }] });
    expect(added).toContain('// um');
    const removed = applyEdits(added, removeArrayItem(added, arrayOf(added), 0));
    expect(toValue(parseJsonc(removed))).toEqual({ a: [2, { x: 3 }] });
    const replaced = applyEdits(removed, replaceArrayItem(removed, arrayOf(removed), 1, 'y'));
    expect(toValue(parseJsonc(replaced))).toEqual({ a: [2, 'y'] });
  });

  it('lista numa linha só, lista vazia e o último item com comentário', () => {
    const inline = '{"a": [1, 2]}';
    expect(toValue(parseJsonc(applyEdits(inline, appendArrayItem(inline, arrayOf(inline), 3))))).toEqual({
      a: [1, 2, 3],
    });
    expect(toValue(parseJsonc(applyEdits(inline, removeArrayItem(inline, arrayOf(inline), 1))))).toEqual({ a: [1] });
    expect(toValue(parseJsonc(applyEdits(inline, removeArrayItem(inline, arrayOf(inline), 0))))).toEqual({ a: [2] });
    const empty = '{\n  "a": []\n}\n';
    expect(applyEdits(empty, appendArrayItem(empty, arrayOf(empty), 1))).toBe('{\n  "a": [\n    1\n  ]\n}\n');
    const commented = '{\n  "a": [\n    1 // fim\n  ]\n}\n';
    const after = applyEdits(commented, appendArrayItem(commented, arrayOf(commented), 2));
    expect(toValue(parseJsonc(after))).toEqual({ a: [1, 2] });
    expect(after).toContain('1, // fim');
  });
});
