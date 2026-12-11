# Washover landing form → BWC client requests

Migration: `supabase/115_washover_inquiry_requests.sql` (additive; preserves existing records).

The landing page calls `submit_washover_inquiry(short_code, request_id, input)` with the existing public booking link. The server validates that the link, business and selected branch are active. It does not expose appointment/customer reads. The receipt table has RLS enabled and no direct anon/authenticated access.

Requests use the existing Schedule intake contract: `created_by = null`, `client_response = call` (estimate) or `visit` (preferred visit). Thus they appear in **Client Requests**, not the staff calendar. Staff use **Prepare staff schedule**, review the form, then **Save schedule**. An estimate's date is its Philippine intake date, explicitly marked as not a visit booking.

The underlying legacy appointment status is `Scheduled`; it must not be interpreted as staff-confirmed without checking the creator/source. This release preserves the existing separate-client-request workflow and does not change its record conversion behavior.

Request IDs are retry-safe; matching normalized inquiries are deduplicated for 24 hours within the same branch. Duplicate request IDs cannot change payload. New requests are limited to 3/contact/hour and 100/business/hour, with a 500-receipt/hour cap including alias requests. These are baseline safeguards, not a substitute for CAPTCHA/edge rate limits before a public advertising launch.

No Meta Pixel, CAPI, ads launch, cash/invoice updates or automatic payment is included. Optional allowlisted campaign labels are retained only if the visitor separately allows measurement. Contact information is never a tracking event.

Tests require PGlite (`BWC_PGLITE_PATH` may specify its absolute installed location):

`node --test tests/washover-inquiries.test.cjs`

Production verification on 2026-12-11: both branches and duplicate retries passed inside a rolled-back transaction. Before/after business appointment count was 70; no permanent test inquiry receipts remained.
