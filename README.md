# Dare to Serve — Campaign System (v3)

Bank of Abyssinia · Head Office → District → Branch. Per-officer tracking,
ranking at every level, weekly/monthly reports with Excel & PDF export, and a
clear two-number progress display.

## What's in v3 (vs v2)
- **Two percentages everywhere** — every dashboard headline and league table shows:
  - **Achieved** = actual ÷ **full** campaign target (always grounded; never misleading).
  - **Pace** = actual ÷ **cumulative plan to date** (≥100% = ahead of schedule), with an
    "ahead / on track / behind" tag. League tables rank by Pace; Achieved shown alongside.
- **District CSV upload hardened** — targets typed with thousand separators
  (e.g. `180,000,000`) or an `ETB` prefix now import correctly instead of being
  silently truncated. Handles Excel quirks (BOM, CRLF, quoted commas, blank rows).

## Carried over from v2
- Per-officer daily data entry; branches rank officers, districts rank branches +
  officers + support-officer groups, HO ranks districts + branches + officers.
- KPIs: Deposit 35%, New Accounts (>1,000 Birr) 20%, Deposit from Referral (ETB) 15%,
  HVC 12%, School Fee 10%, Field Visits 8%. Referral target = 10% of deposit plan.
- Structured field visits (account, customer, expected outcome, expected date).
- Weekly & monthly reports at all levels, exportable to **Excel & PDF** (share via
  email or Telegram). Daily report option too.
- Simple passwords; no "demo/sample" wording.

## Deploy on Render (free tier)
1. Put these files in a GitHub repo (keep `lib/` and `public/` as folders; `server.js`,
   `package.json`, `railway.json` at the top).
2. render.com → **New + → PostgreSQL** (Free). When Available, copy the **Internal Database URL**.
3. **New + → Web Service** → pick the repo. Settings:
   - Language: **Node** · Region: **same as the database**
   - Build Command: `npm install` · Start Command: `npm start` · Plan: **Free**
   - Environment variables:
     - `DATABASE_URL` = the Internal Database URL
     - `SESSION_SECRET` = any long random string
4. Create. It auto-seeds on first boot; open the generated URL.
   (If the repo is in a subfolder, set **Root Directory** to that folder.)

> Also deployable on Railway: New Project → Deploy from GitHub → add PostgreSQL →
> connect `DATABASE_URL` + add `SESSION_SECRET` → Generate Domain. (`railway.json` included.)

### Passwords (override via env vars before sharing)
- Head Office: `BoA-HO-2026`  (env `HO_PASSWORD`)
- District: `BoA-District-<id>` e.g. `BoA-District-east_addis`  (env `DISTRICT_PASSWORD` = base)
- Branch: `BoA-Branch-2026`  (env `BRANCH_PASSWORD`)

To change: set the env vars, redeploy, then visit `/api/seed?reset=1` once.
NB: `reset=1` also resets KPI weights to defaults — don't run it after tuning KPIs.

## District: setting branch targets
Set Targets tab → **Download Template** (lists your branches) → fill columns
**Branch, Type, SupportOfficer, Deposit, Accounts, HVC, SchoolFee, Visits** → upload →
review preview → **Apply Targets**. Deposit-from-Referral target auto-sets to 10% of Deposit.
Numbers with commas (e.g. 180,000,000) are fine.

## Honest limits
- **NB on deposits:** Deposit & Deposit-from-Referral are meant to count only amounts
  from accounts opened during the campaign — stated in the UI, relies on correct entry.
- **Sample branches** loaded; all 979 needs a full branch list.
- **Excel/PDF export** loads libraries from a CDN, so exporting needs internet (any web user has it).
- Prototype-grade shared passwords; real production needs individual logins/SSO, audit,
  and bank IT/Security sign-off.
- Tested end-to-end against a real Express server + real SQL (per-officer entry, ranking,
  dual %, reports, CSV upload incl. comma numbers). Confirm once on your host after deploy.
