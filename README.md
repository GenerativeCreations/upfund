# upfund

Upfund is a public roadmap for an open-source project that you host yourself. People vote on
features and pledge money toward them, and a pledge is charged only when you ship the feature, so
nobody holds anyone's money in between.

**Not proven with real money yet.** No real payment has gone through Upfund, and its GitHub connection has
only been tested against a local stand-in. See
[what has and hasn’t been tested](#what-has-and-hasnt-been-tested-against-real-services).

## Try it in one command

```bash
pnpm install
pnpm demo
```

The demo is a throwaway copy of Upfund. It starts its own server on `http://localhost:4100` (or
the next free port), listening on loopback only, with a local fake Stripe and a new database in
your temp folder. The database is deleted when you stop the demo with Ctrl+C.

It loads a made-up project, *Driftwood*: two priced roadmap items with pledges, one unpriced item,
and three community requests with a few votes. All of it is created through Upfund's real paths:
its API, the fake Stripe's checkout and webhooks, and the public board's vote proofs.

It prints two links. The admin link signs you in as Driftwood's maintainer once, without a
passkey. The other is the public board. Every page shows a **DEMO** banner, and money approvals
take a click instead of your passkey.

The demo never reads `.env` and clears provider keys from its environment. It refuses to start
with `NODE_ENV=production`, an https `PUBLIC_URL`, or `UPFUND_DB_PATH` set. Nothing outside
`src/demo` can turn demo data or demo sign-in on in a real server.

## Run your own

You need Node 24 (what Docker and CI run) and pnpm. Upfund uses Node's built-in `node:sqlite`.
`upfund doctor` accepts Node 22.5 or later, but CI only tests 24.

```bash
pnpm install
pnpm dev                 # http://localhost:4000
```

- If port 4000 is busy, `pnpm dev` moves to the next free port and says so. Set `PORT` to pin one.
- Settings are optional in development. To change one, copy `.env.example` to `.env`.
- The database is `data/hub.sqlite`. Set `UPFUND_DB_PATH` to put it somewhere else.
- With no Stripe key, `pnpm dev` starts a local fake Stripe. The real Stripe SDK talks to it and it
  sends signed webhooks, so the whole pledge loop runs without an account. It never starts in
  production.
- Browse `http://localhost:4000`, not `127.0.0.1`. Passkeys need a host name.

**First run.** Open `http://localhost:4000`; it sends you to `/admin`. While no passkey exists,
the server prints a one-time **setup code** to its log at start-up (the `pnpm dev` terminal). Enter
it, enrol a passkey, and keep the ten **recovery codes** it shows somewhere offline. The setup code
is never stored, a restart replaces it, and it stops working once the first passkey exists.

**The front page.** Once a passkey exists, `/` is a public page for visitors: what Upfund is, the
open boards, and a **Sign in** link. While you are signed in, it takes you to `/admin` instead. Set
`UPFUND_SOURCE_URL` to an https address to link the source code from it. Set
`UPFUND_TRADENOMICS=1` to add `/tradenomics`, a page that explains a builder's share to builders, and
link to it. That page has no accounts or payments of its own.

**Your first project.** A new database is always empty. Click **+ new project** and pick one of
three ways in:

| Way in | What happens |
|---|---|
| From GitHub | Type a user or organisation, or paste a repo link. Upfund lists the account's public repos from GitHub's public API without signing in, marks forks and archived repos, and fills in the name, address, description and links from the repo you pick. GitHub allows 60 of these lookups an hour per server; answers are kept for 10 minutes. |
| Ask your agent | `upfund init` in your repo reads its github.com remote and `package.json`, then proposes the project (or links the existing one). The proposal waits for your one-click confirm. |
| Start blank | Type a name and an address. |

A project's address (`/p/<slug>`) never changes, because it is the link people share. Edit the
name, description and links in **Settings → Project**. Archive a project there when you're done
with it: the board stays readable but takes no new requests, votes or pledges. Archiving is
refused while any pledge is live.

The admin has five sections, on keys 1 to 5: inbox, board, money, settings and activity. 6 opens
every approval, and 0 goes home (the page the logo opens).
The keys work on every admin page, and on your public board while you are signed in, except while
you type in a text box. The
inbox and settings are split into tabs, and every tab has its own address.

## How pledge-on-ship works

| Step | Who | What happens |
|---|---|---|
| Accept and price | maintainer, with a passkey | Sets a goal and a deadline (90 days by default, 14 to 365). The terms funders agree to are frozen onto the item. |
| Pledge | anyone | Stripe Checkout in setup mode saves a card and charges nothing. Card, Link, Apple Pay, Google Pay, Cash App Pay and Amazon Pay, whichever are on in Stripe. PayPal's vault saves a PayPal account. The minimum is $5 by default. |
| Ship | maintainer, with a passkey | Needs a public https link to the release. After an undo window (1 hour by default), each saved card is charged once. |
| A charge fails | the provider | The funder gets one pay link, due in 7 days. If it isn't paid, the pledge lapses. |
| Decline, or the deadline passes | maintainer, or the sweep | Every pledge is released and nobody is charged. |

- Each project has a funding mode: `both` (the default), `pledges`, `support` or `none`. Leaving
  pledge mode is refused while pledges are live. **Support** links out to GitHub Sponsors, Open
  Collective or a page of yours.
- **One-click amounts.** The pledge form offers a few preset amounts beside its amount box ($10,
  $25 and $50 unless you set your own in Settings → Funding). They must sit between your smallest
  and largest pledge, and the server checks every amount anyway. While an item takes pledges, it
  shows how many pledges at the amount the form starts on (the middle one) cover what is left of
  its price ("split the price").
- **Track record.** Once a funded item ships, is declined or passes its deadline, the board shows
  one line from its own records: funded items shipped out of those with an outcome, the median days
  from opening pledges to shipping, and pledges charged without a ship link. Hidden items count.
  Before that it shows nothing. Agents read it with `upfund board track-record`.
- **Thank the builder.** A shipped item can link to its builder's own page (GitHub Sponsors,
  Ko-fi, Open Collective, or any public https page, its host always shown). Upfund only links out.
  Setting one waits for your passkey, like the Support link: `upfund items thank-link`.
- Provider webhooks are the source of truth. Each event is applied once, every state change is
  compare-and-set, and every provider call carries a per-pledge idempotency key.
- The money invariants are tested with random event sequences in
  [`test/core-invariants.test.ts`](test/core-invariants.test.ts).
- Live keys are refused unless you opt in. On the Payments page your passkey does that, for the
  account it names. For keys set on the server it is `UPFUND_ALLOW_LIVE_STRIPE=1` for Stripe and
  `UPFUND_ALLOW_LIVE_PAYPAL=1` for `PAYPAL_ENV=live`.

### Connect Stripe

Open the account menu → **Payments**. Make a restricted key in Stripe with the permissions the page
lists, paste it, and say who is charging people. Upfund then:

- asks Stripe whose key it is, whether it is for test or real money, and whether any permission is
  missing, without changing anything there;
- turns it on once your passkey approves, makes its own webhook in Stripe, and takes pledges at once
  with no restart.

The key is encrypted with `UPFUND_SECRET` before it is stored, and no page, command or agent can read
it back. An agent can see whether payments are on (`upfund payments status`) and nothing more. While
pledges are open you can change to another key of the same Stripe account, but not to another account
and not disconnect, because saved cards belong to the account they were saved in. Stripe has to reach
your server, so a server on your laptop needs a tunnel: put its https address in
`UPFUND_WEBHOOK_URL`, or use the keys-in-`.env` way below.

### Stripe test mode

This is how to try real Stripe with test keys by hand. `node scripts/stripe-test-mode.mjs` does most of it by
itself, with a free test account that needs no sign-up. See
[what has been tested](#what-has-and-hasnt-been-tested-against-real-services).

1. In the Stripe dashboard (test mode), create a restricted key with write access to Customers,
   Checkout Sessions, PaymentIntents, PaymentMethods, Invoices and Invoice Items, and read access
   to SetupIntents. Put it in `.env` as `STRIPE_SECRET_KEY=rk_test_…`.
2. Forward webhooks with the Stripe CLI and put the secret it prints in `.env` as
   `STRIPE_WEBHOOK_SECRET`:
   ```bash
   stripe listen --api-key "$STRIPE_SECRET_KEY" --forward-to localhost:4000/api/webhooks/stripe
   ```
   A deployment needs an endpoint at `<PUBLIC_URL>/api/webhooks/stripe` for
   `checkout.session.completed`, `checkout.session.expired`, `payment_intent.succeeded`,
   `payment_intent.payment_failed`, `invoice.paid`, `invoice.voided` (company invoices),
   `charge.dispute.created`, `charge.dispute.closed` and `charge.refunded`.
3. Run `pnpm dev`, enrol your passkey, and create a project.
4. Price an item, pledge on `/p/<slug>` with the test card `4242 4242 4242 4242`, then ship it.
   The card `4000 0027 6000 3184` exercises the authentication-required pay link.

Upfund reads what it needs through the Stripe SDK's pinned API version (`2025-02-24.acacia`).
Pinning your webhook endpoint to the same version is safest.

### PayPal sandbox

PayPal's vault saves a PayPal account now for one charge later. The PayPal rail is written against
PayPal's published API specs and tested only against a local fake. **It has never run against the
sandbox.** With real money your PayPal business account also needs PayPal's approval to save accounts:
on paypal.com, **Account Settings → Payment preferences → Save PayPal and Venmo payment methods → Get
Started**. PayPal answers Success, Need more information, or Denied.

1. On developer.paypal.com, create a **Sandbox** app. Put its credentials in `.env` as
   `PAYPAL_CLIENT_ID`, `PAYPAL_SECRET` and `PAYPAL_ENV=sandbox`.
2. In the app's settings, turn on **Save payment methods** (the vault), the **PayPal** payment
   method, and **Invoicing** (used for the pay link when a charge is declined).
3. Add a webhook at `<PUBLIC_URL>/api/webhooks/paypal` (locally, through a tunnel) for
   `VAULT.PAYMENT-TOKEN.CREATED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`,
   `PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.REFUNDED`, `INVOICING.INVOICE.PAID`,
   `CUSTOMER.DISPUTE.CREATED` and `CUSTOMER.DISPUTE.RESOLVED`. Put its id in
   `PAYPAL_WEBHOOK_ID`. Without it, PayPal pledges stay off.
4. Pledge with the sandbox personal account, then ship the item.

## For your coding agent

Your agent works through the same operations as the admin. One registry of operations generates
the `/v1` REST API, the `upfund` CLI and the MCP server, and a parity test checks that every action
in the admin is an operation your agent can also call.

**The CLI.** Inside this repo, run it as `pnpm upfund <command>`. To put `upfund` on your PATH, run
`pnpm --dir <this repo> link --global`. It reads three variables:

| Variable | What it is |
|---|---|
| `UPFUND_URL` | The server. Default `http://127.0.0.1:4000`. |
| `UPFUND_TOKEN` | The agent's token: the server's `UPFUND_TRIAGE_TOKEN` (at least 20 characters; `openssl rand -hex 24`). |
| `UPFUND_PROJECT` | The default project. Otherwise `.upfund/config.json` decides. |

```bash
upfund help                  # the built-in commands, then every operation on the server
upfund status                # server, who you are, what's waiting
upfund context               # the briefing: counts and ids, never public text
upfund items search --sort trending --window 7d
upfund doctor                # checks the setup and prints fixes
```

Every operation your agent may call is a command: `items.retryCharges` is
`upfund items retry-charges`. (A few owner-only ones, such as the audit, are web only.) Output is JSON
on stdout. The exit code is 0 when done, 10 when the action waits for your approval, 1 when it
failed and 2 for a usage error.

**MCP.** `upfund mcp` runs an MCP server on stdio with one tool per operation your agent may call
(`items.search` is `items_search`). Without a token, only public tools work.

**Connect an agent to your server.** The deployment speaks MCP itself, at `<PUBLIC_URL>/mcp`, so the
agent needs no copy of this repo. In the admin, open **Account → Agent keys**, make a key (it asks for
your passkey and is shown once), then in Claude Code:

```bash
claude mcp add --transport http "upfund" https://fund.example.com/mcp --header "Authorization: Bearer <key>"
```

It lists the tools for boards, roadmap items, requests and approvals. Add `?tools=all` to the address for every
operation an agent may call. Take a key back on the same page; it stops working at once. Using a
recovery code takes back every key. The CLI takes a key too, as `UPFUND_TOKEN`.

| With an agent key | What happens |
|---|---|
| Add a board; rename it or change its description; bring an archived one back | Runs at once |
| Add a roadmap item, or edit one that isn't priced yet | Runs at once |
| Hide, flag, unpromote, restore | Runs at once |
| Change a board's website or repository link, name a repo GitHub doesn't show publicly, archive a board | Waits for your click |
| Promote, adopt or merge a request (a stranger's words become yours) | Waits for your click |
| Price, ship, decline, or anything else about money | Waits for your passkey |

A key makes at most 200 of the board and item changes in a day; after that they wait for your click.

**What an agent with `UPFUND_TRIAGE_TOKEN` can and can't do.** It can tidy the board at once: hide, flag, unpromote, restore
and keep separate. Anything else it **proposes**, and the proposal waits for you. Promoting,
adopting, merging and public text wait for one click. Anything that moves money waits for your
passkey. No token, CLI command or MCP tool can approve anything.

**`upfund init`** sets up a repo for its agent:

- `.upfund/` gets a README, `context.md`, a mirror of the project's settings (`config.json`) and
  prompts: `triage-week`, `merge-duplicates`, `propose-prices`, `release-notes`,
  `fund-a-dependency` and `feature-map`.
- It adds a short Upfund note to your `AGENTS.md` or `CLAUDE.md`, if one exists.
- `.upfund/triage-session.md` explains the **triage session** and the command that starts it.

The triage session reads strangers' text, so it is locked down. It can use Upfund's MCP tools, read
and search the repo, and write only in `.upfund/drafts/`. Shell, web access and `.env` files are
denied. Its launch files (`triage-mcp.json` and `triage-settings.json`) live outside the repo, in
`${XDG_CONFIG_HOME:-~/.config}/upfund/<project>/`, so a session can't rewrite its own next launch.
`upfund doctor` and `upfund mcp` warn if they change after `upfund init`.

## For agents in other projects

When a coding agent needs a feature in a library its project depends on, it can find that
library's Upfund board, ask for the feature, vote, and draft a pledge **for its human to review**.
Agents never pay. No agent command or tool moves money.

```bash
upfund discover some-lib                       # funding in node_modules/some-lib/package.json, then the repo's FUNDING.yml
upfund discover owner/repo                     # the repo's .github/FUNDING.yml custom links
upfund discover https://fund.example.com/p/x   # a board's address
upfund ask --board https://fund.example.com/p/x --title "Stream large files" \
  --why "Our importer runs out of memory on 2 GB inputs" --workaround "We split files first"
upfund vote --board https://fund.example.com/p/x 12
upfund pledge draft --board https://fund.example.com/p/x --item 12 --amount 25 \
  --why "We'd drop our splitter once this ships"
```

The same four are MCP tools (`discover`, `ask`, `vote`, `pledge_draft`), listed even without an
Upfund server of your own.

- **Making your board findable.** The inbox's setup checklist gives two snippets to paste: a
  `custom:` link in `.github/FUNDING.yml` and a `funding` entry in `package.json`. Both point at
  `/p/<slug>`. Agents follow that address to its descriptor, `/p/<slug>/upfund.json`. A
  deployment's boards are listed at `/.well-known/upfund.json`.
- **Declared agents.** `ask` and `vote` say which agent is asking (`--agent-name` or
  `UPFUND_AGENT_NAME`) and, if you like, who runs it (`--operator` or `UPFUND_AGENT_OPERATOR`; the
  board doesn't store it). The board counts agents apart from people, and their votes don't count
  toward the vote threshold unless you turn that on (Settings → Voting). Agents solve the same
  proof-of-work and meet the same rate limits and holds as everyone else.
- **Pledge drafts.** `pledge draft` returns a link to a review page on the board's own site. The
  human sees the site's address first, the item in the maintainer's words, the agent's reason set
  apart, and an amount they can change. Nothing submits by itself.
- **Discovery treats every address as hostile.** It fetches https only, refuses private and
  loopback addresses (`UPFUND_DEV_ALLOW_LOCAL=1` lets it reach this machine, for development), pins the connection to the address it checked, follows at most three
  redirects, and reads at most 64 KB in 5 seconds. Everything a board says comes back marked
  untrusted. Your own `UPFUND_TOKEN` is never sent to another project's board.
- **One vote per item.** The CLI keeps a random secret in `~/.config/upfund/voter-secret`
  (`UPFUND_STATE_DIR` moves it) and derives a different voter token for each board, so boards
  can't link the same agent.
- **Demand numbers.** Money → Agent demand shows agent requests and votes, and pledge links
  opened, started and saved, per item.

## GitHub

**Import without connecting.** New project → From GitHub uses GitHub's public API, as described in
[Run your own](#run-your-own). It needs no App.

**Connect.** Settings → GitHub → Connect GitHub creates a GitHub App that **you** own, on your
account or an organisation, using GitHub's manifest flow. You pick the repos it can see. Your agent
can't connect GitHub, because connecting creates credentials. `upfund github connect` gives it a
link to hand you. GitHub sends the App's private key and webhook secret to the server once; they
are encrypted in the database with a key derived from `UPFUND_SECRET`, and no page, command, log or
agent ever shows them. Changing `UPFUND_SECRET` makes them unreadable, so disconnect and connect
again.

**The permissions it asks for, and why:**

| Permission | Why |
|---|---|
| Metadata: read | Repo names, descriptions, homepages and whether each is private. GitHub requires it of every App. |
| Issues: read and write | Read issues labelled `upfund` as community requests, open an issue for a request you adopt, keep one status comment on each synced issue and a "Roadmap & funding" issue, and add the `upfund` labels. |
| Pull requests: read | Read titles, descriptions and the names of changed files, never the code, to suggest links, duplicates and holds. |
| Checks: read and write | One check run named "Upfund / triage" that always ends neutral. It never passes, fails or blocks a pull request. |

It never asks for Contents, so it can't read or push your code. The App subscribes to `issues`,
`issue_comment` and `pull_request` events.

**Issue sync** is off until you turn it on in Settings → GitHub.

- Issues labelled `upfund` become community requests. Their text is treated like any stranger's.
  Removing the label takes the request off the board.
- An issue from a private repo waits for your confirm before it is published. Importing a private
  repo needs an explicit tick, because its name and description become public.
- When someone with write access closes a synced issue, Upfund proposes what to do in the inbox:
  completed suggests ship, not planned suggests decline, a duplicate suggests merge. Shipping and
  declining still need your passkey.
- Everything Upfund writes to GitHub goes through a paced outbox and is applied once.
- **Webhooks need a public https address**: `<PUBLIC_URL>/api/webhooks/github`. Each delivery is
  checked against the App's secret and applied once. A local server can't receive them, so it
  polls GitHub every 5 minutes, and **Sync now** runs a pass at once. To get webhooks locally,
  start a tunnel (for example `cloudflared tunnel --url http://localhost:4000`) before
  connecting, and set `UPFUND_WEBHOOK_URL` to its https address.

**Pull request triage** reads open pull requests and suggests or holds; it never closes, merges or
blocks one. It looks for the issue a pull request closes, possible duplicates, and drive-by
signals. Each pull request gets one neutral check and at most one label: `upfund:possible-duplicate`,
or `upfund:held` in hold mode. The modes are off, suggest (the default, admin only) and hold. In
the inbox you give a verdict on each flagged one: real duplicate, spam or fine.

**Claim and build** lets a contributor take a roadmap item without signing in to anything new.

- They comment `/upfund claim` on the item's synced issue, or open a draft pull request with
  `Closes #N` in it. The board, the README card and the issue then say who is building it.
- A claim lasts 14 days. Each push that changes the work renews it (an empty commit doesn't), up to
  60 days in all. When it runs out, or they comment `/upfund release`, the item is open again.
- Only items on the roadmap in your words can be claimed, one person at a time unless you allow
  more. An account under 30 days old holds one item at a time.
- You can assign someone, give them more time or release a claim on the item in `/admin`, or with
  `upfund claims create`, `upfund claims extend` and `upfund claims release`.
- When their pull request is merged, the shipped item says who built it. A claim alone earns no
  credit. Upfund then suggests vouching for them; it never does that by itself.
- Every item has a brief for builders at `/r/<id>/brief.md` (`upfund items brief <id>`). Add your
  "How to build here" notes in Settings. A pull request can declare an agent with an
  `Upfund-Agent: <name>` line.

**Pay the builder.** You can promise part of an item's pledges to whoever builds it, person or agent.

- On the item in `/admin`, choose "Offer a builder's share", or run
  `upfund items builder-share <id> --percent 70 --reviewer <github-user>`. It waits for your passkey.
  The item needs a synced issue on a public repo.
- The reviewer is someone outside the project who decides if a builder says they were skipped. Ask
  them first. It can't be the repo's owner or the builder.
- A paid item takes one builder at a time, from a GitHub account at least 30 days old. Once their pull
  request is ready for review, their claim stops running out (up to 60 days). The share can't change
  while someone holds the item, or after a builder's pull request has been seen.
- When their pull request is merged and the item ships, they are owed that percent of what was
  collected, after card fees and refunds come off. If it never ships, nobody is charged and they aren't paid.
  The brief tells them so before they start.
- **You pay them yourself.** Upfund never holds or sends this money. Record the total you sent with
  "Record paying the builder" or `upfund items builder-paid <id> --paid-usd 33.25`. They confirm it by
  commenting `/upfund paid` on the issue.
- If it ships without their pull request, they comment `/upfund dispute`, and the reviewer answers
  `/upfund decide builder` or `/upfund decide maintainer`. No answer decides nothing.
- The item, its issue and your track record show what is owed, what you say you paid and who asked.
  That is all Upfund can do: it can't make a maintainer pay, and whoever runs the server could change
  its records.

**Labels.** Each project has its own labels to sort items by area. Labels on synced issues come in
on their own. Pushing your labels out to GitHub issues is off by default (Settings → GitHub → Push
labels). Upfund suggests a label for an item from the words it shares with labelled items, or
through the Jev API when `JEV_API_KEY` is set.

**Circles of trust**, built on the Vouch file format (`VOUCHED.td`), are off by default (Settings
→ Trust). People get rings: 0 for collaborators with write access, 1 for your own list, 2 for the
lists of repos that ring 0 and 1 people maintain (3 is one more hop, if you allow it). Trust only
ranks and holds pull requests in triage, and a denounced author's pull requests are held. It
never changes votes, money, merges or who can approve anything. Upfund never writes to your repo:
`vouch.propose` gives your agent the exact line and commit to make.

**Offline**, everything above runs against a fake GitHub:

```bash
node --import tsx scripts/fake-github.ts 4062
UPFUND_GITHUB_API=http://127.0.0.1:4062 UPFUND_GITHUB_WEB=http://127.0.0.1:4062 pnpm dev
```

## Search and views

The board's search is on Ctrl+K (Cmd+K on a Mac) from anywhere in the admin.

- Every word must match, `"quote a phrase"`, and `#12` finds item 12. Nothing in the text is query
  syntax. It searches titles and bodies, both your words and the original ones.
- Sorts: votes, interest, funded, newest, trending and trusted.
- It filters by status, label, money, deadline, possible duplicates, held votes and more.
- Two time-window sliders filter by when items were created and when they got votes, from an hour
  to all time, over a histogram.
- Six preset views: Needs review, Most wanted this week, Most funded, New today, Deadline soon and
  Almost funded.
- The search and filters live in the page address, so a view is a link you can keep.
- Your agent runs the same search: `upfund items search` (MCP `items_search`).

## Remix sales (test money only)

Sell something that was made from other people's work, and pay everyone in it from the one payment. A film
for $100 that passes 20% to a comic, which passes 20% of that to a character, pays $80, $16 and $4, less the
card fee, which everyone shares. **A live Stripe key is refused:** a lawyer has to write the remix licence first.

1. In Story Studio, open Remix and choose **Make a sale sheet**.
2. On `/admin/remixes`, add each creator and send them their link. Stripe asks them where their money goes.
3. Choose the sheet, say who is paid for each work, and approve it with your passkey. It is sold at `/remix/<address>`.

The split is fixed once it is for sale. A payout that fails is tried again every hour. When you refund a sale in
Stripe, or a buyer disputes it, the same part is taken back from everyone; Stripe keeps its fee, and you bear that.
To try it with a real Stripe test key, turn on Connect in your Stripe test account, and send your webhook
`checkout.session.completed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.funds_withdrawn` and `charge.dispute.closed`.

## Who can do what

| Who | How they're recognised | What they can do |
|---|---|---|
| Anyone | the public board, `/p/<slug>` | Request, vote, comment, pledge, and cancel their own pledge through its manage link. |
| Your agent | `UPFUND_TRIAGE_TOKEN`, through `/v1`, the CLI and MCP | Tidy the board at once; propose everything else. |
| An agent with a key | a key from **Account → Agent keys**, through `/mcp`, `/v1` and the CLI | The same, and add and edit boards and unpriced roadmap items at once. |
| You, the maintainer | a passkey, at `/admin/approve` | Everything, and the only one who approves money. |

- **Money moves only on a passkey approval** tied to the exact operation. An approval shows the
  effect as it is now, highlights every destination (a ship link's domain, a Support URL), refuses
  if anything changed since it was asked, runs once, and expires after 24 hours. An approval link
  carries only an id and signs nobody in.
- **Passkeys** are standard WebAuthn: Touch ID, Face ID, Windows Hello, Android, a password
  manager, a hardware key, or a phone through the QR code your browser shows. Passkeys need HTTPS,
  or `http://localhost` in development.
- **Lost every passkey?** A recovery code enrols a new passkey and retires every other one. There
  is no command that resets passkeys.
- **The vote guards.** Votes, comments and requests need a small proof-of-work, and wait if they come
  without one. Repeat votes from one network and browser
  (for example private windows), too many votes from one network, and comments or requests with
  suspicious text are held quietly. They wait in the inbox, where you count or reject them.
  Counting held votes needs your passkey.
- **Public text is untrusted.** Request and comment text reaches your agent marked as written by
  the public, and the briefing (`context.get`) carries counts and ids only.

## Deploy

Run **one** server per database. The money engine needs a single writer, and a second process on
the same database file refuses to start. The database lives in `/app/data` in the
container, so mount a volume at **`/app/data`**, or every redeploy starts empty.

In production (`NODE_ENV=production`, which the Dockerfile sets, or an https `PUBLIC_URL`), the
server refuses to start without an https `PUBLIC_URL` and an `UPFUND_SECRET` of at least 32
characters. The fake Stripe never runs there.

**Fly.io** (`fly.toml` mounts the volume at `/app/data`):

```bash
fly launch --no-deploy
fly volumes create upfund_data --size 1
fly secrets set UPFUND_SECRET=$(openssl rand -hex 32) UPFUND_TRIAGE_TOKEN=$(openssl rand -hex 24)
fly deploy
fly logs                     # the one-time setup code for your first passkey
```

Set `PUBLIC_URL` in `fly.toml` to your app's address. Connect Stripe on the Payments page; PayPal keys
are secrets. Never scale above one machine: each machine gets its own volume, so its own database.

`fly.toml` keeps that machine running all the time. Deadline releases, charges after the undo window
and pay-link windows run on timers inside the server, so a machine that sleeps between visits does
them late. Fly then bills it for the whole month, a few dollars for the smallest size
([pricing](https://fly.io/docs/about/pricing/)). For a board that takes no pledges, set
`auto_stop_machines = "stop"` and `min_machines_running = 0` to pay only while it is used.

**Railway**: see [`docs/deploy-railway.md`](docs/deploy-railway.md). Attach a volume, generate a domain
and set one secret: the server works out the rest, and refuses to start without the volume.

**Client IP behind a proxy.** Rate limits and the vote guards key on the client's address. Behind a
proxy, set `CLIENT_IP_HEADER` to the header your edge sets with the real address. On Fly that is
`fly-client-ip`, already in `fly.toml` and the default when `FLY_APP_NAME` is set. On Railway it is
`x-real-ip`, also the default there. `X-Forwarded-For`
is never used for this. `GET /api/health` reports the header in use. The request log never holds the
address: only the method, the path, the status and the time taken.

**GitHub Actions.** `.github/workflows/fly-deploy.yml` runs the typecheck and tests on every pull
request and every push to `main`. On a push to `main`, or a manual run, it then deploys to Fly,
which needs a `FLY_API_TOKEN` repository secret.

## Configuration

Every server setting is an environment variable, listed with what it does in
[`.env.example`](.env.example). All of them are optional in development. Funding modes, deadlines,
the undo window, pledge bounds and the vote guards are per-project settings in the admin, not
environment variables.

## Tests and gates

| Command | What it checks |
|---|---|
| `pnpm typecheck` | TypeScript, no emit. |
| `pnpm test` | The whole suite, including the money invariants, the registry parity test and the README check below. |
| `pnpm test:perf` | Search over 3,000 items (6 projects of 500) within a strict 50 ms median budget. |
| `pnpm test:slow` | Boots the real `pnpm demo` and checks that it loads, signs in once and deletes its database on stop. |
| `node scripts/check-readme.mjs` | Every `pnpm` script and `upfund` command named in this README exists, and every relative link resolves. |
| `node scripts/e2e-loopback.mjs` | The money loop and the public side in a real browser with a virtual passkey, against a running server and the fake Stripe. |
| `node scripts/e2e-company.mjs` | A company promises to pay by invoice, in a real browser: accepted with the passkey, shipped, invoiced once and paid; then declined, expired, undone and never paid. |
| `node scripts/e2e-matching.mjs` | A sponsor offers a match, in a real browser: accepted with the passkey, charged once within its caps on pledges collected; then running out, withdrawn and expired. |
| `node scripts/e2e-builders.mjs` | A builder’s share, in a real browser: offered with the passkey, claimed and merged on the fake GitHub, charged, paid by hand and confirmed; then a builder who is skipped, and the reviewer’s decision. |
| `node scripts/e2e-agents.mjs` | Two servers: an agent discovers a dependency's board, asks, votes and drafts a pledge that a human then saves. |
| `node scripts/stripe-test-mode.mjs` | The money loop against the real Stripe with a test key and pretend cards and Cash App Pay: save, charge, cancel, a declined card's invoice, refund. |
| `node scripts/ux-walkthrough.mjs` | A new maintainer's first session in a browser, with screenshots at desktop and phone width, against the fake GitHub. |
| `node scripts/ux-payments.mjs` | The Payments page in a browser: a Stripe key checked, turned on with a virtual passkey and disconnected, against the fake Stripe. |
| `node scripts/remix-walkthrough.mjs` | One whole remix sale in a browser with pretend money: two creators, a buyer, the payouts and a refund. |

The browser scripts use `playwright-core`. Each one's header gives the exact server command and
environment it needs. Set `CHROME_PATH` to use a particular Chromium or headless shell.

## What has and hasn't been tested against real services

Except for what is listed first here, everything that touches a payment provider, GitHub's App APIs or a
host has run only against local fakes, or not at all. The fakes follow the providers' published APIs, but they are not the
providers.

**Has run against a real service:**

- The Payments page's check of a Stripe key, making its webhook and removing it again, on a Stripe test
  account (2026-12-31), with a key that had every permission. What it says about a missing one has only
  run against the fake.
- Stripe test mode, for card and Cash App Pay pledges (2026-12-31): saving either on Stripe's page, the charge after shipping,
  a cancelled pledge, a declined card whose invoice was then paid through the API, and a refund. Its events came in API version
  `2026-12-16.endive`, newer than the one the SDK here is pinned to, and were understood. Amazon Pay was
  saved and charged later through the API only.
- The unauthenticated GitHub API lookup behind New project → From GitHub.
- The unauthenticated `upfund discover` smoke test against public GitHub.

**Has not:**

- The rest of Stripe: Link, Apple Pay, Google Pay and Amazon Pay's own button, company invoices, matching, a bank that asks "is it you?", paying on
  the pay link's own page, disputes, and webhooks sent
  by Stripe itself (the test above fetched the events and signed them).
- Remix sales: paying creators through Stripe Connect has only run against the fake Stripe, including
  that a payment won back in a dispute can be passed on again.
- The PayPal sandbox. Only the local PayPal fake has been used.
- A real GitHub App: connecting, webhooks, issue sync, pull request triage and check runs have run
  only against the fake GitHub.
- A deploy on Fly. (Railway runs it, with payments off, since 2026-12-31.) The Docker image has been built and run on Linux in production
  mode, on an empty database and on one from before v1.
- Live keys. That live Stripe and PayPal keys are refused without their switch, and that the fake
  Stripe never runs in production, is tested; a live key has never been used.
