import { all, get, run, tx, id } from '../db.js';
import { config } from '../config.js';
import { fail, str, isEmail, sha256, token, hashPassword, checkPassword, encrypt, decrypt, newTotpSecret, totpStep } from '../lib/util.js';
import { route, limit, setSession, cookies } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { queueEmail } from './notifications.js';

const SESSION_S = 12 * 3600;
const DUMMY = await hashPassword('timing-equaliser-password');
const password = v => { if (typeof v !== 'string' || v.length < 10 || v.length > 200) fail('Password must be 10 to 200 characters'); return v; };
const emailOf = v => { const e = str(v, 'Email', { min: 3, max: 254 }).toLowerCase(); if (!isEmail(e)) fail('Enter a valid email'); return e; };
export const publicUser = u => ({ id: u.id, email: u.email, name: u.name, emailVerified: !!u.email_verified, mfa: !!u.totp_secret, admin: !!u.is_admin });

export function currentUser(req) {
  const t = cookies(req).npa;
  if (!t) return null;
  return get(`SELECT u.*, s.token_hash, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND u.suspended=0`, sha256(t), Date.now()) || null;
}
function emailToken(user, kind, ms) {
  const t = token();
  run('DELETE FROM email_tokens WHERE user_id=? AND kind=?', user.id, kind);
  run('INSERT INTO email_tokens(token_hash,user_id,kind,expires_at) VALUES(?,?,?,?)', sha256(t), user.id, kind, Date.now() + ms);
  return `${config.appUrl}/#/auth/${kind === 'verify' ? 'verify-email' : 'reset-password'}/${t}`;
}
function useToken(t, kind) {
  const row = get('SELECT * FROM email_tokens WHERE token_hash=? AND kind=? AND expires_at>?', sha256(String(t || '')), kind, Date.now());
  if (!row) fail('This link is invalid or has expired');
  run('DELETE FROM email_tokens WHERE token_hash=?', row.token_hash);
  return row.user_id;
}
const sendVerify = u => queueEmail(null, u.email, 'Verify your NairaPay email', 'Confirm your email address:\n' + emailToken(u, 'verify', 864e5));
function newSession(res, req, ip, userId) {
  const t = token();
  run('INSERT INTO sessions(token_hash,user_id,created_at,expires_at,user_agent,ip) VALUES(?,?,?,?,?,?)',
    sha256(t), userId, Date.now(), Date.now() + SESSION_S * 1000, String(req.headers['user-agent'] || '').slice(0, 200), ip);
  setSession(res, t, SESSION_S);
}

route('POST', '/api/auth/register', async ({ body, ip }) => {
  limit('reg:' + ip, 10, 36e5);
  const name = str(body.name, 'Name', { min: 1, max: 80 }), email = emailOf(body.email), pw = password(body.password);
  const hash = await hashPassword(pw);
  const uid = id();
  tx(() => {
    if (get('SELECT 1 x FROM users WHERE email=?', email)) fail('An account with that email already exists', 409);
    run('INSERT INTO users(id,email,name,pass_hash,email_verified,created_at) VALUES(?,?,?,?,?,?)', uid, email, name, hash, config.requireEmailVerification ? 0 : 1, Date.now());
    run('INSERT INTO businesses(id,owner_id,webhook_secret) VALUES(?,?,?)', id(), uid, token(24));
    audit(null, uid, 'user.register', email);
  });
  if (config.requireEmailVerification) sendVerify(get('SELECT * FROM users WHERE id=?', uid));
  return { registered: true, verifyEmail: config.requireEmailVerification };
}, { auth: false });

route('POST', '/api/auth/login', async ({ body, req, res, ip }) => {
  const email = emailOf(body.email);
  limit('login-ip:' + ip, 30, 15 * 60000);
  limit('login:' + email, 10, 15 * 60000);
  const u = get('SELECT * FROM users WHERE email=?', email);
  const ok = await checkPassword(String(body.password || ''), u?.pass_hash || DUMMY);
  if (!u || !ok || u.suspended) fail('Wrong email or password', 401);
  if (!u.email_verified && config.requireEmailVerification) { sendVerify(u); fail('Verify your email first. We sent a new link.', 403, 'unverified'); }
  if (u.totp_secret) {
    if (!body.code) fail('Enter your 6-digit authenticator code', 401, 'mfa_required');
    const step = totpStep(decrypt(u.totp_secret), String(body.code), u.totp_last_step);
    if (!step) fail('Wrong or already used code', 401, 'mfa_required');
    run('UPDATE users SET totp_last_step=? WHERE id=?', step, u.id);
  }
  newSession(res, req, ip, u.id);
  audit(null, u.id, 'user.login', ip);
  return { user: publicUser(u) };
}, { auth: false });

route('POST', '/api/auth/verify-email', ({ body }) => {
  run('UPDATE users SET email_verified=1 WHERE id=?', useToken(body.token, 'verify'));
  return { verified: true };
}, { auth: false });

route('POST', '/api/auth/forgot-password', ({ body, ip }) => {
  limit('forgot:' + ip, 5, 36e5);
  const u = get('SELECT * FROM users WHERE email=?', emailOf(body.email));
  if (u) queueEmail(null, u.email, 'Reset your NairaPay password', 'Reset your password (valid for 30 minutes):\n' + emailToken(u, 'reset', 30 * 60000));
  return { message: 'If that account exists, a reset link has been sent.', emailEnabled: !!config.resendKey };
}, { auth: false });

route('POST', '/api/auth/reset-password', async ({ body, ip }) => {
  limit('reset:' + ip, 10, 36e5);
  const hash = await hashPassword(password(body.password));
  tx(() => {
    const uid = useToken(body.token, 'reset');
    run('UPDATE users SET pass_hash=?, email_verified=1 WHERE id=?', hash, uid);
    run('DELETE FROM sessions WHERE user_id=?', uid);
    audit(null, uid, 'user.password_reset');
  });
  return { reset: true };
}, { auth: false });

route('POST', '/api/auth/logout', ({ user, res }) => { run('DELETE FROM sessions WHERE token_hash=?', user.token_hash); setSession(res, '', 0); return { ok: true }; });
route('GET', '/api/auth/sessions', ({ user }) => all('SELECT created_at createdAt, user_agent agent, ip, token_hash=? current FROM sessions WHERE user_id=? AND expires_at>? ORDER BY created_at DESC', user.token_hash, user.id, Date.now()));
route('POST', '/api/auth/sessions/revoke-others', ({ user }) => { run('DELETE FROM sessions WHERE user_id=? AND token_hash!=?', user.id, user.token_hash); audit(null, user.id, 'user.sessions_revoked'); return { ok: true }; });
route('POST', '/api/auth/password', async ({ user, body }) => {
  limit('pw:' + user.id, 5, 15 * 60000);
  if (!await checkPassword(String(body.current || ''), user.pass_hash)) fail('Current password is wrong', 403);
  run('UPDATE users SET pass_hash=? WHERE id=?', await hashPassword(password(body.password)), user.id);
  run('DELETE FROM sessions WHERE user_id=? AND token_hash!=?', user.id, user.token_hash);
  audit(null, user.id, 'user.password_change');
  return { ok: true };
});
route('POST', '/api/auth/mfa/setup', ({ user }) => {
  if (user.totp_secret) fail('Two-factor is already on', 409);
  const secret = newTotpSecret();
  run('UPDATE users SET totp_pending=? WHERE id=?', encrypt(secret), user.id);
  return { secret, uri: `otpauth://totp/NairaPay:${encodeURIComponent(user.email)}?secret=${secret}&issuer=NairaPay` };
});
route('POST', '/api/auth/mfa/enable', ({ user, body }) => {
  limit('mfa:' + user.id, 10, 15 * 60000);
  if (!user.totp_pending || !totpStep(decrypt(user.totp_pending), String(body.code))) fail('Code does not match');
  run('UPDATE users SET totp_secret=totp_pending, totp_pending=NULL WHERE id=?', user.id);
  audit(null, user.id, 'user.mfa_enabled');
  return { ok: true };
});
route('POST', '/api/auth/mfa/disable', async ({ user, body }) => {
  limit('mfa:' + user.id, 10, 15 * 60000);
  if (!await checkPassword(String(body.password || ''), user.pass_hash)) fail('Password is wrong', 403);
  run('UPDATE users SET totp_secret=NULL, totp_last_step=0 WHERE id=?', user.id);
  audit(null, user.id, 'user.mfa_disabled');
  return { ok: true };
});
