// Usage: node scripts/user.js <make-admin|reset-password|disable-2fa> email [newPassword]
import { get, run } from '../src/db.js';
import { hashPassword } from '../src/lib/util.js';
import { audit } from '../src/lib/audit.js';

const [cmd, email, pw] = process.argv.slice(2);
const u = email && get('SELECT * FROM users WHERE email=?', email.toLowerCase());
if (!u) { console.error('User not found. Usage: node scripts/user.js <make-admin|reset-password|disable-2fa> email [password]'); process.exit(1); }
if (cmd === 'make-admin') run('UPDATE users SET is_admin=1, email_verified=1 WHERE id=?', u.id);
else if (cmd === 'disable-2fa') run('UPDATE users SET totp_secret=NULL, totp_last_step=0 WHERE id=?', u.id);
else if (cmd === 'reset-password' && pw?.length >= 10) {
  run('UPDATE users SET pass_hash=? WHERE id=?', await hashPassword(pw), u.id);
  run('DELETE FROM sessions WHERE user_id=?', u.id);
} else { console.error('Unknown command, or password shorter than 10 characters'); process.exit(1); }
audit(null, u.id, 'cli.' + cmd, u.email);
console.log('Done:', cmd, u.email);
