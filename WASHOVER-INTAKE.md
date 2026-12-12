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

Business/privacy contact approved by owner: **15M Automotive Care Services**, **0969 165 0652**, **15mbranch2@gmail.com**. The user approved one TEST ONLY inquiry per branch, not a confirmed appointment. Do not call those test inquiries or launch paid ads as part of verification.

Regression tests: `node --test tests/washover-public.test.cjs` plus the full suite. Before deployment, 922 tests passed with zero failures. Production release and Meta event verification must be recorded separately; local tests are not evidence of live Meta ingestion.
