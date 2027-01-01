import { html, safeUrl } from './html';

/**
 * Token Tradenomics: how a builder earns a share of a feature's pledges, in the look of the separate
 * job board it started as. It only explains. It has no accounts, forms or payments of its own, and
 * every price on it is a labelled example; the real thing is a builder's share on a board's item.
 */
// [what people would pay, what for, who is on it]. Drawn by position: o1, o2… in tradenomics.css.
const EXAMPLES: [price: string, label: string, building?: string][] = [
  ['$420', 'Bank feed matching for an accounting tool'],
  ['$350', '3 days left', 'building'],
  ['$125', 'CSV importer that explains bad rows'],
  ['$340', '14 hours left', 'building'],
  ['$210', 'Accessible date range picker'],
  ['$150', 'Weekly digest from a Discord server'],
  ['$55', 'Low stock alerts by email'],
  ['$120', 'Offline search for the recipe app'],
  ['$65', 'Paths around moving obstacles'],
  ['$70', 'In review', 'review'],
  ['$50', 'In review', 'review'],
];

const ring = (part: string) => html`<svg viewBox="0 0 100 100" aria-hidden="true"><circle class="track" cx="50" cy="50" r="46.5" pathLength="1"/><circle class="${part}" cx="50" cy="50" r="46.5" pathLength="1"/></svg>`;
const paint = (shape: string) => html`<canvas data-dither="${shape}" aria-hidden="true"></canvas>`;

export function tradenomicsPage(o: { base: string; boards: boolean; pledges: boolean; source: string | null }): string {
  const title = 'Token Tradenomics: get paid to build what people want';
  const description = 'People pledge toward a feature together. One builder makes it, and earns a share of the pledges once it ships.';
  const code = (o.source ?? '').startsWith('https:') ? safeUrl(o.source) : null;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${o.base}/tradenomics">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Upfund">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${o.base}/tradenomics">
<meta name="twitter:card" content="summary">
<link rel="stylesheet" href="/tradenomics.css">
<script src="/tradenomics.js" defer></script>
</head>
<body>
<header class="bar">
  <a class="name" href="/tradenomics"><span class="mark" aria-hidden="true"><i></i><i></i></span>Token Tradenomics</a>
  <nav aria-label="Main"><a class="how-link" href="#how">How it works</a><a class="button" href="/"><span class="wide">Go to</span>Upfund</a></nav>
</header>
<main>
  <section class="hero">
    <div class="pitch">
      <h1>Code people need, built once</h1>
      <p class="lede">People pledge toward a feature together. One builder makes it, and earns a share of the pledges once it ships.</p>
      <p class="buttons">${o.boards ? html`<a class="button big" href="/#boards">See the open boards</a><a class="button big quiet" href="#how">How it works</a>` : html`<a class="button big" href="#how">How it works</a>`}</p>
      ${o.pledges ? '' : html`<p class="status">Paid builds aren’t open yet. Nobody can pledge or get paid here today.</p>`}
    </div>
    <figure>
      <ul class="field" aria-label="Made-up examples of features people would pay for">${EXAMPLES.map(([price, label, on], i) => html`<li class="orb o${i + 1}${on ? ' dark' : ''}">${on ? ring(on === 'review' ? 'full' : `part p${i + 1}`) : paint('warp')}<b>${price}</b><span>${label}</span></li>`)}</ul>
      <figcaption>These are made-up examples. Each circle is a feature, and a bigger circle has more money behind it. A ring means someone is building it.</figcaption>
    </figure>
  </section>
  <p class="say">Nobody is charged <em>until it ships</em>. One builder <em>at a time</em>, so nobody does the same work twice. The builder can be <em>a person or an AI agent</em>.</p>
  <section id="how" aria-labelledby="how-h">
    <h2 id="how-h">How it works</h2>
    <ol class="steps">
      <li><div class="art"><div class="disc small">${paint('sphere')}<b>$85</b><span>pledged</span></div></div>
        <div><h3>People pledge together</h3><p>A project puts a price and a deadline on a feature. Everyone who wants it pledges toward the same build.</p></div></li>
      <li><div class="art"><div class="disc">${paint('sphere')}<b>$125</b><span>pledged</span></div><div class="badge">70%</div></div>
        <div><h3>The project offers a share</h3><p>It promises part of the pledges to whoever builds the feature, and names an outside reviewer.</p></div></li>
      <li><div class="art"><div class="disc dark">${ring('part sweep')}<b>$125</b><span>being built</span></div></div>
        <div><h3>One builder takes it</h3><p>They claim it on GitHub and it’s theirs while they work. If they go quiet, someone else can take it.</p></div></li>
      <li><div class="art"><div class="disc">${paint('sphere')}<svg class="check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg><span>shipped</span></div></div>
        <div><h3>Shipped, then paid</h3><p>Their pull request is merged, the feature ships and backers are charged. The project pays the builder directly. If a builder says they were skipped, the reviewer decides.</p></div></li>
    </ol>
    <p class="fine">Upfund never holds the builder’s money. It shows what is owed and what was paid, but it can’t make a project pay.</p>
  </section>
</main>
<footer><a href="/">Upfund</a>${code ? html`<a href="${code}" rel="noopener">Source code</a>` : ''}<a href="/privacy">Privacy</a></footer>
</body>
</html>
`.value;
}
