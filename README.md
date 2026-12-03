# scrible — typing coach + multiplayer races

A Monkeytype-style typing coach with error analytics (live correct/incorrect marking, WPM, accuracy, longest mistake streak, free stretch, saved reports) plus **race rooms** where players type the same text against each other.

## Run it

Needs Node 18+ and nothing else (no `npm install`).

```bash
node server.js
```

- On your computer: http://localhost:8787
- Friends on the same Wi-Fi: open the `same wi-fi` address the server prints

Opening `index.html` as a file still works for solo practice. Racing needs the server.

## Google sign-in

The login page uses "Sign in with Google". It needs an **OAuth Client ID**, not an API key and not a client secret:

1. Go to https://console.cloud.google.com and create or select a project.
2. **Google Auth Platform → Branding:** set the app name (scrible) and your support email. Under **Audience**, pick *External* and add yourself and your friends as test users.
3. **Google Auth Platform → Clients → Create client** (or *APIs & Services → Credentials → Create credentials → OAuth client ID*).
   - Application type: **Web application**
   - Authorized JavaScript origins: `http://localhost:8787` and `http://localhost`
   - Redirect URIs: leave empty
4. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into `google-client-id.txt` next to `server.js`, or run `GOOGLE_CLIENT_ID=... node server.js`.
5. Restart the server. It should print `google sign-in: on`.

Google only allows `http://localhost` or HTTPS origins. That means sign-in works on your own computer, but friends using the `192.168…` Wi-Fi address have to continue as guests until the server is online with HTTPS. Sessions are kept in memory, so restarting the server signs everyone out. "Continue as guest" always works.

## Racing

1. Open **⚔ race**, choose a name and click **create room**.
2. Share the 4-letter code or the invite link (`/?room=ABCD`). Up to 8 players.
3. The host picks the text (10 / 25 / 50 words or a passage) and presses **start race**.
4. Everyone sees the same 3-second countdown, then types the same text. A live track shows each player's progress, WPM and accuracy.

**Who wins:** the highest `score = wpm × (accuracy/100)²`, not just whoever finishes first. Squaring accuracy makes mistakes costly: 110 wpm at 84% scores 77.6, but 90 wpm at 98% scores 86.4. Ties go to fewer errors, then the faster finish. Players who haven't finished when the time limit ends get DNF.

## Prototype limits

- Rooms live in memory, so restarting the server clears them.
- The server trusts the WPM and accuracy each browser reports, so there's no anti-cheat yet.
- Plain `ws://` only. Putting it online needs a host such as Render, Fly.io or Railway, plus HTTPS (`wss://`).

## Live on Vercel

https://scrible-puce.vercel.app

- `public/index.html`: the whole app (vanilla HTML/CSS/JS)
- `api/*.js`: Vercel serverless functions (Node 22) using `lib/auth.js` (Google sign-in, signed session cookies) and `lib/rooms.js` (race rooms)
- On Vercel, rooms use HTTP polling about twice a second, with state stored in **Upstash Redis** (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`, or `KV_REST_API_URL` + `KV_REST_API_TOKEN`). Without them, rooms use per-instance memory and are unreliable.
- Env vars: `SESSION_SECRET` (a long random string), `GOOGLE_CLIENT_ID` (optional; the Google button stays hidden until it's set), plus the Upstash pair.
- `vercel.json` sets `"framework": null` and `outputDirectory: public`. Keep both, or Vercel skips the `/api` functions.
- Deploy: `vercel deploy --prod`
