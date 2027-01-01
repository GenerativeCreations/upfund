# Security

## Report a problem

Please report a security problem privately, not in a public issue, pull request or board request. On
this repository's GitHub page, open **Security → Report a vulnerability**. Say what someone could do
with it and the steps that show it, against your own copy. Please don't test on a server that isn't
yours.

Fixes go into the newest version only, so keep your copy up to date.

## What to know before you run your own

- Run it behind https with `NODE_ENV=production` (the Docker image sets it). It refuses to start there
  without an https `PUBLIC_URL` and a long `UPFUND_SECRET`.
- Behind a proxy, set `CLIENT_IP_HEADER` to a header your proxy always overwrites. One a visitor can
  write lets them get around the rate limits; none at all makes every visitor share one limit.
- Keep `UPFUND_SECRET` and the database file private, and back the database up somewhere private. It
  holds funders' email addresses, and the Stripe and GitHub keys encrypted with that secret.
- Give your coding agent only `UPFUND_TRIAGE_TOKEN`. It can tidy the board and ask for the rest; it
  can't approve anything.
