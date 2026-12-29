# Push

A no-nonsense motivation app for two specific moments: when a craving hits, and when you need to get to the gym.

No backend, no accounts, no tracking — everything (your "why", streaks, badges) is stored in your browser's `localStorage`.

## Run it

Just open `index.html` in a browser, or serve the folder:

```
python3 -m http.server 8000
```

Then visit `http://localhost:8000`. On your phone, open it in the browser and use "Add to Home Screen" so it behaves like an app.

## What it does

- **Set your why** — one honest sentence about why you're doing this. It gets shown back to you at your weakest moments.
- **"I'm craving junk food"** — a random hard-truth quote, a concrete tip (drink water, brush teeth, walk away), and a 90-second timer to just wait it out.
- **"I need to work out"** — same idea, aimed at getting you moving: a quote, a tip to lower the barrier to starting, and a 10-minute "just start" timer.
- **Streaks** — separate streaks for workouts and clean eating, computed from your logged days.
- **Badges** — small wins (3/7/30-day streaks, cravings resisted, workouts logged) to keep it a little bit game-like.

## Form check (`form/`)

Analyses a side-on video of a dumbbell curl set: skeleton overlay, a live panel that fills in as the video plays (phase, angles, hand height and speed, eight checks per rep), rep count, a score per rep and tips. Speed and centimetres need your height, which stays in the browser.

- **Private by construction.** Pose tracking (MediaPipe, self-hosted in `form/lib/`) runs on the phone. The page's Content-Security-Policy blocks requests to any other site.
- **MediaPipe is pinned to 0.10.21.** Newer releases (seen in 1.3.0) send usage metrics to Google.
- **Every angle carries a ± margin.** A check only passes or fails if the target is outside it; otherwise it's "too close" and the score is a range. The assumptions and targets are at the top of `form/analysis.js`.
- Tests: `node --test form/test/*.test.mjs`

The page must be served over HTTP(S), not opened as a file.

## Deploying for free

Push this repo to GitHub and enable GitHub Pages (Settings → Pages → deploy from `main`) — it's static files, so no build step needed.
