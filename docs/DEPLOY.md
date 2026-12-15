# Deploy Budget to Vercel

## Prerequisites

1. [Vercel](https://vercel.com) account
2. [Clerk](https://dashboard.clerk.com) application (production keys)
3. [Plaid](https://dashboard.plaid.com) app (sandbox first, then production)
4. Postgres database ([Neon](https://neon.tech) recommended)

## Steps

### 1. Postgres (Neon)

The schema already uses `postgresql`. Provision Neon on the Vercel project:

```bash
npx vercel integration add neon --scope scottgk24s-projects
npx vercel env pull .env.local --yes
npx prisma db push
```

Or create a Neon database in the Vercel dashboard and set `DATABASE_URL` for Production / Preview / Development.

### 2. Create the Vercel project

```bash
npx vercel login
npx vercel link
npx vercel env add DATABASE_URL
# …add remaining secrets (see below)
npx vercel --prod
```

Or import the GitHub repo in the Vercel dashboard.

### 3. Environment variables

Set these in Vercel → Project → Settings → Environment Variables:

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Neon **pooled** Postgres URL (`-pooler` host) with `pgbouncer=true&connect_timeout=15` (plus Neon’s `sslmode` / `channel_binding`). The app also uses `POSTGRES_PRISMA_URL` or `DATABASE_URL_POOLED` when `DATABASE_URL` is the direct host. |
| Direct URL (migrations only) | Unpooled host (no `-pooler`). Do not put this in `DATABASE_URL` for the running app. Pass it as `DATABASE_URL` only for the migrate command below. |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk |
| `CLERK_SECRET_KEY` | Clerk |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | `/sign-in` |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | `/sign-up` |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL` | `/dashboard` |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL` | `/dashboard` |
| `ALLOWED_EMAILS` | **Required in production** — comma-separated family emails |
| `PLAID_CLIENT_ID` | Plaid |
| `PLAID_SECRET` | Plaid (match `PLAID_ENV`) |
| `PLAID_ENV` | `sandbox` then `production` |
| `PLAID_PRODUCTS` | `transactions,investments` |
| `PLAID_COUNTRY_CODES` | `US` |
| `PLAID_WEBHOOK_URL` | `https://YOUR_DOMAIN/api/plaid/webhook` |
| `PLAID_WEBHOOK_SECRET` | Optional extra proxy secret (JWT verify is always on) |
| `PLAID_REDIRECT_URI` | Optional OAuth redirect for Chase |
| `NEXT_PUBLIC_APP_URL` | `https://YOUR_DOMAIN` |
| `TOKEN_ENCRYPTION_KEY` | `openssl rand -base64 32` — never reuse sandbox / placeholders |

### 4. Post-deploy

1. Run migrations against the **unpooled** URL (advisory locks fail on the pooler):

   ```bash
   DATABASE_URL="postgresql://…@ep-….neon.tech/neondb?sslmode=require" npx prisma migrate deploy
   ```

   Apply `20261215000000_plaid_sync_bookkeeping` before relying on the new sync. Until that migration is applied, sync still runs and skips unchanged rows, but it will not take the overlap lock or the daily category remap.
2. In Clerk, add your production domain to allowed origins
3. Follow [Plaid production checklist](./PLAID_PRODUCTION.md)
4. Invite family from **Settings**

### 5. Local without deploying

```bash
npm install
npx prisma migrate dev
# fill .env.local with Clerk + Plaid sandbox keys
npm run dev
```
