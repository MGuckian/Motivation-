# VenuCable handover (from the "AV livestream venue app" chat)

## Setup
- **App**: static vanilla-JS app, repo `VenuCable/app` (local remote still says Streamplot/app; it redirects). `build.mjs` bundles + obfuscates, writes `config.<hash>.js` and `site/pay-config.<hash>.js` from build variables, and `_headers` with a strict CSP (no inline scripts). `worker.js` serves app.venucable.com and routes venucable.com to `/site/`. Service worker for offline use.
- **Deploy**: Cloudflare Workers Builds deploys on every push to `main` (Worker "venucable"). Build variables live in Worker → Settings → **Build** → Variables and secrets (not the runtime variables). Changing a variable needs a rebuild: Deployments → Retry build, or push to main (an empty commit is fine).
- **Supabase**: migrations 0001–0013, all run by Mike (0012 presence, 0013 local-only switch). Edge functions: Paddle webhook (deployed as "smooth-action"; handles `subscription.*` only) and paddle-portal (host picked from key; `_sdbx_` = sandbox unless a `PADDLE_ENV` secret is set). Mike plans to move to Supabase Pro.
- **Paddle (LIVE since 9 Oct 2026)**: ID verified; venucable.com approved (app.venucable.com was rejected by the automated review: login wall). The checkout therefore runs on `https://venucable.com/subscribe?plan&org&email&back` → Paddle overlay → back to the app with `?paid=1` → `waitForPayment()`. Default payment link = `https://venucable.com/subscribe` (handles `_ptxn`). Build variables: `VC_PADDLE_CLIENT_TOKEN` (live_), `VC_PADDLE_PRICE_ID` (monthly), `VC_PADDLE_PRICE_ID_YEARLY`; `VC_PADDLE_ENV` deleted. A €0 live end-to-end test passed (checkout → webhook created/activated → account active). Lessons: the stale sandbox env var caused "Something went wrong"; the monthly/yearly price IDs had been swapped.
- **Email**: Resend sends sign-up codes from the verified subdomain **mail.venucable.com** (free plan: 1 domain, 100/day). Receiving: Cloudflare Email Routing forwards support@ and mike@venucable.com to Mike's Gmail. Sending as mike@venucable.com: **Brevo** free SMTP (domain verified via DKIM; SPF left unchanged, since Brevo uses its own return path) → Gmail "Send mail as" via `smtp-relay.brevo.com:587` TLS. Kept separate so personal mail can't use up the sign-up-code quota.
- **venucable.ie**: registered at Register365, which includes free email and web forwarding. Plan: forward to https://venucable.com (301, not framed). Check that https://venucable.ie works; if the https forward fails, move its DNS to Cloudflare and use a redirect rule.

## Testing
- Test stand-in for the cloud backend is `scratchpad/cloudtest/mock.js`, in the old chat's scratchpad (not in the repo). App tests t4–t59 and cloud tests c1–c18; dev servers on 8767 (repo) and 8768 (dist).
- Database tests: `PGHOST=/tmp PGPORT=54329 PGUSER=postgres sh supabase/tests/run.sh`.
- Manual PDF: `docs/manual/build-manual.mjs` (needs playwright symlinked, plus poppler and ImageMagick).
- Other sessions push to main at the same time: always pull/rebase first, and compare test failures against the code without your changes.

## Mike's preferences / decisions
- Short, straight answers; no shortcuts unless it is genuinely the best way. Live companies are testing: **don't break anything**. Validate before every push.
- Prices are private: who can see them is set per member. Removed members' local data is wiped, view-only accounts can't print, and offline use is limited to 30 days.
- Company-wide "keep plans on our own computers" switch (owner only, reversible). There is one "+ New plan" button: it saves to the computer when the switch is on, and to the company otherwise.
- Never put a model name in commits or the repo.

## Open / half-done
- Test subscription: monthly, cancelled at period end, so it should switch off itself around 9 Nov 2026. Check then that the webhook delivered `subscription.canceled`. Archive the 100% discount if not done yet. Delete test companies.
- Gmail "Send mail as" through Brevo: Mike was setting it up; confirm it works with a test sent to an outside address (and that it doesn't land in spam).
- venucable.ie forwarding and email: not yet confirmed.
- Companion module: submitted to the Bitfocus portal and waiting for approval. Once the repo invite arrives: push `companion-module/`, tag v1.3.1, then submit the version in the portal.
- Mike's own to-dos: Supabase Pro; solicitor review (updated privacy policy, printing removed for view-only accounts, Terms notice period).
- Known: the phone top bar still overflows at 320px wide (accepted).
