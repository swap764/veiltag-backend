// Usage: node tools/hash-password.js <password>
// Prints a scrypt hash in the format expected by ADMIN_PASSWORD_HASH
// ("scrypt$<salt hex>$<hash hex>"). Only the hash goes into the environment;
// the password itself is never stored in the backend source.
const crypto = require('crypto');
const password = process.argv[2];
if (!password) {
  console.error('Usage: node tools/hash-password.js <password>');
  process.exit(1);
}
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 64);
console.log('scrypt$' + salt.toString('hex') + '$' + hash.toString('hex'));
