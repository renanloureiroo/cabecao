// Precisão do hook de pedido: é melhor não pôr nada no contexto do agente do que pôr ruído. Um pedido comprido cai na
// busca por "qualquer termo" (o núcleo recua do E para o OU quando nenhum trecho tem todos), e qualquer nota com uma
// palavra em comum viria junto. Por isso:
//
// - do pedido só ficam os termos SIGNIFICATIVOS: sem as palavras vazias da busca (português e inglês, as do núcleo)
//   nem as palavras de conversa ("preciso", "pode", "please"...), que não dizem do que o pedido trata;
// - um trecho só entra se casar com pelo menos dois termos significativos DISTINTOS do pedido (um só, quando o pedido
//   tem um termo significativo só).
//
// Quais termos um trecho casou: na busca por "todos os termos" (`and`), todos; no recuo para "qualquer termo" (`or`), os
// que aparecem marcados no trecho que a busca devolve (o FTS5 marca cada termo casado com «...», e escolhe a janela com
// mais termos do pedido) ou no título e na seção da nota. Um termo que casou longe da janela do trecho não conta: o erro
// fica do lado de não injetar.
import { queryTerms } from '@cabecao/core';

/** Palavras de conversa (sem acento, minúsculas) que não dizem do que o pedido trata. Somam-se às vazias do núcleo. */
const PROMPT_FILLER = new Set(
  `preciso precisa precisamos precisava quero queria queremos gostaria pode podes poderia podemos consegue consegues
  conseguir faca faz fazer facam favor ajuda ajude ajudar agora aqui ali entao ok okay obrigado obrigada valeu oi ola
  bom boa dia tarde noite tudo coisa coisas algo alguma algum alguns algumas nada cada outro outra outros outras mesmo
  mesma novo nova novos novas vamos vou veja ver olhe olha mostre mostra mostrar explique explica explicar diga diz
  dizer tenta tente tentar continue continua continuar certo ainda depois antes sempre nunca talvez acho achar sei
  saber sabe sabia lembra lembrar lembro conta contar fala falar falou usar uso use usando funciona funcionar deve devo deveria qualquer dele dela deles delas please need needs
  want wants like let lets make help tell show explain look see try now here okay ok thanks thank hi hello good just
  also still again maybe think know using used get got give thing things something anything`
    .split(/\s+/)
    .filter((word) => word !== ''),
);

/** Termo com menos letras que isto não é significativo ("js", "ui" passam só se vierem no título e no trecho). */
const MIN_TERM_CHARS = 3;

const fold = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();

/** Os tokens de um texto como o FTS5 do índice os vê (`unicode61 remove_diacritics`): letras e dígitos, sem acento. */
function tokens(text: string): string[] {
  return fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Os termos significativos do pedido, na ordem, sem repetição. */
export function promptTerms(prompt: string): string[] {
  const out: string[] = [];
  for (const term of queryTerms(prompt)) {
    const folded = fold(term.text);
    if (folded.length < MIN_TERM_CHARS || /^\p{N}+$/u.test(folded) || PROMPT_FILLER.has(folded)) continue;
    if (!out.includes(term.text)) out.push(term.text);
  }
  return out;
}

/** Quantos termos distintos um trecho tem de casar para entrar. */
export function requiredTerms(terms: readonly string[]): number {
  return Math.min(2, terms.length);
}

export interface MatchableHit {
  readonly title: string | null;
  readonly heading_path: readonly string[];
  /** O trecho da busca, com os termos casados marcados com «...». */
  readonly content: string;
}

/**
 * Quantos termos do pedido o trecho casou. `mode` é o da busca: em `and`, o FTS5 só devolve trechos com todos os
 * termos; em `or`, conta os termos marcados no trecho ou presentes no título e na seção.
 */
export function matchedTerms(hit: MatchableHit, terms: readonly string[], mode: 'and' | 'or' | 'none'): number {
  if (mode === 'and') return terms.length;
  if (mode === 'none') return 0;
  const seen = new Set<string>();
  for (const match of hit.content.matchAll(/«([^»]*)»/g)) for (const token of tokens(match[1] ?? '')) seen.add(token);
  for (const token of tokens([hit.title ?? '', ...hit.heading_path].join(' '))) seen.add(token);
  return terms.filter((term) => {
    const parts = tokens(term);
    return parts.length > 0 && parts.every((part) => seen.has(part));
  }).length;
}
