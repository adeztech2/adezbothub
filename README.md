# ADEZ BOT HUB — built by Arnold Adez
Node + Express + Postgres + Paystack. Bots run **on your own server** (no Heroku): the hub clones the bot's GitHub repo,
runs `npm install`, then starts it with `npm start` (or `node <main>`) inside the sandbox from your host project.

## Super admin
The **first account that registers becomes the Super Admin** (the login page tells you this while no accounts exist).
- Super admin: everything, plus make/remove admins and block users.
- Admins: add/edit bots, give coins, stop/delete any bot.
- Everyone else: buy coins, deploy bots.
Register your own account right after the first deploy so nobody else gets there first.

## Setup (Render)
1. Create a Render **Postgres**, copy its Internal Database URL into `DATABASE_URL`.
2. Set env vars from `.env.example` (`JWT_SECRET`, `BASE_URL`, `PAYSTACK_SECRET`, ...). Build: `npm install`, Start: `npm start`.
3. Open the site and register: that account is the super admin.
4. Paystack dashboard → Settings → Webhooks → `https://YOUR_SITE/api/pay/webhook`
5. Admin → add a bot (GitHub repo, picture URL, cost, pair link). Users pick it, the hub reads env keys from the repo's `app.json` / `.env.example`, they fill values, and it deploys.

## How bots run
- Each bot runs in its own process namespace; platform secrets (DB, JWT, Paystack) are never passed to bots.
- Crashed bots restart automatically (gives up after 5 crashes in 10 minutes). Users can view logs, stop, start, redeploy and delete.
- Coins are refunded automatically if the first build fails.
- On a server restart all bots are rebuilt from GitHub (Render wipes local files).
- Check the start-up log for `Sandbox: ON`. If it says `SANDBOX OFF`, the host does not allow namespaces and bots are not isolated from each other.
- Capacity: every running bot uses RAM on this server (`BOT_MEMORY_MB` each). Size your plan for the bots you expect, or lower `MAX_BOTS_PER_USER`.
- Only Node.js bots (with a `package.json`) are supported.

Requires a long-running Node 20+ host with `git` available (Render, Railway, VPS). Not Vercel/Workers.
