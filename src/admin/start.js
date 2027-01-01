// First run and "+ New project": a project is one public board. Three ways in, side by side:
// import it from a GitHub repo (the details filled in, reviewed, then created), ask your agent,
// or start blank. The maintainer's own click creates at once; an agent's proposal waits for a click.
import { cliLine, el, errorText, op, OPS, plainText } from './lib.js';

export const WORDMARK = String.raw`              __                 _
 _  _  _ __  / _| _  _  _ _   __| |
| || || '_ \|  _|| || || ' \ / _` + '`' + String.raw` |
 \_,_|| .__/|_|   \_,_||_||_|\__,_|
      |_|`;

/** "My Cool Lib!" → "my-cool-lib": the schema's slug (lowercase, digits, dashes; 63 at most). */
export const slugOf = (name) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');

const ROUTES = [
  { id: 'github', title: 'From GitHub', line: 'Pick a repo. Its name, description and links are filled in for you to check.' },
  { id: 'agent', title: 'Ask your agent', line: 'One command. It waits for your one-click confirm.' },
  { id: 'blank', title: 'Start blank', line: 'Type the name and links yourself.' },
];

export function render(main, ctx) {
  // ─── The review form (shared by "From GitHub" and "Start blank") ────────────────────────────
  const name = el('input', { id: 'np-name', name: 'name', maxlength: '80', required: true, autocomplete: 'off', placeholder: 'My library' });
  const slug = el('input', { id: 'np-slug', name: 'slug', maxlength: '63', required: true, pattern: '[a-z0-9][a-z0-9\\-]{0,62}', autocomplete: 'off', spellcheck: 'false', placeholder: 'my-library' });
  const tagline = el('input', { id: 'np-tagline', name: 'tagline', maxlength: '200', autocomplete: 'off', placeholder: 'What it is, in one line' });
  const repo = el('input', { id: 'np-repo', name: 'repo', type: 'url', maxlength: '300', placeholder: 'https://github.com/you/my-library', autocomplete: 'off' });
  const site = el('input', { id: 'np-site', name: 'site', type: 'url', maxlength: '300', placeholder: 'https://my-library.dev', autocomplete: 'off' });
  const err = el('p', { class: 'error-text', role: 'alert', hidden: true });
  const source = el('p', { class: 'note', id: 'np-source', hidden: true });
  // A private repo's name and description become public on the board: never without a tick (L8).
  const privBox = el('input', { type: 'checkbox', id: 'np-private' });
  const privText = el('label', { class: 'label', for: 'np-private' });
  const priv = el('div', { class: 'check-field note alert', id: 'np-private-field', hidden: true }, [
    privBox,
    privText,
    el('span', { class: 'help', text: 'Anyone can open the board. Nothing else from the repo (code, issues) is published.' }),
  ]);
  const askPrivate = (fullName, wording) => {
    privText.textContent = wording
      ? wording + ' I understand: link it anyway.'
      : fullName + ' is a private repo. I understand its name and the description above will be public on this board.';
    privBox.checked = false;
    priv.hidden = false;
  };
  const address = el('span', { class: 'dim', text: location.origin + '/p/' });
  // A different link is a different repo: the tick was for the old one.
  repo.addEventListener('input', () => (priv.hidden = true));
  let slugTouched = false;
  const cli = el('code', { class: 'cli', id: 'np-cli' });
  const paintCli = () => {
    const o = OPS['projects.create'];
    if (o) cli.textContent = cliLine(o, { slug: slug.value || 'my-library', name: name.value || 'My library' });
  };
  name.addEventListener('input', () => {
    if (!slugTouched) slug.value = slugOf(name.value);
    paintCli();
  });
  slug.addEventListener('input', () => {
    slugTouched = true;
    slug.value = slug.value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    paintCli();
  });
  paintCli();

  const submit = el('button', { type: 'submit', class: 'btn primary big', text: 'Create project' });
  const form = el('form', { class: 'form', id: 'np-form', autocomplete: 'off', novalidate: true, 'aria-label': 'Project details' }, [
    source,
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'np-name', text: 'Name' }), name, el('span', { class: 'help', text: 'Shown at the top of its public board.' })]),
    el('div', { class: 'field' }, [
      el('label', { class: 'label', for: 'np-slug', text: 'Address' }),
      el('div', { class: 'pre' }, [el('span', { class: 'hide-m' }, [address]), slug]),
      el('span', { class: 'help', text: 'Lowercase letters, digits and dashes. It is the board’s link, and it can’t change later.' }),
    ]),
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'np-tagline', text: 'One-line description (optional)' }), tagline]),
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'np-repo', text: 'Repository (optional)' }), repo]),
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'np-site', text: 'Website (optional)' }), site, el('span', { class: 'help', text: 'Both appear as links on the public board.' })]),
    priv,
    err,
    el('div', { class: 'row' }, [submit, ctx.first ? null : el('a', { class: 'btn ghost', href: '#/', text: 'Cancel' })]),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    const input = { slug: slug.value.trim(), name: name.value.trim() };
    if (!input.name) return fail('Give the project a name.', name);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.slug)) return fail('The address needs lowercase letters, digits or dashes, and must start with a letter or digit.', slug);
    if (tagline.value.trim()) input.tagline = tagline.value.trim();
    for (const [k, f] of [['repoUrl', repo], ['siteUrl', site]]) {
      const v = f.value.trim();
      if (!v) continue;
      if (!/^https?:\/\/\S+$/.test(v)) return fail('Links start with https:// (or http://).', f);
      input[k] = v;
    }
    if (!priv.hidden) {
      if (!privBox.checked) return fail('Tick the box to publish a private repo’s name and description, or pick another repo.', privBox);
      input.confirmPrivate = true;
    }
    submit.disabled = true;
    const j = await op('projects.create', input);
    submit.disabled = false;
    if (j.status === 'done') return ctx.done(input.slug);
    if (j.error === 'private_repo_needs_confirm') {
      askPrivate(j.repo || 'This', j.wording);
      return fail(j.visibility === 'private' ? 'That repo is private on GitHub: tick the box to publish its name, or pick another repo.' : 'GitHub didn’t confirm that repo is public: tick the box to link it anyway, or change the link.', privBox);
    }
    fail(errorText(j), j.error === 'slug_taken' || j.error === 'slug_reserved' ? slug : name);
  });
  function fail(text, field) {
    err.textContent = text;
    err.hidden = false;
    field.focus();
  }
  const formBox = el('div', { class: 'np-review', id: 'np-review' }, [el('h2', { class: 'sub', text: 'Review and create' }), form]);

  /** Fill the form from a repo's suggested input; the maintainer reviews it, then creates. */
  function prefill(r) {
    const s = r.suggested;
    name.value = s.name;
    slug.value = s.slug;
    slugTouched = true;
    tagline.value = plainText(s.tagline).slice(0, 200);
    repo.value = s.repoUrl || '';
    site.value = s.siteUrl || '';
    if (r.private) askPrivate(r.fullName);
    else priv.hidden = true;
    source.replaceChildren('From ', el('code', { text: r.fullName }), s.slugTaken ? '. The address ' + s.slug + ' is taken: pick another. ' : '. ', 'Check the details, then create.');
    source.hidden = false;
    err.hidden = true;
    paintCli();
    formBox.hidden = false;
    formBox.scrollIntoView({ block: 'start', behavior: 'smooth' });
    (s.slugTaken ? slug : name).focus({ preventScroll: true });
  }

  // ─── From GitHub ──────────────────────────────────────────────────────────────────────────
  const ghInput = el('input', { id: 'gh-source', name: 'source', maxlength: '300', autocomplete: 'off', spellcheck: 'false', placeholder: 'your-name, an-org, or a github.com link' });
  const ghGo = el('button', { type: 'submit', class: 'btn primary', text: 'Look up' });
  const ghOut = el('div', { class: 'gh-out', 'aria-live': 'polite' });
  const ghForm = el('form', { class: 'gh-form', role: 'search', 'aria-label': 'Find a GitHub repo', novalidate: true }, [
    el('label', { class: 'label', for: 'gh-source', text: 'GitHub username, organisation or repo link' }),
    el('div', { class: 'gh-row' }, [ghInput, ghGo]),
    el('p', { class: 'help', text: 'Public repos, from GitHub’s public API without signing in (GitHub allows this server 60 lookups an hour; answers are kept 10 minutes). Connect GitHub in Settings to list private repos too.' }),
  ]);
  ghForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const v = ghInput.value.trim();
    if (!v) return ghInput.focus();
    ghGo.disabled = true;
    ghOut.replaceChildren(el('p', { class: 'muted', text: 'Asking GitHub…' }));
    const j = await op('github.lookup', { source: v });
    ghGo.disabled = false;
    if (!ctx.live()) return;
    if (j.status !== 'done') return ghOut.replaceChildren(ghError(j));
    showRepos(j.result);
  });
  function ghError(j) {
    if (j.error === 'github_rate_limited') {
      const at = j.resetAt ? new Date(j.resetAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : 'the top of the hour';
      return el('div', { class: 'note alert', role: 'alert' }, [
        el('p', { text: 'GitHub’s limit for lookups without signing in is used up until ' + at + '.' }),
        el('p', { class: 'small', text: 'Start blank and paste the repo link instead, or connect GitHub in Settings (installed repos have their own, larger limit).' }),
      ]);
    }
    return el('p', { class: 'error-text', role: 'alert', text: errorText(j) });
  }
  function showRepos(r) {
    const filter = el('input', { id: 'gh-filter', type: 'search', autocomplete: 'off', placeholder: 'Search ' + r.repos.length + ' repos…', 'aria-label': 'Search these repos' });
    const ul = el('ul', { class: 'list repos', id: 'gh-repos' });
    const paint = () => {
      const f = filter.value.trim().toLowerCase();
      const shown = r.repos.filter((x) => !f || x.name.toLowerCase().includes(f) || plainText(x.description).toLowerCase().includes(f));
      ul.replaceChildren(...(shown.length ? shown.map(repoRow) : [el('li', { class: 'muted small', text: 'No repo matches.' })]));
    };
    filter.addEventListener('input', paint);
    const kind = r.account.type === 'Organization' ? 'organisation' : 'user';
    const count = r.partial ? 'the ' + r.repos.length + ' most recently pushed of ' + r.account.publicRepos + ' public repos' : r.repos.length + ' public repo' + (r.repos.length === 1 ? '' : 's');
    const parts = [
      el('p', { class: 'gh-account' }, [
        el('strong', { text: '@' + r.account.login }),
        el('span', { class: 'dim', text: ' · ' + kind + ' · ' + count }),
        r.rateLimit ? el('span', { class: 'dim small', text: ' · ' + r.rateLimit.remaining + ' of ' + r.rateLimit.limit + ' lookups left this hour' }) : null,
      ]),
      r.partial ? el('p', { class: 'help', text: 'Not listed? Paste the repo’s link above.' }) : null,
      r.repos.length > 6 ? filter : null,
      ul,
    ];
    ghOut.replaceChildren(...parts.filter(Boolean));
    paint();
    const picked = r.picked && r.repos.find((x) => x.fullName === r.picked);
    if (picked && !picked.project) prefill(picked);
  }
  function repoRow(x) {
    const marks = [x.private ? 'private' : null, x.fork ? 'fork' : null, x.archived ? 'archived' : null].filter(Boolean);
    const meta = [x.stars ? '★ ' + x.stars : null, x.language].filter(Boolean).join(' · ');
    return el('li', { class: 'repo', 'data-repo': x.fullName }, [
      el('div', { class: 'item-line' }, [
        el('div', { class: 'what' }, [
          el('strong', { text: x.name }),
          ...marks.map((m) => el('span', { class: 'mark', 'data-mark': m, text: m })),
          // The repo owner's words (GitHub's description), as plain text.
          x.description ? el('div', { class: 'small muted', text: plainText(x.description) }) : null,
          meta ? el('div', { class: 'meta', text: meta }) : null,
        ]),
        x.project
          ? el('a', { class: 'btn small', href: '#/' + encodeURIComponent(x.project) + '/inbox', text: 'already a project →' })
          : el('button', { type: 'button', class: 'btn small', text: 'Use this', 'aria-label': 'Use ' + x.fullName, on: { click: () => prefill(x) } }),
      ]),
    ]);
  }
  // With GitHub connected: the repos the App was installed on, private ones included, first.
  const installedBox = el('div', { class: 'gh-installed', id: 'gh-installed', hidden: true });
  (async () => {
    const st = await op('github.status', {});
    if (!ctx.live() || st.status !== 'done' || !st.result.installed) return;
    const j = await op('github.installed', {});
    if (!ctx.live()) return;
    if (j.status !== 'done') {
      installedBox.replaceChildren(el('p', { class: 'error-text', text: 'Your installed repos didn’t load: ' + errorText(j) }));
      installedBox.hidden = false;
      return;
    }
    const r = j.result;
    const ul = el('ul', { class: 'list repos', id: 'gh-installed-repos' }, r.repos.length ? r.repos.map(repoRow) : [el('li', { class: 'muted small', text: 'The App sees no repos yet. Add some on GitHub (Settings → GitHub → Manage on GitHub).' })]);
    installedBox.replaceChildren(
      el('h2', { class: 'sub', text: 'Your repos on GitHub (' + r.account + ')' }),
      el('p', { class: 'help', text: 'The repos your GitHub App can see. A private one is marked, and importing it needs your tick: its name and description become public.' }),
      ul,
      el('h2', { class: 'sub', text: 'Or look up any account' }),
    );
    installedBox.hidden = false;
  })();
  const githubBody = el('div', { class: 'route-body', id: 'route-github' }, [installedBox, ghForm, ghOut]);

  // ─── Ask your agent ───────────────────────────────────────────────────────────────────────
  const lookupOp = OPS['github.lookup'];
  const agentBody = el('div', { class: 'route-body', id: 'route-agent' }, [
    el('p', { text: 'Your coding agent can set it up for you. The project waits in your inbox until you confirm it with one click.' }),
    el('p', { class: 'muted small', text: 'From inside your repo, this reads its GitHub remote and package.json and proposes the project:' }),
    el('code', { class: 'cli', text: 'upfund init' }),
    el('p', { class: 'muted small', text: 'Or look up a repo, then propose it:' }),
    lookupOp ? el('code', { class: 'cli', text: cliLine(lookupOp, { source: 'your-name' }) }) : null,
    cli,
    el('p', { class: 'muted small' }, [
      'MCP tools ',
      el('code', { text: lookupOp ? lookupOp.mcp : 'github_lookup' }),
      ' and ',
      el('code', { text: OPS['projects.create'] ? OPS['projects.create'].mcp : 'projects_create' }),
      '. Your agent needs the ',
      el('code', { text: 'UPFUND_TRIAGE_TOKEN' }),
      ' from your server’s environment.',
    ]),
  ]);

  // ─── The three routes, side by side ───────────────────────────────────────────────────────
  const blankBody = el('div', { class: 'route-body', id: 'route-blank' });
  const bodies = { github: githubBody, agent: agentBody, blank: blankBody };
  const buttons = ROUTES.map((r) =>
    el('button', { type: 'button', class: 'route', id: 'r-' + r.id, 'aria-pressed': 'false', 'aria-controls': 'route-' + r.id, on: { click: () => choose(r.id) } }, [
      el('span', { class: 'route-title' }, [el('span', { class: 'key', 'aria-hidden': 'true', text: '›' }), ' ' + r.title]),
      el('span', { class: 'route-line', text: r.line }),
    ]),
  );
  // Nothing here takes the cursor: it goes into a box when the maintainer clicks one, so 1–5 keep working.
  function choose(id) {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.id === 'r-' + id));
    for (const [k, b] of Object.entries(bodies)) b.hidden = k !== id;
    if (id === 'blank') {
      source.hidden = true;
      priv.hidden = true;
    }
    // The review form is the blank route itself, and follows a picked repo on the GitHub route.
    formBox.hidden = id === 'agent' || (id === 'github' && source.hidden);
  }
  const page = el('div', { class: 'solo np' }, [
    ctx.first ? el('pre', { class: 'wordmark', 'aria-hidden': 'true', text: WORDMARK }) : null,
    el('section', { class: 'panel', 'aria-labelledby': 'np-h' }, [
      el('h1', { class: 'panel-h', id: 'np-h', text: ctx.first ? 'Create your first project' : 'New project' }),
      el('p', { text: ctx.first ? 'Welcome. A project is one public board: the roadmap you write, and the requests your users suggest and vote on. Funding comes later, when you want it.' : 'Each project gets its own public board, settings and inbox.' }),
      el('div', { class: 'routes', role: 'group', 'aria-label': 'How to start' }, buttons),
      githubBody,
      agentBody,
      blankBody,
      formBox,
    ]),
  ]);
  if (!ctx.live()) return;
  main.replaceChildren(page);
  choose('github');
}

/** A section with no project to show yet: what will be here, and the one step that gets there. */
const WAITING = {
  inbox: 'What needs your decision will wait here: requests, held votes and what your agent asks for.',
  board: 'Your roadmap and your users’ requests will be here.',
  money: 'Pledges, and what each one paid for, will be here.',
  settings: 'A project’s name, voting, funding and GitHub settings will be here.',
  activity: 'Everything that happens on your boards will be listed here.',
};
export function noProject(main, section) {
  main.replaceChildren(
    el('div', { class: 'page-head' }, [el('h1', { text: section[0].toUpperCase() + section.slice(1) })]),
    el('div', { class: 'panel' }, [el('p', { text: WAITING[section] }), el('p', { class: 'muted', text: 'It starts with a project.' }), el('p', {}, [el('a', { class: 'btn primary', href: '#/new', text: 'Create your first project' })])]),
  );
}
