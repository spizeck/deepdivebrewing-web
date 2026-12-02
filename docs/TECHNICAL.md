# Technical Architecture Reference

Current-state technical reference for the Deep Dive Brewing Co. production website.
This document describes what the code does today; the implementation is the source
of truth. For contributor-facing rules see [AGENTS.md](../AGENTS.md); for operational
runbooks see the documents under [`docs/`](./).

## 1. System overview

The repository contains the production website and content-management application
for Deep Dive Brewing Co., a craft brewery on Saba, Dutch Caribbean, hosted at
`https://deepdivebrewing.com`. It is a real business application, not a demo.

Major responsibilities:

- **Public brewery website** — home, about, contact, privacy, and terms pages,
  with per-page SEO metadata, canonical URLs, OpenGraph images, and JSON-LD
  structured data.
- **Beer catalog** — a browsable catalog (`/beers`) plus detail pages
  (`/beers/[slug]`) backed by the Firestore `beers` collection.
- **Where-to-buy / venue data** — `/where-to-buy` renders the Firestore `venues`
  collection, grouped by island, with venue image fallbacks.
- **Trade inquiry flow** — `/trade` hosts a wholesale inquiry form that posts to
  a server API route which emails the inquiry via Resend.
- **Admin / content management** — a client-side dashboard at `/admin` where
  authorized users edit beers, venues, and images directly through the
  authenticated Firebase client SDK, manage administrator access through
  protected API routes, and trigger production rebuilds.
- **Authentication & authorization** — Firebase Authentication (Google sign-in)
  plus custom claims (`admin`, `role: "admin" | "superadmin"`) backed by
  `adminUsers` records, enforced server-side by the Admin SDK and in
  Firestore/Storage security rules.
- **Analytics** — GA4 via `gtag`, Vercel Analytics, and Vercel Speed Insights,
  plus a small custom event layer for beer views, trade-form conversion, and
  outbound partner clicks.
- **Deployment / rebuild** — the site is statically prerendered on Vercel; an
  authorized "rebuild" action calls a Vercel deploy hook so admin content edits
  reach the live site.

High-level architecture: a Next.js App Router application serves mostly static
public pages whose content is read from Firestore at build time (client SDK),
while all privileged admin access flows either through security-rule-gated
client SDK writes (content management) or through Admin-SDK-backed API routes
(authentication state, invitations, access management, rebuild trigger).

## 2. Runtime and deployment model

- **Next.js 16, App Router** (`next.config.ts`, `pageExtensions` includes
  `ts`, `tsx`, `md`, `mdx`). React 19, TypeScript 5 strict mode. The build uses
  Turbopack (`next build` defaults to Turbopack in Next 16).
- **Server components by default.** Public pages (`app/page.tsx`,
  `beers`, `beers/[slug]`, `where-to-buy`, `about`, `contact`, `privacy`,
  `terms`, `trade`, `sitemap`) are async server components; the data-driven
  ones await Firestore reads during rendering.
- **Client components** are used where interactivity or browser state is
  required: `admin-dashboard.tsx`, `admin-access.tsx`, `admin-trade-*.tsx`,
  `trade-inquiry-form.tsx`,
  `beer-carousel.tsx`, `beers-filter-grid.tsx`, the analytics trackers,
  `site-nav.tsx` (the shared floating-pill navigation), and the home-page
  intro/CTA components.
- **Rendering model.** The production build output marks every page static
  (`○`) — including `/admin` and `/sitemap.xml` — except all `/api/*`
  routes, which are dynamic (`ƒ`). Beer detail pages are generated at build
  time via `generateStaticParams` (`getBeerStaticParams` in `lib/beers.ts`)
  with `dynamicParams = false`: only slugs known at build time exist, and
  unknown slugs 404 without a render. A newly published beer becomes
  reachable after the normal deploy-hook rebuild.
- **Static generation reads live Firestore.** `getBeers()` / `getVenues()` /
  `getBeerBySlug()` / `getBeerStaticParams()` (in `lib/beers.ts` and
  `lib/venues.ts`) use the Firebase *client* SDK, so `next build` performs
  real Firestore reads during prerendering. All of them share one read
  contract, gated by `hasFirebaseConfig()` (`lib/firebase.ts`):
  - **Unconfigured build** (CI, local without `.env.local`): the helper
    returns its empty fallback (`[]` or `null`) without initializing
    Firebase — credential-free builds are intentional.
  - **Configured build:** the read uses `getDocsFromServer`, which never
    resolves from the offline cache — plain `getDocs` can silently return
    an empty cached result on backend failure, indistinguishable from a
    legitimately empty collection. A genuinely empty public catalog is a
    valid successful result, while a real backend failure (unavailable,
    permission-denied) throws and fails the build rather than deploying an
    empty catalog, an empty venue list, altered FAQ copy, or beer pages
    that 404 until the next rebuild.
- **Node runtime.** The repository is normalized on **Node 24** (active LTS):
  `.nvmrc` declares `24` and is the single source of truth — CI reads it via
  `actions/setup-node`'s `node-version-file`, `package.json` declares
  `engines.node: "24.x"` (also consumed by Vercel), and the Vercel project
  runs Node 24.x. Node 24 was chosen because it satisfies every dependency
  floor (`next` ≥ 20.9, `resend` ≥ 20, `firebase-admin` ≥ 18), matches the
  Vercel production runtime, and correctly expands the `node --test` glob —
  Node 20 silently matched zero test files. `npm` is the package manager.
- **Hosting.** Vercel, `deepdivebrewing.com` (and the `www` apex) in front of the
  Next.js app. `next.config.ts` also issues permanent 308 redirects
  (HTTP→HTTPS and `www.`→apex) based on `x-forwarded-proto`/host.
  `NEXT_PUBLIC_SITE_URL` defaults to `https://deepdivebrewing.com`
  in code, resolved once by `lib/site.ts` (`siteUrl`) — the single source of
  truth for canonical/OG/sitemap/robots/JSON-LD URLs. `firebase.json` configures Firestore/Storage rules files and
  `firestore.indexes.json` (a `communications` collection-group override for
  delivery-callback lookups) — Firebase hosts no frontend here;
  the Firebase project is used only for Auth, Firestore, and Storage.
- **Git → CI → production.** `main` is the production branch. GitHub Actions CI
  (`.github/workflows/ci.yml`) runs on every PR targeting `main` and every push
  to `main` (typecheck, lint, tests, build, Markdown-link check). Vercel
  production deploys are triggered by pushes to `main` and, additionally, by an
  explicit deploy-hook call from the admin dashboard. There is no deployment
  step in CI itself.
- **Rebuild/deploy-hook behavior.** `app/api/admin/rebuild/route.ts` accepts a
  Bearer ID token and resolves the actor via `requireAdminActor` — verified
  token, `admin: true` claim, and an existing `adminUsers` record with
  `status === "active"` whose role matches the claims — then applies a
  process-local in-memory cooldown (`ADMIN_REBUILD_COOLDOWN_MS`), and POSTs to
  `VERCEL_DEPLOY_HOOK_URL` (falling back to `VERCEL_REBUILD_DEPLOY_HOOK_URL`)
  with trigger email/role metadata. The cooldown only updates after a
  successful hook response, and — being in-memory — it is per serverless
  instance and does not survive cold starts. Separately, the dashboard writes
  content-change metadata to `meta/siteRebuild` via the client SDK (see §5 and
  §10).

## 3. Repository structure

| Path | Responsibility |
| --- | --- |
| `app/` | App Router routes. Root `layout.tsx` (header/footer shell, SEO defaults, favicon metadata pointing at `public/`, analytics wiring), `globals.css` (Tailwind v4 theme tokens), `robots.ts`, `sitemap.ts`, `page.tsx` (home). |
| `app/(pages)/` | Route group for all content pages — `about` (MDX), `admin`, `beers` (+`[slug]`), `contact`, `privacy`, `terms`, `trade` (+ `login`/`order`/`orders` "coming soon" placeholders), `where-to-buy` — sharing the floating `SiteNav` pill layout. Pages are `.tsx`; `about` is authored as `page.mdx` — see §4. |
| `app/api/` | Server API routes: `admin/bootstrap`, `admin/invitations/accept`, `admin/invitations/[id]/resend`, `admin/invitations/[id]/cancel`, `admin/me`, `admin/rebuild`, `admin/users` (GET list + POST create-invitation), `admin/users/[uid]` (PATCH/DELETE), `admin/trade-leads` (GET list + POST create), `admin/trade-leads/[id]` (GET + PATCH), `admin/trade-leads/[id]/activities` (POST note), `admin/trade-leads/[id]/messages` (POST send email), `webhooks/resend` (POST — signature-verified provider events), and `trade-inquiry`. All are Admin-SDK-protected except `trade-inquiry` and `webhooks/resend` (which trusts the Resend webhook signature instead). |
| `components/` | App components: header/footer, home sections, cards, carousel/filter grid, analytics trackers, `admin-dashboard.tsx` (auth + data orchestration), `admin-workspace.tsx` (props-driven authenticated view shared with `/admin-fixture`), `admin-access.tsx`, `admin-fixture.tsx` (test-only data), `admin-trade-page.tsx`/`admin-trade-workspace.tsx`/`admin-trade-summary.tsx`/`admin-trade-fixture.tsx` (lead pipeline + test fixture), `trade-inquiry-form.tsx`, `mdx-layout.tsx`. |
| `components/ui/` | shadcn/ui primitives (Radix-based) configured by `components.json`. |
| `lib/` | Shared logic. Client-safe: `firebase.ts`, `beers.ts`, `venues.ts`, `analytics.ts`, `types.ts`, `utils.ts`, `email.ts`, `trade-leads-common.ts`, admin `*-common`/`admin-format.ts` helpers, `trade-leads-admin-common.ts`, `trade-leads-email-common.ts`, `phone.ts`. Server-only (`import "server-only"`): `firebase-admin.ts`, `admin-auth.ts`, `admin-users.ts`, `admin-invitations.ts`, `admin-invitation-email.ts`, `admin-invitation-resend-core.ts`, `admin-audit.ts`, `trade-leads.ts`, `trade-leads-admin.ts`, `trade-leads-email.ts`. Policy/serialization helpers shared by both: `admin-policy.ts`, `admin-serializers.ts`, `admin-invitation-policy.ts`, `admin-invitation-resend-policy.ts`, `admin-types.ts`. |
| `tests/` | Node `node:test` unit tests (`tsx` loader) for admin/auth/invitation/audit helpers and for the *contents* of `firestore.rules` and `storage.rules`. |
| `rules-tests/` | Emulator-backed security-rules tests (`@firebase/rules-unit-testing` against the Firestore/Storage emulators). Run via `npm run test:rules`, which wraps `firebase emulators:exec`; each file uses its own `demo-*` project so parallel `node:test` files stay isolated. |
| `scripts/` | Local/manual tooling: Playwright diagnostics (`*-check.mjs`, `hero-video-network.mjs`), `check-md-links.mjs`, `check-react-versions.mjs`, `optimize-assets.mjs`, `bootstrap-superadmin.ts`, `prune-trade-leads.ts`, `seed-beers.ts`, `seed-venues.ts`. `check-md-links.mjs` and `check-react-versions.mjs` run in CI; the Playwright diagnostics and data scripts do not (CI browser coverage lives in `smoke-tests/`). |
| `docs/` | Admin handbook (`docs/admin/`), operations guides (`docs/operations/`: deployment, troubleshooting, post-deploy checklist), and this file. |
| `content/` | Legacy placeholder (`.gitkeep` only). MDX content is co-located under `app/(pages)/`; do not add files here expecting them to render. |
| `firestore.rules`, `storage.rules` | Firebase security rules — see §6/§15. |
| `firebase.json`, `.firebaserc`, `firestore.indexes.json` | Firebase project config (`deepdive-brewing` project), rules file mapping, and index config (a `communications` collection-group `providerEmailId` override for delivery-callback lookups). |
| `.github/workflows/ci.yml` | CI — Node from `.nvmrc` (24), `npm ci`, typecheck, lint, unit tests, emulator rules tests (`test:rules`), build, Markdown-link check. |
| `.env.local.example` | Documented environment variable names (values are never committed). |

**Intentional exception:** `components/admin-dashboard.tsx` performs
authenticated *client* SDK writes (`setDoc` on `beers`, `venues`,
`meta/siteRebuild`, and `uploadBytes` to Storage). This is deliberate — it is
gated by the active-admin rules (`hasActiveAdmin`) in `firestore.rules` and
`storage.rules` — and is documented in `AGENTS.md`. Do not "clean it up" by
moving it into `lib/` or API routes without an explicit issue.

## 4. Routing and page model

| Route | File | Server/Client | Data dependencies | Purpose |
| --- | --- | --- | --- | --- |
| `/` | `app/page.tsx` | Server (static) | `beers` collection via `getBeers()` | Home page; hero, featured beer/carousel, intro, brewery/CTA sections. |
| `/beers` | `app/(pages)/beers/page.tsx` | Server (static) | `beers` via `getBeers()` | Catalog grid; `BeersFilterGrid` (client) provides filtering. |
| `/beers/[slug]` | `app/(pages)/beers/[slug]/page.tsx` | Server (**static**, `generateStaticParams` + `dynamicParams = false`) | `beers` via `getBeerBySlug(slug)` at build time | Beer detail; `generateMetadata` per slug, JSON-LD, `BeerViewTracker` (client) emits `beer_detail_view`; unknown slugs 404. |
| `/where-to-buy` | `app/(pages)/where-to-buy/page.tsx` | Server (static) | `venues` + `beers` | Venue list grouped by the canonical `island` field (`lib/venue-islands.ts`, legacy `locationName` fallback in `lib/venue-filters.ts`), `VenueCard` entries, client-side beer/format/island filtering via `VenueDirectory` (URL-mirrored `?beer=&format=&island=` state). |
| `/about` | `app/(pages)/about/page.mdx` | Server (static) | none | MDX content styled by `mdx-components.tsx`. |
| `/contact` | `app/(pages)/contact/page.tsx` | Server (static) | none | Contact details; `TrackedAnchor` for click analytics. |
| `/trade` | `app/(pages)/trade/page.tsx` | Server (static) | none | Wholesale/trade page hosting `TradeInquiryForm` (client). See the `/trade` note below. |
| `/trade/login`, `/trade/order`, `/trade/orders` | `app/(pages)/trade/*/page.tsx` | Server (static) | none | Reserved "Coming soon" placeholders for a future trade portal. `noindex,nofollow` + robots.txt `Disallow`. |
| `/privacy`, `/terms` | `app/(pages)/{privacy,terms}/page.tsx` | Server (static) | none | Legal text via `MdxLayout` + TSX content. |
| `/admin` | `app/(pages)/admin/page.tsx` | Server wrapper (`robots: noindex`) rendering the client `AdminDashboard` | Auth state, `beers`, `venues`, `meta/siteRebuild`, Storage | Admin dashboard. Auth checks happen client-side; real enforcement is in rules + APIs. |
| `/api/admin/*` | `app/api/admin/**` | Server (dynamic) | Admin SDK: Auth, Firestore | Bootstrap, `me`, users list/create-invitation, user patch/delete, invitation accept/resend/cancel, rebuild trigger. |
| `/api/trade-inquiry` | `app/api/trade-inquiry/route.ts` | Server (dynamic) | Resend | Validates the form payload and emails it; see §11. |
| `/sitemap.xml`, `/robots.txt` | `app/sitemap.ts`, `app/robots.ts` | Server (static — generated at build) | `beers` | SEO metadata routes; sitemap enumerates beer slugs at build time (empty without credentials — deterministic). robots.txt disallows `/admin`, `/admin-fixture`, `/carousel-fixture`, `/where-to-buy-fixture`, `/trade/*` placeholders, and `/api/`; see `docs/operations/seo.md`. Favicons are static files in `public/` referenced from `app/layout.tsx` metadata. |

### The `/trade` route: single canonical `page.tsx`

`app/(pages)/trade/` previously contained **both** `page.tsx` and a tabled
`page.mdx` stub. Resolution of colliding page files proved
platform-dependent — Windows builds served `page.tsx` while Linux builds
(CI, Vercel) served the MDX stub — so the MDX file was removed in Issue
#46. `page.tsx` is the sole, canonical `/trade` implementation; the smoke
suite asserts TSX-only markers (the `Trade & Wholesale` h1 and the
"What to expect" section) so a regression is caught in CI.

No other route has a page-file collision: `about` has only `page.mdx`,
and every other `(pages)` route has only `page.tsx`. Do not add a second
`page.*` file to a route folder.

## 5. Data model and Firestore collections

All collections live in the `(default)` Firestore database of the
`deepdive-brewing` project. Field lists below come from `lib/types.ts` /
`lib/admin-types.ts` and the write paths; only fields actually written or read
in code are listed.

### `beers`

- **Purpose:** public beer catalog.
- **Key fields (`Beer` in `lib/types.ts`):** `name`, `slug`, `style`, `abv`,
  `ibu`/`srm` (nullable), `status` (`"core" | "seasonal" | "limited"`),
  `descriptionShort`, `tastingNotes[]`, `images` (`cardPath`, `heroPath`),
  `isPublic` (boolean), `sortOrder` (number). The dashboard's `setDoc` merge may
  also persist bookkeeping fields (e.g. `updatedAt`/`updatedBy`).
- **Reads:** public server components via client SDK (`lib/beers.ts`:
  `getBeers` — `where("isPublic","==",true)` + `orderBy("sortOrder")`;
  `getBeerBySlug` — `slug` + `isPublic` filters; `beerImageUrl`). Rules allow
  public reads only of `isPublic` docs; active admins (claim + active matching
  `adminUsers` record) can read all, which is how the dashboard lists
  non-public docs ordered by `sortOrder`.
- **Writes:** admin dashboard `setDoc(doc(db,"beers", slug), payload, {merge:true})`
  (client SDK) — requires `hasActiveAdmin` per `firestore.rules`.
- **Visibility:** public read of `isPublic` docs; admin read-all/write.

### `venues`

- **Purpose:** where-to-buy partner listings.
- **Key fields (`Venue` in `lib/types.ts`):** `name`, `slug`, `type`
  (`"bar_restaurant" | "retail"`), `island` (canonical island key —
  `"saba" | "sxm" | "statia"`, enforced on writes by `firestore.rules`;
  see `lib/venue-islands.ts`), `locationName` (free-text locality shown on
  the venue card — never used for grouping), `carriesBeerSlugs[]`, optional
  `tapBeerSlugs[]`/`canBeerSlugs[]`, `isPublic`, `sortOrder`, `links`
  (`website`/`maps`/`instagram`/`facebook`/`untappd`), `notesPublic`.
  Issue #134 split island identity out of `locationName`; reads fall back
  to parsing `locationName` for legacy documents predating the field.
- **Reads:** `/where-to-buy` via `getVenues()` (`isPublic` + `sortOrder`);
  rules allow public reads only of `isPublic` docs; admin dashboard reads all.
- **Writes:** admin dashboard `setDoc` merge keyed by `slug` (client SDK).
- **Visibility:** public read of `isPublic` docs; admin read-all/write.

### `tradeLeads`

- **Purpose:** durable store of wholesale inquiries submitted via `/trade`
  — the system of record (owner decision, #57); the Resend email is only a
  notification.
- **Fields:** `businessName`, `contactName`, `email`, `phoneOrWhatsapp`,
  `phoneNormalized` (canonical E.164 when the raw value parses — #152),
  `venueType`, `island` (optional controlled key from
  `TRADE_LEAD_ISLANDS` — `saba | sxm | statia | st_kitts | nevis | anguilla |
  other`; reuses the venue-island keys/labels for overlapping geography),
  `message`, `status` (`new | contacted | follow_up | customer |
  closed`; `"new"` on create), `source` (`"trade_form"` for the public form;
  manual leads use `whatsapp | phone | in_person | referral | event | email |
  other`), `replyToken` (opaque 8-char routing token — the local part of the
  lead's inbound email address; never the document id), pipeline fields
  `assignedToUid`/`assignedToName`, `nextFollowUpAt`,
  `closedAt`, `outcome`, and `createdAt`/`updatedAt`/`lastActivityAt`
  timestamps. History lives in a `tradeLeads/{id}/activities` subcollection —
  append-only entries (`type`, `seq`, `authorUid`/`authorName`, `body`,
  `details`, `communication`, `createdAt`). Email lives in a
  `tradeLeads/{id}/communications` subcollection (#152): one document per
  sent/received message (`channel`, `direction`, `from`/`to`/`cc`,
  `subject`, `textBody`, `attachments` metadata, `provider`/`providerEmailId`,
  RFC `messageId`/`inReplyTo`/`references`, `threadId`,
  `sentAt`/`receivedAt`, `sentByUid`/`sentByName`, `deliveryState`). Timeline
  `communication` activities reference the doc via `communicationId` — the
  only mutable field on a communication is delivery metadata (provider
  callbacks advance it); content is append-only.
- **Writes:** server-only — `persistTradeLead()` in `lib/trade-leads.ts` via
  the Admin SDK from `POST /api/trade-inquiry` (writes a `lead_created`
  activity), plus the `/api/admin/trade-leads*` routes (`lib/
  trade-leads-admin.ts`) for the pipeline's list/detail/patch/create/note
  operations, `POST .../messages` (`lib/trade-leads-email.ts`) for outbound
  email, and `POST /api/webhooks/resend` for inbound replies and delivery
  events.
- **Visibility:** **no client access at all** — `read, write: if false` on
  `tradeLeads/{leadId}` and the nested `activities/{activityId}` and
  `communications/{communicationId}` matches.
  Leads are PII; admins work them in the `/admin/trade` pipeline, which reads
  through authenticated API routes only.
- **Retention (#59):** up to 24 months after the last meaningful activity —
  anchored on `updatedAt`, which advances on notes, status, owner, island,
  follow-up, and sent/received email mutations but **not** on reads — unless
  a legitimate business/legal/accounting/dispute/security reason requires
  longer; earlier deletion
  when no longer needed. Pruning is manual via `npm run prune:trade-leads`
  (dry-run by default; `--delete` executes and removes each lead's
  `activities` and `communications` subcollections in bounded batches —
  Firestore deletes do not cascade). No
  automated deletion exists.

### `tradeInquiryRateLimits`

- **Purpose:** shared sliding-window rate limit for `POST /api/trade-inquiry`
  (5 accepted submissions per client bucket per 10 minutes), enforced the
  same way on every serverless instance.
- **Document id:** SHA-256 of a namespaced client bucket — the IPv4 address,
  or the IPv6 /64 prefix (IPv4-mapped IPv6 counts as IPv4). Raw IPs are never
  stored.
- **Fields:** `hits` (epoch-ms timestamps of accepted submissions still in the
  window, at most 5) and `expiresAt` (Timestamp: newest hit + 10 minutes).
- **Writes:** server-only — `checkTradeInquiryRateLimit()` in
  `lib/trade-inquiry-rate-limit-common.ts` reads and updates the bucket in an
  Admin SDK transaction, wired by `lib/trade-inquiry-rate-limit.ts`.
- **Visibility:** **no client access at all** (`read, write: if false`).
- **Retention:** a Firestore TTL policy on `expiresAt` (declared in
  `firestore.indexes.json`, which also exempts the field from single-field
  indexing) deletes expired buckets, normally within 24 hours of expiry.
  Expired hits are ignored by the limiter regardless, so TTL lag never
  affects correctness — it only bounds storage.

### `adminUsers`

- **Purpose:** source of truth (with custom claims) for who is an administrator.
- **Key fields (per `admin-users-common.ts`/`AdminUserView`):** `email`
  (normalized), `role` (`"admin" | "superadmin"`), `status`
  (`"active" | "disabled"`), `createdAt`, `createdBy`, `updatedAt`,
  `updatedBy`, optional `displayName` and `lastLoginAt`, plus revocation
  fields when disabled. Optional `permissions` (`AdminPermission[]`,
  issue #210) holds explicit capability grants for sensitive surfaces —
  `"accounting"` (all `/api/admin/quickbooks/*`) and `"payments"` (all
  `/api/admin/payments*`). A superadmin holds every permission implicitly;
  an `admin` record without the field has none. Permissions are **not**
  in custom claims — `requireAdminPermission` (lib/admin-auth.ts) checks
  the live record per request, so grant/revoke applies on the next call
  with no token refresh.
- **Reads/writes:** in practice server-side only via Admin SDK
  (`lib/admin-users.ts` and `app/api/admin/users*`). Rules technically allow
  `hasActiveSuperAdmin()` client read/write, but no client code uses it.
- **Visibility:** private (superadmin-only by rules).

### `adminInvitations`

- **Purpose:** pending/accepted/cancelled invitation records for admin access.
- **Key fields (`AdminInvitation`/`AdminInvitationView`):** `email`
  (normalized), `role`, `status` (`"pending" | "accepted" | "cancelled"`),
  `invitedBy`, `createdAt`, `expiresAt` (`createdAt` + 7 days, renewed on
  resend; legacy docs without it are treated as expiring at `createdAt` +
  7 days, and unreadable timestamps count as expired), `acceptedAt`,
  `acceptedBy`, `cancelledAt`, `cancelledBy`, and Resend
  delivery-tracking fields (`emailStatus`: `"pending" | "sent" | "failed"`,
  `lastEmailAttemptAt`, `messageId`).
- **Reads/writes:** in practice server-side only via Admin SDK
  (`lib/admin-invitations.ts`, `lib/admin-invitation-resend-core.ts`, and the
  invitation API routes). Rules allow `hasActiveSuperAdmin()` client read/write,
  but no client code uses it.
- **Visibility:** private (superadmin-only by rules).

### `adminAuditLogs`

- **Purpose:** append-only audit trail for administrative actions.
- **Key fields (`AdminAuditRecord` in `lib/admin-types.ts`):** `action` — a
  fixed union: `bootstrap`, `accept_invitation`, `create_invitation`,
  `resend_invitation`, `cancel_invitation`, `update_admin`, `revoke_admin`,
  `refresh_claims`; plus `targetUid`/`targetEmail`, `oldRole`/`newRole`,
  `oldStatus`/`newStatus`, `oldPermissions`/`newPermissions` (capability-set
  transitions, issue #210), `actingUid`/`actingEmail`, `metadata`,
  `timestamp`.
  Records are sanitized via `dropUndefinedValues` before write.
- **Writes:** server-only via `lib/admin-audit.ts` (`logAdminAudit`,
  best-effort — failures are logged, not thrown). Rules allow superadmin
  `create`/`read` but explicitly `update, delete: if false` — audit logs are
  immutable even to clients.
- **Visibility:** private (superadmin read by rules).

### `meta/siteRebuild` (collection `meta`)

- **Purpose:** content-change vs. rebuild bookkeeping for the dashboard banner.
- **Key fields:** `contentUpdatedAt`, `contentUpdatedBy`, `lastTriggeredAt`,
  `lastTriggeredBy`, `cooldownUntil` (number).
- **Reads/writes:** client SDK (`getDoc`/`setDoc` merge) in
  `admin-dashboard.tsx` — admin-gated by rules. Note the *route-level*
  rebuild cooldown in `app/api/admin/rebuild` is a separate in-memory value;
  `meta/siteRebuild.cooldownUntil` is dashboard bookkeeping, not server
  enforcement.
- **Visibility:** admin-only (rules deny public access).

### `payments`

- **Purpose:** internal record for one-off charges taken in the admin
  payments workspace (`/admin/payments`, issue #155) — brewery tours and
  other charges that do not fit the B2B beer-sales workflow. A payment is
  the business transaction first: `paymentMethod` (`"card" | "cash"`,
  issue #206) selects the payment rail — `card` settles through Stripe
  Checkout, `cash` is recorded directly by staff. Stripe is the processor
  for the card rail only; this collection is the operational record for
  both.
- **Key fields (`PaymentRecord` in `lib/payments-common.ts`):** the document
  id is the client-generated `clientRequestId` (UUID) — it is also the
  Stripe idempotency key for the card rail, and the replay guard for both
  rails: a retried create replays the stored record instead of
  double-charging or double-recording, while a resubmission with drifted
  details conflicts.
  `paymentMethod` selects the rail (records written before the field
  existed carry none and normalize to `"card"`).
  `purpose` (`brewery_tour | brewery_tour_tasting | additional_guests |
  private_tour | other`), `description`, `amountMinor` (integer USD cents —
  never a float), `currency` (`"usd"` — fixed), `customerName`,
  optional `customerEmail`/`tourDate` (`YYYY-MM-DD` calendar string)/
  `attendeeCount`/`internalNote`, `status` (`created | awaiting_payment |
  processing | paid | refunding | refunded | failed | expired | canceled` —
  cash payments are born `paid`; the pre-settlement statuses only apply to
  the card rail),
  `livemode`, `eventCount`,
  `createdByUid`/`createdByName`, `createdAt`/`updatedAt`, Stripe
  identifiers (`stripeCheckoutSessionId`, `stripeSessionUrl`,
  `stripePaymentIntentId`, `stripeChargeId`, `stripeCustomerId`,
  `sessionExpiresAt` — card rail only; a cash record carries none of
  them, so the rail is decided by `paymentMethod`, never inferred from a
  missing Stripe id), `receiptUrl`, safe card display metadata
  (`paymentMethodBrand`/`paymentMethodLast4`), `reconciliationIssue` (set
  when Stripe's canonical report contradicted the stored snapshot —
  settlement refused, flag cleared by a later verified `paid`), refund
  facts (`stripeRefundId`, `refundAmountMinor`, `refundCurrency`,
  `refundReason`, `refundedByUid`/`refundedByName`, `refundRequestedAt`,
  `refundedAt`, `stripeRefundStatus`, `refundFailureMessage` — set by the
  admin refund flow; the original charge fields are never rewritten), and
  lifecycle timestamps (`paidAt`/`failedAt`/`expiredAt`/`canceledAt`).
  **Never stored:** PAN, CVC, or raw Stripe payloads — card entry happens
  only on Stripe's hosted page.
- **History:** `payments/{id}/events` subcollection — append-only
  (`type`, `seq`, `actorUid`/`actorName` for staff actions, `details`,
  `createdAt`); `eventCount` is the next `seq`, same pattern as lead
  `activities`.
- **Writes:** server-only — `lib/payments-admin.ts` via the Admin SDK,
  called by `/api/admin/payments*` (behind `requireAdminActor`) and
  `/api/webhooks/stripe` (behind Stripe signature verification).
- **Visibility:** **no client access at all** — `read, write: if false` on
  `payments/{paymentId}` and `events/{eventId}`.

### `stripeEvents`

- **Purpose:** webhook dedupe markers — one document per processed Stripe
  event id (`type`, `paymentId`, `result`, `processedAt`); `result` is
  `applied | ignored | unknown_payment | mismatch`. The webhook transaction
  creates the marker and applies the payment update atomically, so a
  replayed delivery exits before touching the record.
- **Visibility:** deny-all (`read, write: if false`); Admin SDK only.

### Firebase Authentication

Not a Firestore collection, but part of the data model: each admin is an Auth
user with custom claims `{ admin: true, role: "admin" | "superadmin" }` set by
the Admin SDK. Claims and the `adminUsers` record are kept in sync by the
API routes (with rollback on partial failure — see §7/§8).

## 6. Firebase architecture

- **Client SDK** (`lib/firebase.ts`): **lazily initialized** — importing the
  module reads no config and constructs nothing; `getFirebaseApp()` /
  `getFirebaseDb()` / `getFirebaseAuth()` / `getFirebaseStorage()` build and
  cache the app + services from `NEXT_PUBLIC_FIREBASE_*` config on first use,
  so `next build` page-data collection never requires Firebase values. Used by:
  - public server components for build-time reads (`beers`, `venues`),
  - the admin dashboard for reads *and writes* (beers/venues/meta, Storage
    uploads), all gated by rules,
  - Google sign-in (`GoogleAuthProvider` + `signInWithPopup`) in the dashboard.
- **Admin SDK** (`lib/firebase-admin.ts`, `import "server-only"`): initialized
  lazily from `FIREBASE_ADMIN_*` credentials; exports admin `auth`/`db`. Used by
  every protected API route and the server-only `lib/admin-*.ts` modules for
  ID-token verification, custom-claim assignment, and privileged Firestore
  access that bypasses security rules.
- **Firestore:** `beers`/`venues` are publicly readable only where
  `isPublic == true` and admin-writable; `meta` is admin-only; `adminUsers`,
  `adminInvitations`, and `adminAuditLogs` are superadmin-only in rules
  (audit logs additionally immutable — `update, delete: if false`); in practice
  only Admin SDK server code touches admin collections; `tradeLeads` and its
  `activities` subcollection deny all client access — leads are written
  server-side only — as does `tradeInquiryRateLimits`. A catch-all rule
  denies everything else.
- **Storage:** `storage.rules` allows public reads and active-admin writes
  (`hasActiveAdmin`); images are stored under the `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`
  and referenced by path fields (`images.heroPath`, `imagePath`) resolved
  through `beerImageUrl`/the public download URL pattern.
- **Authentication:** Google sign-in only. Admin status is **not** the Auth
  account itself — it is the combination of (a) custom claims on the ID token
  and (b) a matching, active `adminUsers` document for the acting user,
  enforced per request on every privileged route and client-rules path
  (see §7). Sensitive admin surfaces add a third layer: the record's
  `permissions` capability set, enforced by `requireAdminPermission` and
  displayed to clients via `/api/admin/me`.
- **Security rules** (`firestore.rules`, `storage.rules`): `hasAdminClaim()`
  checks `request.auth.token.admin == true`; `hasSuperAdminClaim()` adds
  `role == 'superadmin'`; `isPublicDoc()` gates public reads of
  `beers`/`venues`. `hasActiveAdminRecord()` then loads
  `adminUsers/{request.auth.uid}` via `get()` and requires
  `status == 'active'` and `role == request.auth.token.role`, composing into
  `hasActiveAdmin()`/`hasActiveSuperAdmin()` — so the rules enforce the same
  stale-claim invariant as the API routes. Storage does the equivalent with a
  cross-service `firestore.get()` against the `(default)` database (deploying
  it requires granting the Storage service account Firestore read access —
  the CLI/console prompts on first deploy). Rules are the enforcement
  boundary for client SDK traffic; API routes enforce separately via Admin
  SDK verification in `lib/admin-auth.ts`.
- **Client vs. server boundary:** anything a browser can do directly is
  limited to public reads, admin content writes, and auth. Anything sensitive
  (claim changes, invitations, user listing/disablement, rebuild) goes through
  `/api/admin/*` where the Admin SDK verifies the Bearer token and re-checks
  role/status server-side.

## 7. Authentication and authorization

The real admin security flow:

1. **Sign-in:** the dashboard calls `signInWithPopup` with
   `GoogleAuthProvider` (Firebase Auth). Any Google account can *authenticate*;
   authentication alone grants nothing.
2. **ID token:** for API calls the client sends `Authorization: Bearer <idToken>`
   (`getIdToken()`); the dashboard also reads claims from the token to decide
   what to render.
3. **Custom claims:** `lib/admin-auth.ts` verifies the token and requires
   `admin === true` and `role` of `"admin"` or `"superadmin"`. Role gates:
   `admin` may use the dashboard content tools and rebuild; `superadmin` may
   additionally manage administrators and invitations.
4. **`adminUsers` record:** every privileged route resolves the acting user
   through `requireAdminActor`/`requireSuperAdminActor` (`lib/admin-auth.ts`),
   which require the record to exist, have `status === "active"`, and carry
   the same role as the claims (`checkAdminActorRecord` in
   `lib/admin-policy.ts`). Role agreement closes the stale-token window after
   a demotion: embedded claims lag `setCustomUserClaims` until refresh, so a
   demoted superadmin holding an old superadmin token is denied. A missing
   record is denied outright. Two documented lifecycle exceptions:
   `bootstrap` (creates the first superadmin; gated by `SUPER_ADMIN_EMAIL`)
   and `invitations/accept` (creates the record on acceptance; gated by a
   pending invitation + verified email, and still rejects an existing
   disabled record).
5. **Bootstrap:** `POST /api/admin/bootstrap` with a signed-in user whose email
   equals `SUPER_ADMIN_EMAIL` creates/reconciles the first `superadmin` record
   and sets claims. It attempts to roll back the claim change if Firestore
   reconciliation fails.
6. **Server-side enforcement:** every `/api/admin/*` route repeats the
   verify-claims-and-record check; `admin-policy.ts` encodes additional rules
   (e.g. only superadmins mutate admins; the last active superadmin cannot be
   demoted/disabled).
7. **Rules enforcement:** client SDK writes from the dashboard are authorized
   by `hasActiveAdmin`/`hasActiveSuperAdmin` in `firestore.rules` (and the
   cross-service equivalent in `storage.rules`), which require the claim
   **and** an existing, active, role-matching `adminUsers` record for the
   acting user. Each privileged request performs one cached `adminUsers`
   document lookup; batched writes stay well under the per-request access-call
   limits (10 single-doc / 20 batched in Firestore, 2 cross-service in
   Storage).
8. **UI is not a boundary:** the dashboard hides controls based on claims, but
   that is convenience only — an attacker replaying API calls or SDK writes is
   stopped by the server/rules layers, which is why both exist.

## 8. Admin invitation lifecycle

Implemented across `lib/admin-invitations.ts`, `lib/admin-invitation-email.ts`,
`lib/admin-invitation-resend-core.ts`, `lib/admin-invitation-resend-policy.ts`,
and `app/api/admin/invitations/**`. All operations are superadmin-only and
server-side.

1. **Creation** — `POST /api/admin/users` (superadmin; `GET` on the same route
   lists users + invitations). Validates/normalizes the email, rejects the
   protected `SUPER_ADMIN_EMAIL`, existing active `adminUsers`, existing
   pending invitations, and role conflicts. Creates a pending
   `adminInvitations` doc with `expiresAt` = creation + 7 days
   (`ADMIN_INVITATION_TTL_DAYS` in `lib/admin-invitation-policy.ts`), then
   sends the invite email.
2. **Email delivery** — `sendAdminInvitationEmail` (in
   `lib/admin-invitation-email.ts`) sends via `getResendClient()`
   (`lib/resend.ts`, `import "server-only"`), which lazily constructs and
   caches the Resend client on first use. It returns a structured failure if
   `RESEND_API_KEY` is unset rather than throwing. It builds the invite link from `NEXT_PUBLIC_SITE_URL`, sends from
   `ADMIN_INVITE_FROM_EMAIL` (falling back to `RESEND_FROM_EMAIL`, then the
   shared default sender — see §13), then
   persists delivery state (`emailStatus`, `lastEmailAttemptAt`, `messageId`)
   back onto the invitation doc.
3. **Failure / partial success** — if Resend send fails, the pending invitation
   is retained with failure metadata and an error is returned. If the send
   succeeds but persisting status fails, the route returns a partial-success
   warning rather than failing the whole operation.
4. **Acceptance** — `POST /api/admin/invitations/accept`. Requires a signed-in,
   verified-email user. Finds the pending invitation by normalized email
   (preferring an unexpired one if duplicates exist); `evaluateInvitationAcceptance`
   rejects protected email, disabled `adminUsers`, missing, non-pending,
   expired (410), or different-email invitations, and role conflicts.
   `commitInvitationAcceptance` then re-reads the invitation and the caller's
   `adminUsers` doc with `tx.get` and re-runs the same policy inside a Firestore
   transaction, so a concurrent cancel/accept/expiry/record change aborts
   (409/410) instead of being overwritten. The transaction creates the
   `adminUsers` doc (skipped on the idempotent path, where an active record
   with the invited role already exists) and marks the invitation
   `accepted`; only then are custom claims set via Admin SDK. If claim
   assignment fails, `revertInvitationAcceptance` rolls back the created
   record and invitation status. An audit event is logged on success.
5. **Resend** — `POST /api/admin/invitations/[id]/resend`. Enforces a cooldown
   (`ADMIN_INVITE_RESEND_COOLDOWN_MS`, default 60 s) against
   `lastEmailAttemptAt`; the resend attempt is *claimed inside a Firestore
   transaction* before calling Resend, so concurrent requests cannot both
   bypass the cooldown. The same transaction renews `expiresAt` to now + 7
   days, so resending is how a superadmin revives an expired invitation.
   Delivery status is persisted as above.
6. **Cancellation** — `POST /api/admin/invitations/[id]/cancel`
   (`requireSuperAdminActor`). `cancelInvitation` transactionally moves a
   pending invitation (expired or not) to `cancelled` with `cancelledAt`/
   `cancelledBy`; missing (404) and non-pending (409) invitations are
   rejected. A `cancel_invitation` audit event is logged on success.
7. **Audit logging** — `logAdminAudit` records bootstrap, invitation
   create/resend/accept/cancel, admin update/revoke, and claims-refresh events.
   Audit writes are best-effort: a logging failure is captured
   (`console.error`) but does not convert an otherwise-successful operation
   into a failure.

## 9. Public data flows

- **Beer catalog:** `getBeers()` (client SDK) queries `beers` where
  `isPublic == true`, ordered by `sortOrder`; `getBeerBySlug(slug)` additionally
  filters by `slug` — non-public beers 404 on the detail route.
  `beerImageUrl(path)` resolves Storage paths to public URLs. `/beers` renders
  the grid; `/` surfaces beers into the carousel; `beers/[slug]` renders a
  single beer with `generateMetadata` + JSON-LD. `isPublic`/`sortOrder` drive
  visibility and ordering; `status` (`core`/`seasonal`/`limited`) is display
  metadata.
- **Venue data:** `getVenues()` queries `venues` where `isPublic == true`,
  ordered by `sortOrder`. `/where-to-buy` groups by the canonical `island`
  field (`saba` / `sxm` / `statia`, with a transitional `locationName`
  inference fallback for unmigrated records), maps `carriesBeerSlugs`/`tapBeerSlugs`/
  `canBeerSlugs` to beer names, and renders `VenueCard` entries with their
  `links` and `notesPublic`. `VenueDirectory` (`components/venue-directory.tsx`)
  is a client component that filters the server-rendered list — logic lives in
  the Firebase-free `lib/venue-filters.ts`: categories combine with AND,
  `beer` matches any of the three slug lists, `format` (`tap`/`can`) checks the
  matching list (for the selected beer when one is chosen), and `island`
  matches the canonical island key. Filter state mirrors the
  `?beer=&format=&island=` query string; stale/invalid values are dropped
  safely. Controls are data-driven — the beer select only lists public beers a
  listed venue carries, the format chips appear only when format data exists,
  and the island select only when multiple islands are present. These fields
  describe a listing, not live inventory — the page says so.
- **Images:** stored in Firebase Storage; documents persist path strings
  (`images.cardPath`/`heroPath`) resolved to public URLs at render time
  (`beerImageUrl`).
- **Caching/rendering:** pages have no explicit `revalidate`/`dynamic`
  exports; `next build` prerenders them using whatever Firestore returns at
  build time. This means **content changes require a rebuild** — which is
  exactly what the admin rebuild trigger exists for (§10). `/beers/[slug]`
  renders on demand. There is no ISR; "rebuild" = full Vercel deploy via hook.

## 10. Admin content-management flows

All of these live in `components/admin-dashboard.tsx` (client) plus
`components/admin-access.tsx` (client) calling protected APIs.

| Operation | Mechanism | Enforcement |
| --- | --- | --- |
| Load beers/venues | Client SDK reads (all docs, `sortOrder` asc — including non-public) | Rules: public sees `isPublic` only; active admin (claim + matching record) reads all |
| Save beer / venue | Client SDK `setDoc(doc(db, "beers"|"venues", slug), payload, { merge: true })` — doc id is the slug | `hasActiveAdmin` in `firestore.rules` (claim + active matching `adminUsers` record); venue writes additionally require a canonical `island` (`saba`/`sxm`/`statia`) |
| Upload images | Client SDK `uploadBytes` to Storage | `hasActiveAdmin` in `storage.rules` (claim + cross-service `firestore.get()` active-record check) |
| Update rebuild metadata | Client SDK `setDoc` merge on `meta/siteRebuild` (`contentUpdatedAt/By`, `lastTriggeredAt/By`, `cooldownUntil`) | rules gate `meta` to active admins |
| Trigger rebuild | `POST /api/admin/rebuild` with Bearer token | Server: `requireAdminActor` (claims + active matching `adminUsers` record) + in-memory cooldown → POST to Vercel deploy hook |
| Check own status | `GET /api/admin/me` | Server: token verification |
| Bootstrap first superadmin | `POST /api/admin/bootstrap` | Server: `SUPER_ADMIN_EMAIL` match + claim/record reconcile |
| Accept invitation | `POST /api/admin/invitations/accept` | Server: transaction + claim assignment + rollback |
| List admins + invitations | `GET /api/admin/users` | Server: superadmin |
| Create invitation | `POST /api/admin/users` | Server: superadmin + Resend send |
| Resend invitation | `POST /api/admin/invitations/[id]/resend` | Server: superadmin + transactional cooldown claim |
| Change role / disable admin | `PATCH/DELETE /api/admin/users/[uid]` | Server: superadmin + `admin-policy` guards (last-superadmin protection) |

So: **content writes are client-SDK + rules; access/identity/rebuild operations
are Admin-SDK API routes.** Both paths are authorization-checked; the split is
intentional, not an oversight.

## 11. Trade inquiry flow

`components/trade-inquiry-form.tsx` (client) → `POST /api/trade-inquiry`
(server) → Firestore `tradeLeads` write (Admin SDK) → Resend notification
email. **Firestore is the durable system of record; email is a best-effort
notification.** (Owner decision, #57.)

1. **Form:** fields for business name, contact name, email, phone/WhatsApp
   (optional), venue type, message (optional), plus a hidden `website` honeypot.
   The submit button is disabled while a submission is in flight, preventing
   obvious double-submits; there is no server-side dedupe — a genuine retry
   (e.g. after a network failure) should create a lead, and the per-IP rate
   limit bounds abuse.
   Client-side state drives start/success/error analytics events
   (`trade_form_start`, `trade_form_success`, `trade_form_error`, category
   `conversion`).
2. **API route:** `app/api/trade-inquiry/route.ts` delegates to
   `handleTradeInquiry()` in `lib/trade-leads-common.ts` (injectable and
   unit-tested), which validates and rate-limits before calling
   `submitTradeInquiry()` in `lib/trade-leads.ts` (server-only). The pipeline:
   - requires `businessName`, `contactName`, `email`, `venueType` (400 on
     missing);
   - rejects oversized fields with 400 — `TRADE_LEAD_FIELD_LIMITS` bounds
     each persisted field so a huge submission is invalid input rather than
     a Firestore write failure;
   - rejects a malformed `email` with 400 via the shared `isValidEmail()`
     (`lib/email.ts`, also used by the admin invitation code) — before any
     lead is persisted or notification attempted;
   - treats a filled `website` honeypot as spam and **returns fake `ok: true`
     without persisting or notifying**;
   - applies a shared rate limit — max 5 accepted submissions per client
     bucket (IPv4 address or IPv6 /64, from `x-forwarded-for`/`x-real-ip`)
     per sliding 10 minutes, 429 beyond that. The count lives in the
     server-only `tradeInquiryRateLimits` Firestore collection (transactional,
     shared by all serverless instances, survives cold starts). If the
     limiter cannot reach Firestore the route **fails closed** with 503 and
     logs `trade_inquiry.rate_limit_unavailable` — nothing is persisted or
     emailed.
3. **Persistence:** `persistTradeLead()` writes the inquiry to `tradeLeads`
   via the Admin SDK (`buildTradeLeadRecord()` in
   `lib/trade-leads-common.ts` shapes the document), along with a
   `lead_created` entry in the lead's `activities` subcollection.
   Orchestration lives in
   `processTradeInquiry()` — injectable and unit-tested. Only validated form
   fields plus `status`, `source`, and server timestamps are stored — never
   IPs, headers, honeypot values, or analytics identifiers.
4. **Notification:** after a successful write, the Resend email goes to
   `TRADE_NOTIFICATION_EMAIL` (legacy fallback `TRADE_INQUIRY_TO_EMAIL`) from
   `RESEND_FROM_EMAIL` (defaulting to the
   shared `noreply@mail.deepdivebrewing.com` sender in `lib/resend-config.ts`),
   `replyTo` set to the submitter's email, values HTML-escaped, and a deep
   link to the lead in the pipeline. The Resend client is built
   **lazily at send time** via `getResendClient()` (`lib/resend.ts`), so
   `next build` needs no Resend value.
5. **Response/error handling:**
   - persistence + notification succeed → `ok: true`;
   - persistence succeeds but notification fails/misconfigured → `ok: true`
     and `trade_inquiry.notification_failed` is logged with the lead id
     (the inquiry is durably received — do not alarm the customer);
   - persistence fails → 500 generic error and
     `trade_inquiry.persistence_failed` is logged.
6. **Privacy/security:** submitted PII (business/contact/email/phone/message)
   is stored in `tradeLeads` — readable only via the Admin SDK / Firebase
   console since rules deny all client access — and transits to Resend and
   the configured inbox. Spam controls are the honeypot plus the shared
   Firestore-backed IP rate limit — no captcha. The route is unauthenticated by design.

### Admin pipeline (`/admin/trade`, issue #150)

The `tradeLeads` store is worked through an authenticated pipeline:

- `GET /api/admin/trade-leads` returns all leads plus the active-admin
  directory; `POST` creates a manual lead (source is explicit and never
  `trade_form`). `GET/PATCH /api/admin/trade-leads/[id]` return/update one
  lead with its activity timeline and communications; `POST .../activities`
  appends a note; `POST .../messages` sends a customer-facing email.
  Every route calls `requireAdminActor()`; mutations re-read the lead inside
  a transaction and write lead + `activities` atomically so a failed update
  never leaves a dangling history entry.
- The UI (`components/admin-trade-workspace.tsx` behind
  `components/admin-trade-page.tsx`, routed at `app/(pages)/admin/trade`)
  holds the list + detail in one client surface, with filters (status,
  owner, business type, island, follow-up state, text search) applied **in
  memory**
  over the single list fetch — expected volume is low, so no Firestore
  composite indexes were added for the lead queries (`firestore.indexes.json`
  holds only the `communications` collection-group field override used by
  delivery-callback lookups).
- Status/owner/island/follow-up changes are validated by `buildLeadUpdate()` in
  `lib/trade-leads-admin-common.ts`, which produces both the document patch
  and the matching timeline entries. Reads never write, so viewing a lead
  does not extend its retention.

### Trade email pipeline (issue #152)

Email is a channel on the lead, not a separate inbox:

- **Outbound** — `POST /api/admin/trade-leads/[id]/messages` validates the
  subject/body (`parseOutboundMessageBody`), persists the communication +
  timeline entry in one transaction *before* calling Resend (a provider
  failure is recorded as `deliveryState: "failed"`, never a false success),
  then sends via `getResendClient().emails.send` with the communication doc
  id as the Resend `idempotencyKey`. The recipient is always the lead's
  stored `email` — the endpoint is not a mail relay. `Reply-To` is the
  lead's inbound address and the send carries a deterministic RFC
  `Message-ID` (`<commId@<sender domain>>`) plus `In-Reply-To`/`References`
  when replying to a stored message. A `retryCommunicationId` in the request
  resends an existing queued/failed communication instead of writing a new
  one: the stored subject/body must match the submitted draft (Resend
  replays an identical payload under the same key, so a send that was
  accepted before its Firestore update failed cannot mail the customer
  twice), and a communication that already carries `providerEmailId` short-
  circuits without another provider call. Resend retains idempotency keys
  for 24h, so each dispatch stamps `sendAttemptAt` and a `queued` resend is
  refused once the previous attempt is past the window (a `failed` send —
  provider-rejected, never dispatched — stays resendable). A post-send
  Firestore failure returns the communication id so the client retries the
  same recorded send rather than composing a duplicate. The HTML part is a
  branded shell (`buildTradeLeadOutboundHtml` in
  `lib/trade-leads-email-common.ts`): the hoppy-turtle mark centered over a
  white card around the staff-written body, and a compact centered footer
  that credits the sending admin ("Name · Deep Dive Brewing Co") — table
  layout and inline styles only. The mark resolves to an absolute URL on
  `siteUrl` (`/brand/email-mark-black.png`); the plain-text part is sent
  unchanged.
  The rendered HTML is persisted on the communication (`htmlBody`) so a
  resend replays the identical provider payload under the same idempotency
  key; records written before branded mail fall back to the legacy
  plain-text-derived HTML.
- **Inbound routing** — each lead owns `replyToken`, an 8-char token from an
  unambiguous alphabet, forming `<token>@<TRADE_REPLY_DOMAIN>` (default
  `reply.deepdivebrewing.com`). Replies to app-sent mail and staff-forwarded
  mail ("attach email to this lead") land on the same address. Leads created
  before the field existed are provisioned lazily on first detail read —
  without touching the retention anchors.
- **Webhook** — `POST /api/webhooks/resend` verifies the svix signature via
  `resend.webhooks.verify` (`RESEND_WEBHOOK_SECRET`) before touching the
  payload. `email.received` resolves the token → lead, dedupes on the
  deterministic communication id `inb_<email_id>` (provider retries are
  idempotent), fetches the full message (`emails.receiving.get`), stores a
  plain-text body (HTML is converted to text — inbound markup is never
  rendered), and notifies the assigned owner (or the shared mailbox when
  unassigned). `email.*` delivery events advance `deliveryState` on the
  matching outbound communication by rank, so replays never regress state.
- **Threading** — `threadId` is the id of the communication at the root of
  the thread; inbound mail correlates on `In-Reply-To`/`References` against
  stored Message-IDs, and the routing token provides the lead-level
  fallback. A lead can hold several threads.
- **Notifications** — staff alerts (new inquiry, customer reply) are a
  separate channel: sent to `TRADE_NOTIFICATION_EMAIL` or the assigned
  owner's `adminUsers` email, deep-linking to `/admin/trade?lead=<id>`, and
  never recorded on the lead. Notification failure never loses a stored
  inquiry or reply.
- **Attachments** — metadata only (filename/content-type/size); content is
  not downloaded or stored yet.
- **Logging** — operational logs carry ids and event names only; email
  bodies, recipients, and customer addresses are never logged.

### Admin payments (`/admin/payments`, issues #155 and #206)

One **Accept payment** workspace handles two rails, selected by the
admin and persisted as `paymentMethod` on the record (`lib/payments-common.ts`;
an absent `paymentMethod` in the request body defaults to `card` so older
clients stay compatible). **Card / Stripe** charges flow through **Stripe
Checkout** — Stripe's hosted payment page — chosen over Payment Element
because the card entry surface lives entirely on Stripe: no `NEXT_PUBLIC_`
publishable key, no Stripe.js in the bundle, no CSP change, and the session
`url` doubles as a shareable customer link (copy/QR/open) covering both
counter and remote collection. **Cash** never touches Stripe: staff take
the money, the server writes the record, and nothing else happens. The
Stripe client is built lazily via `getStripeClient()`
(`lib/stripe.ts`), so `next build` needs no Stripe values; `stripe` is
listed in `serverExternalPackages` alongside `firebase-admin`.

1. **Create:** `POST /api/admin/payments` validates input
   (`parsePaymentCreateBody` — required `clientRequestId` UUID,
   `paymentMethod` enum, purpose enum, integer-minor-unit amount bounded
   by `PAYMENT_MAX_AMOUNT_MINOR`, optional email/tour-date/attendees/note
   bounds). `createAdminPayment` then dispatches on the rail.

   For **card**, it writes the
   `payments/{clientRequestId}` record + `payment_created` event in a
   transaction (existing doc → replay/recovery, never overwrite), creates
   the Checkout Session with `idempotencyKey: paymentId`,
   `payment_method_types: ["card"]` — Checkout is restricted to the card
   payment rail so counter charges settle immediately; an explicit
   `payment_method_types` list also overrides Dashboard dynamic
   payment-method settings, so nothing else can leak in. The full
   policy — including which accelerated card methods may still appear —
   is in [operations/payments.md](operations/payments.md#payment-method-policy).
   The async_payment_* webhook handlers stay wired defensively, and
   `metadata.paymentId` + `client_reference_id` (no PII in metadata), and
   records the session id/url + `livemode` + `checkout_session_created`
   event. Session params are built from the **stored** record
   (`buildCheckoutSessionSpec`), so a browser can never tamper with the
   charged amount. Success/cancel URLs point at the static, noindex
   `/pay/complete` and `/pay/cancelled` pages — they carry no state — on
   the origin returned by `resolveCheckoutReturnBaseUrl`
   (`lib/stripe-config.ts`): the Vercel preview host on preview
   deployments (`VERCEL_BRANCH_URL ?? VERCEL_URL`), the canonical site
   origin in production, localhost in dev. Server-derived only — no
   caller-supplied return origin.

   For **cash**, `createAdminCashPayment` commits the same durable
   `payments/{clientRequestId}` record in one transaction — already
   `status: "paid"` with a concrete `paidAt` — plus `payment_created` and
   `cash_payment_recorded` events and, when the accounting integration is
   enabled, the `cash_payment` QBO sync record. No Stripe client is
   constructed and no session, PaymentIntent, link, or QR ever exists —
   Stripe-side fields stay absent rather than nulled. The replay contract
   is identical to card's (`paymentCreateMatches`): an identical retry
   returns `replayed: true`; a resubmission whose stored fields drifted
   (including the rail itself) returns 409.
2. **Collect (card rail):** the workspace (`components/admin-payments-workspace.tsx`
   behind `AdminAuthGate`) shows the session URL with copy, QR
   (`GET /api/admin/payments/[id]/qr` renders it server-side via `qrcode`),
   and open-link actions, and polls the refresh route while unresolved.
   None of this is offered for a cash payment — the record is already
   `paid`, so the detail shows the method and history instead of a link.
   Quick-pick tour purposes derive suggestions from the canonical
   `TOUR_PRODUCTS` prices; amounts are always staff-editable.
3. **Reconcile (card rail):** `POST /api/webhooks/stripe` verifies the signature
   (`STRIPE_WEBHOOK_SECRET`, raw body). A signed event is treated as a
   *hint*, not financial truth — `readStripeEventRefs` extracts only the
   event id/type + session id from
   `checkout.session.{completed,expired,async_payment_succeeded,
   async_payment_failed}`, then the Checkout Session is **re-fetched from
   Stripe** and canonical `status`/`payment_status`/`amount_total`/
   `currency` drive the decision (`canonicalSessionDecision`; unsettled
   sessions defer with a 500 so Stripe redelivers). Before a `paid`
   transition applies, `reconcilePaymentSnapshot` compares the canonical
   amount/currency/session id against the stored snapshot — a mismatch is
   quarantined (`reconciliation_mismatch` audit event +
   `reconciliationIssue` flag, never silently paid). `processStripeEvent`
   runs the dedupe-marker + transition inside one Firestore transaction
   (`planStripeEventApply` is the pure state machine; Stripe-terminal
   statuses never regress, `canceled` outranks a late `expired`). `paid`
   additionally enriches from the PaymentIntent's latest charge
   (`receiptUrl`, brand/last4 — best-effort). Session URLs are pinned to
   `https://checkout.stripe.com/` (`assertCheckoutSessionUrl`) and Stripe
   SDK failures cross the boundary only as `PaymentProviderError` (safe
   code + message). Manual `POST .../[id]/refresh` reconciles through the
   same canonical planner, and `POST .../[id]/cancel` expires the session
   on Stripe then marks `canceled` (unpaid statuses only).
4. **Refund:** `POST /api/admin/payments/[id]/refund` takes only `{reason,
   confirmation}` — the browser supplies intent, never a financial fact;
   the amount always comes from the stored record. `parseRefundBody`
   requires a non-empty reason (≤ `REFUND_REASON_MAX_LENGTH`) and the
   exact typed phrase `REFUND`.

   For the **card** rail, `refundAdminPayment` runs a
   claim → canonical-verify → provider → commit/revert pipeline (details
   and race/idempotency analysis in
   [operations/payments.md](operations/payments.md#refunds)): a Firestore
   transaction claims `paid → refunding` + `refund_requested` (retries
   resume, `refunded` is a no-op, so two admins can never both reach the
   provider); the exact canonical checks are in the linked operations
   guide. `refunds.create` fires under the deterministic
   per-attempt idempotency key `refund:<paymentId>:<attempt>` (full amount
   only — `attempt` is the durable counter each claim increments), and
   results commit in a second transaction — a provider failure releases
   the claim back to `paid` with `refund_failed` only after canonical
   proof no refund exists, a charge Stripe already reports refunded
   converges instead of re-refunding, and a `pending`/`requires_action`
   refund keeps `refunding` with the refund id stored until a later
   request reconciles the canonical `Refund.status` (only `succeeded`
   commits). The in-app window is `REFUND_WINDOW_MS` = 1 hour after
   `paidAt`, strict boundary (elapsed ≥ window rejects), enforced
   inside the claim transaction by `paymentRefundEligibility`. `refunding`
   and `refunded` are Stripe-terminal in `planStripeEventApply`, so no
   webhook or manual refresh can regress them. No refund webhook events
   are subscribed — the synchronous `refunds.create` response plus
   canonical re-fetch covers this workflow. Refunded payments drop out of
   the collected-today total (`isCollectedForDailyTotal`) while every
   original fact and history entry is preserved.

   For the **cash** rail the refund is a manual reversal, never a
   provider call: the same eligibility rule (paid, recorded `paidAt`,
   inside the 1-hour window — `paymentRefundEligibility` skips the
   Stripe-reference check for cash) and the same reason + typed-phrase
   gate apply, then a single Firestore transaction moves `paid →
   refunded`, records `refundAmountMinor`/`refundReason`/
   `refundedBy*`/`refundRequestedAt`/`refundedAt` and a
   `cash_refund_recorded` event. There is no `refunding` state to
   reconcile — handing cash back is synchronous — and no Stripe field is
   read or written. After the window there is no fallback surface for
   cash (the Stripe Dashboard guidance is card-only), matching
   `paymentRefundEligibility`'s cash-specific messages.
5. **Mode:** `livemode` from the Stripe object is stored per payment —
   card rail only, since cash carries no Stripe mode; the
   UI badges test-mode payments. No analytics events carry payment data.

Two Stripe API versions coexist by design: the registered webhook
endpoint is pinned to `2023-10-16` (payloads arrive under it) while the
installed `stripe` SDK pins its own version for outbound calls
(`2026-08-26.dahlia` at stripe v22). This is safe because the payload
contributes only ids — every financial fact is re-fetched canonically
under the SDK version. Receipt behavior (account email settings, the
best-effort `receiptUrl` fallback) is covered in
[operations/payments.md](operations/payments.md#receipts). Operational
setup — payment-method policy, webhook-verification procedure, branding,
and the production activation checklist — lives in
[docs/operations/payments.md](operations/payments.md).

## 12. Analytics and observability

- **GA4 via GTM:** `app/layout.tsx` renders `components/gtm-bootstrap.tsx`
  (gtm.js via `next/script`, container id from `NEXT_PUBLIC_GTM_ID`, no
  default), gated to `VERCEL_ENV === "production"` so previews/local/CI
  never send events; the component additionally renders nothing on
  `/admin*` paths. `lib/analytics.ts` exposes a typed
  `trackEvent(name, params)` helper that pushes
  `{ event: name, ...params }` to `window.dataLayer` with a fixed
  event-name union; pushes are refused on `/admin` pathnames and failures
  never propagate (consent, ad-blockers, SSR, non-production).
- **Page views:** the application owns all `page_view` generation —
  `components/page-view-tracker.tsx` pushes `page_view` on the initial
  mount and each App Router navigation (excluding `/admin*`); the GTM
  Google tag is configured `send_page_view=false`, so nothing else emits
  page views and duplication is impossible by construction.
- **Consent:** bundled Klaro (`klaro` npm package, BSD-3-Clause —
  self-hosted, no vendor service or ID) + Google Consent Mode v2.
  `lib/consent.ts` builds the GTM init script so `consent default`
  (denied) is pushed before `gtm.start`, declares the service registry
  (`CONSENT_SERVICES`), maps Klaro choices to `consent update`s, and
  builds the local Klaro config (policy-versioned cookie storage).
  `components/consent-manager.tsx` lazy-loads Klaro on public pages in
  every environment and returns null on `/admin*`; a footer "Cookie
  preferences" control (`components/consent-settings-link.tsx`) reopens
  the manager. Full architecture and owner checklists:
  `docs/operations/analytics.md`.
- **Google Maps (contextual consent, not Klaro):** the `/contact` embed is
  click-to-load — `components/contact-map.tsx` renders an intentional
  placeholder with a **Load map** action and inserts the iframe only on
  explicit click. The choice is component state (never persisted, never
  reads `ddb-consent-v1`) and works whether analytics consent is granted
  or denied — Maps is a functional embed, not an analytics service, so it
  does not belong to Consent Mode signals. `frame-src` still allows
  `https://www.google.com` for the embed itself; the **Get directions**
  link in the contact Location item is a user-initiated external
  navigation, not an embedded frame.
- **Custom events:** `beer_detail_view` (`BeerViewTracker` on beer detail),
  `trade_form_start/success/error` (`trade-inquiry-form`), `beer_filter`
  (`beers-filter-grid`), and outbound/CTA clicks via `TrackedLink`/
  `TrackedAnchor` and the declarative `data-analytics-event` attribute
  handled by `AnalyticsClickTracker` (delegated click listener, whitelisted
  snake-cased params via `collectAnalyticsParams`). Canonical taxonomy:
  `docs/operations/analytics.md`.
- **Vercel Analytics & Speed Insights:** `@vercel/analytics/next` `<Analytics/>`
  and `@vercel/speed-insights/next` `<SpeedInsights/>` mounted in the root
  layout — no config, automatic page-view/Web-Vitals collection.
- **Logging/diagnostics:** server code emits single-line structured JSON via
  `lib/log.ts` (`logInfo`/`logWarn`/`logError`, stable dot-namespaced event
  names, `requestId` correlation via `x-vercel-id`, defensive sensitive-key
  filtering). API catch blocks funnel through `apiErrorResponse`
  (`lib/api-error.ts`): `clientSafe` errors (e.g. `AdminAuthError`) keep
  their deliberate message/status; everything else is logged in full
  server-side and answered with a generic 500. `app/error.tsx` and
  `app/not-found.tsx` provide branded error/404 boundaries. There are no
  dashboards, alerts, or error-tracking integrations — see
  [docs/operations/observability.md](operations/observability.md) for the
  event-name table, log-safety rules, and how to correlate user reports.
- **Scope notes:** the observability audit landed under **Issue #20**
  (structured logs, consistent API error shape, error/404 boundaries, smoke
  suite now also fails on 5xx documents). The analytics-quality audit (event
  coverage, naming, conversion accuracy) remains owned by **Issue #24**.

## 13. Environment configuration

Names only — never commit values. Source of truth for names:
`.env.local.example` plus actual `process.env` reads in code.

### Public client configuration (`NEXT_PUBLIC_*`, baked into the client bundle)

| Variable | Role | Required? |
| --- | --- | --- |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Firebase client config | Runtime only — needed for real data/sign-in; `next build` succeeds without it (prerender reads resolve empty) |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Firebase client config | Runtime only |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Firebase client config | Runtime only |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | Firebase client config | Runtime only |
| `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` | Firebase client config | Runtime only |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Firebase client config | Runtime only |
| `NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID` | Firebase/GA measurement | Optional in code, used by GA fallback |
| `NEXT_PUBLIC_SITE_URL` | Canonical/OG/sitemap/robots base URL | Optional — defaults to `https://deepdivebrewing.com` everywhere |
| `NEXT_PUBLIC_GTM_ID` | GTM container id (`GTM-XXXXXXX`) | Production only — no default; the GA4 id `G-5VBQTMP37H` lives in the GTM container config |

### Server-only secrets/config

| Variable | Role | Required? |
| --- | --- | --- |
| `RESEND_API_KEY` | Resend client (lazy `getResendClient()`); supplied by the Vercel-managed Resend integration in deployed environments | Runtime only — required when mail is actually sent; trade route logs `trade_inquiry.notification_failed` (lead is already persisted), invitation send returns a structured failure |
| `RESEND_EMAIL_DOMAIN` | Injected by the Vercel Resend integration | **Not consumed** — explicit sender addresses are used instead |
| `TRADE_NOTIFICATION_EMAIL` | Staff mailbox: new trade inquiry alerts + customer-reply alerts on unassigned leads | Runtime only — falls back to `TRADE_INQUIRY_TO_EMAIL`; if neither is set the lead still persists and `trade_inquiry.notification_failed` is logged |
| `TRADE_INQUIRY_TO_EMAIL` | Legacy name for `TRADE_NOTIFICATION_EMAIL` | Deprecated fallback — kept so un-migrated deployments keep notifying |
| `TRADE_FROM_EMAIL` | Sender for customer-facing lead email | Optional — falls back to `RESEND_FROM_EMAIL`, then `trade@mail.deepdivebrewing.com` on the verified sending domain |
| `TRADE_REPLY_DOMAIN` | Inbound domain for per-lead reply/attach addresses (`<token>@<domain>`) | Optional — defaults to `reply.deepdivebrewing.com`; requires Resend inbound (MX) configuration |
| `RESEND_WEBHOOK_SECRET` | svix signing secret (`whsec_…`) for `POST /api/webhooks/resend` | Required for inbound email + delivery callbacks — the endpoint refuses events when unset |
| `RESEND_FROM_EMAIL` | Shared default sender (trade emails; fallback for invites) | Optional — defaults to `Deep Dive Brewing <noreply@mail.deepdivebrewing.com>` (`DEFAULT_RESEND_FROM_EMAIL` in `lib/resend-config.ts`, on the verified sending domain) |
| `ADMIN_INVITE_FROM_EMAIL` | Invite sender (preferred) | Optional — falls back to `RESEND_FROM_EMAIL`, then the shared default |
| `FIREBASE_ADMIN_PROJECT_ID` | Admin SDK credential | Yes for all `/api/admin/*` |
| `FIREBASE_ADMIN_CLIENT_EMAIL` | Admin SDK credential | Yes for all `/api/admin/*` |
| `FIREBASE_ADMIN_PRIVATE_KEY` | Admin SDK credential (PEM; stored with `\n` escapes) | Yes for all `/api/admin/*` |
| `SUPER_ADMIN_EMAIL` | Bootstrap allowlist — the only email `admin/bootstrap` will promote | Yes for bootstrap |
| `STRIPE_SECRET_KEY` | Stripe secret key for the admin payments feature — Checkout Session create/expire/retrieve and PaymentIntent retrieve via lazy `getStripeClient()` (`sk_test_*` selects test mode) | Runtime only — required when an operation calls `getStripeClient()`; build-safe otherwise |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_*`) for `/api/webhooks/stripe` signature verification | Runtime only — required for webhook processing; the route 500s without it rather than accept unsigned events |
| `NEXT_PUBLIC_SENTRY_DSN` | Error-monitoring ingest DSN for the server + browser SDKs (`lib/monitoring-shared.ts`); inlined into the client bundle by design — not a credential | Optional — reporting is enabled only when this is set **and** the environment is Vercel Production (`VERCEL_ENV` server-side / `NEXT_PUBLIC_VERCEL_ENV` client-side); preview/dev/CI never emit events |
| `SENTRY_ORG` | Sentry org slug for source-map upload (`withSentryConfig`) | Build time, Production scope — absent everywhere else |
| `SENTRY_PROJECT` | Sentry project slug for source-map upload | Build time, Production scope |
| `SENTRY_AUTH_TOKEN` | **Secret** — source-map upload auth (`withSentryConfig`) | Build time, Production scope; without it the upload step is disabled and builds stay inert |

### Operational/deployment configuration

| Variable | Role | Required? |
| --- | --- | --- |
| `VERCEL_DEPLOY_HOOK_URL` | Rebuild trigger target | Required for `/api/admin/rebuild` |
| `VERCEL_REBUILD_DEPLOY_HOOK_URL` | Fallback hook URL | Optional fallback (supported in code; not in `.env.local.example`) |
| `ADMIN_REBUILD_COOLDOWN_MS` | In-memory rebuild cooldown | Optional — defaults to 10 min |
| `ADMIN_INVITE_RESEND_COOLDOWN_MS` | Invitation resend cooldown | Optional — defaults to 60 s |

### CI build environment

`next build` in `.github/workflows/ci.yml` runs with **no environment
variables at all** — verified experimentally after the lazy-initialization
refactor (issue #18). Resend is only constructed at send time via
`getResendClient()` and Firebase client services only via `getFirebase*()`
first-use getters, so page-data collection evaluates no service clients.
Static generation's Firestore reads (`getBeers()` / `getVenues()` /
`getBeerBySlug()` / `getBeerStaticParams()`) see no config via
`hasFirebaseConfig()` and return their empty fallbacks without
initializing Firebase, so pages build with empty states and no SDK
warnings. Typecheck/lint/tests need no env either. No secrets or
placeholder values exist anywhere in CI.

## 14. Testing and verification strategy

- **Runner:** Node's built-in `node:test` with `tsx` (`npm test` runs
  `node --test "tests/**/*.test.ts"`). The glob requires Node ≥ 21 — satisfied
  by the repository's Node 24 runtime (on Node 20 the pattern silently matched
  zero files, which is why the runtime was normalized).
- **Coverage (`tests/`):** admin auth/claim parsing
  (`admin-auth`), admin-users record building/serialization, invitation
  policy/email/resend/cooldown logic, audit helpers, `admin-policy` mutation
  guards and the `checkAdminActorRecord` active-record policy, the trade-lead
  pipeline domain (`trade-leads-admin`: status model, follow-up
  classification, update planning, manual-lead validation, serializers,
  route-auth wiring),
  service-initialization config (`resend-config` key validation and sender
  selection, `lib/firebase.ts` import-time laziness/first-use caching), and
  **rules-content tests** that read `firestore.rules` and `storage.rules` as
  text and assert required patterns.
- **Emulator rules tests (`rules-tests/`):** `npm run test:rules`
  wraps `firebase emulators:exec --only firestore,storage` and evaluates the
  real rules via `@firebase/rules-unit-testing` — active/disabled/missing
  `adminUsers` records, role mismatches in both directions, unauthenticated
  and non-admin callers, public reads, the `tradeLeads` schema and its
  `activities` subcollection deny-all, superadmin
  collections, audit immutability, and the Storage cross-service lookup. Each
  test file uses its own `demo-*` project so parallel `node:test` files never
  share emulator state. (`firebase-tools` and `@firebase/rules-unit-testing`
  are devDependencies; Java is required locally for the emulator.)
- **CI (`.github/workflows/ci.yml`):** on PRs to `main` and pushes to `main` —
  `npm ci`, `npm run check:react-versions`, `npx tsc --noEmit`, `npm run lint`,
  `npm test`, `npm run test:rules` (Firestore/Storage emulators, no
  credentials — `demo-*` project IDs), `npm run build` (no env needed at
  all), `npx playwright test` (Chromium-only browser smoke tests against the
  build's `next start` output; traces/screenshots uploaded only on failure),
  `npm run check:md-links`.
  `permissions: contents: read`; no secrets, no deploy step.
- **Browser smoke tests (`smoke-tests/`):** Playwright suite run by CI after
  the build; Playwright's `webServer` starts `next start` on a fixed local
  port. Credential-free and deterministic — cross-origin requests (GA4,
  Firebase, etc.) are aborted and Vercel's `/_vercel/*` script endpoints are
  stubbed, so the suite never touches production services and asserts the
  stable shells/empty states that render without Firestore data. Covers the
  homepage, `/beers`, the `/beers/[slug]` not-found path, `/about`, `/trade`,
  `/contact`, `/where-to-buy`, and the `/admin` sign-in shell. Chromium only —
  it is a regression safety net, not a cross-browser matrix. Run locally with
  `npm run test:smoke` (builds first); a prior `npm run build` lets
  `npx playwright test` reuse it. It intentionally does not cover
  authenticated admin flows against real auth, real form submissions, or
  cross-browser checks. `smoke-tests/accessibility.spec.ts` adds axe-core
  scans of the same deterministic routes (serious/critical violations fail;
  lesser findings are reported non-blocking) plus keyboard/skip-link/
  mobile-menu/reduced-motion assertions. `smoke-tests/admin-accessibility.spec.ts`
  covers the authenticated admin dashboard via `/admin-fixture` — a
  request-time env-gated route (`ADMIN_A11Y_FIXTURE`, set only by the
  Playwright `webServer`) that renders the real `AdminWorkspace`/
  `AdminAccessPanel` components with fixture data and Playwright-mocked
  `/api/admin/*` calls; axe scans each tab and assertions cover record-list
  `aria-current`, required markers, status announcements, named confirm
  dialogs, and per-row accessible names. `smoke-tests/where-to-buy-filters.spec.ts`
  covers the venue filters via `/where-to-buy-fixture` — the same env-gated
  pattern (`WHERE_TO_BUY_FIXTURE`) rendering `VenueDirectory` against
  deterministic records from `lib/where-to-buy-fixture.ts`.
  `smoke-tests/carousel.spec.ts` covers homepage carousel interaction via
  `/carousel-fixture` (`CAROUSEL_FIXTURE`, `lib/carousel-fixture.ts`): pointer
  clicks must not re-align slides (only `:focus-visible` keyboard focus may
  scroll a slide into view), plus drag and arrow navigation. See
  [`docs/operations/accessibility.md`](./operations/accessibility.md).
- **Local-only scripts (`scripts/`):** Playwright-based manual diagnostics
  (`screenshot-check`, `overflow-check`, `hero-video-*`),
  `optimize-assets.mjs`, and Admin-SDK utilities (`bootstrap-superadmin.ts`,
  `prune-trade-leads.ts`, `seed-beers.ts`,
  `seed-venues.ts`). These remain
  manual/local; the CI smoke suite lives in `smoke-tests/`.
- **Verification parity:** local pre-PR checks are the same commands CI
  runs, per `AGENTS.md`.

## 15. Security boundaries

| Boundary | Mechanism |
| --- | --- |
| Admin identity | Firebase Auth + custom claims (`admin`, `role`) + an existing, active `adminUsers` record whose role matches the claims — all checked server-side per privileged request via `requireAdminActor`/`requireSuperAdminActor`. |
| Privileged server access | Admin SDK in `server-only` modules, initialized from `FIREBASE_ADMIN_*`; never shipped to the client. |
| Client SDK writes | `firestore.rules` / `storage.rules`: `hasActiveAdmin` gates content reads/writes (claim + existing, active, role-matching `adminUsers` record via `get()`/`firestore.get()`); `adminUsers`/`adminInvitations`/`adminAuditLogs` require `hasActiveSuperAdmin` (audit logs immutable — no client update/delete); catch-all denies everything else. |
| Protected API routes | Every privileged `/api/admin/*` operation verifies the Bearer ID token, re-checks claims, and requires the actor's `adminUsers` record to be active and role-consistent; admin-mutation routes apply `admin-policy` guards (superadmin-only mutations, last-superadmin protection). Bootstrap and invitation-accept are documented lifecycle exceptions. |
| Rebuild authorization | `requireAdminActor` check (token + `admin` claim + active matching record) before the Vercel hook is called; hook URL is a server secret. |
| Environment secrets | Server-only vars never prefixed `NEXT_PUBLIC_`; CI uses no env at all; `.env.local` is gitignored. |
| Security headers / CSP | `next.config.ts` `headers()` sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`, and a CSP allowing self + Firebase/GA/Vercel origins; `redirects()` forces HTTPS + apex domain. |
| Audit trail | `adminAuditLogs` records sensitive admin actions (best-effort writes). |
| Spam boundary | Trade form honeypot (fake success) + shared Firestore-backed IP rate limit (5/10 min, `tradeInquiryRateLimits`, fails closed); the endpoint's only unauthenticated writes are server-side via the Admin SDK. |

`SECURITY.md` documents the vulnerability-reporting policy and the
public-vs-secret configuration split;
[`docs/operations/credential-rotation.md`](./operations/credential-rotation.md)
is the operational rotation/recovery runbook; this section intentionally only
summarizes the implemented boundaries.

## 16. Known architecture debt / follow-up work

Findings are concrete and verified against code. Existing issues already cover
most of them; new debt found here is listed for a future issue rather than
fixed in this PR.

- **~~`/trade` duplicate page sources~~** — resolved by **#46**: the tabled
  `page.mdx` stub was removed after it proved to serve the route on Linux
  builds; `page.tsx` is the sole canonical source (see §4).
- **~~Trade inquiries were email-only~~** — resolved by **#57**: the owner
  decided Firestore is the system of record. `/api/trade-inquiry` persists
  leads via the Admin SDK (`lib/trade-leads.ts`); the Resend email is a
  best-effort notification whose failure no longer loses the inquiry. The
  old public-create `tradeLeads` rule was replaced with a deny-all client
  rule since no client access is needed.
- **~~Module-load Resend construction~~** — resolved by **#18**: the trade
  route and invitation email now share `getResendClient()` (`lib/resend.ts`),
  a lazy server-only singleton validated at send time, and `lib/firebase.ts`
  exposes lazy `getFirebase*()` getters. `next build` requires no env.
- **In-memory, per-instance state**: the rebuild cooldown in
  `/api/admin/rebuild` is process-local module state — it resets on cold
  start, does not coordinate across serverless instances, and differs from
  the persisted `meta/siteRebuild.cooldownUntil` bookkeeping. Acceptable at
  current scale; worth revisiting under **#18/#20** follow-ups. (The
  trade-inquiry rate limiter moved to the shared `tradeInquiryRateLimits`
  collection.)
- **`content/` is a dead directory** (`.gitkeep` only); MDX lives under
  `app/(pages)`. Minor cleanup candidate.
- **No ISR/revalidation strategy**: public content is fully build-time; every
  content edit needs a full deploy-hook rebuild. Fine at current scale; a
  future consideration under performance work.

Issue-indexed follow-ups (unchanged scope, listed for orientation):

| Issue | Area |
| --- | --- |
| #12 | `SECURITY.md` rewrite / credential-rotation docs — **resolved**: `SECURITY.md` rewritten and `docs/operations/credential-rotation.md` added |
| #13 | Contribution templates |
| #14 | Dependabot — **resolved**: weekly npm + GitHub Actions updates via `.github/dependabot.yml` (grouped minor/patch tooling, individual runtime/major PRs, `type: dependencies` label, no auto-merge; react/react-dom declared-version alignment enforced in CI by `npm run check:react-versions`) |
| #16 | Node/runtime normalization — **resolved**: Node 24 via `.nvmrc` + `engines.node` (see §2) |
| #17 | Deterministic browser smoke tests in CI — **resolved**: `smoke-tests/` Playwright suite (Chromium) runs in Verify against the production build via `webServer` + `next start`; credential-free, externals intercepted (see §14) |
| #18 | Environment/service-initialization hardening — **resolved**: lazy `getResendClient()` + `getFirebase*()` getters; `next build` needs no env (see §13) |
| #20 | Observability — **resolved**: structured server logging (`lib/log.ts`), consistent API error responses (`lib/api-error.ts`), `x-vercel-id` request correlation in logs, branded `app/error.tsx`/`app/not-found.tsx` boundaries, smoke suite fails on 5xx documents (see §12 and `docs/operations/observability.md`) |
| #21 | Accessibility — **resolved**: axe-core scans (serious/critical gate) + keyboard/skip-link/reduced-motion assertions in `smoke-tests/accessibility.spec.ts`; carousel autoplay removed (WCAG 2.2.2 + brand rule), decorative media hidden from AT, global `:focus-visible` default, `prefers-reduced-motion` CSS, admin status live regions, trade-form `autocomplete`/required markers. Authenticated admin dashboard audited via `smoke-tests/admin-accessibility.spec.ts` + `/admin-fixture` (env-gated, fixture data, mocked admin APIs): tablist badge fix, record-list `aria-current`/list semantics, per-row action names, destructive-action styling + named confirms, required markers, input-border contrast (see `docs/operations/accessibility.md`) |
| #22 | SEO — **resolved**: apex `deepdivebrewing.com` confirmed as canonical (www→apex 308); robots.txt disallows admin/fixture/trade-placeholder/API surfaces; trade placeholders + 404 carry `noindex`; `/where-to-buy` OG/Twitter added (was inheriting root `og:url "/"`); beer detail gained `BreadcrumbList` JSON-LD + `#brewery` entity `@id`s; `smoke-tests/seo.spec.ts` asserts titles/descriptions/canonicals/noindex/robots/sitemap/JSON-LD in CI (see `docs/operations/seo.md`) |
| #23 | Performance — **resolved**: Firebase client SDK removed from public-route bundles (`beerImageUrl` moved to Firebase-free `lib/utils.ts`; SDK chunk now loads only on `/admin`); homepage `<video poster>` raw-image double-download replaced by an always-rendered `next/image` poster underlay; first `/beers` card marked `priority` (it was the route's lazy LCP image). Lab LCP on `/` 6.4s→3.7s, transfer −584KB; every route −~140KB. Source-assertion tests guard the boundaries; no CI score gate (see `docs/operations/performance.md`) |
| #24 | Analytics-quality audit — **resolved**: GA4 gated to production builds (`VERCEL_ENV`); SPA `page_view` added via `page-view-tracker.tsx` (verified gtag never saw client-side navigations); `/admin*` excluded; venue website clicks renamed `where_to_buy_click`→`retailer_click` with `partner_name`→`venue_slug`; added `email_click`, `social_click`, `beer_filter`; `beer_detail_view` status param fixed; PII-free param whitelist; `smoke-tests/analytics.spec.ts` + `tests/lib/analytics.test.ts` assert exact-once/param/PII semantics in CI (see `docs/operations/analytics.md`) |
| #29 | Harden admin authorization — **resolved**: privileged routes now require an active `adminUsers` record with role agreement via `requireAdminActor`/`requireSuperAdminActor` |
| #30 | Harden Firebase client-write authorization — **resolved**: `firestore.rules`/`storage.rules` now require an active, role-matching `adminUsers` record in addition to claims (Storage via cross-service `firestore.get()`); covered by emulator rules tests |
| #34 | Critical `next` advisories — **resolved**: `next`/`@next/mdx`/`eslint-config-next` 16.2.10 → 16.3.5 (vulnerable range `<=16.3.2`); transitive `sharp` 0.35.4, `postcss` 8.5.28 (override floor raised `^8.5.10` → `^8.5.23`), `nanoid` 3.3.19, `baseline-browser-mapping` 2.11.24. `npm audit --omit=dev` is clean; remaining findings are dev-only transitive deps |
| #46 | `/trade` route collision — **resolved**: `page.mdx` stub removed; `page.tsx` is the sole canonical route (collision resolution was platform-dependent — Windows served TSX, Linux served MDX). Smoke test asserts TSX-only markers (see §4) |
| #56 | GTM migration — **resolved**: direct `gtag.js` replaced by `components/gtm-bootstrap.tsx` (production + `NEXT_PUBLIC_GTM_ID` gated, never rendered on `/admin*`); `lib/analytics.ts` pushes canonical `{ event, ...params }` to `window.dataLayer` with push-time `/admin` exclusion; app owns all `page_view`s (GTM Google tag `send_page_view=false`); taxonomy unchanged (see §12 and `docs/operations/analytics.md`) |
