import type { CardData, PublicItem } from './data';
import { esc } from './html';
import { countWord, fill, messages, type Messages } from './messages';

export type Theme = 'light' | 'dark';
const PALETTE: Record<Theme, { bg: string; fg: string; muted: string; line: string; accent: string; track: string }> = {
  light: { bg: '#ffffff', fg: '#1f2328', muted: '#59636e', line: '#d1d9e0', accent: '#3d5afe', track: '#e8ebef' },
  dark: { bg: '#0d1117', fg: '#e6edf3', muted: '#9198a1', line: '#3d444d', accent: '#8c9eff', track: '#262c36' },
};

export const WIDTH = 600;
const ROW_H = 56;
const FONT = `font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif`;

const usd = (c: number) => `$${Math.round(c / 100).toLocaleString('en-US')}`;
/** Cut to a width (code points, not UTF-16 units, so an emoji is never split in half). */
const cut = (s: string, n: number) => {
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, n - 1).join('')}…` : s;
};

function colours(theme: Theme, accent: string | null) {
  const p = PALETTE[theme];
  return { ...p, accent: accent ?? p.accent };
}

/** Use the singular message at exactly one request, unless the maintainer reworded only the plural. */
const one = (d: CardData, id: 'card.suggest' | 'badge.message') => d.requests === 1 && !(d.display.copy?.[id] !== undefined && d.display.copy?.[`${id}.one`] === undefined);
const suggestText = (d: CardData, m: Messages) => (!d.requests ? m['card.suggest.none'] : one(d, 'card.suggest') ? m['card.suggest.one'] : fill(m['card.suggest'], { n: d.requests }));

function meta(f: PublicItem, d: CardData, m: Messages): string {
  const parts: string[] = [];
  if (f.goal_cents) {
    // The board's figure: where the item's terms count company promises, they are in it, and it says so.
    const promises = f.covered_cents > f.pledged_cents + f.collected_cents;
    parts.push(promises ? fill(m['card.covered'], { covered: usd(f.covered_cents), goal: usd(f.goal_cents) }) : `${usd(f.covered_cents)} of ${usd(f.goal_cents)}`);
  }
  if (f.interest !== undefined) parts.push(fill(m['count.interest'], { n: f.interest, label: d.counts.labels.interest }));
  if (f.votes !== undefined) parts.push(fill(m['count.votes'], { n: f.votes, label: countWord(f.votes, d.counts.labels.votes) }));
  if (!parts.length) parts.push(m[`status.${f.status}` as 'status.roadmap'] ?? '');
  // Before the numbers, so a long line never cuts it off.
  const who = f.claims.filter((c) => !c.built).map((c) => `@${c.login}`);
  if (who.length) parts.unshift(`🔨 ${fill(m['card.claim'], { who: who.join(', ') })}`);
  return parts.join(' · ');
}

/** One row's shapes, drawn at a vertical offset (shared by the row images and the whole card). */
function rowShapes(y: number, rank: number | null, f: PublicItem | null, text: string | null, d: CardData, m: Messages, c: ReturnType<typeof colours>): string {
  const out: string[] = [];
  if (rank !== null) {
    out.push(`<circle cx="28" cy="${y + 28}" r="12" fill="none" stroke="${c.accent}" stroke-width="1.5"/>`);
    out.push(`<text x="28" y="${y + 32.5}" text-anchor="middle" class="r">${rank}</text>`);
  }
  if (f) {
    out.push(`<text x="52" y="${y + 24}" class="t">${esc(cut(f.title, 58))}</text>`);
    let x = 52;
    if (f.goal_cents) {
      const w = Math.round((Math.min(f.covered_cents, f.goal_cents) / f.goal_cents) * 120);
      out.push(`<rect x="52" y="${y + 35}" width="120" height="6" rx="3" fill="${c.track}"/>`);
      if (w > 0) out.push(`<rect x="52" y="${y + 35}" width="${w}" height="6" rx="3" fill="${c.accent}"/>`);
      x = 182;
    }
    out.push(`<text x="${x}" y="${y + 42}" class="s">${esc(cut(meta(f, d, m), 60))}</text>`);
  } else if (text !== null) {
    out.push(`<text x="${rank === null ? 20 : 52}" y="${y + 33}" class="${rank === null ? 'l' : 's'}">${esc(cut(text, 64))}</text>`);
  }
  out.push(`<text x="${WIDTH - 20}" y="${y + 33}" text-anchor="end" class="a">→</text>`);
  return out.join('');
}

function svg(height: number, label: string, theme: Theme, accent: string | null, inner: string): string {
  const c = colours(theme, accent);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${esc(label)}">` +
    `<title>${esc(label)}</title>` +
    `<style>text{${FONT}}.t{font-size:15px;font-weight:600;fill:${c.fg}}.s{font-size:12.5px;fill:${c.muted}}.l{font-size:14px;fill:${c.fg}}.r{font-size:12px;font-weight:600;fill:${c.accent}}.a{font-size:16px;fill:${c.accent}}.h{font-size:15px;font-weight:700;fill:${c.fg}}</style>` +
    `<rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${height - 1}" rx="10" fill="${c.bg}" stroke="${c.line}"/>` +
    inner +
    `</svg>`
  );
}

export function rowSvg(d: CardData, row: number | 'suggest', theme: Theme): string {
  const m = messages(d.display.copy);
  const c = colours(theme, d.display.theme.accent);
  if (row === 'suggest') {
    const text = suggestText(d, m);
    return svg(ROW_H, text, theme, d.display.theme.accent, rowShapes(0, null, null, text, d, m, c));
  }
  const f = d.rows[row - 1] ?? null;
  const label = f ? `${fill(m['card.alt.row'], { n: row, project: d.project.name })}: ${f.title}` : m['card.empty'];
  return svg(ROW_H, label, theme, d.display.theme.accent, rowShapes(0, row, f, f ? null : row === 1 ? m['card.empty'] : '—', d, m, c));
}

/** The whole card as one image (for places that take one picture and one link). */
export function cardSvg(d: CardData, theme: Theme): string {
  const m = messages(d.display.copy);
  const c = colours(theme, d.display.theme.accent);
  const head = 44;
  const rows = d.rows.length ? d.rows : [null];
  const height = head + rows.length * ROW_H + ROW_H;
  const parts = [
    `<text x="20" y="28" class="h">${esc(cut(fill(m['card.heading'], { project: d.project.name }), 50))}</text>`,
    `<text x="${WIDTH - 20}" y="28" text-anchor="end" class="s">${esc(m['card.updated'])}</text>`,
    `<line x1="12" y1="${head}" x2="${WIDTH - 12}" y2="${head}" stroke="${c.line}"/>`,
    ...rows.map((f, i) => rowShapes(head + i * ROW_H, f ? i + 1 : null, f, f ? null : m['card.empty'], d, m, c)),
    `<line x1="12" y1="${head + rows.length * ROW_H}" x2="${WIDTH - 12}" y2="${head + rows.length * ROW_H}" stroke="${c.line}"/>`,
    rowShapes(head + rows.length * ROW_H, null, null, suggestText(d, m), d, m, c),
  ];
  return svg(height, fill(m['card.heading'], { project: d.project.name }), theme, d.display.theme.accent, parts.join(''));
}

/** The shields.io endpoint badge: counts only, never a stranger's words, never counted votes. */
export function badge(d: CardData) {
  const m = messages(d.display.copy);
  return {
    schemaVersion: 1,
    label: m['badge.label'],
    message: fill(m[one(d, 'badge.message') ? 'badge.message.one' : 'badge.message'], { planned: d.planned, requests: d.requests }),
    color: (d.display.theme.accent ?? PALETTE.light.accent).replace('#', ''),
    cacheSeconds: 300,
  };
}
