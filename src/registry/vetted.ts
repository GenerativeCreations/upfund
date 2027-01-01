import { createHash } from 'node:crypto';
import { CoreError } from '../core';
import { db } from '../db';
import { LIMITS } from '../config';
import { shareLines, type AskRefusal, type Decision } from '../claims/share';
import { cardData, itemData, VETTED_SQL, type ItemData, type PublicItem } from '../render/data';
import { review } from '../votes/moderation';
import { untrusted, type UntrustedText } from './untrusted';

export { VETTED_SQL };
export const SUMMARY_MAX = 600;

interface Row {
  id: string;
  status: string;
  source: string;
  title: string;
  body: string | null;
  original_title: string | null;
  original_body: string | null;
  reviewed_at: string | null;
  accepted_at: string | null;
}
const row = (id: string) =>
  db.prepare('SELECT id, status, source, title, body, original_title, original_body, reviewed_at, accepted_at FROM features WHERE id = ?').get(id) as Row | undefined;

/** The same rule as VETTED_SQL, for a row already in hand. */
export const isVetted = (f: { source: string; reviewed_at?: string | null; accepted_at?: string | null }) =>
  f.source === 'maintainer' || Boolean(f.reviewed_at) || Boolean(f.accepted_at);

/**
 * Adopt a request: the maintainer's title and summary become its text (Lane C's `review()`, so it
 * is vetted), and the stranger's original is kept once (a second adoption never overwrites the true
 * original). Open requests only: after acceptance, text changes are Lane A's `items.editAccepted`.
 */
export function adopt(id: string, text: { title: string; summary: string }) {
  const title = text.title.trim();
  const summary = text.summary.trim();
  if (!title || title.length > LIMITS.title) throw new CoreError(400, 'title_required', { max: LIMITS.title });
  if (!summary || summary.length > SUMMARY_MAX) throw new CoreError(400, 'summary_required', { max: SUMMARY_MAX });
  const f = row(id);
  if (!f) throw new CoreError(404, 'feature_not_found');
  if (f.source !== 'visitor') throw new CoreError(409, 'already_the_maintainers', { hint: 'Edit it with items.update.' });
  if (!['staged', 'roadmap'].includes(f.status)) throw new CoreError(409, 'not_open_for_adoption', { status: f.status, hint: 'After acceptance, propose items.editAccepted.' });
  db.prepare('UPDATE features SET original_title = COALESCE(original_title, title), original_body = COALESCE(original_body, body) WHERE id = ?').run(id);
  review(id, { title, body: summary }, 'maintainer');
  return { id, adopted: true, title, summary };
}

/** The text a trusted surface may show, or null: never the stranger's unreviewed words. */
export function vettedText(id: string): { title: string; summary: string | null } | null {
  const f = row(id);
  if (!f || !isVetted(f)) return null;
  // Accepted without review: the title was a human's decision; the body is still the requester's.
  const bodyVetted = f.source === 'maintainer' || Boolean(f.reviewed_at);
  return { title: f.title, summary: bodyVetted ? f.body : null };
}

/** The stranger's original words, as untrusted data (null for the maintainer's own items). */
export function originalText(id: string): { title: UntrustedText; body: UntrustedText | null } | null {
  const f = row(id);
  if (!f || f.source === 'maintainer') return null;
  const title = f.original_title ?? f.title;
  const body = f.original_title !== null ? f.original_body : f.body;
  return { title: untrusted(title), body: body ? untrusted(body) : null };
}


declare const vettedBrand: unique symbol;
/** Text cleared to leave for GitHub. Only the builders below make one. */
export type GitHubText = { readonly title?: string; readonly body: string; readonly hash: string } & { readonly [vettedBrand]: true };
const sealText = (t: { title?: string; body: string }) =>
  ({ ...t, hash: createHash('sha256').update(`${t.title ?? ''}\u0000${t.body}`).digest('base64url').slice(0, 22) }) as GitHubText;

/**
 * Active markup off, for GitHub (L4): HTML tags and comments removed (a hidden marker is only ever
 * Upfund's own, added by the adapter), @mentions neutralised with a zero-width joiner so nobody is
 * notified, and image syntax turned into plain text. Lines stay lines.
 */
export function forGitHub(text: string): string {
  return String(text ?? '')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/[<>]/g, '')
    .replace(/!\[/g, '[')
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1@\u200d')
    .trim();
}
const quote = (text: string) =>
  forGitHub(text)
    .split('\n')
    .map((l) => `> ${l}`.trimEnd())
    .join('\n');

/**
 * The issue opened for an adopted request (items.publishIssue). Built from vetted text only; an
 * unvetted request is refused, not sent with a fallback. The summary is quoted as a block (H2).
 */
export function trackerIssuePayload(id: string, boardUrl: string): GitHubText {
  const v = vettedText(id);
  if (!v) throw new CoreError(409, 'not_adopted', { hint: 'Adopt the request (a maintainer-approved title and summary) before anything leaves for GitHub.' });
  const title = forGitHub(v.title).replace(/\s+/g, ' ').slice(0, 256) || 'Roadmap item';
  return sealText({ title, body: [v.summary ? quote(v.summary) : '', '', `Tracked on Upfund: ${boardUrl}/r/${encodeURIComponent(id)}`].join('\n').trim() });
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The project's public number for an item, in the project's own words (interest, or counted votes). */
function publicNumber(item: PublicItem, labels: { interest: string; votes: string }) {
  if (item.votes !== undefined) return `${item.votes} ${forGitHub(labels.votes)}`;
  if (item.interest !== undefined) return `${item.interest} ${forGitHub(labels.interest)}`;
  return null;
}

/** The hidden marker that makes a status comment findable again: an item id and nothing else. */
export const statusMarker = (id: string) => `<!-- upfund:status item=${id} -->`;

/** The board's own figure: where the item's terms count company promises toward its goal, they are in it, and it says so. */
const moneyWords = (it: ItemData['item']) =>
  it.covered_cents > it.pledged_cents + it.collected_cents ? `${usd(it.covered_cents)} of ${usd(it.goal_cents!)} covered, company promises included` : `${usd(it.pledged_cents)} of ${usd(it.goal_cents!)} pledged`;

/**
 * The one status comment on a synced issue: the public number, the money, the deadline and a link.
 * No title or body at all, so it is safe on an issue whose request the maintainer never adopted.
 * Null when the item isn't public (held, hidden): nothing is said about it.
 */
export function statusCommentPayload(id: string, boardUrl: string, ready?: Pick<ItemData, 'item' | 'counts'>): GitHubText | null {
  const d = ready ?? itemData(id);
  if (!d || 'mergedInto' in d || ('held' in d && d.held)) {
    if (d && 'mergedInto' in d) {
      const n = (db.prepare('SELECT number FROM features WHERE id = ?').get(d.mergedInto) as { number: number | null } | undefined)?.number;
      return sealText({ body: `${statusMarker(id)}\n**Upfund** · merged into ${n ? `#${n} on the board` : 'another request'} · [see it on Upfund →](${boardUrl}/r/${encodeURIComponent(d.mergedInto)})` });
    }
    return null;
  }
  const it = d.item;
  const parts: string[] = [];
  const n = publicNumber(it, d.counts.labels);
  if (it.status === 'shipped' || it.status === 'shipping') parts.push(it.status === 'shipped' ? 'shipped' : 'shipping', ...(it.collected_cents ? [`${usd(it.collected_cents)} collected`] : []));
  else if (it.status === 'declined') parts.push('declined · every pledge released, nobody charged');
  else if (it.status === 'expired') parts.push('the pledge deadline passed · every pledge released, nobody charged');
  else if (it.status === 'accepted' && it.goal_cents) {
    if (n) parts.push(n);
    parts.push(moneyWords(it), 'charged only if this ships');
    if (it.deadline_at) parts.push(`deadline ${day(it.deadline_at)}`);
  } else {
    if (n) parts.push(n);
    parts.push(it.status === 'staged' ? 'a community request' : 'on the roadmap, not priced yet');
  }
  const building = it.claims.map((c) => (c.built ? `built by @${c.login}${c.pull ? ` in #${c.pull.number}` : ''}` : `🔨 being built by @${c.login} until ${day(c.until!)}${c.pull ? ` in ${c.pull.draft ? 'draft ' : ''}#${c.pull.number}` : ''}`)).map(forGitHub);
  const share = it.builder_share ? shareLines(it.builder_share, it.status).map(forGitHub) : [];
  const open = it.status === 'staged' || it.status === 'roadmap' || it.status === 'accepted';
  const link = `[${open ? (it.pledges_open ? 'Vote or pledge' : 'Vote') : 'See it'} on Upfund →](${boardUrl}/r/${encodeURIComponent(id)})`;
  return sealText({ body: `${statusMarker(id)}\n**Upfund** · ${parts.join(' · ')}${building.length ? `\n\n${building.join(' · ')}` : ''}${share.length ? `\n\n${share.join('\n\n')}` : ''}\n\n${link}` });
}

export const roadmapMarker = (slug: string) => `<!-- upfund:roadmap project=${slug} -->`;
const BAND_NAMES: Record<string, string> = { first: 'First up', funded: 'Pledged', next: 'Next' };

export function roadmapIssuePayload(slug: string, boardUrl: string): GitHubText | null {
  const c = cardData(slug, 15);
  if (!c) return null;
  const lines = [roadmapMarker(slug), `What's next for ${forGitHub(c.project.name)}, ranked by pledges, then votes. Pledges are charged only when an item ships.`, ''];
  let band = '';
  for (const it of c.rows) {
    const name = BAND_NAMES[it.band];
    if (name && name !== band) {
      lines.push('', `**${name}**`);
      band = name;
    }
    const money = it.goal_cents ? moneyWords(it) : null;
    const n = publicNumber(it, c.counts.labels);
    lines.push(`- [${forGitHub(it.title).replace(/[[\]]/g, '')}](${boardUrl}/r/${encodeURIComponent(it.id)})${[money, n].filter(Boolean).length ? ` — ${[money, n].filter(Boolean).join(' · ')}` : ''}`);
  }
  if (!c.rows.length) lines.push('Nothing on the roadmap yet.');
  lines.push('', `**Requests:** ${c.requests} waiting for votes → [the board](${boardUrl}/p/${encodeURIComponent(slug)})`, '', '_Kept up to date by Upfund. Comments are locked; vote or pledge on the board._');
  return sealText({ title: 'Roadmap & funding', body: lines.join('\n').replace(/\n{3,}/g, '\n\n') });
}

/**
 * The pull-request check run's words (architecture §1e, security M9, M10): links by number, the
 * linked item's vetted title (never an unadopted request's words, never another PR's title), and
 * the reasons as fixed phrases. The conclusion is set by the adapter and is always neutral.
 */
export function checkRunPayload(o: { linkedItemId: string | null; linkedIssue: number | null; duplicates: { number: number; why: string }[]; related: { number: number | null }[]; held: string[]; claimedBy?: string | null; agent?: boolean; boardUrl: string }): GitHubText {
  const lines: string[] = [];
  let title = 'No roadmap item linked';
  if (o.linkedItemId) {
    const v = vettedText(o.linkedItemId);
    const n = (db.prepare('SELECT number FROM features WHERE id = ?').get(o.linkedItemId) as { number: number | null } | undefined)?.number;
    const name = v ? `"${forGitHub(v.title).replace(/\s+/g, ' ')}"` : `Upfund request #${n ?? '?'}`;
    title = `Linked to ${name}`;
    lines.push(`Linked to ${name} through #${o.linkedIssue} · [on Upfund →](${o.boardUrl}/r/${encodeURIComponent(o.linkedItemId)})`);
  } else if (o.linkedIssue) lines.push(`Closes #${o.linkedIssue}, which isn't on the Upfund board.`);
  for (const d of o.duplicates) lines.push(`⚠ Possible duplicate of #${d.number} (${d.why}).`);
  if (o.duplicates.length) title = `Possible duplicate of #${o.duplicates[0].number}`;
  // Someone else holds the item (§1e, "Unclaimed work"): a note to talk first, never a block.
  if (o.claimedBy) {
    lines.push(`Item claimed by @${o.claimedBy}. Coordinate ${o.linkedIssue ? `on #${o.linkedIssue}` : 'there'}.`);
    if (!o.duplicates.length) title = `Item claimed by @${o.claimedBy}`;
  }
  if (o.agent) lines.push('Declared as built with an agent.');
  const rel = o.related.filter((r) => r.number !== null).map((r) => `#${r.number}`);
  if (rel.length) lines.push(`Possibly related request${rel.length > 1 ? 's' : ''} on the board: ${rel.join(', ')}.`);
  if (o.held.length) lines.push(`Held for the maintainer's review: ${o.held.join(', ')}.`);
  lines.push('', 'Upfund only suggests: this check never passes, fails or blocks a pull request.');
  return sealText({ title: forGitHub(title).slice(0, 100), body: lines.map(forGitHub).join('\n') });
}

/** What Upfund answers a claim with, on the item's issue (src/github/claims.ts). */
export type ClaimNote =
  | { kind: 'claimed'; login: string; until: string; issue: number | null }
  | { kind: 'expired' | 'by_claimant' | 'revoked'; login: string }
  | { kind: 'refused'; login: string; reason: 'not_open' | 'taken' | 'maintainer_assigns' | 'one_at_a_time' | 'yours' | 'too_new' | 'reviewer'; holder: string | null }
  // An item with a builder's share (src/claims/share.ts).
  | { kind: 'asked'; login: string; reviewer: string; pull: number | null }
  | { kind: 'decided'; login: string; reviewer: string; decision: Decision }
  | { kind: 'ask_refused'; login: string; reason: AskRefusal };

/** The hidden marker that makes a claim's answer findable, so a retry never says it twice. */
export const claimMarker = (key: string) => `<!-- upfund:claim ${key.replace(/[^A-Za-z0-9:-]/g, '')} -->`;

/**
 * A claim's answer: GitHub logins, dates, links and fixed phrases. Null once the item isn't public.
 * With claims switched off nothing answers a command, so none is offered (`claimsOn`).
 */
export function claimNotePayload(id: string, n: ClaimNote, key: string, boardUrl: string, claimsOn = true): GitHubText | null {
  const d = itemData(id);
  if (!d || 'mergedInto' in d || d.held) return null;
  const page = `${boardUrl}/r/${encodeURIComponent(id)}`;
  const who = `@${n.login}`;
  const lines: string[] = [];
  if (n.kind === 'claimed') {
    lines.push(`🔨 ${who} is building this until ${day(n.until)}.`, '');
    if (d.vetted) lines.push(`- What to build: [the brief](${page}/brief.md)`);
    if (d.item.builder_share) lines.push(`- Your share: ${d.item.builder_share.percent}% of what the pledges collect, after card fees and refunds, once your pull request is merged and this ships. If it never ships, nobody is charged and you aren’t paid.`, `- Skipped? If it ships without your pull request, comment \`/upfund dispute\` and @${d.item.builder_share.reviewer} decides.`);
    lines.push(`- Open a pull request${n.issue ? ` with \`Closes #${n.issue}\` in it` : ''}.${claimsOn ? ' Each push that changes the work renews the claim.' : ''}`, claimsOn ? '- Can’t finish it? Comment `/upfund release` so someone else can.' : '- Can’t finish it? Say so here, so the maintainer can give it to someone else.');
  } else if (n.kind === 'refused') {
    const why = {
      yours: `${who}, you already have this one.`,
      taken: `${who}, ${n.holder ? `@${n.holder}` : 'someone else'} is building this. If you want to help, talk to them here first.`,
      not_open: `${who}, this one isn’t open to build yet. It needs to be on the roadmap first.`,
      maintainer_assigns: `${who}, the maintainer assigns this one. Ask here.`,
      too_new: `${who}, this one has a builder’s share, so it takes a GitHub account at least 30 days old.`,
      reviewer: `${who}, you decide who this item’s builder’s share belongs to, so you can’t also build it.`,
      one_at_a_time: `${who}, new GitHub accounts can hold one item at a time. Finish or release the other one first.`,
    }[n.reason];
    lines.push(why);
  } else if (n.kind === 'asked') {
    lines.push(`${who} says this shipped without their work being credited${n.pull ? ` (pull request #${n.pull})` : ''}, and asks for the builder’s share.`, '', `@${n.reviewer}, you were named to decide. Compare their work with what shipped, then comment one of these on a line of its own:`, '', '- `/upfund decide builder` if the share is theirs', '- `/upfund decide maintainer` if it isn’t', '', 'The answer is public and can’t be changed. Until there is one, nothing is decided.');
  } else if (n.kind === 'decided') {
    lines.push(n.decision === 'builder' ? `@${n.reviewer} decided the builder’s share belongs to ${who}. The maintainer owes it to them now.` : `@${n.reviewer} decided the builder’s share doesn’t belong to ${who}.`);
  } else if (n.kind === 'ask_refused') {
    lines.push(
      {
        not_shipped: `${who}, this hasn’t shipped, so nobody is owed anything yet. Ask again if it ships without your pull request.`,
        not_a_builder: `${who}, only someone who claimed this and opened a pull request for it can ask for the builder’s share.`,
        already_theirs: `${who}, the builder’s share on this is already yours.`,
        already_asked: `${who}, you have already asked about this one. The reviewer’s answer stands.`,
        one_open: `${who}, the reviewer is still deciding about someone else. Ask again after that.`,
      }[n.reason],
    );
  } else
    lines.push(
      { expired: `The claim by ${who} ran out without new work, so this is open to build again.`, by_claimant: `${who} released this, so it is open to build again.`, revoked: `The maintainer released the claim by ${who}, so this is open to build again.` }[n.kind],
      '',
      claimsOn ? 'To take it, comment `/upfund claim`.' : 'Want to build it? Ask the maintainer here.',
    );
  return sealText({ body: `${claimMarker(key)}\n${lines.map(forGitHub).join('\n')}` });
}

/** Lane C's cleaning flags (`features.suspect`, e.g. ["injection", "hidden_content"]). */
export const suspectOf = (raw: unknown): string[] => {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/** In place of stranger text on a flagged request: the text is behind a field, never inlined. */
export const withheld = (flags: string[]) => ({ withheld: true, suspect: flags, how: 'Pass reveal: true to items.get to read it, as untrusted data.' });
