# Washover landing form → BWC client requests

Migration: `supabase/115_washover_inquiry_requests.sql` (additive; preserves existing records).

The landing page calls `submit_washover_inquiry(short_code, request_id, input)` with the existing public booking link. The server validates that the link, business and selected branch are active. It does not expose appointment/customer reads. The receipt table has RLS enabled and no direct anon/authenticated access.

Requests use the existing Schedule intake contract: `created_by = null`, `client_response = call` (estimate) or `visit` (preferred visit). Thus they appear in **Client Requests**, not the staff calendar. Staff use **Prepare staff schedule**, review the form, then **Save schedule**. An estimate's date is its Philippine intake date, explicitly marked as not a visit booking.

The underlying legacy appointment status is `Scheduled`; it must not be interpreted as staff-confirmed without checking the creator/source. This release preserves the existing separate-client-request workflow and does not change its record conversion behavior.

Request IDs are retry-safe; matching normalized inquiries are deduplicated for 24 hours within the same branch. Duplicate request IDs cannot change payload. New requests are limited to 3/contact/hour and 100/business/hour, with a 500-receipt/hour cap including alias requests. These are baseline safeguards, not a substitute for CAPTCHA/edge rate limits before a public advertising launch.

The initial private preview did not include Pixel. The public release below adds consent-first Pixel; CAPI, paid ads launch, cash/invoice updates and automatic payment remain excluded.

Tests require PGlite (`BWC_PGLITE_PATH` may specify its absolute installed location):

`node --test tests/washover-inquiries.test.cjs`

Production verification on 2026-12-11: both branches and duplicate retries passed inside a rolled-back transaction. Before/after business appointment count was 70; no permanent test inquiry receipts remained.

## Public washover release (12 December 2026)

Public path: `https://www.business-web-center.com/washover/`. Static files and approved media are in `washover/`; the private dashboard does not load the Pixel. The service worker explicitly excludes this public path from the staff app cache.

Apply `supabase/122_public_washover_intake.sql` before publishing. Public clients must now call `create_washover_browser_challenge(request_id)` followed by `submit_public_washover_inquiry(request_id,input,solution)`. Direct anonymous access to the old core RPC is revoked; the old private preview form is superseded by this public form. No pre-existing records are backfilled into the new retention cohort.

The five-minute, one-use verification is server-checked SHA-256 proof-of-work in a browser worker, not a human CAPTCHA. It adds friction to automated submissions but is not complete bot protection. Existing contact/business limits, honeypot, strict branch routing and retry/dedup checks remain. Monitor abuse before scaling spend; add managed edge protection if volume requires it.

Meta dataset/Pixel: `1407515504608359` (15M Auto Care Website). Measurement defaults off. Only an explicit allowance loads the Meta script; it sends PageView and a Lead after a confirmed server receipt. Lead event IDs use the canonical receipt UUID. Names, phones, vehicle descriptions and notes are not custom event parameters. Automatic advanced matching, automatic events and detailed page/product enrichment are off. CAPI is not configured. Optional allowlisted campaign labels are saved only with separate measurement permission. Unknown URL parameters are removed before Pixel loads.

New public inquiries use notice `bwc-washover-2026-12-12` and a private lifecycle row. After six calendar months without meaningful contact, unconverted inquiry personal details are removed from active records; anonymous totals remain. Staff can use **Mark contacted** after a genuine conversation. A staff-created booking marks the inquiry converted. Existing bookings, invoices, cash, expenses and historical records are not cleaned up by this job. New inquiry audit entries keep identifiers/status, not duplicate PII snapshots.

Daily retention job (19:00 UTC = 03:00 Asia/Manila): `bwc-washover-six-month-retention`, command `select public.expire_washover_inquiries();`. It handles at most 200 eligible inquiries per run. Monitoring should check `cron.job_run_details`. Provider backups and technical logs follow their own retention schedules; this job does not erase those.

The idempotent job installation is recorded in `supabase/123_washover_retention_schedule.sql`.

Business/privacy contact approved by owner: **15M Automotive Care Services**, **0969 165 0652**, **15mbranch2@gmail.com**. The user approved one TEST ONLY inquiry per branch, not a confirmed appointment. Do not call those test inquiries or launch paid ads as part of verification.

Regression tests: `node --test tests/washover-public.test.cjs` plus the full suite. Before deployment, 922 tests passed with zero failures. Production release and Meta event verification must be recorded separately; local tests are not evidence of live Meta ingestion.

### Live verification, 12 December 2026

- Public release commit: `854853e`; GitHub main push and live `/washover/` confirmed.
- Database migration first rehearsed with rollback, then committed. Existing appointment count remained 74 and receipt count remained zero before approved test submissions. No financial tables were changed.
- Daily retention job was verified active at `0 19 * * *` (03:00 Manila).
- Santa Rosa TEST ONLY reference: `d84f314f-a58c-4f77-8864-06ef262ba8aa`.
- Santo Tomas TEST ONLY reference: `c1d14f26-e19b-412f-a07a-6b6587d10749`.
- Both are callback/estimate inquiries, created without a staff creator, with DO NOT CALL / DO NOT BOOK notes. Appointments now total 76. A cross-tab duplicate test returned the original Santa Rosa reference; three request receipts still correspond to only two inquiry/lifecycle records.
- Mobile-width page checked without horizontal overflow; public form browser checks completed and both receipts rendered successfully.
- Pixel DOM state was off with zero Meta scripts before consent, and loaded after consent. Official Meta manual setup was completed for the matching ID. Detailed page/product info, automatic events and automatic advanced matching were verified off afterward.
- **Meta event ingestion is not yet verified.** Test Events showed no received activity during this session; the Overview also said reporting may take up to 30 minutes. Do not describe the page as fully ads-ready or launch a campaign until PageView and Lead are visibly received in Events Manager. The BWC staff UI required a fresh sign-in, so branch routing was verified through database results, not a signed-in Client Requests screen.
- No paid campaign, budget, CAPI token, actual booking or payment was created. Test inquiries were retained, not deleted.

Suggested ad URL parameters (replace campaign labels/IDs with the real ad setup): `utm_source=facebook&utm_medium=paid_social&utm_campaign=washover&utm_content=video_review&campaign_id={{campaign.id}}&adset_id={{adset.id}}&ad_id={{ad.id}}`. The final Meta ad URL must use resolved labels/IDs without customer information. Campaign labels are retained only when optional measurement is allowed.

### Pixel consent-queue repair

Chrome Network inspection reproduced a successful `fbevents.js` download with no subsequent configuration/event requests. The current Meta SDK stops draining its bootstrap queue when consent is revoked; a grant left behind that lock in the same queue cannot release it. The page now grants through the initialized SDK's `callMethod` after script load, then sends PageView and any confirmed, permitted pending Lead. Revoking during load cancels pending events. Unsent Leads are not marked in session deduplication storage. A script download without SDK initialization is not considered ready.

Eight new lock-aware regression cases cover delayed initialization, withdrawal/regrant, duplicate receipts, blocked scripts and malformed local dedupe data. The focused Pixel/public-intake suite passes all 20 tests. Live ingestion must still be checked after deployment; a loaded script is not evidence of receipt by Meta. No dataset ID, consent default, matching setting, campaign, financial record or intake database schema is changed by this repair.

#### Live ingestion verified after repair

- Fix commit `7c345a6` pushed to GitHub main; the public page loaded `pixel.js?v=20261212-consent-ready`.
- On 12 December 2026, Meta Test Events for **15M Auto Care Website / 1407515504608359** showed **Receiving activity** from `www.business-web-center.com`.
- Browser PageView was **Processed** at 23:53:52 and 23:54:15 (two separate consented page visits).
- Browser Lead was **Processed** at 23:54:23, with event ID `washover-lead-d84f314f-a58c-4f77-8864-06ef262ba8aa`.
- The page returned the original Santa Rosa reference and **Your existing request is confirmed. No second inquiry was created.** No additional customer inquiry was added by this retry.
- Meta's expanded Lead details showed only the three configured custom parameters: `content_name: Washover inquiry`, `content_category: exterior`, `branch: santa-rosa`. It listed browser IP address/user agent; no name, phone, vehicle or notes were sent as event parameters.
- This resolves the earlier unverified-ingestion limitation. PageView/Lead tracking is verified; paid campaign creation/launch, CAPI and spend changes remain outside this task. Test Events was left open for the owner; the temporary native Chrome diagnostic tab was closed while the original staff BWC tab remained open.
