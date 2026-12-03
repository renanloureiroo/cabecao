// A guarda dos arquivos temporários das tarefas (`work/<p>/<t>/files/...`): o que decide se um arquivo dali pode ir
// para o git. É a MESMA regra no `work_save`, no `work_close` e no sync (`guardWorkFiles`), para um arquivo recusado
// por uma tool nunca entrar pelo sync, e vice-versa. Quem grava nessa pasta é agente: o marcador
// `cabecao:allow-secret` não vale ali.
//
// Na ordem (a primeira que falha decide):
// - `invalid_name`: caractere de controle no nome (uma quebra de linha forjaria seções na nota da tarefa);
// - `instruction_file`: nome de arquivo de instrução de cliente de IA (`CLAUDE.md`, `AGENTS.md`...);
// - `too_large`: acima de `WORK_FILE_MAX_BYTES`;
// - `binary`: binário que o scanner não lê por inteiro e que não é mídia (`isOpaqueBinary`);
// - `secret`: possível segredo (o valor nunca aparece);
// - `unreadable`: não deu para ler o arquivo (o sync bloqueia; a tool o deixa fora e tenta na próxima).
import { open } from 'node:fs/promises';
import { isClientInstructionFile, WORK_FILE_MAX_BYTES } from '../vault/index.ts';
import { BINARY_HEAD_BYTES, isOpaqueBinary, scanFile, scanWorktreeFile } from './secrets.ts';

export type WorkGuardReason = 'invalid_name' | 'instruction_file' | 'too_large' | 'binary' | 'secret' | 'unreadable';

export interface WorkGuardProblem {
  readonly reason: WorkGuardReason;
  /** Tamanho, regra e linha do achado, o formato do binário...; o segredo nunca aparece. */
  readonly detail: string;
}

/** Caractere de controle num nome de arquivo. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: é justamente o que a guarda recusa
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Tamanho legível e igual em qualquer máquina (sem locale): `512 B`, `12,3 KB`, `4,8 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${(Math.round(value * 10) / 10).toFixed(1).replace('.', ',')} ${units[unit]}`;
}

/** O começo do arquivo, para decidir se é binário. Falha de leitura: `null`. */
async function headOf(absolute: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(absolute, 'r');
    const buffer = Buffer.alloc(BINARY_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, BINARY_HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Confere um arquivo de `files/` que iria para o git. `data` é o conteúdo já lido (arquivo pequeno, ou o destino de um
 * link simbólico); `null` lê do disco (`absolute`), aos pedaços. `size` é o tamanho que vai para o git. `null` quando
 * passa.
 */
export async function guardWorkFile(
  path: string,
  absolute: string,
  data: Buffer | null,
  size: number,
): Promise<WorkGuardProblem | null> {
  if (CONTROL_CHAR_RE.test(path)) {
    return {
      reason: 'invalid_name',
      detail:
        'o nome tem caractere de controle (quebra de linha, tabulação...): fica fora do git e da lista da tarefa; renomeie o arquivo',
    };
  }
  if (isClientInstructionFile(path)) {
    return {
      reason: 'instruction_file',
      detail: 'nome de arquivo de instrução de cliente de IA: um cliente o carregaria como instrução',
    };
  }
  if (size > WORK_FILE_MAX_BYTES) {
    return {
      reason: 'too_large',
      detail: `${formatBytes(size)}; o limite é ${formatBytes(WORK_FILE_MAX_BYTES)} por arquivo`,
    };
  }
  const head = data !== null ? data.subarray(0, BINARY_HEAD_BYTES) : await headOf(absolute);
  if (head === null) return { reason: 'unreadable', detail: 'não deu para ler o começo do arquivo' };
  if (isOpaqueBinary(path, head)) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
    return {
      reason: 'binary',
      detail: `arquivo binário (.${ext}) que o scanner de segredos não lê por inteiro; em files/ só imagem, áudio, vídeo e fonte entram no git`,
    };
  }
  const scanned =
    data !== null
      ? { hits: scanFile(path, data, 'pending', { honorAllowMarker: false }) }
      : await scanWorktreeFile(absolute, path, 'pending', { honorAllowMarker: false });
  if ('unscannable' in scanned) {
    return { reason: 'unreadable', detail: `não deu para ler o arquivo: ${scanned.unscannable}`.slice(0, 300) };
  }
  if (scanned.hits.length > 0) {
    const where = scanned.hits
      .slice(0, 3)
      .map((hit) => `linha ${hit.line}: regra ${hit.rule} (${hit.description})`)
      .join('; ');
    return {
      reason: 'secret',
      detail: `possível segredo (${where}${scanned.hits.length > 3 ? `; e mais ${scanned.hits.length - 3}` : ''})`,
    };
  }
  return null;
}
