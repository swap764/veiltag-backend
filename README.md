# Veil Tag Backend

Node.js + Express + PostgreSQL backend for Veil Tag (Gorilla Tag Halloween 2023 project).

What it does:

- **Admin panel** at `/admin` — password protected. The password is stored only as a scrypt hash in
  the `ADMIN_PASSWORD_HASH` environment variable (never in source code). With it you can:
  - register game builds (version code, version name, **keystore certificate SHA-256**, APK SHA-256, download URL, min version)
  - ban/unban players (by player ID, device ID, or keystore SHA-256)
  - add/remove **moderator player IDs** (only these players can open the in-game mod panel, F7)
  - send **server announcements** (to `*` = all servers, or a specific room name)
- **Game client check** `POST /api/check`:
  - rooted headset / SELinux permissive / su binary → **permanent ban**, reason "cheating"
  - signing keystore SHA-256 not matching any uploaded build → **permanent ban**, reason "cheating"
    (entitlement check)
  - old version → `outdated: true` with an "update your game" message
  - otherwise returns `ok: true`, whether the player is a moderator (`isMod` + `modToken`), and active announcements
- **Ban message** sent to the game:
  `You have been banned for cheating.` + `If you think this was false, join the discord: discord.gg/PraCB7RQxH`
- **Moderator API**: `POST /api/mod/ban`, `POST /api/mod/announce`
- **Announcements**: `GET /api/announcements?server=<room>` (used by the in-game ticker)
- **Music resolver**: `GET /api/music/resolve?url=<youtube link>` (used by the Stump music player)

## Run locally (quick test)

```bash
cd Backend
npm install
copy .env.example .env
npm start
# open http://localhost:3000/admin
```

Without `DATABASE_URL` it uses in-memory storage (fine for testing, data resets on restart).

## Deploy always-on (Render — free tier works)

1. Create an account on Render: https://index.trygravity.com/go/291d47fb-c47c-49c7-8b0c-9dc65760ecb0
2. Push this `Backend` folder to a GitHub repo (or use Render's "Public Git repo").
3. In Render: **New → PostgreSQL** (free plan). Name it `veiltag-db`. Copy its **Internal Database URL**.
4. **New → Web Service** → connect the repo, root directory `Backend`:
   - Build command: `npm install`
   - Start command: `npm start`
   - Add environment variables (Environment tab):
     - `DATABASE_URL` = the Internal Database URL from step 3
     - `JWT_SECRET` = any long random string
     - `ADMIN_PASSWORD_HASH` = value from `.env.example` (already generated for your password)
     - `DISCORD_INVITE` = `discord.gg/PraCB7RQxH`
     - optional `PGSSL` = leave unset (Render needs SSL; the server enables it automatically)
5. Wait for deploy → your base URL is `https://<service-name>.onrender.com`.
   - Admin panel: `https://<service-name>.onrender.com/admin`
   - Game backend URL: `https://<service-name>.onrender.com`
6. Tables are created automatically on first start.

## Hook up the game

1. Open the Unity scene, select the **ModSystem** object.
2. Set `Backend Url` to `https://<service-name>.onrender.com` (no trailing slash).
3. `Backend Fail Open` = ON (game keeps working if the backend is unreachable; turn OFF once everything is live).
4. Rebuild the APK/AAB and upload it.

## Getting the keystore SHA-256 for the admin panel

The game sends the SHA-256 fingerprint of the app's signing certificate (what `keytool` prints as
"SHA256:"). The same value as the build's signing keystore:

```bash
keytool -list -v -keystore your-release.keystore -alias youralias | findstr SHA256
```

or for an existing APK:

```bash
apksigner verify --print-certs your-app.apk
```

Paste the 64 hex characters (colons optional, server lowercases them) into the admin panel's
**Keystore certificate SHA-256** field together with the **Version code** from
`Player Settings → Android → Other Settings → Bundle Version Code` (in Unity 2022: `Bundle Version`
and `Bundle Version Code` in the Android section).

## API summary

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/admin/login` | password | get admin token |
| GET/POST/DELETE | `/api/admin/builds` | admin | list / register / delete builds |
| GET/POST/DELETE | `/api/admin/bans` | admin | list / create / remove bans |
| GET/POST/DELETE | `/api/admin/mods` | admin | list / add / remove moderators |
| GET/POST/DELETE | `/api/admin/announcements` | admin | list / send / delete announcements |
| POST | `/api/check` | none | game client anti-cheat + entitlement check |
| GET | `/api/announcements?server=` | none | announcements for a server |
| GET | `/api/mod/status?playerId=` | none | is player a mod |
| POST | `/api/mod/ban` | mod token | ban a player |
| POST | `/api/mod/announce` | mod token | send announcement |
| GET | `/api/music/resolve?url=` | none | resolve YouTube link to audio stream |
