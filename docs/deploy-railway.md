# Deploy on Railway

Railway builds the bundled `Dockerfile` (Node 24, listening on `0.0.0.0:$PORT`) using
`railway.toml`, which also sets the health check (`GET /api/health`) and the restart policy. The
volume, the replica count and the variables are set in the Railway dashboard: config-as-code
doesn't cover them.

## Steps

Railway already tells the server its address, where its volume is and who is visiting, so there is
one secret to set.

1. Fork [GenerativeCreations/upfund](https://github.com/GenerativeCreations/upfund) on GitHub. In
   Railway, **New Project → Deploy from GitHub repo**, and pick your fork. Its first deploy stops, and
   its log says what is missing: the next three steps.
2. **Attach a volume**: right-click the service → Attach Volume, mount path **`/app/data`**. The
   database lives there. Without it every redeploy would start empty, so the server refuses to start.
3. **Generate a domain**: Settings → Networking, target port **8080**. Using your own domain? Add it
   now, and set `PUBLIC_URL` to it (see below).
4. **Add two variables**, then deploy: `UPFUND_SECRET`, which is 32 or more random characters
   (`openssl rand -hex 32`), and `PORT` = `8080`.
5. **Set up your passkey.** The deploy log prints a link and a one-time setup code. Open the link,
   enter the code, and keep the recovery codes offline.
6. **Take pledges** (when you want to): account menu → **Payments**. Paste a Stripe key, and Upfund
   checks it, makes its webhook and turns pledges on. Nothing to set here and no redeploy.
7. **Connect GitHub** (if you want to): Settings → GitHub. Nothing to set here either.

Keep **one replica**: the money engine needs a single writer on the database file, and a second
process on the same file refuses to start.

Check it from outside with `curl <your address>/api/health`: it shows `"ok":true` and
`"client_ip_header":"x-real-ip"`.

## One-click template

A Railway template does steps 1 to 4 for whoever deploys it. There isn't one yet. To make it, from a
working deployment of the public repository (a template can only build what everyone can read):

1. Project Settings → **Generate Template from Project**.
2. Check the service has its volume at `/app/data` and a public domain on port 8080. Railway's docs
   don't say whether the volume carries over, so look.
3. Variables: `UPFUND_SECRET` = `${{secret(48)}}`, which makes a new one for every deploy, and `PORT` =
   `8080`. **Remove every other variable**, above all `PUBLIC_URL` and any key: a template copies
   what it is given.
4. Deploy it once yourself, into a new project, before publishing it.

## Variables

Set by the Dockerfile, no need to add: `NODE_ENV=production`, `HOST=0.0.0.0`.

**Required.**

| Variable | Value |
|---|---|
| `UPFUND_SECRET` | At least 32 random characters. Signs funders' manage links and encrypts the Stripe and GitHub keys kept here; changing it means connecting both again. |
| `PORT` | `8080`, matching the domain's target port. |

**Worked out from Railway.** Set one only to change it.

| Variable | Without it |
|---|---|
| `PUBLIC_URL` | `https://` and Railway's own `RAILWAY_PUBLIC_DOMAIN`. Set it when you use your own domain, and do it before you enrol a passkey: a passkey works only on the address it was made for. |
| `CLIENT_IP_HEADER` | `x-real-ip`. Railway's edge overwrites a value the visitor sends (checked on 2026-12-31). Don't use `x-forwarded-for`, whose first entry the client can write. |
| `UPFUND_DB_PATH` | `hub.sqlite` on the volume, wherever it is mounted. |

**For your agent.**

Nothing to set: make a key in the admin under **Account → Agent keys**, and the agent connects to
`<your address>/mcp`. The token below is the older way, for an agent that should only propose.

| Variable | Value |
|---|---|
| `UPFUND_TRIAGE_TOKEN` | At least 20 characters: `openssl rand -hex 24`. The agent's Bearer token for `/v1`. It can propose money operations but never approve one. |

**Pledges.** The Payments page connects Stripe without any of these. Setting `STRIPE_SECRET_KEY` here
instead takes over from it. PayPal is set here. With neither, pledges are off.

| Variable | Value |
|---|---|
| `STRIPE_SECRET_KEY` | A restricted key (`rk_test_…`, or live later). |
| `STRIPE_WEBHOOK_SECRET` | The webhook endpoint's signing secret (`whsec_…`). Without it Stripe pledges stay off. |
| `UPFUND_ALLOW_LIVE_STRIPE` | `1` to allow a live Stripe key. Unset, a live key turns Stripe pledges off. |
| `PAYPAL_CLIENT_ID`, `PAYPAL_SECRET` | The PayPal REST app's credentials. |
| `PAYPAL_ENV` | `sandbox` (default) or `live`. |
| `PAYPAL_WEBHOOK_ID` | The PayPal webhook's id. Without it PayPal pledges stay off. |
| `UPFUND_ALLOW_LIVE_PAYPAL` | `1` to allow `PAYPAL_ENV=live`. |
| `PLEDGE_MERCHANT_NAME` | The legal name shown in the consent text (default "the maintainer"). |
| `UPFUND_CONTACT_EMAIL` | Shown on `/privacy`, the page every board links to. |
| `RESEND_API_KEY`, `PLEDGE_EMAIL_FROM` | Both set: funder notices are emailed through Resend. Otherwise `/admin` lists them to send by hand. |

Test and live rails side by side (one test, one live) turn pledges off until they match.

**Optional.**

| Variable | Default | What it does |
|---|---|---|
| `CORS_ORIGINS` | `*` | Comma-separated origins allowed to call the API from a browser. |
| `TRUST_PROXY` | unset | Fastify's `trustProxy` for `X-Forwarded-*` (`true`, or addresses/CIDRs; a number of hops is refused). Only when a proxy you control overwrites `X-Forwarded-For`. |
| `UPFUND_SOURCE_URL` | unset | An https link to this deployment's public source code, shown on the front page. |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW` | `120`, `1 minute` | The global per-client rate limit. |
| `JEV_API_KEY`, `JEV_DAILY_CALLS` | unset, `1000` | A Jev key for the duplicate judge and label suggestions, and its daily call cap. Without a key, label suggestions fall back to shared words. |

Leave `UPFUND_BOOTSTRAP_TOKEN` unset: the setup code in the logs replaces it.

## Redeploys and the writer lease

The running server holds a lease on the database and renews it every 20 seconds. On a normal
redeploy Railway sends SIGTERM; the server finishes in-flight requests, frees the lease and
exits, and the new deployment starts at once. If the old one was killed without freeing it, the
new one logs `not starting: this database is in use by …` and exits; the restart policy in
`railway.toml` retries, and it starts once the lease is a minute old. The health check waits up
to 180 seconds for this.

## Backups

The whole state is the one SQLite file on the volume, `/app/data/hub.sqlite` (with its `-wal`
and `-shm` files beside it). Back up the volume, or
copy the file while the server is stopped.
