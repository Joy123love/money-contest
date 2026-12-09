# Kasegi 稼ぎ

A two-player side-hustle duel. Each week, both players log ventures and post signals (progress + money earned).

Live: https://joy123love.github.io/money-contest/

## How it works
- Static site on GitHub Pages; all data lives in `data.json` in this repo.
- Anyone can view. To edit, click **入 Enter**, pick your player and type your password. Each player can only change their own column.
- First login uses the default password and must set a new one straight away.
- Saves go through a Cloudflare Worker (`worker/`) that holds the GitHub key as a secret, checks passwords, and only ever writes `data.json`.
- Every save is a commit to `data.json`, so the git history is the full log and any change can be rolled back.

## Worker setup
```
cd worker
npx wrangler login
npx wrangler kv namespace create KASEGI      # put the id in wrangler.toml
npx wrangler secret put GITHUB_TOKEN         # fine-grained, Contents read/write on this repo only
npx wrangler secret put SESSION_SECRET       # any long random string
npx wrangler deploy
```

## Offline / Android app
- Open the site in Chrome on Android → menu ⋮ → **Add to Home screen** (or **Install app**). It opens full-screen like an app.
- The app shell is cached by `sw.js`, so it opens with no signal. The last copy of the data is kept on the phone.
- Changes made offline are queued on the phone and sent automatically when the connection returns (the footer shows how many are waiting).
- **Leave** clears the queued changes and the wallet copy from that phone.
