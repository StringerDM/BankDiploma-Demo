import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const base = path.dirname(fileURLToPath(import.meta.url));
const local = path.join(base, '.local');
const publicIp = process.env.BANK_PUBLIC_IPV4;
if (publicIp !== undefined && !isIPv4(publicIp)) throw new Error('Expected an IPv4 address in BANK_PUBLIC_IPV4');
const origin = publicIp ? `https://${publicIp}` : 'https://localhost:18448';
await mkdir(local, { recursive: true, mode: 0o700 });
async function exists(filename) {
  try { await access(path.join(local, filename)); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}
if (await exists('ready')) {
  const prepared = JSON.parse(await readFile(path.join(local, 'bank-realm.json'), 'utf8'));
  if (prepared.clients.find(client => client.clientId === 'bank-web')?.rootUrl !== origin) {
    throw new Error('Existing data belongs to another address. Use a separate deployment directory.');
  }
  // Add credentials for the new component without resetting any existing user,
  // password, bank balance, identity realm or database volume.
  const envPath = path.join(local, 'stack.env');
  let existingEnv = await readFile(envPath, 'utf8');
  for (const name of ['NOTIFICATIONS_DB_PASSWORD', 'BANK_OUTBOX_TOKEN', 'BANK_ADMIN_CLIENT_SECRET']) {
    if (!new RegExp(`^${name}=`, 'm').test(existingEnv)) existingEnv += `\n${name}=${randomBytes(32).toString('base64url')}\n`;
  }
  await writeFile(envPath, existingEnv, {mode: 0o600});
  console.log('Existing local identity and data preserved.');
  process.exit(0);
}
for (const file of ['users.json', 'bank-realm.json', 'stack.env', 'seed.sql']) {
  if (await exists(file)) throw new Error(`Partial setup: ${file} already exists; inspect .local before retrying.`);
}
const secret = () => randomBytes(24).toString('base64url');
const realm = JSON.parse(await readFile(path.join(base, 'keycloak/realm.json'), 'utf8'));
if (publicIp) {
  const client = realm.clients.find(client => client.clientId === 'bank-web');
  Object.assign(client, {rootUrl: origin, redirectUris: [`${origin}/`], webOrigins: [origin]});
  client.attributes['post.logout.redirect.uris'] = `${origin}/`;
  realm.sslRequired = 'all';
  realm.bruteForceProtected = true;
}
const definitions = publicIp ? [
  ['demo-reviewer', 'Демо-клиент', 'R', 'CLIENT', 100000, 50000],
  ['demo-check', 'Демо-проверка', 'Q', 'CLIENT', 100000, 50000],
] : [
  ['demo-alice', 'Анна', 'A', 'CLIENT', 100000, 50000],
  ['demo-bob', 'Борис', 'B', 'CLIENT', 100000, 50000],
  ['qa-alice', 'Тест Анна', 'QA', 'CLIENT', 10000000, 5000000],
  ['qa-bob', 'Тест Борис', 'QB', 'CLIENT', 10000000, 5000000],
  ['qa-outsider', 'Тест Наблюдатель', 'QC', 'CLIENT', 10000000, 5000000],
  ['qa-admin', 'Тест Администратор', 'QD', 'ADMIN', 0, 0],
];
const users = definitions.map(([username, name, prefix, role, first, second]) => ({
  username, name, role, subject: randomUUID(), clientId: randomUUID(), password: secret(),
  accounts: role === 'CLIENT' ? [first, second].map((balance, i) => ({
    id: randomUUID(), reference: `${prefix}-00${i + 1}`, name: i ? 'Накопления' : 'Основной', balance,
  })) : [],
}));
realm.users = users.map(u => ({
  id: u.subject, username: u.username, firstName: u.name, lastName: 'Демо',
  email: `${u.username}@example.test`, emailVerified: true, enabled: true,
  requiredActions: ['CONFIGURE_TOTP'], realmRoles: [u.role],
  credentials: [{type: 'password', value: u.password, temporary: false}],
}));
const env = `${publicIp ? `BANK_PUBLIC_IPV4=${publicIp}\n` : ''}BANK_DB_PASSWORD=${secret()}\nIDENTITY_DB_PASSWORD=${secret()}\nKC_ADMIN_PASSWORD=${secret()}\nNOTIFICATIONS_DB_PASSWORD=${secret()}\nBANK_OUTBOX_TOKEN=${secret()}\nBANK_ADMIN_CLIENT_SECRET=${secret()}\n`;
const sqlString = value => `'${String(value).replaceAll("'", "''")}'`;
const sql = ['BEGIN;'];
for (const u of users) {
  sql.push(`INSERT INTO client(id, identity_subject, display_name, status) VALUES (${sqlString(u.clientId)}, ${sqlString(u.subject)}, ${sqlString(u.name)}, 'ACTIVE') ON CONFLICT (id) DO NOTHING;`);
  for (const a of u.accounts) sql.push(`INSERT INTO account(id, owner_id, currency, status, opening_balance_minor, balance_minor, display_reference, display_name) VALUES (${sqlString(a.id)}, ${sqlString(u.clientId)}, 'RUB', 'ACTIVE', ${a.balance}, ${a.balance}, ${sqlString(a.reference)}, ${sqlString(a.name)}) ON CONFLICT (id) DO NOTHING;`);
}
sql.push('COMMIT;');
await writeFile(path.join(local, 'users.json'), JSON.stringify(users, null, 2), {mode: 0o600});
// Keycloak reads this mounted file as a non-root user on Linux. The parent directory stays private.
await writeFile(path.join(local, 'bank-realm.json'), JSON.stringify(realm, null, 2), {mode: publicIp ? 0o644 : 0o600});
await writeFile(path.join(local, 'stack.env'), env, {mode: 0o600});
await writeFile(path.join(local, 'seed.sql'), sql.join('\n') + '\n', {mode: 0o600});
await writeFile(path.join(local, 'ready'), 'Local synthetic data prepared.\n');
console.log('Local synthetic users prepared in deployment/.local; passwords are not printed.');
