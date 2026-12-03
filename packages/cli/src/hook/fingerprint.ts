// "Impressão digital" do repositório do projeto: o commit atual (`HEAD`), o `git status --porcelain` e, de cada arquivo
// que o status lista, o tamanho e a hora da última mudança. Muda quando um arquivo do projeto muda (inclusive um que já
// estava modificado e foi editado de novo), quando um commit é feito ou quando a branch troca. É o que os hooks comparam
// para saber se houve trabalho desde a última gravação no cérebro; o conteúdo dos arquivos nunca é lido.
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Exec } from '../types.ts';

/** Prazo de cada comando do git na pasta do projeto. */
export const FINGERPRINT_TIMEOUT_MS = 1_500;
/** Arquivos do status cujos tamanho e hora entram na impressão digital; acima disso, só a lista conta. */
const MAX_STAT_PATHS = 300;

/**
 * Os caminhos do `git status --porcelain -z`: cada entrada é `XY caminho`; numa renomeação ou cópia (`R`, `C`), a
 * entrada seguinte é o caminho antigo, que fica de fora.
 */
export function porcelainPaths(output: string): string[] {
  const entries = output.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? '';
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return paths;
}

/**
 * A impressão digital (sha256 em hexadecimal) do repositório em `dir`, ou `null`: fora de um repositório, sem git,
 * prazo estourado ou qualquer erro. Nunca lança. `--no-optional-locks` impede o `status` de gravar o índice (e de
 * disputar a trava com o git do usuário).
 */
export async function projectFingerprint(
  exec: Exec,
  dir: string,
  timeoutMs = FINGERPRINT_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const status = await exec('git', ['--no-optional-locks', 'status', '--porcelain', '-z'], { cwd: dir, timeoutMs });
    if (status.code !== 0) return null;
    const head = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir, timeoutMs });
    // repositório sem nenhum commit (código 1): só o status conta; prazo ou outro erro: não dá para comparar
    if (head.code !== 0 && head.code !== 1) return null;
    const commit = head.code === 0 ? head.stdout.trim() : '';
    const stats: string[] = [];
    for (const path of porcelainPaths(status.stdout).slice(0, MAX_STAT_PATHS)) {
      try {
        const info = await lstat(join(dir, path));
        stats.push(`${path}\t${info.size}\t${info.mtimeMs}`);
      } catch {
        stats.push(`${path}\t-`);
      }
    }
    return createHash('sha256')
      .update(`${commit}\n${status.stdout}\n${stats.join('\n')}`)
      .digest('hex');
  } catch {
    return null;
  }
}
