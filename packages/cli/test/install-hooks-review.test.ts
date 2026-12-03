// Defeitos achados na revisão do `install-hooks`: aspas do PowerShell e expansão no cmd.exe com caminhos hostis (7),
// hooks do usuário e de outro cérebro apagados (8) e a CLI mais antiga que os hooks instalados (11). Mesmo isolamento
// de install-hooks.test.ts: HOME, PATH e executor injetados; nenhum arquivo real é tocado.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHooks } from '../src/doctor/checks.ts';
import { hooksFact } from '../src/doctor/facts.ts';
import type { Location } from '../src/install-client/clients.ts';
import { parseJsonc, toValue } from '../src/install-client/jsonc.ts';
import { isCabecaoHookCommand } from '../src/install-hooks/edit.ts';
import { HOOK_TARGETS, shellCommand, UnquotableArgError } from '../src/install-hooks/targets.ts';
import type { RunOptions } from '../src/main.ts';
import { run } from '../src/main.ts';
import type { Env, Exec } from '../src/types.ts';
import { HUMAN } from './helpers.ts';

const FAKE_NODE = '/opt/node-de-teste/bin/node';
const posixOnly = process.platform === 'win32' ? it.skip : it;

let root: string;
let home: string;
let brain: string;
let bin: string;
let env: Env;
let location: Location;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cabecao-hooks-review-')));
  home = join(root, 'casa');
  brain = join(root, 'meu cérebro');
  bin = join(root, 'global', 'node_modules', 'cabecao', 'dist', 'cabecao.mjs');
  for (const dir of [home, brain, join(root, 'path'), dirname(bin)]) await mkdir(dir, { recursive: true });
  await writeFile(bin, '// bin de mentira\n');
  env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(root, 'appdata'),
    XDG_CONFIG_HOME: join(root, 'xdg'),
    CABECAO_CONFIG_DIR: join(root, 'config-cabecao'),
    PATH: join(root, 'path'),
  };
  location = { platform: process.platform, env, home };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const okExec: Exec = async () => ({ code: 0, stdout: '', stderr: '' });

function cabecao(args: readonly string[], extra: Partial<RunOptions> = {}) {
  return run(args, {
    env,
    cwd: root,
    platform: process.platform,
    homedir: home,
    execPath: FAKE_NODE,
    binPath: bin,
    exec: okExec,
    ...HUMAN,
    ...extra,
  });
}

// biome-ignore lint/suspicious/noExplicitAny: documento JSON arbitrário, navegado pelas asserções
type Doc = Record<string, any>;
const readJson = async (path: string) => toValue(parseJsonc(await readFile(path, 'utf8'))) as Doc;
const fileOf = (id: keyof typeof HOOK_TARGETS) => HOOK_TARGETS[id].file(location);

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const stopCommands = (doc: Doc): string[] =>
  ((doc.hooks?.Stop ?? []) as Doc[]).flatMap((entry) => (entry.hooks as Doc[]).map((h) => String(h.command)));

describe('7. aspas com caminhos hostis', () => {
  posixOnly('sh: o caminho chega ao programa exatamente como é, sem executar nada', async () => {
    const marker = join(root, 'executou');
    const hostile = `${root}/a'b $(touch ${marker}) \`touch ${marker}\` "c" \\d $HOME %PATH% !x`;
    const line = shellCommand(['printf', '%s', hostile], 'posix');
    const result = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(hostile);
    expect(existsSync(marker)).toBe(false);
  });

  it('PowerShell: aspas simples, aspa dobrada, nada expande; recusa o que o PowerShell 5.1 estraga', () => {
    expect(shellCommand(['C:\\node.exe', 'C:\\Users\\a$(calc)\\b.mjs'], 'powershell')).toBe(
      "& 'C:\\node.exe' 'C:\\Users\\a$(calc)\\b.mjs'; exit 0",
    );
    expect(shellCommand(['C:\\node.exe', "C:\\it's `x` $env:USERPROFILE"], 'powershell')).toBe(
      "& 'C:\\node.exe' 'C:\\it''s `x` $env:USERPROFILE'; exit 0",
    );
    // a aspa tipográfica também fecha a string no PowerShell: vai dobrada
    expect(shellCommand(['C:\\node.exe', 'C:\\it\u2019s'], 'powershell')).toBe(
      "& 'C:\\node.exe' 'C:\\it\u2019\u2019s'; exit 0",
    );
    expect(() => shellCommand(['C:\\node.exe', 'C:\\a"b'], 'powershell')).toThrow(UnquotableArgError);
    expect(() => shellCommand(['C:\\node.exe', 'C:\\pasta\\'], 'powershell')).toThrow(UnquotableArgError);
    expect(() => shellCommand(['C:\\node.exe', 'C:\\a\nb'], 'powershell')).toThrow(UnquotableArgError);
  });

  it('cmd.exe: aspas duplas protegem & | < > ^; % e ! são recusados; a barra do fim vai dobrada', () => {
    expect(shellCommand(['C:\\node.exe', 'C:\\a&calc|x<y>z^w (1)'], 'cmd')).toBe(
      '"C:\\node.exe" "C:\\a&calc|x<y>z^w (1)" || exit /b 0',
    );
    expect(shellCommand(['C:\\node.exe', 'C:\\minha pasta\\'], 'cmd')).toBe(
      '"C:\\node.exe" "C:\\minha pasta\\\\" || exit /b 0',
    );
    for (const bad of ['C:\\Users\\100%PATH%\\b', 'C:\\a!x!\\b', 'C:\\a"b', 'C:\\a\rb']) {
      expect(() => shellCommand(['C:\\node.exe', bad], 'cmd'), bad).toThrow(UnquotableArgError);
    }
  });

  posixOnly('install-hooks recusa só o cliente cujo shell não cita o caminho, com mensagem clara', async () => {
    const weird = join(root, 'cérebro\ncom quebra');
    await mkdir(weird, { recursive: true });
    const result = await cabecao(['install-hooks', 'codex', 'claude-code', '--brain', weird]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('não pode ser escrito com segurança');
    expect(result.stdout).toContain('Codex: falhou');
    expect(existsSync(fileOf('codex'))).toBe(false);
    // o Claude Code não passa por shell: instala
    expect(result.stdout).toContain('Claude Code: hooks instalados');
  });
});

describe('8. só as entradas do Cabeção, e só as do mesmo cérebro', () => {
  const entry = (command: string) => ({ hooks: [{ type: 'command', command, timeout: 10 }] });

  it('reconhece o Cabeção pelo programa lançado, não por uma palavra na linha', () => {
    expect(isCabecaoHookCommand('~/bin/cabecao-notify hook stop --client slack')).toBe(false);
    expect(isCabecaoHookCommand('~/bin/cabecao-notify hook stop --client codex')).toBe(false);
    expect(isCabecaoHookCommand('/usr/bin/node /x/meu-cabecao-wrapper.mjs hook stop --client codex')).toBe(false);
    expect(isCabecaoHookCommand('node /x/cabecao/dist/cabecao.mjs hook stop --client slack')).toBe(false);
    expect(isCabecaoHookCommand('node /x/cabecao.mjs hook outro --client codex')).toBe(false);
    expect(isCabecaoHookCommand('node /x/cabecao.mjs recall --hook --client codex')).toBe(false);
    expect(isCabecaoHookCommand("/n/node '/a b/cabecao.mjs' hook stop --client codex --brain '/x' || exit 0")).toBe(
      true,
    );
    expect(
      isCabecaoHookCommand('cmd /c npx -y cabecao@1.2.0 hook stop --client codex --brain "C:\\b" || exit /b 0'),
    ).toBe(true);
    expect(
      isCabecaoHookCommand("& 'C:\\node.exe' 'C:\\x\\cabecao.mjs' 'hook' 'stop' '--client' 'cursor'; exit 0"),
    ).toBe(true);
    expect(isCabecaoHookCommand('cabecao hook stop --client gemini')).toBe(true);
  });

  it('instalar troca só a do mesmo cérebro (mesmo com outro Node); as de outro cérebro e as do usuário ficam', async () => {
    const path = fileOf('codex');
    const mine = `/Users/x/.nvm/versions/node/v20.1.0/bin/node ${bin.replaceAll(' ', '\\ ')} hook stop --client codex --brain '${brain}'`;
    const otherBrain = `/usr/bin/node ${bin} hook stop --client codex --brain /b`;
    const notify = '~/bin/cabecao-notify hook stop --client slack';
    await put(path, JSON.stringify({ hooks: { Stop: [entry(mine), entry(otherBrain), entry(notify)] } }, null, 2));
    const result = await cabecao(['install-hooks', 'codex', '--brain', brain]);
    expect(result.code, result.stderr).toBe(0);
    const commands = stopCommands(await readJson(path));
    expect(commands).toHaveLength(3);
    expect(commands.filter((command) => command.includes(brain))).toHaveLength(1);
    expect(commands.find((command) => command.includes(brain))).toContain(FAKE_NODE);
    expect(commands).toContain(otherBrain);
    expect(commands).toContain(notify);
    // de novo: nada muda
    const again = await cabecao(['install-hooks', 'codex', '--brain', brain]);
    expect(again.stdout).toContain('hooks já estavam em dia');
  });

  it('--remove tira as nossas de todos os cérebros; o hook do usuário fica', async () => {
    const path = fileOf('codex');
    const notify = '~/bin/cabecao-notify hook stop --client slack';
    await put(
      path,
      JSON.stringify(
        {
          hooks: {
            Stop: [
              entry(`/usr/bin/node ${bin} hook stop --client codex --brain /a`),
              entry(`/usr/bin/node ${bin} hook stop --client codex --brain /b`),
              entry(notify),
            ],
          },
        },
        null,
        2,
      ),
    );
    const removed = await cabecao(['install-hooks', '--remove', 'codex']);
    expect(removed.code, removed.stderr).toBe(0);
    expect(stopCommands(await readJson(path))).toEqual([notify]);
  });

  it('o uninstall também tira as de todos os cérebros e deixa a do usuário', async () => {
    const path = fileOf('cursor');
    const mine = (b: string) => ({
      command: `/usr/bin/node ${bin} hook stop --client cursor --brain ${b}`,
      timeout: 10,
    });
    const user = { command: '~/bin/cabecao-notify hook stop --client slack', timeout: 5 };
    await put(path, JSON.stringify({ version: 1, hooks: { stop: [mine('/a'), user, mine('/b')] } }, null, 2));
    const done = await run(['uninstall'], { env, cwd: root, homedir: home, terminal: { prompt: async () => 's' } });
    expect(done.stdout).toContain('hooks do Cabeção removidos do Cursor');
    expect((await readJson(path)).hooks.stop).toEqual([user]);
  });
});

describe('11. CLI mais antiga que os hooks instalados', () => {
  posixOnly('a linha de shell vira saída 0 em qualquer falha, sem engolir a saída de uma execução boa', () => {
    const failing = spawnSync('/bin/sh', ['-c', shellCommand(['/nao/existe/node', 'x', 'hook', 'stop'], 'posix')]);
    expect(failing.status).toBe(0);
    const usage = spawnSync('/bin/sh', ['-c', shellCommand(['sh', '-c', 'exit 2'], 'posix')]);
    expect(usage.status).toBe(0);
    const good = spawnSync('/bin/sh', ['-c', shellCommand(['printf', '{"ok":1}'], 'posix')], { encoding: 'utf8' });
    expect(good.status).toBe(0);
    expect(good.stdout).toBe('{"ok":1}');
  });

  it('o doctor confere que a CLI de cada hook aceita "hook --client" e avisa com a correção', async () => {
    // Claude Code sem o plugin, com os hooks apontando para o bin de teste
    const installed = await cabecao(['install-hooks', 'claude-code', '--brain', brain]);
    expect(installed.code, installed.stderr).toBe(0);
    const calls: string[][] = [];
    const facts = async (exec: Exec) => {
      calls.length = 0;
      const io = {
        env,
        platform: process.platform,
        homedir: home,
        execPath: FAKE_NODE,
        binPath: bin,
        exec: async (file: string, args: readonly string[]) => {
          calls.push([file, ...args]);
          return exec(file, args);
        },
        stderr: { write: () => true },
      };
      return { hooks: await hooksFact(io as never, brain) } as never;
    };
    // uma CLI antiga, sem o comando "hook": sai com 2
    const old = await facts(async () => ({ code: 2, stdout: '{"ok":false}', stderr: 'comando desconhecido: hook' }));
    expect(calls).toContainEqual([FAKE_NODE, bin, 'hook', '--help', '--json']);
    const warned = checkHooks(old);
    expect(warned?.status).toBe('warn');
    expect(warned?.message).toContain('não tem o comando "hook"');
    expect(warned?.fix).toContain('cabecao install-hooks claude-code');

    // com o hook, mas sem o --client
    const noClient = await facts(async () => ({
      code: 0,
      stdout: JSON.stringify({ ok: true, command: 'hook', data: { options: {} } }),
      stderr: '',
    }));
    expect(checkHooks(noClient)?.message).toContain('não tem a opção --client');

    // a CLI atual: em dia
    const current = await facts(async () => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        command: 'hook',
        data: { options: { client: { description: 'O cliente: claude-code (padrão), codex, cursor, gemini' } } },
      }),
      stderr: '',
    }));
    expect(checkHooks(current)?.status).toBe('ok');
  });
});
