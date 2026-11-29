# OD Team Series

The tournament platform for **Orion Drift** team competitions: Meta login, teams with rosters of up to 6, tournament registration, brackets that build themselves, and confirmed results that move winners forward.

- **No dependencies.** Runs on Node.js 22.13+ only, using Node's built-in web server and SQLite. There is no `npm install` step and nothing to keep patched.
- **One process, one database file.** It runs on a small VPS or any host that offers a persistent disk.

---

## 1. Features

| Area | What happens |
|---|---|
| **Meta login** | Uses Meta Quest **Account Linking** (`auth.oculus.com` → `graph.oculus.com`), Meta's official OAuth for Quest accounts. The player's Meta Quest username (`alias`) becomes their name on the site, and it updates each time they log in. |
| **Teams** | Any logged-in player can create a team and becomes its captain. Each player can be on one team at a time. Names and tags are unique. |
| **Rosters** | Captains invite players by Meta username (with autocomplete). A team holds at most 6 players. Captains can remove players, hand over the captaincy or disband the team. A player who hasn't been knocked out of a live tournament can't be removed or added. |
| **Registration** | Captains register while registration is open. The site checks the minimum roster size and the team limit, and captains can withdraw before registration closes. |
| **Admin control** | Only the owner and admins can create, edit, publish, cancel or delete tournaments. Only the owner can make or remove admins. Every admin action goes in an audit log. |
| **Automatic brackets** | When the closing time passes, a background job (every 30 s) drops teams below the minimum roster, saves each roster for history, and seeds the teams. Seeding is a cryptographically random draw by default, or registration order, or manual seeds. It then builds a single-elimination bracket. If the team count isn't a power of two, the top seeds get byes, so no match is ever bye-against-bye. |
| **Results** | Either captain reports the series score. The other captain confirms it (or enters the same score), and the winner moves on automatically. If the scores differ, or a captain presses Dispute, the match is flagged for an admin, who can set or override any result. Scores must be valid for the match format (best of 1, 3, 5 or 7; the final can use a different one). |
| **Profiles** | Each profile shows the Meta username, current team, tournament history (team, final placing, captain flag), titles and best finish. |

Security: sessions are stored in the database as hashed tokens in an httpOnly cookie. Every form is protected against forged requests (CSRF), cross-site POSTs are blocked, and there's a strict Content-Security-Policy, rate limiting and parameterised SQL throughout.

---

## 2. Set up Meta login (one-time)

1. Go to the **Meta Horizon Developer Dashboard** (developers.meta.com/horizon) and create an organisation if you don't have one. Then create an app (any Quest app type is fine).
2. **App ID and secret:** your app → *Development → API → App Credentials*. Viewing the secret needs an admin account.
3. **Organisation ID:** shown in the dashboard for your organisation/team.
4. **Register the login URL:** *Team → SSO* → enter `https://YOUR-DOMAIN/auth/meta/callback` → Submit. It must match `BASE_URL` + `/auth/meta/callback` exactly.
5. Put those three values in `.env` (see below).

How the flow works: the player is sent to `https://auth.oculus.com/sso/?redirect_uri=…&organization_id=…`. Meta sends them back to `/auth/meta/callback#<base64 JSON with code and org_scoped_id>`. The page passes that to the server, which calls `POST graph.oculus.com/sso_authorize_code` and then `GET graph.oculus.com/me?fields=id,alias`. The site never sees passwords or emails.

> Meta blocks Account Linking for users under 13, and the site shows a clear error when that happens.

---

## 3. Run it

```bash
cp .env.example .env        # fill in BASE_URL + META_* values
npm start                   # http://localhost:3000
```

**Make yourself the owner:** log in once with Meta, then either
- run `npm run make-owner -- "YourMetaUsername"`, **or**
- copy your Meta ID from *Admin → Users* (or from the database) into `OWNER_META_IDS` and restart.

Owners can promote other admins from **Admin → Users & roles**.

### Local testing without Meta
```bash
DEV_LOGIN=true npm start                                   # adds a username-only test login (never works in production)
DATABASE_PATH=./data/demo.sqlite npm run seed:demo         # optional demo teams/tournaments (login as "ODAdmin")
npm test                                                   # unit + end-to-end tests
```

---

## 4. Deploy

Any host with **Node 22.13+, HTTPS and a persistent disk**:

- **VPS (recommended):** `git clone`, add `.env`, then run `npm start` under systemd or pm2, with Caddy or nginx in front for HTTPS. Back up the `data/` folder.
- **Docker:** `docker build -t odts . && docker run -d -p 3000:3000 -v odts-data:/data --env-file .env odts`
- **Render:** the repo includes `render.yaml`. In Render choose **New → Blueprint**, pick the repo, and fill in the Meta values. It pins Node 22, sets the start command, and attaches a 1 GB disk at `/var/data` for the database. Render fills in `BASE_URL` automatically from your `.onrender.com` address. ⚠ Render's **free** plan has no persistent disk, so the database would be wiped on every restart or redeploy. The disk needs the paid Starter plan.
- **Railway / Fly.io:** deploy the repo, attach a volume mounted at `/data`, and set `DATABASE_PATH=/data/odts.sqlite` plus the env vars.

### Uploading to GitHub
Unzip the project and upload **everything inside it, folders included**: `src/`, `public/`, `scripts/`, `test/`, plus `server.js`, `package.json`, `render.yaml`, `.node-version` and the other files. On GitHub's website use **Add file → Upload files** and drag the folders in, not just the files. Your repository's top level should show `server.js` and `package.json` side by side with `src/` and `public/`. If anything is missing, the server stops at startup and lists the missing files in the deploy log.

Set `NODE_ENV=production` and an `https://` `BASE_URL`, which makes cookies Secure. Behind a proxy, the site reads the client IP from `X-Forwarded-For`, which it uses for rate limiting.

Run **one instance only.** SQLite plus the built-in scheduler are designed for a single process, which is plenty for community-scale tournaments. Backup: copy the `.sqlite` file, or run `sqlite3 odts.sqlite ".backup backup.sqlite"`.

---

## 5. Running a tournament

1. **Admin → New tournament:** fill in the name, schedule (entered in your local time), max teams, minimum roster, match format (best of N), seeding method, description and rules. It's saved as a **draft**, which players can't see.
2. **Publish.** Teams can register once the opening time arrives and until the closing time.
3. At the closing time the bracket is **generated automatically**. You can also press **Close registration & generate bracket** to do it early.
   - If fewer than 2 eligible teams are left, nothing is generated and the tournament is flagged on the dashboard. Push the closing time back or cancel.
4. Captains report their matches and their opponents confirm. Disputes and results left unconfirmed for 2+ hours show under **Needs a decision**.
5. When the Grand Final is confirmed, the tournament is marked completed and placements (Champion, Runner-up, 3rd–4th…) are saved to team and player histories.

Fixing mistakes: an admin can override a match result, or reset a match, as long as the next match hasn't been played. **Reset bracket** wipes every match but keeps the registrations.

---

## 6. Project layout

```
server.js                 HTTP server, sessions, CSRF, errors, scheduler
src/config.js             env config
src/db.js                 SQLite schema + migrations
src/auth.js               sessions, Meta Account Linking, guards, audit log
src/services/bracket.js   seeding / bracket maths (pure, unit-tested)
src/services/teams.js     teams, rosters, invites
src/services/tournaments.js  tournaments, registration, generation, results
src/routes/*.js           pages + actions (auth, public, teams, matches, admin)
src/views/*.js            HTML templates (auto-escaped)
public/                   CSS, JS, brand images from the OD Team Series logo
test/                     node:test suites (bracket maths + full HTTP lifecycle)
```

**Ideas for later:** double elimination, Discord notifications, check-in windows, team logos and match screenshots. The schema already has a `format` column ready for extra bracket types.
