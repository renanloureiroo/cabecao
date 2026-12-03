// Copia o bundle da CLI (`packages/cli/dist`, gerado por `pnpm build`) para dentro do plugin do Claude Code, em
// `integrations/claude-code/server/`, copia as skills do Cabeção (`integrations/skills/<nome>/`, a fonte única) para
// `integrations/claude-code/skills/` (no lugar das que estavam lá), copia o que descreve o comportamento do plugin
// (`integrations/claude-code-source/`: os hooks em `hooks/hooks.json`, o `.claude-plugin/plugin.json` e o README) e
// acerta a versão do `plugin.json` (e a do manifesto do pacote `.mcpb` do Claude Desktop,
// `integrations/mcpb/manifest.json`) com a do pacote `cabecao`.
//
// Por que o bundle vai commitado: o Claude Code instala um plugin de marketplace clonando o repositório e copiando a
// pasta do plugin, sem passo de build, e não copia nada de fora dela (code.claude.com/docs, "Plugin marketplaces" e
// "Plugins reference"). O servidor MCP e os hooks rodam `node ${CLAUDE_PLUGIN_ROOT}/server/cabecao.mjs`, sem `npx` e
// sem rede (0,05 s contra 1,4 s; ADR 32).
//
// Quando roda: SÓ no PR "Version Packages" (`pnpm version-packages`, chamado pelo workflow release), depois de a versão
// subir. O plugin instalado a partir do repositório corresponde à VERSÃO PUBLICADA, não ao código do meio do
// desenvolvimento: um PR comum não refaz o bundle nem as skills do plugin (e não colide com os outros PRs por isso).
// Os hooks seguem a mesma regra: um `hooks.json` que chamasse um comando que o bundle publicado ainda não tem quebraria
// a sessão de quem instala o plugin a partir da `main` (o comando desconhecido sai com 2, e o código 2 bloqueia o pedido
// no UserPromptSubmit e a parada no Stop). Por isso a fonte deles fica fora da pasta do plugin, como a das skills, e só
// entra nela junto com o bundle que tem os comandos.
// O teste `packages/cli/test/plugin.test.ts` confere que o que está commitado é íntegro (cada arquivo bate com o
// `build.json`), sobe e é da versão declarada no `plugin.json`. Rodar à mão (`pnpm build:plugin`) só para conferir o
// passo; não commite o resultado fora do PR de versão.
//
// Uso: node scripts/build-plugin.mjs [--check]
//   --check  não grava nada; sai com 1 se o plugin não corresponde ao dist atual.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `CABECAO_PLUGIN_REPO` só para os testes deste script, que rodam numa cópia temporária com a mesma estrutura
const repo = process.env.CABECAO_PLUGIN_REPO || fileURLToPath(new URL('..', import.meta.url));
const dist = join(repo, 'packages', 'cli', 'dist');
const plugin = join(repo, 'integrations', 'claude-code');
const server = join(plugin, 'server');
const manifestPath = join(plugin, '.claude-plugin', 'plugin.json');
const mcpbManifestPath = join(repo, 'integrations', 'mcpb', 'manifest.json');
const skillsSource = join(repo, 'integrations', 'skills');
const skillsTarget = join(plugin, 'skills');
const pluginSource = join(repo, 'integrations', 'claude-code-source');
const check = process.argv.includes('--check');

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

if (!existsSync(join(dist, 'cabecao.mjs'))) {
  console.error(`o bundle não existe em ${dist}: rode "pnpm build" antes (ou "pnpm build:plugin", que faz os dois).`);
  process.exit(1);
}

const { version } = JSON.parse(readFileSync(join(repo, 'packages', 'cli', 'package.json'), 'utf8'));
const files = readdirSync(dist)
  .filter((name) => name.endsWith('.mjs'))
  .sort();
/** Os arquivos das skills: `<skill>/<arquivo>` → caminho na fonte. */
function skillFiles() {
  const out = {};
  for (const name of readdirSync(skillsSource).sort()) {
    const dir = join(skillsSource, name);
    if (!statSync(dir).isDirectory()) continue;
    const walk = (current, prefix) => {
      for (const entry of readdirSync(current).sort()) {
        const path = join(current, entry);
        const rel = `${prefix}/${entry}`;
        if (statSync(path).isDirectory()) walk(path, rel);
        else out[rel] = path;
      }
    };
    walk(dir, name);
  }
  return out;
}
const skills = skillFiles();
/** Os arquivos da fonte do plugin: caminho relativo (com `/`) → caminho na fonte. */
function pluginSourceFiles() {
  const out = {};
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const rel = prefix === '' ? entry : `${prefix}/${entry}`;
      if (statSync(path).isDirectory()) walk(path, rel);
      else out[rel] = path;
    }
  };
  walk(pluginSource, '');
  return out;
}
const MANIFEST_REL = '.claude-plugin/plugin.json';
const sourceFiles = pluginSourceFiles();
if (sourceFiles[MANIFEST_REL] === undefined) {
  console.error(`falta ${MANIFEST_REL} em ${pluginSource}`);
  process.exit(1);
}
// o manifesto vem da fonte; só a linha da versão muda (o resto fica como está, com a formatação do Biome)
const manifestText = readFileSync(manifestPath, 'utf8');
const manifestSource = readFileSync(sourceFiles[MANIFEST_REL], 'utf8');
const VERSION_LINE = /^ {2}"version": "[^"]*",$/m;
if (!VERSION_LINE.test(manifestSource)) {
  console.error(`não achei a linha "version" em ${sourceFiles[MANIFEST_REL]}`);
  process.exit(1);
}
const nextManifest = manifestSource.replace(VERSION_LINE, `  "version": ${JSON.stringify(version)},`);
/** O conteúdo final de cada arquivo da fonte dentro do plugin. */
const pluginContents = Object.fromEntries(
  Object.entries(sourceFiles).map(([rel, path]) => [rel, rel === MANIFEST_REL ? nextManifest : readFileSync(path)]),
);
const sha256Of = (content) => createHash('sha256').update(content).digest('hex');
const build = {
  comment:
    'Gerado por scripts/build-plugin.mjs a partir de packages/cli/dist, de integrations/skills e de integrations/claude-code-source, no passo de versão. Não edite. Os hashes são conferidos por packages/cli/test/plugin.test.ts.',
  version,
  files: Object.fromEntries(files.map((name) => [name, sha256(join(dist, name))])),
  skills: Object.fromEntries(Object.entries(skills).map(([rel, path]) => [rel, sha256(path)])),
  plugin: Object.fromEntries(Object.entries(pluginContents).map(([rel, content]) => [rel, sha256Of(content)])),
};
const mcpbText = readFileSync(mcpbManifestPath, 'utf8');
if (!VERSION_LINE.test(mcpbText)) {
  console.error(`não achei a linha "version" em ${mcpbManifestPath}`);
  process.exit(1);
}
const nextMcpb = mcpbText.replace(VERSION_LINE, `  "version": ${JSON.stringify(version)},`);
const nextBuild = `${JSON.stringify(build, null, 2)}\n`;

/**
 * Os arquivos do plugin que vieram da fonte e saíram dela: os que o `build.json` anterior lista em `plugin` e os que
 * estão, no plugin, numa pasta da fonte (como `hooks/`) sem estar mais na fonte. Na raiz do plugin só conta o que o
 * `build.json` anterior lista: lá também moram arquivos que não vêm da fonte (`.mcp.json`).
 */
function leftovers() {
  const previous = existsSync(join(server, 'build.json'))
    ? Object.keys(JSON.parse(readFileSync(join(server, 'build.json'), 'utf8')).plugin ?? {})
    : [];
  const managed = new Set(previous);
  const dirs = new Set(
    [...Object.keys(pluginContents), ...previous].filter((rel) => rel.includes('/')).map((rel) => dirname(rel)),
  );
  for (const dir of dirs) {
    const walk = (rel) => {
      const absolute = join(plugin, ...rel.split('/'));
      if (!existsSync(absolute) || !statSync(absolute).isDirectory()) return;
      for (const entry of readdirSync(absolute)) {
        const child = `${rel}/${entry}`;
        if (statSync(join(absolute, entry)).isDirectory()) walk(child);
        else managed.add(child);
      }
    };
    walk(dir);
  }
  return [...managed]
    .filter((rel) => pluginContents[rel] === undefined && existsSync(join(plugin, ...rel.split('/'))))
    .sort();
}
const extra = leftovers();

if (check) {
  const current = existsSync(join(server, 'build.json')) ? readFileSync(join(server, 'build.json'), 'utf8') : '';
  const sourceStale = Object.entries(pluginContents).some(([rel, content]) => {
    const target = join(plugin, ...rel.split('/'));
    return !existsSync(target) || sha256(target) !== sha256Of(content);
  });
  const stale =
    current !== nextBuild || manifestText !== nextManifest || mcpbText !== nextMcpb || sourceStale || extra.length > 0;
  console.log(
    stale
      ? `o plugin está defasado: rode "pnpm build:plugin"${extra.length > 0 ? ` (arquivos que saíram da fonte: ${extra.join(', ')})` : ''}`
      : 'o plugin corresponde ao dist atual',
  );
  process.exit(stale ? 1 : 0);
}

// o que saiu da fonte sai do plugin (e a pasta que ficou vazia por isso também)
for (const rel of extra) {
  rmSync(join(plugin, ...rel.split('/')), { force: true });
  for (let dir = dirname(rel); dir !== '.' && dir !== ''; dir = dirname(dir)) {
    const absolute = join(plugin, ...dir.split('/'));
    if (existsSync(absolute) && readdirSync(absolute).length === 0) rmSync(absolute, { recursive: true });
    else break;
  }
}

mkdirSync(server, { recursive: true });
for (const name of readdirSync(server)) {
  if (name.endsWith('.mjs') || name === 'build.json') rmSync(join(server, name));
}
for (const name of files) copyFileSync(join(dist, name), join(server, name));
// as skills do plugin passam a ser exatamente as da fonte (a skill antiga "memory" sai)
rmSync(skillsTarget, { recursive: true, force: true });
for (const [rel, path] of Object.entries(skills)) {
  mkdirSync(dirname(join(skillsTarget, ...rel.split('/'))), { recursive: true });
  copyFileSync(path, join(skillsTarget, ...rel.split('/')));
}
// os hooks, o manifesto e o README do plugin passam a ser os da fonte
for (const [rel, content] of Object.entries(pluginContents)) {
  mkdirSync(dirname(join(plugin, ...rel.split('/'))), { recursive: true });
  writeFileSync(join(plugin, ...rel.split('/')), content);
}
writeFileSync(join(server, 'build.json'), nextBuild);
writeFileSync(mcpbManifestPath, nextMcpb);
console.log(
  `plugin do Claude Code: ${files.length} arquivos do bundle ${version} em ${server}, ${Object.keys(skills).length} arquivos de skills em ${skillsTarget} e ${Object.keys(pluginContents).length} da fonte do plugin (${Object.keys(pluginContents).join(', ')})${extra.length > 0 ? `; saíram do plugin, por terem saído da fonte: ${extra.join(', ')}` : ''}`,
);
