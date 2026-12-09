# DPDP Act Compliance — Design

**Date:** 2026-12-03
**Status:** Approved

## Intent & Why

India's Digital Personal Data Protection (DPDP) Act, 2023 requires that any platform processing personal data provides: informed consent, right to access, right to correction, right to erasure, grievance redressal, and purpose-limitation notices. Trim already has customer-side delete (`DELETE /me`), consent at waitlist signup, and privacy policy links everywhere. What's missing is salon-side erasure, data export, a formal privacy notice at customer registration, grievance contact, and a cookie banner.

## Goals

- Every user (customer or salon staff/owner) can delete their account and have personal data anonymised
- Every user can download a JSON export of all personal data Trim holds about them
- Customer registration collects explicit `acceptTerms` consent (owner registration already does)
- Website shows a cookie consent banner and names a data-privacy contact point
- Signup forms show a short purpose-limitation notice

## Non-goals

- Age verification (salon bookings are made by adults — salon staff or adult customers)
- Consent Manager registration (DPDP rules not yet enforced)
- Rewriting the TokenBurners privacy policy (that's a legal doc, not code)

## Constraints

- An owner who is the sole owner of a salon cannot delete their account without first transferring ownership or closing the salon (data integrity guard)
- Salon staff removal already deactivates via `setStaffActive`; delete account goes further by anonymising the `users` row
- The existing `DELETE /me` pattern (anonymise, don't hard-delete) must be followed — foreign keys and audit trails depend on the user row existing
- Three repos touched: Trim-BE, Trim-APK/salon, Trim-Website — each independently deployable

## Approaches

### A. Full DPDP compliance in one pass (Chosen)

Implement all missing items (salon delete, data export, consent fields, website notices) across three repos in one coordinated effort. The items are independent — each can be built and tested in isolation, making parallel agent execution natural.

**Why chosen:** The gaps are well-defined, the existing customer `DELETE /me` is a proven template, and shipping partial compliance doesn't reduce legal risk.

### B. Incremental (salon delete first, rest later)

**Why rejected:** The website changes (cookie banner, grievance contact, privacy notice) are trivial additions. Deferring them adds no value and leaves compliance gaps open.

## Design

### 1. Salon-side `DELETE /me` (Trim-BE)

Extend the existing `DELETE /me` in `src/modules/me.ts` to accept `owner` and `staff` roles (currently restricted to `customer`).

**Before anonymising, check:**
- If the user is the sole owner of any salon (only member with `owner` role), reject with `409 SOLE_OWNER` and message "Transfer ownership or close the salon first."
- If the user is staff, remove their `salon_staff` row(s)

**Anonymisation (same pattern as customer):**
- `users`: set `full_name='Deleted user'`, NULL phone, scramble email, hash password, NULL avatar, `is_active=false`
- `salon_staff`: delete rows for this user
- `sessions`: revoke all
- `device_tokens`: delete all
- `media` (avatars): delete
- `audit_log`: keep (anonymised user ID is fine for audit trails)

### 2. Data export `GET /me/data` (Trim-BE)

New endpoint in `src/modules/me.ts`. Auth: any `user`. Returns a JSON object:

```json
{
  "user": { "fullName", "phone", "email", "createdAt" },
  "bookings": [{ "salonName", "date", "services", "status" }],
  "reviews": [{ "salonName", "rating", "comment", "createdAt" }],
  "invoices": [{ "salonName", "total", "date" }],
  "memberships": [{ "salonName", "role", "joinedAt" }],
  "deviceTokens": [{ "platform", "createdAt" }],
  "exportedAt": "ISO timestamp"
}
```

No base64 image data in export (privacy + size). Bookings, reviews, invoices are the user's own records only. Limit to last 2 years to bound query size.

### 3. `acceptTerms` on customer registration (Trim-BE)

Add `acceptTerms: z.literal(true)` to `registerSchema` in `src/modules/auth.ts`. The field is validated but not stored (same pattern as owner registration — the act of registering with the checkbox is the consent record; `created_at` on the user row is the timestamp).

### 4. Salon app delete account UI (Trim-APK/salon)

Add a "Delete my account" tile in `SettingsPage` (`lib/ui/manage_pages.dart`), above the "Sign out" tile. Red icon + text. Tapping opens a confirmation dialog explaining what will be deleted. On confirm, calls `DELETE /me` via repository, then logs out.

**Repository changes:**
- Add `Future<void> deleteAccount()` to `TrimRepository`
- Implement in `ApiRepository` (DELETE /v1/me) and `MockRepository`

### 5. Website: grievance contact (Trim-Website)

Update `src/app/contact/page.tsx` to add a "Data & privacy" section naming `connect@tokenburners.co.in` as the contact for data-related requests under DPDP. No separate grievance officer needed at Trim's current scale — the existing email serves as the designated contact.

### 6. Website: cookie consent banner (Trim-Website)

Create `src/components/CookieBanner.tsx` — a simple dismissible bar at the bottom of the page. Text: "This site uses essential cookies for authentication and security. See our [Cookies notice]." Dismissal saved to `localStorage` key `trim_cookie_consent`. Render in the root layout.

### 7. Website: privacy notice on signup forms (Trim-Website)

Add a one-line notice below the consent checkbox on `WaitlistForm.tsx` and `RegisterForm.tsx`: "We collect your name, email and phone to manage your Trim account and communicate about the service. See our Privacy Policy."
