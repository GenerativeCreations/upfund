/**
 * Where other lanes plug into the registry.
 *
 * RELATED LINKS (Lane C). "Possibly related" and "possible duplicate of" links for the maintainer
 * come from Lane C's matching (`src/duplicates`, keyword tier for list views). Each link's title
 * and reason are the public's words, so they are returned as untrusted data by the ops.
 */
import { relatedMap, relatedOf, type Link } from '../duplicates';

export interface RelatedLink {
  id: string;
  number: number | null;
  kind: 'duplicate' | 'related';
  /** Which matcher said so: `keyword`, `jev`, … */
  tier: string;
  score: number;
  title: string;
  why: string;
}

export const relatedLink = (l: Link): RelatedLink => ({ id: l.itemId, number: l.number, kind: l.relation, tier: l.tier, score: l.score, title: l.title, why: l.why });

/** Links for many items on one project (keyword tier: cheap enough for a list). */
export function relatedFor(projectId: string, itemIds: string[]): Map<string, RelatedLink[]> {
  const all = itemIds.length === 1 ? { [itemIds[0]]: relatedOf(projectId, itemIds[0]) } : relatedMap(projectId);
  return new Map(itemIds.filter((id) => all[id]?.length).map((id) => [id, all[id].map(relatedLink)]));
}
