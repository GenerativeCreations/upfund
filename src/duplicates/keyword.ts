/**
 * Tier 1 matching: BM25 keyword relevance plus trigram similarity, in plain TypeScript over a
 * project's items, so it needs no key, no model and no database extension (Postgres-portable).
 * Trigrams catch spelling variants and typos ("ebook", "e-book", "eBooks"); BM25 catches shared
 * rare words in the text. Neither understands meaning: that is the Jev tier's job.
 */

import { foldForMatching } from '../votes/text';

const STOP = new Set(
  (
    'a an and are as at be but by can could do does for from get have i if in into is it its make me my of on or our please ' +
    'should so some such that the their them then there these they this to too us want we what when where which while who ' +
    'why will with would you your add adding allow able feature features option options support supported way new use using need ' +
    'like let also just more much very it’s i’d i’m don’t can’t'
  ).split(' '),
);

/** Lowercase words without accents, stop words or simple plural/verb endings. */
export function tokens(text: string): string[] {
  const words = foldForMatching(text)
    .replace(/(\w)[-'’](\w)/g, '$1$2')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
  return words.map((w) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

/** pg_trgm-style trigrams: each word padded with two spaces in front and one behind. */
export function trigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of tokens(text)) {
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}

/** Shared trigrams over all trigrams (pg_trgm's `similarity`), 0..1. */
export function trigramSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}

export interface Doc {
  id: string;
  title: string;
  body?: string | null;
}

export interface KeywordMatch {
  id: string;
  score: number;
  /** The words both share, for the "why" line. */
  shared: string[];
}

const K1 = 1.2;
const B = 0.75;

interface Read {
  title: string;
  body: string;
  length: number;
  tf: Map<string, number>;
  tri: Set<string>;
}
const read = new Map<string, Read>();
const READ_MAX = 5000;
/** A document's words and title trigrams, remembered while its text is the same: reading them is nearly all the work of a match. */
function readDoc(d: Doc): Read {
  const body = d.body ?? '';
  const key = `${d.id}|${body.length}`; // the same request is read whole for the maintainer and in part for a draft
  const hit = read.get(key);
  if (hit && hit.title === d.title && hit.body === body) return hit;
  const words = tokens(`${d.title} ${d.title} ${body}`); // the title counts twice
  const tf = new Map<string, number>();
  for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);
  const made = { title: d.title, body, length: words.length, tf, tri: trigrams(d.title) };
  read.delete(key);
  if (read.size >= READ_MAX) read.delete(read.keys().next().value!);
  read.set(key, made);
  return made;
}

/**
 * Score every document against a query. The score blends title trigram similarity with BM25
 * normalised by its own ceiling (the score the query's terms could reach), so it lands in 0..1
 * and one threshold works for every board size.
 */
export function keywordMatches(query: { title: string; body?: string | null }, docs: Doc[]): KeywordMatch[] {
  const qTitleTri = trigrams(query.title);
  const qTerms = [...new Set(tokens(`${query.title} ${query.body ?? ''}`))];
  const docsRead = docs.map(readDoc);
  const N = docs.length || 1;
  const avgLen = docsRead.reduce((s, t) => s + t.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const t of docsRead) for (const w of t.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = (w: string) => Math.log(1 + (N - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
  const ceiling = qTerms.reduce((s, w) => s + idf(w) * (K1 + 1), 0) || 1;
  const qSet = new Set(qTerms);

  return docs.map((d, i) => {
    const { tf, tri: titleTri, length } = docsRead[i];
    let bm25 = 0;
    for (const w of qTerms) {
      const f = tf.get(w) ?? 0;
      if (f) bm25 += (idf(w) * f * (K1 + 1)) / (f + K1 * (1 - B + (B * length) / avgLen));
    }
    const tri = trigramSimilarity(qTitleTri, titleTri);
    const score = Math.min(1, 0.55 * tri + 0.45 * Math.min(1, bm25 / ceiling) + (tri > 0.6 ? 0.1 : 0));
    return { id: d.id, score: Math.round(score * 1000) / 1000, shared: [...tf.keys()].filter((w) => qSet.has(w)).slice(0, 5) };
  });
}

/**
 * Every document scored against every other: for each index in `queries`, exactly what
 * `keywordMatches(docs[i], docs without i)` returns, in the same order and to the same bit, but
 * tokenising each document once instead of once per query (relatedMap did n² tokenisations: about
 * ten seconds on a 500-item board). The document frequencies without the query are the shared
 * counts minus its own words, so no score changes. Each query visits only the documents that share a
 * word or a trigram with it (most pairs share none), and matches below `min` are left out unlisted.
 */
export function keywordMatchesEach(docs: Doc[], queries: number[] = docs.map((_, i) => i), min = 0): Map<number, KeywordMatch[]> {
  const docTokens = docs.map((d) => tokens(`${d.title} ${d.title} ${d.body ?? ''}`));
  const uniq = docTokens.map((t) => [...new Set(t)]);
  // Which documents have each word (and how often), and each title trigram.
  const withWord = new Map<string, { docs: number[]; tf: number[] }>();
  docTokens.forEach((t, j) => {
    const tf = new Map<string, number>();
    for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const [w, f] of tf) {
      const at = withWord.get(w) ?? withWord.set(w, { docs: [], tf: [] }).get(w)!;
      at.docs.push(j);
      at.tf.push(f);
    }
  });
  const titleTri = docs.map((d) => trigrams(d.title));
  const withTri = new Map<string, number[]>();
  titleTri.forEach((tri, j) => {
    for (const t of tri) (withTri.get(t) ?? withTri.set(t, []).get(t)!).push(j);
  });
  const out = new Map<number, KeywordMatch[]>();
  for (const i of queries) {
    const others = docs.length - 1;
    if (others <= 0) {
      out.set(i, []);
      continue;
    }
    const own = new Set(uniq[i]);
    const N = others;
    let total = 0;
    for (let j = 0; j < docs.length; j++) if (j !== i) total += docTokens[j].length;
    const avgLen = total / N || 1;
    const df = (w: string) => (withWord.get(w)?.docs.length ?? 0) - (own.has(w) ? 1 : 0);
    const idf = (w: string) => Math.log(1 + (N - df(w) + 0.5) / (df(w) + 0.5));
    const qTerms = [...new Set(tokens(`${docs[i].title} ${docs[i].body ?? ''}`))];
    const qIdf = qTerms.map(idf);
    const ceiling = qIdf.reduce((s, v) => s + v * (K1 + 1), 0) || 1;
    const qSet = new Set(qTerms);
    const bm25 = new Float64Array(docs.length);
    qTerms.forEach((w, k) => {
      const at = withWord.get(w);
      at?.docs.forEach((j, n) => {
        const f = at.tf[n];
        bm25[j] += (qIdf[k] * f * (K1 + 1)) / (f + K1 * (1 - B + (B * docTokens[j].length) / avgLen));
      });
    });
    const sharedTri = new Uint32Array(docs.length);
    for (const t of titleTri[i]) for (const j of withTri.get(t)!) sharedTri[j]++;
    const row: KeywordMatch[] = [];
    for (let j = 0; j < docs.length; j++) {
      if (j === i) continue;
      const tri = sharedTri[j] && sharedTri[j] / (titleTri[i].size + titleTri[j].size - sharedTri[j]);
      const score = Math.round(Math.min(1, 0.55 * tri + 0.45 * Math.min(1, bm25[j] / ceiling) + (tri > 0.6 ? 0.1 : 0)) * 1000) / 1000;
      if (score < min) continue;
      row.push({ id: docs[j].id, score, shared: uniq[j].filter((w) => qSet.has(w)).slice(0, 5) });
    }
    out.set(i, row);
  }
  return out;
}
