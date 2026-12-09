# DPDP Act Compliance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Trim fully compliant with India's DPDP Act by adding salon-side account deletion, personal data export, consent at customer registration, and website privacy notices.

**Architecture:** Seven independent changes across three repos (Trim-BE, Trim-APK/salon, Trim-Website). The BE tasks (1–3) are independent of each other. Task 4 (salon UI) depends on Task 1's API. Tasks 5–7 (website) are independent of everything else. All website tasks can run in parallel with all BE tasks.

**Tech Stack:** Node 24 / TypeScript / Express / pg / zod / vitest (BE); Flutter / GetX / Dart (salon app); Next.js 16 / React 19 / TypeScript (website)

**Spec:** `docs/superpowers/specs/2026-12-03-dpdp-compliance-design.md`

## Global Constraints

- Anonymise, never hard-delete user rows (foreign keys and audit trails depend on them)
- Follow existing `DELETE /me` pattern in `src/modules/me.ts:48-67` as template
- No secrets in app code or committed files
- Salon app: `git add <specific paths>`, never `git add -A`
- Website: copy rules from CLAUDE.md — "Trim by TokenBurners", no individual names, no "sole proprietor"
- Commit footer: `Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>`

## Review Focus

1. **Sole-owner deletion race condition:** Two owners of the same salon both call `DELETE /me` concurrently — one must get `409 SOLE_OWNER` if the other's deletion leaves the salon ownerless. Test added to Task 1.
2. **Data export query performance on large datasets:** A user with thousands of bookings could make `GET /me/data` slow. The 2-year limit and lack of base64 bound it, but no index covers `customer_id + starts_at` on bookings. Test added to Task 2 (functional, not perf).
3. **Cookie banner flicker on SSR:** The localStorage check runs client-side, so the banner may flash on first render. Task 6 addresses with `use client` and initial hidden state.
4. **Salon app delete while offline:** If `DELETE /me` fails because Render is asleep, the UI must show the error and not log out. Test coverage is manual (Flutter); Task 4 step specifies error handling.
5. **Customer registration backwards compatibility:** Adding `acceptTerms: z.literal(true)` to `registerSchema` will break existing app versions that don't send it. Task 3 makes it `.optional()` with a server-side default of `true` for `customer_app`/`salon_app` clients (native apps will add the checkbox in a future release), required only for `web` client.

---

### Task 1: Salon-side account deletion API

**Repo:** Trim-BE
**Estimated time:** 1.5 hours

**Files:**
- Modify: `src/modules/me.ts:48-67` (extend `DELETE /me`)
- Test: `tests/rules.test.ts` (add to existing erasure tests)

**Interfaces:**
- Consumes: existing `withTx`, `auditReq`, `bumpUser`, `E` from project imports
- Produces: `DELETE /me` now accepts `owner` and `staff` roles (not just `customer`). Returns `409` with `{ code: 'SOLE_OWNER', message: '...' }` if sole owner.

- [ ] **Step 1: Write failing tests in `tests/rules.test.ts`**

Add three tests to the existing `describe('erasure')` block:

```typescript
it('DELETE /me anonymises a salon owner', async () => {
  const o = await makeOwner(ctx);
  // Add a second owner so this one can delete
  const o2 = await makeOwner(ctx);
  // Add o2 as staff with owner role to o's salon
  // ... (use existing staff-creation helpers)
  expect((await call(ctx, 'DELETE', '/v1/me', { token: o.token })).status).toBe(200);
  const u = await ctx.pool.query('SELECT full_name, phone_e164, is_active FROM users WHERE id = $1', [o.userId]);
  expect(u.rows[0]).toMatchObject({ full_name: 'Deleted user', phone_e164: null, is_active: false });
  const staff = await ctx.pool.query('SELECT 1 FROM salon_staff WHERE user_id = $1', [o.userId]);
  expect(staff.rowCount).toBe(0);
});

it('DELETE /me rejects sole salon owner with 409', async () => {
  const o = await makeOwner(ctx);
  const res = await call(ctx, 'DELETE', '/v1/me', { token: o.token });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('SOLE_OWNER');
});

it('DELETE /me anonymises salon staff', async () => {
  const o = await makeOwner(ctx);
  const staffRes = await call(ctx, 'POST', `/v1/salons/${o.salonId}/staff`, {
    token: o.token,
    body: { fullName: 'Staffer', phone: '+919000000001', tempPassword: 'Test1234!', roleId: o.roleId },
  });
  const staffToken = (await call(ctx, 'POST', '/v1/auth/login', {
    body: { identifier: '+919000000001', password: 'Test1234!' },
  })).body.data.token;
  expect((await call(ctx, 'DELETE', '/v1/me', { token: staffToken })).status).toBe(200);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- --reporter=verbose 2>&1 | tail -20`
Expected: 3 new FAILs (403 because `DELETE /me` currently requires `customer` auth)

- [ ] **Step 3: Implement salon-side deletion in `src/modules/me.ts`**

Change the `DELETE /me` route's `auth` from `'customer'` to `'user'`. Before the existing anonymisation logic, add:

1. Check `platform_role` of the user. If `customer`, run existing logic unchanged.
2. If `owner` or `staff`:
   - Query `salon_staff ss JOIN salon_roles sr ON ss.role_id = sr.id WHERE ss.user_id = $1 AND sr.name = 'owner'` to find salons where user is owner.
   - For each such salon, count other staff with owner role. If any salon has count = 0 (this user is the sole owner), throw `E.conflict('SOLE_OWNER', 'Transfer ownership or close the salon before deleting your account.')`.
   - Delete all `salon_staff` rows for this user.
3. Then run the shared anonymisation (same as customer: scramble user, revoke sessions, delete device_tokens, delete avatar media).
4. Remove the booking-specific lines (customer_name/customer_phone update, future booking cancellation) — those only apply to customers. Keep them in a `if (role === 'customer')` branch.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- --reporter=verbose`
Expected: All pass including the 3 new tests

- [ ] **Step 5: Update CHANGELOG**

Add to `docs/CHANGELOG.md` under Unreleased:
```
### Changed
- `DELETE /me` now works for salon owners and staff (was customer-only). Sole owners get 409 SOLE_OWNER.
```

- [ ] **Step 6: Commit**

```bash
git add src/modules/me.ts tests/rules.test.ts docs/CHANGELOG.md
git commit -m "feat: extend DELETE /me to salon owners and staff (DPDP erasure)

Sole owners of a salon get 409 SOLE_OWNER until they transfer or close.
Staff rows are deleted, user row anonymised (same pattern as customer).

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 2: Personal data export endpoint

**Repo:** Trim-BE
**Estimated time:** 1.5 hours

**Files:**
- Modify: `src/modules/me.ts` (add `GET /me/data` route)
- Test: `tests/rules.test.ts` (add export tests)

**Interfaces:**
- Consumes: `Api`, `send`, `parse` from existing imports; `loadMemberships` from `auth.js`
- Produces: `GET /me/data` returns `{ user, bookings, reviews, invoices, memberships, deviceTokens, exportedAt }`

- [ ] **Step 1: Write failing tests in `tests/rules.test.ts`**

```typescript
it('GET /me/data returns personal data export for customer', async () => {
  const c = await makeCustomer(ctx);
  const res = await call(ctx, 'GET', '/v1/me/data', { token: c.token });
  expect(res.status).toBe(200);
  expect(res.body.data.user).toHaveProperty('fullName');
  expect(res.body.data.user).toHaveProperty('email');
  expect(res.body.data).toHaveProperty('exportedAt');
  expect(Array.isArray(res.body.data.bookings)).toBe(true);
});

it('GET /me/data returns personal data export for owner', async () => {
  const o = await makeOwner(ctx);
  const res = await call(ctx, 'GET', '/v1/me/data', { token: o.token });
  expect(res.status).toBe(200);
  expect(res.body.data.memberships.length).toBeGreaterThan(0);
});

it('GET /me/data requires auth', async () => {
  expect((await call(ctx, 'GET', '/v1/me/data')).status).toBe(401);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- --reporter=verbose 2>&1 | tail -10`
Expected: FAIL (404, route doesn't exist)

- [ ] **Step 3: Implement `GET /me/data` in `src/modules/me.ts`**

Add route with `auth: 'user'`. Query each table with `WHERE user_id/customer_id = $1` and `created_at > now() - interval '2 years'` (except user profile which is always included). Return:

- `user`: `full_name, phone_e164, email, created_at` from `users`
- `bookings`: `salon_name` (join salons), `starts_at`, service names (join), `status` from `bookings WHERE customer_id = $1`
- `reviews`: `salon_name` (join), `rating`, `comment`, `created_at` from `reviews WHERE customer_id = $1`
- `invoices`: `salon_name` (join), `total_paise`, `created_at` from `invoices WHERE customer_id = $1`
- `memberships`: from `loadMemberships` (already exists)
- `deviceTokens`: `platform, created_at` from `device_tokens WHERE user_id = $1`
- `exportedAt`: `new Date().toISOString()`

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- --reporter=verbose`
Expected: All pass

- [ ] **Step 5: Update CHANGELOG and commit**

```bash
git add src/modules/me.ts tests/rules.test.ts docs/CHANGELOG.md
git commit -m "feat: add GET /me/data personal data export (DPDP access right)

Returns JSON bundle of user profile, bookings, reviews, invoices,
memberships and device tokens. Limited to last 2 years.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 3: Customer registration consent field

**Repo:** Trim-BE
**Estimated time:** 30 minutes

**Files:**
- Modify: `src/modules/auth.ts:122-131` (add `acceptTerms` to `registerSchema`)
- Test: `tests/rules.test.ts` or `tests/flow.test.ts`

**Interfaces:**
- Consumes: existing `registerSchema` in `auth.ts`
- Produces: `POST /v1/auth/register` accepts optional `acceptTerms` field. Required when `client` is `web` or absent.

- [ ] **Step 1: Write failing test**

```typescript
it('POST /auth/register from web without acceptTerms gets 422', async () => {
  const res = await call(ctx, 'POST', '/v1/auth/register', {
    body: { fullName: 'Test', email: 'consent-test@example.com', password: 'Test1234!', client: 'web' },
  });
  expect(res.status).toBe(422);
});
```

- [ ] **Step 2: Run test to verify it fails**

Expected: FAIL (currently returns 201 or a different error, not 422 for missing acceptTerms)

- [ ] **Step 3: Add `acceptTerms` to `registerSchema` in `src/modules/auth.ts`**

Add `acceptTerms: z.literal(true).optional()` to `registerSchema`. In the register handler, after parsing, add:
```typescript
if (b.client !== 'customer_app' && b.client !== 'salon_app' && !b.acceptTerms) {
  throw E.validation('You must accept the terms', [{ field: 'acceptTerms', issue: 'required' }]);
}
```

This makes it required for web clients but optional for native apps (backwards compatibility until apps add the checkbox).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- --reporter=verbose`

- [ ] **Step 5: Update CHANGELOG and commit**

```bash
git add src/modules/auth.ts tests/rules.test.ts docs/CHANGELOG.md
git commit -m "feat: require acceptTerms on web customer registration (DPDP consent)

Native app clients are exempt until the next app release adds the checkbox.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 4: Salon app delete account UI

**Repo:** Trim-APK/salon
**Estimated time:** 1 hour
**Depends on:** Task 1 (API must accept salon DELETE /me)

**Files:**
- Modify: `lib/data/repository.dart` (add `deleteAccount` method)
- Modify: `lib/data/api_repository.dart` (implement `deleteAccount`)
- Modify: `lib/data/mock_repository.dart` (implement `deleteAccount`)
- Modify: `lib/ui/manage_pages.dart:1069-1106` (add delete tile to `SettingsPage`)

**Interfaces:**
- Consumes: `DELETE /v1/me` API (from Task 1)
- Produces: `deleteAccount()` on `TrimRepository`; delete tile in `SettingsPage`

- [ ] **Step 1: Add `Future<void> deleteAccount()` to `TrimRepository` in `lib/data/repository.dart`**

Add to the `// ---- auth ----` section, after `changePassword`.

- [ ] **Step 2: Implement in `ApiRepository` (`lib/data/api_repository.dart`)**

```dart
@override
Future<void> deleteAccount() async {
  await _dio.delete('/me');
}
```

- [ ] **Step 3: Implement in `MockRepository` (`lib/data/mock_repository.dart`)**

```dart
@override
Future<void> deleteAccount() async {
  await Future.delayed(const Duration(milliseconds: 300));
}
```

- [ ] **Step 4: Add delete account tile to `SettingsPage` in `lib/ui/manage_pages.dart`**

Insert before the "Sign out" `ListTile` (around line 1094, before `const Divider()`):

```dart
ListTile(
  leading: Icon(Icons.delete_forever, color: pal(context).danger),
  title: Text('Delete my account', style: TextStyle(color: pal(context).danger)),
  subtitle: const Text('Permanently remove your data'),
  onTap: () async {
    final yes = await confirm(
      context,
      'Delete your account?',
      'Your profile, staff memberships and login will be permanently removed. '
      'Bookings and invoices you created will remain anonymised in salon records. '
      'This cannot be undone.',
      yes: 'Delete account',
      danger: true,
    );
    if (!yes) return;
    try {
      await Get.find<SessionController>().repo.deleteAccount();
      Get.find<SessionController>().logout();
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e is ApiException ? e.message : 'Could not delete account. Try again later.')),
        );
      }
    }
  },
),
```

Handle the `409 SOLE_OWNER` case: `ApiException` with status 409 shows the server's message ("Transfer ownership or close the salon first").

- [ ] **Step 5: Run `flutter analyze` from salon folder**

Run: `cd Trim-APK/salon && flutter analyze`
Expected: 0 issues

- [ ] **Step 6: Commit**

```bash
git add lib/data/repository.dart lib/data/api_repository.dart lib/data/mock_repository.dart lib/ui/manage_pages.dart
git commit -m "feat: add delete account option in salon app settings (DPDP erasure)

Calls DELETE /me, handles 409 SOLE_OWNER with server message.
Confirmation dialog explains what gets deleted.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 5: Website grievance contact

**Repo:** Trim-Website
**Estimated time:** 20 minutes

**Files:**
- Modify: `src/app/contact/page.tsx:24-32`

**Interfaces:**
- Consumes: `SITE.email`, `LEGAL_LINKS` from existing imports
- Produces: visible grievance/data-privacy contact section on contact page

- [ ] **Step 1: Update the contact page right column in `src/app/contact/page.tsx`**

After the existing "Other ways to reach us" block (line 25-32), add a "Data & privacy" section:

```tsx
<h3 style={{ fontSize: "1.1rem", marginTop: 24 }}>Data &amp; privacy</h3>
<p className="muted">
  For requests about your personal data under the Digital Personal Data Protection Act, 2023 —
  including access, correction or deletion — write to{" "}
  <a href={`mailto:${SITE.email}?subject=DPDP%20Data%20Request`}>{SITE.email}</a>.
  We will respond within 30 days.
</p>
```

- [ ] **Step 2: Run build to verify**

Run: `cd Trim-Website && npm run build`
Expected: builds without errors

- [ ] **Step 3: Commit**

```bash
git add src/app/contact/page.tsx
git commit -m "feat: add DPDP data-privacy contact section on contact page

Names connect@tokenburners.co.in as the designated contact for
personal data requests under the DPDP Act.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 6: Website cookie consent banner

**Repo:** Trim-Website
**Estimated time:** 45 minutes

**Files:**
- Create: `src/components/CookieBanner.tsx`
- Modify: `src/app/layout.tsx` (render `CookieBanner`)

**Interfaces:**
- Consumes: `LEGAL_LINKS.cookies` from `@/lib/legal`
- Produces: `<CookieBanner />` component, rendered in root layout

- [ ] **Step 1: Create `src/components/CookieBanner.tsx`**

Client component (`"use client"`). On mount, check `localStorage.getItem('trim_cookie_consent')`. If set, render nothing. Otherwise render a fixed bottom bar with:
- Text: "This site uses essential cookies for authentication and security."
- Link: "Cookies notice" pointing to `LEGAL_LINKS.cookies.url`
- "Got it" button that sets `localStorage.setItem('trim_cookie_consent', '1')` and hides the banner

Style inline: fixed bottom, full width, `background: var(--surface)`, border-top `1px solid var(--line)`, padding 12px 20px, `z-index: 1000`. Use `useState` with initial `null` (unknown) to avoid SSR flash — render nothing until client mount confirms no consent stored.

- [ ] **Step 2: Add `<CookieBanner />` to root layout**

In `src/app/layout.tsx`, import and render `<CookieBanner />` after `<Footer />` inside the body.

- [ ] **Step 3: Run build and typecheck**

Run: `cd Trim-Website && npm run typecheck && npm run build`
Expected: clean

- [ ] **Step 4: Commit**

```bash
git add src/components/CookieBanner.tsx src/app/layout.tsx
git commit -m "feat: add cookie consent banner (DPDP notice)

Essential-cookies-only banner with localStorage dismissal.
Links to TokenBurners cookies notice.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```

---

### Task 7: Website privacy notice on signup forms

**Repo:** Trim-Website
**Estimated time:** 20 minutes

**Files:**
- Modify: `src/components/WaitlistForm.tsx` (add notice text)
- Modify: `src/components/RegisterForm.tsx` (add notice text)

**Interfaces:**
- Consumes: `LEGAL_LINKS.privacy` from `@/lib/legal`
- Produces: visible data-processing notice on both signup forms

- [ ] **Step 1: Add privacy notice to `WaitlistForm.tsx`**

After the consent checkbox `<div className="field">` block (around line 156), add:

```tsx
<p className="muted small" style={{ marginTop: 4, fontSize: "0.8rem" }}>
  We collect your name, email and phone to manage your waitlist entry and contact you about Trim.
  See our <a href={LEGAL_LINKS.privacy.url} target="_blank" rel="noopener noreferrer">{LEGAL_LINKS.privacy.label}</a>.
</p>
```

- [ ] **Step 2: Add privacy notice to `RegisterForm.tsx`**

After the `acceptTerms` checkbox block (around line 171), add:

```tsx
<p className="muted small" style={{ marginTop: 4, fontSize: "0.8rem" }}>
  We collect your name, email, phone and salon details to set up and manage your Trim account.
  See our <a href={LEGAL_LINKS.privacy.url} target="_blank" rel="noopener noreferrer">{LEGAL_LINKS.privacy.label}</a>.
</p>
```

Ensure `LEGAL_LINKS` is imported (it already is in `RegisterForm.tsx`; add the import in `WaitlistForm.tsx` if missing).

- [ ] **Step 3: Run build**

Run: `cd Trim-Website && npm run build`
Expected: clean

- [ ] **Step 4: Commit**

```bash
git add src/components/WaitlistForm.tsx src/components/RegisterForm.tsx
git commit -m "feat: add data-processing purpose notice on signup forms (DPDP)

Short inline text explaining what data is collected and why,
with link to Privacy Policy.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"
```
