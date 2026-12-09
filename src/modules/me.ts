import { Api, bumpUser, send } from '../http/api.js';
import { parse, z, str, uuid } from '../http/validate.js';
import { E } from '../errors.js';
import { withTx } from '../db.js';
import { auditReq } from '../lib/audit.js';
import { loadMemberships, userDto } from './auth.js';

const patchSchema = z.strictObject({
  fullName: str(120).optional(),
  avatarMediaId: uuid.nullable().optional(),
});
const tokenSchema = z.strictObject({ token: str(4096), platform: z.enum(['android', 'ios', 'web']).default('android') });

const COLS = 'id, phone_e164, email, full_name, platform_role, avatar_media_id, must_change_password, is_active';

export function register(api: Api) {
  const { deps } = api;

  api.get('/me', { summary: 'Current user profile and salon memberships', tag: 'Profile', auth: 'user', returns: 'MeResult' }, async (req, res) => {
    const u = await deps.pool.query(`SELECT ${COLS} FROM users WHERE id = $1`, [req.auth!.userId]);
    send(res, { user: userDto(u.rows[0]), memberships: await loadMemberships(deps.pool, req.auth!.userId) });
  });

  api.patch('/me', { summary: 'Update profile (name, avatar via media id)', tag: 'Profile', auth: 'user', body: patchSchema, returns: 'User' }, async (req, res) => {
    const b = parse(patchSchema, req.body);
    if (b.avatarMediaId) {
      const m = await deps.pool.query("SELECT 1 FROM media WHERE id = $1 AND owner_user_id = $2 AND kind = 'avatar'", [b.avatarMediaId, req.auth!.userId]);
      if (!m.rowCount) throw E.validation('avatarMediaId must be one of your avatar uploads', [{ field: 'avatarMediaId', issue: 'unknown media' }]);
    }
    const u = await deps.pool.query(
      `UPDATE users SET full_name = COALESCE($2, full_name),
              avatar_media_id = CASE WHEN $3::boolean THEN $4::uuid ELSE avatar_media_id END, updated_at = now()
        WHERE id = $1 RETURNING ${COLS}`,
      [req.auth!.userId, b.fullName ?? null, b.avatarMediaId !== undefined, b.avatarMediaId ?? null],
    );
    send(res, userDto(u.rows[0]));
  });

  api.post('/me/device-token', { summary: 'Store an FCM device token', tag: 'Profile', auth: 'user', body: tokenSchema }, async (req, res) => {
    const b = parse(tokenSchema, req.body);
    await deps.pool.query(
      'INSERT INTO device_tokens (user_id, token, platform) VALUES ($1,$2,$3) ON CONFLICT (user_id, token) DO NOTHING',
      [req.auth!.userId, b.token, b.platform],
    );
    send(res, { ok: true });
  });

  api.get('/me/data', { summary: 'Export my personal data (DPDP access right)', tag: 'Profile', auth: 'user' }, async (req, res) => {
    const id = req.auth!.userId;
    const q = (sql: string) => deps.pool.query(sql, [id]).then((r) => r.rows);
    const [u, bookings, reviews, invoices, tokens] = await Promise.all([
      q('SELECT full_name, phone_e164, email, created_at FROM users WHERE id = $1'),
      q(`SELECT s.name AS salon_name, b.starts_at, b.status,
                COALESCE((SELECT array_agg(bi.name_snapshot ORDER BY bi.position) FROM booking_items bi WHERE bi.booking_id = b.id), '{}') AS services
           FROM bookings b JOIN salons s ON s.id = b.salon_id
          WHERE b.customer_id = $1 AND b.created_at > now() - interval '2 years' ORDER BY b.starts_at DESC`),
      q(`SELECT s.name AS salon_name, r.rating, r.comment, r.created_at FROM reviews r JOIN salons s ON s.id = r.salon_id
          WHERE r.customer_id = $1 AND r.created_at > now() - interval '2 years' ORDER BY r.created_at DESC`),
      q(`SELECT s.name AS salon_name, i.total_paise, i.created_at FROM invoices i JOIN bookings b ON b.id = i.booking_id JOIN salons s ON s.id = i.salon_id
          WHERE b.customer_id = $1 AND i.created_at > now() - interval '2 years' ORDER BY i.created_at DESC`),
      q('SELECT platform, created_at FROM device_tokens WHERE user_id = $1'),
    ]);
    const user = u[0];
    send(res, {
      user: { fullName: user.full_name, phone: user.phone_e164, email: user.email, createdAt: user.created_at },
      bookings: bookings.map((b) => ({ salonName: b.salon_name, startsAt: b.starts_at, services: b.services, status: b.status })),
      reviews: reviews.map((r) => ({ salonName: r.salon_name, rating: r.rating, comment: r.comment, createdAt: r.created_at })),
      invoices: invoices.map((i) => ({ salonName: i.salon_name, totalPaise: i.total_paise, createdAt: i.created_at })),
      memberships: await loadMemberships(deps.pool, id),
      deviceTokens: tokens.map((t) => ({ platform: t.platform, createdAt: t.created_at })),
      exportedAt: new Date().toISOString(),
    });
  });

  api.delete('/me', { summary: 'Delete (anonymise) my account: customer, salon owner or staff', tag: 'Profile', auth: 'user' }, async (req, res) => {
    const id = req.auth!.userId;
    const randomHash = await deps.hasher.hash(`deleted-${id}-${Date.now()}`);
    await withTx(deps.pool, async (c) => {
      const role = (await c.query<{ platform_role: string }>('SELECT platform_role FROM users WHERE id = $1 FOR UPDATE', [id])).rows[0]?.platform_role;
      if (role === 'salon_user') {
        // Lock the salon rows (ordered) so concurrent owner deletions of one salon serialise, then require another active owner.
        const mine = await c.query<{ salon_id: string }>(
          `SELECT DISTINCT st.salon_id FROM salon_staff st JOIN salon_roles r ON r.id = st.role_id
            WHERE st.user_id = $1 AND st.is_active AND r.name = 'owner' AND r.is_system ORDER BY st.salon_id`,
          [id],
        );
        await c.query('SELECT 1 FROM salons WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [mine.rows.map((m) => m.salon_id)]);
        for (const m of mine.rows) {
          const other = await c.query(
            `SELECT 1 FROM salon_staff st JOIN salon_roles r ON r.id = st.role_id
              WHERE st.salon_id = $1 AND st.is_active AND r.name = 'owner' AND r.is_system AND st.user_id <> $2 LIMIT 1`,
            [m.salon_id, id],
          );
          if (!other.rowCount) throw E.conflict('Transfer ownership or close the salon before deleting your account.', 'SOLE_OWNER');
        }
        // salon_staff rows are referenced by bookings, so deactivate and anonymise instead of deleting.
        await c.query("UPDATE salon_staff SET is_active = false, is_bookable = false, display_name = 'Deleted user', photo_media_id = NULL WHERE user_id = $1", [id]);
      }
      await c.query(
        `UPDATE users SET full_name = 'Deleted user', phone_e164 = NULL, email = $2, password_hash = $3, avatar_media_id = NULL,
                is_active = false, updated_at = now() WHERE id = $1`,
        [id, `deleted+${id}@trim.invalid`, randomHash],
      );
      if (role === 'customer') {
        await c.query("UPDATE bookings SET customer_name = 'Deleted user', customer_phone = NULL WHERE customer_id = $1", [id]);
        await c.query("UPDATE bookings SET status = 'cancelled', cancelled_reason = 'account deleted', version = version + 1, updated_at = now() WHERE customer_id = $1 AND status IN ('held','confirmed') AND starts_at > now()", [id]);
        await c.query("UPDATE reviews SET comment = NULL WHERE customer_id = $1", [id]);
      }
      await c.query('DELETE FROM device_tokens WHERE user_id = $1', [id]);
      await c.query("DELETE FROM media WHERE owner_user_id = $1 AND kind = 'avatar'", [id]);
      await c.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    });
    bumpUser(res, id);
    await auditReq(req, { action: 'user.deleted', entity: 'user', entityId: id });
    send(res, { ok: true });
  });
}
