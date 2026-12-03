// A pasta do cérebro de um hook, sem carregar o núcleo inteiro (o `resolveBrain` de `brain.ts` puxa o banco e o resto):
// o hook de ação roda a cada ação do agente. A ordem é a mesma do `resolveBrain`, com a opção do plugin (`hookBrain`):
// o cérebro pedido (`--brain`, `CABECAO_BRAIN`, a opção do plugin), o padrão da máquina (o do `cabecao init`) e a
// pasta atual, se ela for um cérebro.
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BRAIN_CONFIG_FILE, configDir, readMachineConfig } from '@cabecao/core';
import { dirContext } from '../dirs.ts';
import { CliError } from '../errors.ts';
import type { CliIo } from '../types.ts';
import { hookBrain } from './input.ts';

async function isBrainDir(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, BRAIN_CONFIG_FILE))).isFile();
  } catch {
    return false;
  }
}

/** A pasta do cérebro para o hook; lança `CliError` (`EBRAIN`) quando não há nenhuma. */
export async function hookBrainRoot(
  ctx: Pick<CliIo, 'env' | 'platform' | 'homedir' | 'cwd'> & { brain: string | undefined },
): Promise<string> {
  const explicit = hookBrain(ctx);
  if (explicit !== undefined) return explicit;
  const config = await readMachineConfig(configDir(dirContext(ctx)));
  if (config?.defaultBrain !== undefined) return resolve(ctx.cwd, config.defaultBrain);
  if (await isBrainDir(ctx.cwd)) return ctx.cwd;
  throw new CliError('nenhum cérebro configurado nesta máquina', {
    code: 'EBRAIN',
    hint: 'Passe --brain <pasta>, defina CABECAO_BRAIN, entre na pasta de um cérebro ou rode "cabecao init".',
  });
}
