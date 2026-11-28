// API-E2E gegen den isolierten Stack. Jede 5xx-Antwort zählt automatisch als Fehler.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE || 'http://localhost:18089';
const results = { pass: 0, fail: [] };
const fives = [];
const check = (name, ok, extra = '') => {
  if (ok) results.pass++;
  else { results.fail.push(`${name} ${extra}`); console.log(`FAIL ${name} ${extra}`); }
};
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);

function client(token) {
  const call = async (method, path, body, raw) => {
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: { ...(token.t ? { authorization: `Bearer ${token.t}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status >= 500) fives.push(`${method} ${path} -> ${res.status}`);
    if (raw) return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  return {
    get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b),
    put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p), raw: (p) => call('GET', p, undefined, true), token,
  };
}
const anon = client({});
async function login(email, password) {
  const r = await anon.post('/auth/login', { email, password });
  check(`login ${email}`, r.status === 200 && r.data.access_token, JSON.stringify(r.data));
  return client({ t: r.data.access_token });
}
const ok = (name, r, status = 200) => { check(name, r.status === status, `status=${r.status} ${JSON.stringify(r.data)?.slice(0, 220)}`); return r.data; };
const denied = (name, r, allowed = [401, 403, 404]) => check(name, allowed.includes(r.status), `status=${r.status} ${JSON.stringify(r.data)?.slice(0, 160)}`);
const invalid = (name, r) => check(name, r.status >= 400 && r.status < 500, `status=${r.status} ${JSON.stringify(r.data)?.slice(0, 160)}`);

// Der Stack läuft in Europe/Berlin; kurz nach Mitternacht weicht UTC davon ab
const dayAt = (offset) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(Date.now() + offset * 86400000));
const project = process.env.E2E_PROJECT || 'bm-check';
const psql = (sql) => execFileSync('docker', ['exec', `${project}-db-1`, 'psql', '-U', 'budget', '-d', 'budget', '-tA', '-c', sql]).toString().trim();
const runJob = (name) => execFileSync('docker', ['exec', `${project}-worker-1`, 'node', '--input-type=module', '-e', `const { runJob } = await import('/app/src/jobs.js'); await runJob('${name}', { info() {}, warn() {}, error(o, m) { console.error(m, o?.err?.message); process.exitCode = 1; } }); setTimeout(() => process.exit(process.exitCode || 0), 500);`], { stdio: 'pipe' });

// ---------- Basis, Header, Statik
for (const p of ['/health', '/ready', '/']) check(`static ${p}`, (await fetch(BASE + p)).status === 200);
// Versionierte Assets: neues HTML darf nie auf alte Dateien aus einem Cache treffen
const indexRes = await fetch(`${BASE}/`), indexText = await indexRes.text();
const assetBase = indexText.match(/src="(assets\/[0-9a-f]{12}\/)js\/app\.js"/)?.[1];
check('HTML verweist auf versionierte Assets', !!assetBase, indexText.slice(0, 300));
check('HTML ohne unversionierte Assets', !/(src|href)="(js|css)\//.test(indexText));
check('HTML wird immer neu geprüft', indexRes.headers.get('cache-control') === 'no-cache', indexRes.headers.get('cache-control'));
for (const p of ['js/app.js', 'js/theme.js', 'js/pages/sport.js', 'js/pages/spending.js', 'js/pages/privacy.js', 'js/pages/notes.js', 'js/pages/todos.js', 'js/pages/ticket-view.js', 'css/auth.css', 'favicon.svg']) {
  const res = await fetch(`${BASE}/${assetBase}${p}`);
  check(`Asset ${p}`, res.status === 200 && /immutable/.test(res.headers.get('cache-control') || ''), `${res.status} ${res.headers.get('cache-control')}`);
}
// Daten nie zwischenspeichern, auch nicht in einem Proxy davor (Wunsch des Auftraggebers vom 2026-11-14)
const apiCache = (await fetch(`${BASE}/api/auth/config`)).headers;
check('API-Antworten ohne Cache', /no-store/.test(apiCache.get('cache-control') || '') && /private/.test(apiCache.get('cache-control') || '') && apiCache.get('pragma') === 'no-cache' && apiCache.get('expires') === '0', apiCache.get('cache-control'));
check('Fremde Asset-Version gibt es nicht', (await fetch(`${BASE}/assets/000000000000/js/app.js`)).status === 404);
check('Unversionierte Datei gibt es nicht', (await fetch(`${BASE}/js/app.js`)).status === 404);
check('Keine Dotfiles unter Assets', (await fetch(`${BASE}/${assetBase}.env`)).status === 404);
const rootHeaders = (await fetch(`${BASE}/`)).headers;
check('CSP-Header', /default-src/.test(rootHeaders.get('content-security-policy') || ''));
check('kein X-Powered-By', !rootHeaders.get('x-powered-by'));
denied('ohne Token /me', await anon.get('/me'), [401]);
denied('ohne Token /sport/routes', await anon.get('/sport/routes'), [401]);
denied('ohne Token /spending-budgets', await anon.get('/spending-budgets'), [401]);
denied('ohne Token /notes', await anon.get('/notes'), [401]);
denied('ohne Token /todos', await anon.get('/todos'), [401]);
denied('ohne Token Ticket löschen', await anon.del('/bug-reports/1'), [401]);
denied('Falsches Passwort', await anon.post('/auth/login', { email: 'admin@e2e.test', password: 'falsch' }), [400, 401]);
const pub = ok('public imprint', await anon.get('/public/imprint'));
check('Impressum hat neue Felder', 'country' in pub && 'website' in pub && 'supervisory' in pub && 'note' in pub, JSON.stringify(Object.keys(pub)));
const cfg = ok('auth config', await anon.get('/auth/config'));
check('auth config app_name', typeof cfg.app_name === 'string');

// ---------- Benutzer
const admin = await login('admin@e2e.test', 'E2e-Admin-Passw0rd!x');
const meAdmin = ok('admin me', await admin.get('/me'));
check('Admin hat admin:access', meAdmin.permissions.includes('admin:access'));
check('Gravatar standardmäßig aus', meAdmin.user.gravatar_enabled === false, String(meAdmin.user.gravatar_enabled));
const roles = ok('rollen', await admin.get('/admin/roles'));
const userRole = roles.roles.find((r) => r.name === 'User');
const mk = async (name) => {
  const email = `${name}@e2e.test`, password = `${name}-Sehr-Sicher-9931!`;
  const r = ok(`user ${name} anlegen`, await admin.post('/admin/users', { name, email, password, role_ids: [userRole.id] }));
  return { id: r.id, email, password };
};
const [uA, uB, uC, uD] = [await mk('alice'), await mk('bob'), await mk('carol'), await mk('dave')];
const alice = await login(uA.email, uA.password), bob = await login(uB.email, uB.password), carol = await login(uC.email, uC.password), dave = await login(uD.email, uD.password);
const meAlice = ok('alice me', await alice.get('/me'));
check('User hat kein admin:access', !meAlice.permissions.includes('admin:access'));
denied('User darf /admin/users nicht', await alice.get('/admin/users'));
denied('User darf /admin/audit nicht', await alice.get('/admin/audit'));
denied('User darf /admin/system nicht', await alice.get('/admin/system'));

// ---------- Teams
const team = ok('team', await alice.post('/teams', { name: 'E2E Team' }));
// Neue Organisationen haben die Ränge Leitung, Mitglied und Leser (bisher Owner, Editor, Viewer)
const rankIdOf = async (who, teamId, name) => (await who.get('/teams')).data.find((t) => t.id === teamId).ranks.find((r) => r.name === name).id;
const rankMember = await rankIdOf(alice, team.id, 'Mitglied');
const rankReader = await rankIdOf(alice, team.id, 'Leser');
ok('bob Mitglied', await alice.post(`/teams/${team.id}/members`, { email: uB.email, rank_id: rankMember }));
ok('carol Leser', await alice.post(`/teams/${team.id}/members`, { email: uC.email, rank_id: rankReader }));
const teams = ok('teams', await bob.get('/teams'));
check('bob sieht Team', teams.some((t) => t.id === team.id), JSON.stringify(teams));
const briefTeams = ok('teams kurz', await bob.get('/teams?brief=1'));
const briefTeam = briefTeams.find((t) => t.id === team.id);
check('Kurzliste: Rechte ohne Mitglieder', briefTeam && briefTeam.levels?.members >= 1 && !('members' in briefTeam) && !('ranks' in briefTeam), JSON.stringify(briefTeam));
check('Kurzliste: gleiche Rechte wie die volle Liste', JSON.stringify(briefTeam.levels) === JSON.stringify(teams.find((t) => t.id === team.id).levels));
check('Volle Liste: Mitglieder, Ränge und Gruppen', Array.isArray(teams.find((t) => t.id === team.id).members) && teams.find((t) => t.id === team.id).members.length === 3
  && Array.isArray(teams.find((t) => t.id === team.id).ranks) && Array.isArray(teams.find((t) => t.id === team.id).invitations), JSON.stringify(teams.find((t) => t.id === team.id)).slice(0, 300));
invalid('Kurzliste falscher Wert', await bob.get('/teams?brief=ja'));
// E-Mail-Adressen von Konten nur im Admin Center (2026-11-28)
check('Mitgliederliste ohne E-Mail', teams.find((t) => t.id === team.id).members.every((m) => !('email' in m)), JSON.stringify(teams.find((t) => t.id === team.id).members).slice(0, 300));
// Jedes Konto hat eine Person (Migration 043), ohne die E-Mail des Kontos
const accountPeople = ok('Personenakten mit Konten', await bob.get('/person-files')).filter((p) => p.has_account);
const bobPerson = accountPeople.find((p) => p.name === 'bob');
check('Konto hat Person', bobPerson && accountPeople.length >= 3, JSON.stringify(accountPeople).slice(0, 300));
check('Person ohne Konto-E-Mail', !accountPeople.some((p) => p.email && p.email.includes('@e2e.test')), JSON.stringify(accountPeople.map((p) => p.email)));
invalid('Person mit Konto lässt sich nicht löschen', await alice.del(`/people/${bobPerson?.id}`));
// Technische Konten (z. B. System-Root) bekommen keine Person
const tech = ok('Technisches Konto anlegen', await admin.post('/admin/users', { name: 'E2E Technik', email: 'technik@e2e.test', password: 'Technik-Sehr-Sicher-9931!', role_ids: [userRole.id], no_person: true }));
const techPeople = async () => (await bob.get('/person-files?q=E2E%20Technik')).data.filter((p) => p.name === 'E2E Technik');
check('Technisches Konto ohne Person', (await techPeople()).length === 0);
ok('Technik-Schalter aus', await admin.patch(`/admin/users/${tech.id}`, { no_person: false }));
check('Ohne Schalter mit Person', (await techPeople()).some((p) => p.has_account));
ok('Technik-Schalter an', await admin.patch(`/admin/users/${tech.id}`, { no_person: true }));
check('Schalter gibt Person frei', (await techPeople()).every((p) => !p.has_account) && (await techPeople()).length === 1);
check('Admin-Liste zeigt Schalter', (await admin.get('/admin/users?q=E2E%20Technik')).data.some((u) => u.no_person === true));

// ---------- Konten / Buchungen
const solo = ok('konto nur Name+Typ (neues Formular)', await alice.post('/budgets', { name: 'Giro', type: 'solo' }));
const shared = ok('geteiltes Konto', await alice.post('/budgets', { name: 'Haushalt', type: 'shared', team_id: team.id }));
ok('konto umbenennen (nur name)', await alice.patch(`/budgets/${solo.id}`, { name: 'Giro neu' }));
const cat = ok('kategorie', await alice.post(`/budgets/${solo.id}/categories`, { name: 'E2E-Essen', limit_amount: '100' }));
const budgets = ok('konten', await alice.get('/budgets'));
const giro = budgets.find((b) => b.id === solo.id);
// „Haushalt“ (geteilt) stand früher vorn, weil „shared“ alphabetisch vor „solo“ kommt, und war damit überall vorausgewählt
check('Persönliche Konten stehen zuerst', budgets[0].id === solo.id && budgets.findIndex((b) => b.type === 'shared') > budgets.findLastIndex((b) => b.type === 'solo' && !b.archived), budgets.map((b) => `${b.type}:${b.name}`).join());
check('Konto umbenannt', giro.name === 'Giro neu');
check('Konto hat Standardkategorien', giro.categories.length >= 2, String(giro.categories.length));
const tx1 = ok('einnahme', await alice.post('/transactions', { budget_id: solo.id, type: 'income', amount: '1000.50', booked_at: today, title: 'Lohn' }));
const tx2 = ok('ausgabe', await alice.post('/transactions', { budget_id: solo.id, category_id: cat.id, type: 'expense', amount: '30,25', booked_at: today, title: 'Markt <b>x</b>' }));
ok('ausgabe2', await alice.post('/transactions', { budget_id: shared.id, type: 'expense', amount: '10', booked_at: today, title: 'Team' }));
const after = (await alice.get('/budgets')).data.find((b) => b.id === solo.id);
check('Kontostand = Einnahmen-Ausgaben', after.balance === '970.25', JSON.stringify({ b: after.balance, i: after.income, e: after.expenses }));
check('Einkommen/Ausgaben im Konto', Number(after.income) === 1000.5 && Number(after.expenses) === 30.25);
ok('buchung ändern', await alice.patch(`/transactions/${tx2.id}`, { amount: '40' }));
check('Kontostand aktualisiert', (await alice.get('/budgets')).data.find((b) => b.id === solo.id).balance === '960.50');
const txs = ok('buchungen', await alice.get(`/transactions?budget_id=${solo.id}`));
check('Buchungsliste', (txs.items || txs).length === 2, JSON.stringify(txs).slice(0, 200));
const csv = await alice.raw('/transactions/export.csv');
check('CSV Export', csv.status === 200 && /csv/.test(csv.headers.get('content-type')));

// ---------- Zinsen (optional je Konto), gebucht vom echten Worker-Job
invalid('Zinssatz 0', await alice.post('/budgets', { name: 'Z0', type: 'solo', interest_rate: '0', interest_period: 'monthly' }));
invalid('Zinssatz über 100', await alice.post('/budgets', { name: 'Z1', type: 'solo', interest_rate: '100,5', interest_period: 'monthly' }));
invalid('Zinssatz mit fünf Nachkommastellen', await alice.post('/budgets', { name: 'Z2', type: 'solo', interest_rate: '1.00001', interest_period: 'monthly' }));
invalid('Zinsen ohne Zeitraum', await alice.post('/budgets', { name: 'Z3', type: 'solo', interest_rate: '1' }));
invalid('Unbekannter Zinszeitraum', await alice.post('/budgets', { name: 'Z4', type: 'solo', interest_rate: '1', interest_period: 'hourly' }));
const savings = ok('Sparkonto mit Zinsen', await alice.post('/budgets', { name: 'Sparkonto', type: 'solo', interest_rate: '1,5', interest_period: 'monthly' }));
const savingsRow = async () => (await alice.get('/budgets')).data.find((b) => b.id === savings.id);
const fresh = await savingsRow();
check('Zinsen gespeichert, zählen ab heute', Number(fresh.interest_rate) === 1.5 && fresh.interest_period === 'monthly' && fresh.interest_since === dayAt(0) && fresh.interest_next_on?.slice(0, 7) === dayAt(0).slice(0, 7), JSON.stringify(fresh));
// Täglich 1 %: ab vorgestern 1.000 → 10,00, dann 10,10 und 10,20 (gutgeschriebene Zinsen werden mitverzinst); heute ist noch offen
ok('Zinsen auf täglich umstellen', await alice.patch(`/budgets/${savings.id}`, { interest_rate: '1', interest_period: 'daily' }));
ok('Einzahlung vor drei Tagen', await alice.post('/transactions', { budget_id: savings.id, type: 'income', amount: '1000', booked_at: dayAt(-3), title: 'Startguthaben' }));
psql(`UPDATE budgets SET interest_since='${dayAt(-3)}' WHERE id='${savings.id}'`);
runJob('interest.run');
const interestRows = async () => (await alice.get(`/transactions?budget_id=${savings.id}`)).data.items.filter((t) => t.source === 'interest').sort((a, b) => a.booked_at.localeCompare(b.booked_at));
const credited = await interestRows();
check('Zinsen je abgeschlossenem Tag mit Zinseszins', credited.map((t) => `${t.booked_at.slice(0, 10)}=${t.amount}`).join() === `${dayAt(-3)}=10.00,${dayAt(-2)}=10.10,${dayAt(-1)}=10.20`, credited.map((t) => `${t.booked_at}=${t.amount}`).join());
check('Zinsbuchung als Einnahme mit Titel', credited[0]?.type === 'income' && credited[0]?.title === `Zinsen ${dayAt(-3).split('-').reverse().join('.')}`, credited[0]?.title);
check('Kontokarte zeigt Zinsen', (await savingsRow()).interest_total === '30.30' && (await savingsRow()).balance === '1030.30');
runJob('interest.run');
check('Zweiter Lauf bucht nichts doppelt', (await interestRows()).length === 3);
invalid('Zinsgutschrift lässt sich nicht ändern', await alice.patch(`/transactions/${credited[0].id}`, { amount: '99' }));
ok('Zinsgutschrift löschen', await alice.del(`/transactions/${credited[0].id}`));
runJob('interest.run');
check('Gelöschte Gutschrift kommt nicht wieder', (await interestRows()).length === 2);
check('Zinsen im Audit-Log', psql(`SELECT count(*) FROM audit_log WHERE action='budget.interest_changed' AND entity_id='${savings.id}'`) === '1');
ok('Zinsen abschalten', await alice.patch(`/budgets/${savings.id}`, { interest_rate: null }));
const off = await savingsRow();
check('Zinsen aus', off.interest_rate === null && off.interest_period === null && off.interest_since === null && off.interest_next_on === null, JSON.stringify(off));
denied('Leserin ändert keine Zinsen am geteilten Konto', await carol.patch(`/budgets/${shared.id}`, { interest_rate: '5', interest_period: 'daily' }), [403, 404]);
ok('Sparkonto löschen', await alice.del(`/budgets/${savings.id}`));
{ const r = await bob.get(`/transactions?budget_id=${solo.id}`); check('IDOR: bob liest Solo-Buchung nicht', r.status !== 200 || r.data.items.length === 0, JSON.stringify(r.data)); }
denied('IDOR: bob bucht nicht auf Alice-Konto', await bob.post('/transactions', { budget_id: solo.id, type: 'expense', amount: '1', booked_at: today }));
denied('IDOR: bob ändert Alice-Buchung nicht', await bob.patch(`/transactions/${tx1.id}`, { amount: '1' }));
denied('Viewer bucht nicht aufs Team', await carol.post('/transactions', { budget_id: shared.id, type: 'expense', amount: '1', booked_at: today }));
ok('Editor bucht aufs Team', await bob.post('/transactions', { budget_id: shared.id, type: 'expense', amount: '5', booked_at: today }));
invalid('Betrag 0', await alice.post('/transactions', { budget_id: solo.id, type: 'expense', amount: '0', booked_at: today }));
invalid('Betrag Text', await alice.post('/transactions', { budget_id: solo.id, type: 'expense', amount: 'abc', booked_at: today }));
invalid('Datum ungültig', await alice.post('/transactions', { budget_id: solo.id, type: 'expense', amount: '1', booked_at: '2026-13-45' }));
invalid('Keine UUID in Pfad', await alice.patch('/transactions/abc', { amount: '1' }));

// ---------- Budgets (Ausgabenlimits)
const sb1 = ok('budget anlegen', await alice.post('/spending-budgets', { name: 'Essen Woche', limit_amount: 100, period_type: 'weekly', category_id: cat.id }));
const sb2 = ok('budget alle konten', await alice.post('/spending-budgets', { name: 'Gesamt Monat', limit_amount: 20, period_type: 'monthly' }));
for (const p of ['daily', 'yearly']) ok(`budget ${p}`, await alice.post('/spending-budgets', { name: p, limit_amount: 12.34, period_type: p, budget_id: solo.id }));
const sbs = ok('budgets liste', await alice.get('/spending-budgets'));
const wk = sbs.find((s) => s.id === sb1.id);
check('Budget zählt Kategorie-Ausgaben', Number(wk.used) === 40 && wk.remaining === '60.00' && wk.pct === 40, JSON.stringify(wk));
check('Budget löst Konto aus Kategorie auf', wk.budget_id === solo.id && wk.account_name === 'Giro neu' && wk.category_name === 'E2E-Essen', JSON.stringify(wk));
const all = sbs.find((s) => s.id === sb2.id);
check('Budget über alle Konten inkl. Team', Number(all.used) === 55, JSON.stringify(all.used));
check('Überschreitung negativ', all.remaining === '-35.00' && all.pct === 275, JSON.stringify(all));
check('Tageszeitraum heute', sbs.find((s) => s.name === 'daily').period_from === sbs.find((s) => s.name === 'daily').period_to);
ok('budget ändern', await alice.patch(`/spending-budgets/${sb2.id}`, { name: 'Gesamt', limit_amount: 500, period_type: 'yearly' }));
check('Änderung wirkt', (await alice.get('/spending-budgets')).data.find((s) => s.id === sb2.id).limit_amount === '500.00');
check('Bob sieht Alices Budgets nicht', (await bob.get('/spending-budgets')).data.length === 0);
denied('IDOR: Budget ändern', await bob.patch(`/spending-budgets/${sb2.id}`, { name: 'x', limit_amount: 1, period_type: 'daily' }));
denied('IDOR: Budget löschen', await bob.del(`/spending-budgets/${sb2.id}`));
denied('IDOR: Budget auf fremdes Konto', await bob.post('/spending-budgets', { name: 'x', limit_amount: 1, period_type: 'daily', budget_id: solo.id }));
denied('IDOR: Budget auf fremde Kategorie', await bob.post('/spending-budgets', { name: 'x', limit_amount: 1, period_type: 'daily', category_id: cat.id }));
invalid('Kategorie passt nicht zum Konto', await alice.post('/spending-budgets', { name: 'x', limit_amount: 1, period_type: 'daily', category_id: cat.id, budget_id: shared.id }));
invalid('Budget Limit 0', await alice.post('/spending-budgets', { name: 'x', limit_amount: 0, period_type: 'daily' }));
invalid('Budget falscher Zeitraum', await alice.post('/spending-budgets', { name: 'x', limit_amount: 1, period_type: 'custom' }));
invalid('Budget unbekannte Kategorie', await alice.post('/spending-budgets', { name: 'x', limit_amount: 1, period_type: 'daily', category_id: '00000000-0000-4000-8000-000000000000' }));
invalid('Budget PATCH keine UUID', await alice.patch('/spending-budgets/abc', { name: 'x', limit_amount: 1, period_type: 'daily' }));
invalid('Budget DELETE keine UUID', await alice.del('/spending-budgets/abc'));
ok('budget löschen', await alice.del(`/spending-budgets/${sb1.id}`));

// ---------- Sport
const route = ok('Strecke (Owner)', await alice.post('/sport/routes', { team_id: team.id, sport_type: 'run', name: 'Stadtpark', checkpoints: 5, laps: 3, notes: 'n' }));
const swim = ok('Strecke (Editor)', await bob.post('/sport/routes', { team_id: team.id, sport_type: 'swim', name: 'See' }));
ok('Strecke bike', await alice.post('/sport/routes', { team_id: team.id, sport_type: 'bike', name: 'Berg', checkpoints: 1 }));
invalid('Strecke mit 0 Runden', await alice.post('/sport/routes', { team_id: team.id, sport_type: 'run', name: 'x', laps: 0 }));
invalid('Strecke mit halber Runde', await alice.post('/sport/routes', { team_id: team.id, sport_type: 'run', name: 'x', laps: 1.5 }));
denied('Viewer legt keine Strecke an', await carol.post('/sport/routes', { team_id: team.id, sport_type: 'run', name: 'x' }));
denied('Fremder legt keine Strecke an', await dave.post('/sport/routes', { team_id: team.id, sport_type: 'run', name: 'x' }));
check('Fremder sieht keine Strecken', (await dave.get('/sport/routes')).data.length === 0);
ok('Zeit alice', await alice.post(`/sport/routes/${route.id}/scores`, { duration_ms: 754560, achieved_on: today }));
const scoreBob = ok('Zeit bob', await bob.post(`/sport/routes/${route.id}/scores`, { duration_ms: 700000 }));
const scoreCarol = ok('Zeit Viewer erlaubt', await carol.post(`/sport/routes/${route.id}/scores`, { duration_ms: 800000 }));
denied('Fremder trägt keine Zeit ein', await dave.post(`/sport/routes/${route.id}/scores`, { duration_ms: 1000 }));
invalid('Negative Zeit', await bob.post(`/sport/routes/${route.id}/scores`, { duration_ms: -1 }));
invalid('Zeit fehlt', await bob.post(`/sport/routes/${route.id}/scores`, { note: 'ohne Zeit' }));
invalid('Zeit über 24 Stunden', await bob.post(`/sport/routes/${route.id}/scores`, { duration_ms: 86400001 }));
invalid('Zeit nicht ganzzahlig', await bob.post(`/sport/routes/${route.id}/scores`, { duration_ms: 1.5 }));
invalid('Ergebnis ungültiges Datum', await bob.post(`/sport/routes/${route.id}/scores`, { duration_ms: 1000, achieved_on: '2026-13-45' }));
invalid('Strecke keine UUID', await bob.post('/sport/routes/abc/scores', { duration_ms: 1000 }));
invalid('Strecke DELETE keine UUID', await bob.del('/sport/routes/abc'));
invalid('Score DELETE keine UUID', await bob.del('/sport/scores/abc'));
invalid('Filter falscher Typ', await bob.get('/sport/routes?sport_type=ski'));
const runs = ok('Bestenliste', await carol.get('/sport/routes?sport_type=run'));
check('Filter nach Sportart', runs.length === 1 && runs[0].id === route.id, JSON.stringify(runs.map((r) => r.name)));
check('Runden statt Distanz', runs[0].laps === 3 && !('distance_km' in runs[0]), JSON.stringify(runs[0]));
check('Runden ohne Angabe 1', (await bob.get('/sport/routes?sport_type=swim')).data[0]?.laps === 1);
check('Rangfolge nach Zeit aufsteigend', runs[0].scores.map((s) => s.duration_ms).join() === '700000,754560,800000', JSON.stringify(runs[0].scores.map((s) => s.duration_ms)));
check('Keine Punkte mehr', runs[0].scores.every((s) => !('score' in s) && !('checkpoints_reached' in s)) && !('best_score' in runs[0]));
check('Kennzahlen', runs[0].attempts === 3 && runs[0].participants === 3 && runs[0].best_ms === 700000, JSON.stringify(runs[0]));
ok('Strecke ändern', await bob.patch(`/sport/routes/${route.id}`, { name: 'Stadtpark 2', checkpoints: 6, laps: 2, notes: '' }));
denied('Viewer ändert Strecke nicht', await carol.patch(`/sport/routes/${route.id}`, { name: 'x', checkpoints: 0, notes: '' }));
denied('Viewer löscht fremden Score nicht', await carol.del(`/sport/scores/${scoreBob.id}`));
ok('Viewer löscht eigenen Score', await carol.del(`/sport/scores/${scoreCarol.id}`));
denied('Fremder löscht Score nicht', await dave.del(`/sport/scores/${scoreBob.id}`));
denied('Viewer löscht Strecke nicht', await carol.del(`/sport/routes/${swim.id}`));
denied('Fremder löscht Strecke nicht', await dave.del(`/sport/routes/${swim.id}`));
ok('Editor löscht Strecke', await bob.del(`/sport/routes/${swim.id}`));

// ---------- Daueraufträge
const rec = ok('Dauerauftrag', await alice.post('/recurring', { name: 'Miete', budget_id: solo.id, type: 'expense', amount: '500', frequency: 'monthly', interval: 1, start_date: `${month}-01` }));
ok('alle Rhythmen', await alice.post('/recurring', { name: 'Custom', budget_id: solo.id, type: 'expense', amount: '1', frequency: 'custom', interval: 10, start_date: '2030-01-01' }));
ok('Pausieren', await alice.patch(`/recurring/${rec.id}`, { active: false }));
const recs = ok('Liste', await alice.get('/recurring'));
check('Dauerauftrag pausiert', recs.find((r) => r.id === rec.id).active === false);
denied('IDOR Dauerauftrag', await bob.patch(`/recurring/${rec.id}`, { active: true }));
ok('Teilen-Kandidaten', await alice.get('/recurring/share-candidates'));
ok('Share-Requests', await bob.get('/recurring/share-requests'));

// ---------- Sparziele
const goal = ok('Sparziel', await alice.post('/goals', { budget_id: solo.id, name: 'Urlaub', target_amount: '1000', target_date: '2030-01-01', installment_amount: '50' }));
ok('Einzahlung', await alice.post('/transactions', { budget_id: solo.id, type: 'deposit', amount: '50', booked_at: today, goal_id: goal.id }));
check('Sparziel-Fortschritt', Number((await alice.get('/goals')).data.find((g) => g.id === goal.id).saved) === 50);
denied('IDOR Sparziel', await bob.patch(`/goals/${goal.id}`, { name: 'x' }));

// ---------- Saldo: nur was wirklich auf dem Konto ist
const balanceNow = async () => (await alice.get('/budgets')).data.find((b) => b.id === solo.id).balance;
const saldoNow = async () => Number((await alice.get(`/stats/overview?budget_id=${solo.id}`)).data.saldo);
const b0 = await balanceNow();
check('Sparziel-Einzahlung ändert den Kontostand nicht', b0 === '960.50', b0);
check('Dashboard-Saldo gleich Kontostand', (await saldoNow()) === Number(b0), String(await saldoNow()));
const future = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
ok('Buchung in der Zukunft', await alice.post('/transactions', { budget_id: solo.id, type: 'expense', amount: '7', booked_at: future, title: 'Zukunft Test' }));
check('Zukunft ändert Kontostand nicht', (await balanceNow()) === b0, await balanceNow());
check('Zukunft ändert Dashboard-Saldo nicht', (await saldoNow()) === Number(b0));
check('Transaktionsliste zeigt Zukunft', (await alice.get(`/transactions?budget_id=${solo.id}`)).data.items.some((t) => t.title === 'Zukunft Test'));
check('Filter to blendet Zukunft aus', !(await alice.get(`/transactions?budget_id=${solo.id}&to=${today}`)).data.items.some((t) => t.title === 'Zukunft Test'));
const tlAll = (await alice.get(`/stats/timeline?budget_id=${solo.id}&months=2`)).data, tlNow = (await alice.get(`/stats/timeline?budget_id=${solo.id}&months=2&to=${today}`)).data;
const sumExp = (rows) => rows.reduce((n, r) => n + Number(r.expense), 0);
check('Cashflow mit to ohne Zukunft', sumExp(tlNow) === 40, String(sumExp(tlNow)));
check('Bericht-Cashflow ohne to unverändert', future.slice(0, 7) !== today.slice(0, 7) || sumExp(tlAll) === 47, String(sumExp(tlAll)));
// Dashboard-Ansichten: Tag und Woche
const tlDay = ok('Cashflow nach Tagen', await alice.get(`/stats/timeline?budget_id=${solo.id}&granularity=day&periods=14&to=${today}`));
check('Tagesansicht hat 14 Punkte bis heute', tlDay.length === 14 && tlDay.at(-1).bucket === today, JSON.stringify(tlDay.at(-1)));
check('Tagesansicht ohne Zukunft', sumExp(tlDay) === 40, String(sumExp(tlDay)));
check('Heutige Ausgabe am heutigen Tag', Number(tlDay.at(-1).expense) === 40, JSON.stringify(tlDay.at(-1)));
const tlWeek = ok('Cashflow nach Wochen', await alice.get(`/stats/timeline?budget_id=${solo.id}&granularity=week&periods=8&week_start=1&to=${today}`));
check('Wochenansicht hat 8 Punkte', tlWeek.length === 8, String(tlWeek.length));
check('Woche beginnt am Montag', tlWeek.every((row) => new Date(`${row.bucket}T00:00:00Z`).getUTCDay() === 1), tlWeek[0].bucket);
check('Wochenansicht ohne Zukunft', sumExp(tlWeek) === 40, String(sumExp(tlWeek)));
const tlSun = ok('Woche ab Sonntag', await alice.get(`/stats/timeline?granularity=week&periods=2&week_start=0&to=${today}`));
check('Woche beginnt am Sonntag', tlSun.every((row) => new Date(`${row.bucket}T00:00:00Z`).getUTCDay() === 0), tlSun[0].bucket);
const tlFuture = (await alice.get(`/stats/timeline?budget_id=${solo.id}&granularity=day&periods=14&to=${future}`)).data;
check('Zukunft zählt nur mit späterem to', sumExp(tlFuture) === 47, String(sumExp(tlFuture)));
check('Monatsansicht bleibt nach Monaten', (await alice.get('/stats/timeline?months=2')).data.every((row) => /^\d{4}-\d{2}$/.test(row.month)));
const dayKpi = ok('KPI eines Tages', await alice.get(`/stats/overview?budget_id=${solo.id}&from=${today}&to=${today}`));
check('KPI eines Tages stimmt', Number(dayKpi.expense) === 40, dayKpi.expense);
invalid('Unbekannte Granularität', await alice.get('/stats/timeline?granularity=stunde'));
invalid('Zu viele Perioden', await alice.get('/stats/timeline?granularity=day&periods=500'));
invalid('Wochenstart ungültig', await alice.get('/stats/timeline?granularity=week&week_start=5'));
invalid('Datum ungültig (Cashflow)', await alice.get('/stats/timeline?granularity=day&to=2026-13-45'));
invalid('Datum nicht vorhanden (Cashflow)', await alice.get('/stats/timeline?granularity=week&to=2026-02-31'));
check('Fremde sehen keinen Cashflow', sumExp((await dave.get(`/stats/timeline?budget_id=${solo.id}&granularity=day`)).data) === 0);

// ---------- Statistik / Berichte
for (const p of ['/stats/overview', '/stats/by-category', '/stats/timeline', '/stats/overview?scope=solo', '/stats/overview?scope=shared', '/reports/costs', '/reports/saved', '/notifications', '/me/sessions', '/me/notification-prefs', '/me/api-keys', '/integrations', '/assets/overview', '/assets/costs', '/assets/log']) ok(`GET ${p}`, await alice.get(p));
const saved = ok('Geplanter Bericht', await alice.post('/reports/saved', { kind: 'monthly', rhythm: 'monthly', recipients: [] }));
ok('Bericht löschen', await alice.del(`/reports/saved/${saved.id}`));

// ---------- Zeiterfassung & Gehalt
// Neue Konten übernehmen die Profilwährung, sonst wären sie nie als Gehaltskonto wählbar
ok('Profil auf CHF', await dave.patch('/me', { currency: 'CHF' }));
const daveAccount = ok('Konto ohne Währung', await dave.post('/budgets', { name: 'Franken', type: 'solo' }));
check('Neues Konto hat Profilwährung', (await dave.get('/budgets')).data.find((row) => row.id === daveAccount.id)?.currency === 'CHF');
ok('Gehaltskonto in Profilwährung wählbar', await dave.patch('/me', { payroll_budget_id: daveAccount.id }));
const daveEuro = ok('Konto mit fester Währung', await dave.post('/budgets', { name: 'Euro', type: 'solo', currency: 'EUR' }));
check('Angegebene Währung bleibt', (await dave.get('/budgets')).data.find((row) => row.id === daveEuro.id)?.currency === 'EUR');
invalid('Gehaltskonto in anderer Währung abgelehnt', await dave.patch('/me', { payroll_budget_id: daveEuro.id }));
invalid('Team-Konto als Gehaltskonto abgelehnt', await alice.patch('/me', { payroll_budget_id: shared.id }));
invalid('Fremdes Konto als Gehaltskonto abgelehnt', await dave.patch('/me', { payroll_budget_id: solo.id }));
ok('Gehaltskonto entfernen', await dave.patch('/me', { payroll_budget_id: null }));
ok('Profil zurück auf EUR', await dave.patch('/me', { currency: 'EUR' }));
ok('Testkonto löschen', await dave.del(`/budgets/${daveAccount.id}`));
ok('Testkonto 2 löschen', await dave.del(`/budgets/${daveEuro.id}`));
ok('Profil Gehalt', await alice.patch('/me', { weekly_work_hours: 7, daily_salary: 10, hourly_bonus_percent: 25, payroll_budget_id: solo.id }));
invalid('Gehaltskonto bleibt in Profilwährung', await alice.patch(`/budgets/${solo.id}`, { currency: 'USD' }));
const otherAccount = ok('Konto zum Umstellen', await alice.post('/budgets', { name: 'Reisekasse', type: 'solo' }));
ok('Währung eines anderen Kontos ändern', await alice.patch(`/budgets/${otherAccount.id}`, { currency: 'CHF' }));
check('Währung geändert', (await alice.get('/budgets')).data.find((row) => row.id === otherAccount.id).currency === 'CHF');
ok('Konto zum Umstellen löschen', await alice.del(`/budgets/${otherAccount.id}`));
const proj = ok('Projekt privat', await alice.post('/work-projects', { name: 'P1' }));
const teamProj = ok('Projekt Team', await alice.post('/work-projects', { name: 'P2', team_id: team.id }));
const we = ok('Eintrag', await alice.post('/work-hours', { work_date: today, hours: 3.5, note: 'x', started_at: '08:00', ended_at: '12:00', break_minutes: 30 }));
ok('Projekteintrag', await alice.post('/work-hours', { work_date: today, hours: 1, project_id: proj.id }));
ok('Eintrag ändern', await alice.patch(`/work-hours/${we.id}`, { hours: 4 }));
invalid('Stunden > 24', await alice.post('/work-hours', { work_date: today, hours: 25 }));
invalid('Datum ungültig (Stunden)', await alice.post('/work-hours', { work_date: '2026-13-45', hours: 1 }));
ok('Timer Start', await alice.post('/work-hours/timer/start', {}));
invalid('Timer doppelt', await alice.post('/work-hours/timer/start', {}));
ok('Timer Pause', await alice.post('/work-hours/timer/pause', {}));
ok('Timer Weiter', await alice.post('/work-hours/timer/resume', {}));
ok('Timer Status', await alice.get('/work-hours/timer'));
const stopped = await alice.post('/work-hours/timer/stop', {});
check('Timer Stopp (auch ohne Mindestdauer sauber)', stopped.status < 500, JSON.stringify(stopped));
const rep = ok('Monatsbericht', await alice.get(`/work-hours/monthly?month=${month}`));
check('Monatsbericht weekly_target', rep.weekly_target === 7, JSON.stringify(rep.weekly_target));
const pdf = await alice.raw(`/work-hours/monthly.pdf?month=${month}`);
check('Monats-PDF', pdf.status === 200 && pdf.buf.slice(0, 4).toString() === '%PDF', `status=${pdf.status}`);
check('Stunden CSV', (await alice.raw('/work-hours/export.csv')).status === 200);
const teamRep = ok('Team-Monat', await alice.get(`/work-hours/team/monthly?team_id=${team.id}&month=${month}`));
// Die eigenen Zeiten stehen im eigenen Stundenzettel, nicht noch einmal unter der Organisation
check('Team-Bericht ohne die eigene Person', !teamRep.members.some((m) => m.user_id === meAlice.user.id), teamRep.members.map((m) => m.name).join());
const bobMonth = (await bob.get(`/work-hours/team/monthly?team_id=${team.id}&month=${month}`)).data;
const tm = bobMonth.members?.find((m) => m.user_id === meAlice.user.id);
check('Team-Bericht weekly_target pro Mitglied', tm && tm.weekly_target === 7 && !bobMonth.members.some((m) => m.user_id === uB.id), JSON.stringify(tm)?.slice(0, 240));
denied('Viewer sieht Teamzeiten nicht', await carol.get(`/work-hours/team/monthly?team_id=${team.id}&month=${month}`));
denied('Fremder sieht Teamzeiten nicht', await dave.get(`/work-hours/team/monthly?team_id=${team.id}&month=${month}`));
ok('Editor setzt Mitarbeiter-Einstellung', await bob.patch(`/work-hours/team/${team.id}/members/${meAlice.user.id}/settings`, { daily_salary: 11 }));
denied('Viewer setzt Einstellung nicht', await carol.patch(`/work-hours/team/${team.id}/members/${meAlice.user.id}/settings`, { daily_salary: 1 }));
check('Bericht zeigt Bonus je Stunde', (await alice.get(`/work-hours/monthly?month=${month}`)).data.bonus_per_hour === '2.75');
denied('Editor löscht Teamprojekt nicht (nur Owner)', await bob.del(`/work-projects/${teamProj.id}`));
ok('Owner löscht Teamprojekt', await alice.del(`/work-projects/${teamProj.id}`));
denied('Fremder löscht Projekt nicht', await dave.del(`/work-projects/${proj.id}`));

// ---------- Gehaltslauf mit dem Beispiel des Auftraggebers, über den echten Worker-Job
// 1.669 pro Tag, 13 Stunden Wochen-Soll, 17 % vom Festgehalt je Stunde darüber (283,73)
const plusDays = (date, days) => { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); };
const mondayOfThisWeek = (() => { const value = new Date(`${dayAt(0)}T00:00:00Z`); return plusDays(dayAt(0), -((value.getUTCDay() + 6) % 7)); })();
const [week1, week2, week3] = [-21, -14, -7].map((days) => plusDays(mondayOfThisWeek, days));
const salaryAccount = ok('Gehaltskonto für das Beispiel', await bob.post('/budgets', { name: 'Gehalt Bob', type: 'solo' }));
ok('Gehalt laut Beispiel', await bob.patch('/me', { daily_salary: 1669, weekly_work_hours: 13, hourly_bonus_percent: 17, payroll_budget_id: salaryAccount.id }));
const salaryProfile = (await bob.get('/me')).data.user;
check('Profil liefert das neue Modell', Number(salaryProfile.daily_salary) === 1669 && Number(salaryProfile.hourly_bonus_percent) === 17 && !('hourly_rate' in salaryProfile), JSON.stringify(salaryProfile));
psql(`UPDATE users SET payroll_start_date='${week1}' WHERE id='${uB.id}'`);
const workedHours = {
  [week1]: 8, // Woche 1: Soll nicht erreicht
  [week2]: 8, [plusDays(week2, 1)]: 7, [plusDays(week2, 2)]: 1, // Woche 2: Soll am Dienstag erreicht
  [week3]: 2, [plusDays(week3, 1)]: 2, [plusDays(week3, 2)]: 2, [plusDays(week3, 3)]: 2, [plusDays(week3, 4)]: 2, [plusDays(week3, 5)]: 4, [plusDays(week3, 6)]: 2, // Woche 3: Soll am Samstag erreicht
};
for (const [work_date, hours] of Object.entries(workedHours)) ok(`Stunden ${work_date}`, await bob.post('/work-hours', { work_date, hours }));
runJob('payroll.run');
const salaryRows = () => psql(`SELECT payroll_date||'|'||base_amount||'|'||overtime_hours||'|'||overtime_pay FROM payroll_payments WHERE user_id='${uB.id}' ORDER BY payroll_date`).split('\n').map((line) => { const [date, base, hours, pay] = line.split('|'); return { date, base, hours: Number(hours), pay }; });
const paidBefore = salaryRows();
// Gebucht wird der Vortag ab 03:45 Uhr; davor erst bis vorgestern
const berlinTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
const payrollLastDay = berlinTime >= '03:45' ? dayAt(-1) : dayAt(-2);
const expectedDays = Math.round((Date.parse(`${payrollLastDay}T00:00:00Z`) - Date.parse(`${week1}T00:00:00Z`)) / 86400000) + 1;
check('Für jeden Tag genau eine Zahlung', paidBefore.length === expectedDays, `${paidBefore.length} statt ${expectedDays}`);
check('Festgehalt jeden Tag 1.669', paidBefore.every((row) => row.base === '1669.00'), JSON.stringify(paidBefore.filter((row) => row.base !== '1669.00')));
const bonusIn = (monday) => paidBefore.filter((row) => row.date >= monday && row.date <= plusDays(monday, 6) && row.hours > 0).map((row) => `${row.date}:${row.hours}:${row.pay}`).join();
check('Woche 1: Soll verfehlt, kein Bonus', bonusIn(week1) === '', bonusIn(week1));
check('Woche 2: Bonus ab Dienstag', bonusIn(week2) === `${plusDays(week2, 1)}:2:567.46,${plusDays(week2, 2)}:1:283.73`, bonusIn(week2));
// Montags vor 03:45 ist der Sonntag der Vorwoche noch nicht gebucht
const week3Bonus = [[plusDays(week3, 5), '1:283.73'], [plusDays(week3, 6), '2:567.46']].filter(([date]) => date <= payrollLastDay);
check('Woche 3: nur Rest Samstag und Sonntag', bonusIn(week3) === week3Bonus.map(([date, value]) => `${date}:${value}`).join(), bonusIn(week3));
check('Montag beginnt neu', bonusIn(mondayOfThisWeek) === '', bonusIn(mondayOfThisWeek));
const expectedSalary = expectedDays * 1669 + 567.46 + 283.73 + (week3Bonus.length > 0 ? 283.73 : 0) + (week3Bonus.length > 1 ? 567.46 : 0);
check('Kontostand stimmt auf den Cent', (await bob.get('/budgets')).data.find((row) => row.id === salaryAccount.id).balance === expectedSalary.toFixed(2), `${(await bob.get('/budgets')).data.find((row) => row.id === salaryAccount.id).balance} statt ${expectedSalary.toFixed(2)}`);
const salaryBookings = (await bob.get(`/transactions?budget_id=${salaryAccount.id}&limit=100`)).data.items;
check('Buchungstexte', salaryBookings.some((row) => row.title === 'Festgehalt und Bonus' && /567\.46 EUR Bonus für 2 Stunden/.test(row.note)) && salaryBookings.some((row) => row.title === 'Festgehalt'), JSON.stringify(salaryBookings[0]));
check('Bonus-Buchung im Betrag', salaryBookings.some((row) => Number(row.amount) === 1952.73));
runJob('payroll.run');
check('Zweiter Lauf zahlt nichts doppelt', salaryRows().length === expectedDays);
ok('Stunden nachtragen', await bob.post('/work-hours', { work_date: week1, hours: 20 }));
runJob('payroll.run');
check('Abgeschlossene Woche wird nicht nachberechnet', JSON.stringify(salaryRows()) === JSON.stringify(paidBefore));
const salaryMonth = ok('Monatsbericht mit Gehalt', await bob.get(`/work-hours/monthly?month=${plusDays(week2, 1).slice(0, 7)}`));
check('Bericht nennt Bonus je Stunde', salaryMonth.bonus_per_hour === '283.73' && salaryMonth.daily_salary === 1669, JSON.stringify(salaryMonth.bonus_per_hour));
const salaryPdf = await bob.raw(`/work-hours/monthly.pdf?month=${plusDays(week2, 1).slice(0, 7)}`);
check('Monats-PDF mit Gehalt', salaryPdf.status === 200 && salaryPdf.buf.slice(0, 4).toString() === '%PDF');
invalid('Festgehalt negativ', await bob.patch('/me', { daily_salary: -1 }));
invalid('Bonus zu hoch', await bob.patch('/me', { hourly_bonus_percent: 1001 }));
invalid('Festgehalt mit drei Nachkommastellen', await bob.patch('/me', { daily_salary: 1.234 }));
// ---------- Nachtschicht: Stunden zählen an dem Kalendertag, an dem sie gearbeitet wurden
const nightDate = dayAt(-3);
const nightEntry = ok('Manuelle Nachtschicht', await bob.post('/work-hours', { work_date: nightDate, hours: 4, started_at: '22:00', ended_at: '02:00', break_minutes: 30, note: 'Nacht E2E' }));
check('Nachtschicht wird auf zwei Tage aufgeteilt', nightEntry.entries === 2, JSON.stringify(nightEntry));
const nightRows = () => psql(`SELECT work_date||'|'||hours||'|'||started_at||'|'||ended_at||'|'||break_minutes FROM work_entries WHERE user_id='${uB.id}' AND note='Nacht E2E' ORDER BY work_date, started_at`);
check('Ein Eintrag je Kalendertag', nightRows() === `${nightDate}|2.00|22:00:00|00:00:00|15\n${plusDays(nightDate, 1)}|2.00|00:00:00|02:00:00|15`, nightRows());
const untilMidnight = ok('Schicht bis Mitternacht', await bob.post('/work-hours', { work_date: nightDate, hours: 2, started_at: '22:00', ended_at: '00:00' }));
check('Bis Mitternacht bleibt ein Eintrag', untilMidnight.entries === 1, JSON.stringify(untilMidnight));
invalid('Uhrzeit 25:00', await bob.post('/work-hours', { work_date: nightDate, hours: 1, started_at: '25:00' }));
const dayShift = ok('Tagesschicht', await bob.post('/work-hours', { work_date: nightDate, hours: 3, started_at: '10:00', ended_at: '13:00', note: 'Umbau E2E' }));
const movedShift = ok('Tagesschicht auf Nacht ändern', await bob.patch(`/work-hours/${dayShift.id}`, { started_at: '23:00', ended_at: '02:00' }));
check('Bearbeiten teilt an Mitternacht', movedShift.entries === 2, JSON.stringify(movedShift));
const movedRows = psql(`SELECT work_date||'|'||hours FROM work_entries WHERE user_id='${uB.id}' AND note='Umbau E2E' ORDER BY work_date`);
check('Bearbeitete Schicht: 1 + 2 Stunden', movedRows === `${nightDate}|1.00\n${plusDays(nightDate, 1)}|2.00`, movedRows);
// Älterer Eintrag über Mitternacht (vor der Regel): Notiz ändern teilt ihn nicht, sonst wanderten Stunden in eine andere Woche
const legacyId = psql(`INSERT INTO work_entries(user_id, work_date, hours, started_at, ended_at, note) VALUES ('${uB.id}', '${plusDays(nightDate, -7)}', 4, '22:00', '02:00', 'Alt E2E') RETURNING id`).split('\n')[0];
const legacyEdit = ok('Notiz eines alten Nacht-Eintrags ändern', await bob.patch(`/work-hours/${legacyId}`, { work_date: plusDays(nightDate, -7), hours: 4, started_at: '22:00', ended_at: '02:00', break_minutes: 0, note: 'Alt E2E geändert' }));
check('Alter Eintrag bleibt ungeteilt', legacyEdit.entries === 1 && psql(`SELECT count(*)||'|'||sum(hours) FROM work_entries WHERE user_id='${uB.id}' AND note LIKE 'Alt E2E%'`) === '1|4.00', JSON.stringify(legacyEdit));

// Timer über Mitternacht: Start gestern 23:30 Uhr Ortszeit, direkt in der Datenbank zurückgesetzt
const setTimerStart = (sql) => psql(`UPDATE work_timers SET started_at=${sql} WHERE user_id='${uB.id}'`);
const yesterdayPaid = () => psql(`SELECT count(*) FROM payroll_payments WHERE user_id='${uB.id}' AND payroll_date='${dayAt(-1)}'`);
ok('Timer für die Nacht', await bob.post('/work-hours/timer/start', { note: 'Timer E2E' }));
setTimerStart(`('${dayAt(-1)} 23:30'::timestamp AT TIME ZONE 'Europe/Berlin')`);
// Prüfbar nur, wenn der Vortag schon fällig ist (ab 03:45) und der Timer noch als offene Schicht gilt (jünger als 24 Stunden)
if (berlinTime >= '03:45' && berlinTime < '23:00') {
  psql(`DELETE FROM transactions WHERE id IN (SELECT transaction_id FROM payroll_payments WHERE user_id='${uB.id}' AND payroll_date='${dayAt(-1)}')`);
  psql(`DELETE FROM payroll_payments WHERE user_id='${uB.id}' AND payroll_date='${dayAt(-1)}'`);
  runJob('payroll.run');
  check('Gehaltslauf wartet auf das Ausstempeln', yesterdayPaid() === '0', yesterdayPaid());
}
const timerStop = ok('Ausstempeln nach Mitternacht', await bob.post('/work-hours/timer/stop'));
check('Timer legt je Kalendertag einen Eintrag an', timerStop.entries === 2, JSON.stringify(timerStop));
const timerRows = psql(`SELECT work_date||'|'||started_at||'|'||ended_at FROM work_entries WHERE user_id='${uB.id}' AND note='Timer E2E' ORDER BY work_date`).split('\n');
check('Timer-Teil vor Mitternacht', timerRows[0] === `${dayAt(-1)}|23:30:00|00:00:00`, timerRows.join(' / '));
check('Timer-Teil nach Mitternacht', timerRows[1]?.startsWith(`${dayAt(0)}|00:00:00|`), timerRows.join(' / '));
if (berlinTime >= '03:45' && berlinTime < '23:00') {
  runJob('payroll.run');
  check('Nach dem Ausstempeln wird der Vortag gebucht', yesterdayPaid() === '1', yesterdayPaid());
}
// Vergessener Timer: länger als 24 Stunden lässt er sich nicht stoppen, aber verwerfen
ok('Timer vergessen', await bob.post('/work-hours/timer/start', { note: 'Vergessen E2E' }));
setTimerStart("now() - interval '25 hours'");
const tooLong = await bob.post('/work-hours/timer/stop');
check('Timer über 24 Stunden wird abgelehnt', tooLong.status === 400 && /24 Stunden/.test(tooLong.data?.message), JSON.stringify(tooLong.data));
denied('Fremder verwirft keinen Timer', await dave.del('/work-hours/timer'), [400]);
ok('Timer verwerfen', await bob.del('/work-hours/timer'));
check('Verwerfen legt keinen Eintrag an', psql(`SELECT count(*) FROM work_entries WHERE user_id='${uB.id}' AND note='Vergessen E2E'`) === '0');
invalid('Ohne Timer nichts zu verwerfen', await bob.del('/work-hours/timer'));

ok('Gehaltskonto von Bob lösen', await bob.patch('/me', { payroll_budget_id: null }));

// ---------- Objekte
const person = ok('Person', await alice.post('/people', { name: 'Hans', kind: 'employee', email: '' }));
const house = ok('Haus', await alice.post('/properties', { name: 'Haus A', address: 'Weg 1', cost_amount: '100', cost_interval: 'monthly', cost_budget_id: solo.id, cost_tracking: true }));
const car = ok('Fahrzeug', await alice.post('/vehicles', { plate: 'E2E-1', make_model: 'VW', service_due: '2026-01-01', first_aid_kit_expires_on: '2026-02-01' }));
const key = ok('Schlüssel', await alice.post('/keys', { code: 'K1', label: 'Haustür', kind: 'Haustür', property_id: house.id, copies: 2 }));
invalid('Schlüssel ohne Objekt', await alice.post('/keys', { code: 'K2', label: 'x' }));
const costs = ok('Kosten', await alice.get('/assets/costs'));
check('Objektkosten erscheinen', costs.items.length === 1, JSON.stringify(costs.items));
const recAsset = (await alice.get('/recurring')).data.find((r) => r.asset_id === house.id);
check('Objektkosten erzeugen Dauerauftrag', !!recAsset);
ok('Preisänderung', await alice.patch(`/properties/${house.id}`, { cost_amount: '150' }));
const recs2 = (await alice.get('/recurring')).data.filter((r) => r.asset_id === house.id);
check('Keine Duplikate bei Preisänderung', recs2.length === 1 && Number(recs2[0].amount) === 150, JSON.stringify(recs2.map((r) => r.amount)));
const a1 = ok('Ausgabe', await alice.post(`/keys/${key.id}/assign`, { person_id: person.id, due_at: '2020-01-01' }));
const a2 = ok('Ausgabe 2', await alice.post(`/keys/${key.id}/assign`, { person_id: person.id }));
invalid('Keine weitere Kopie', await alice.post(`/keys/${key.id}/assign`, { person_id: person.id }));
denied('IDOR Rückgabe', await bob.post(`/assignments/${a1.id}/return`, {}));
ok('Rückgabe', await alice.post(`/assignments/${a1.id}/return`, {}));
ok('Verloren', await alice.post(`/assignments/${a2.id}/lost`, {}));
const qr = await alice.raw(`/keys/${key.id}/qr`);
check('QR', qr.status === 200 && JSON.parse(qr.buf).image.startsWith('data:image/png'));
denied('IDOR QR', await bob.get(`/keys/${key.id}/qr`));
const log = ok('Protokoll', await alice.get('/assets/log'));
check('Protokoll enthält Vorgänge', log.length >= 2);
denied('IDOR Schlüssel', await bob.patch(`/keys/${key.id}`, { label: 'x' }));
denied('IDOR Haus', await bob.patch(`/properties/${house.id}`, { name: 'x' }));
ok('Objekt privat→Team', await alice.patch(`/vehicles/${car.id}`, { scope: 'team', team_id: team.id }));
check('Team sieht Fahrzeug', (await carol.get('/vehicles')).data.some((v) => v.id === car.id));
denied('Viewer ändert Teamobjekt nicht', await carol.patch(`/vehicles/${car.id}`, { make_model: 'x' }));
// Die Oberfläche blendet Aktionen anhand der Rolle aus, dazu muss sie in den Listen stehen
const roleOf = async (who, path, itemId) => (await who.get(path)).data.find((row) => row.id === itemId)?.level;
check('Stufe in der Liste: Leser', (await roleOf(carol, '/vehicles', car.id)) === 2);
check('Stufe in der Liste: Mitglied', (await roleOf(bob, '/vehicles', car.id)) === 4);
check('Stufe in der Liste: Inhaber', (await roleOf(alice, '/vehicles', car.id)) === 4);
check('Stufe in der Liste: privat', (await roleOf(alice, '/properties', house.id)) === 4);
// Personen sind global: ein altes scope-Feld wird ignoriert, alle sehen und verwenden jede Person
const teamPerson = ok('Person mit altem scope-Feld', await alice.post('/people', { name: 'Teamer', scope: 'team', team_id: team.id }));
const teamKey = ok('Team-Schlüssel', await alice.post('/keys', { code: 'TK', label: 'Team-Tor', vehicle_id: car.id, scope: 'team', team_id: team.id, copies: 2 }));
check('Personen haben keine Stufe und keinen Bereich', (await carol.get('/people')).data.some((row) => row.id === teamPerson.id && row.level === undefined && row.team_id === undefined && row.owner_user_id === undefined));
check('Fremder sieht jede Person', (await dave.get('/people')).data.some((row) => row.id === person.id) && (await dave.get('/people')).data.some((row) => row.id === teamPerson.id));
const daveCar = ok('Fremder legt eigenes Fahrzeug an', await dave.post('/vehicles', { plate: 'E2E-D', make_model: 'Fiat' }));
const daveKey = ok('Fremder legt eigenen Schlüssel an', await dave.post('/keys', { code: 'DK', label: 'Daves Tor', vehicle_id: daveCar.id }));
const daveIssue = ok('Fremder gibt Schlüssel an Alices Person aus', await dave.post(`/keys/${daveKey.id}/assign`, { person_id: person.id }));
check('Alice sieht Daves Ausgabe nicht', !(await alice.get('/assets/log')).data.some((row) => row.label === 'Daves Tor'));
check('Schlüsselzahl nur aus sichtbaren Schlüsseln', (await alice.get('/people')).data.find((row) => row.id === person.id).keys === 0 && (await dave.get('/people')).data.find((row) => row.id === person.id).keys === 1);
invalid('Person mit Schlüssel lässt sich nicht löschen', await alice.del(`/people/${person.id}`));
ok('Fremder nimmt Schlüssel zurück', await dave.post(`/assignments/${daveIssue.id}/return`, {}));
ok('Fremder ändert Person', await dave.patch(`/people/${teamPerson.id}`, { function: 'Torwart' }));
check('Änderung an Personen im Audit-Log', psql(`SELECT count(*) FROM audit_log WHERE action IN ('people.created','people.updated') AND entity_id='${teamPerson.id}'`) === '2');
invalid('Unbekannte Person nicht ausgeben', await alice.post(`/keys/${key.id}/assign`, { person_id: '00000000-0000-4000-8000-000000000000' }));
invalid('Unbekannte Person nicht als Verantwortliche', await alice.patch(`/properties/${house.id}`, { responsible_person_id: '00000000-0000-4000-8000-000000000000' }));
const daveHouse = ok('Fremder setzt Alices Person als Verantwortliche', await dave.post('/properties', { name: 'Daves Haus', responsible_person_id: person.id }));
check('Verantwortliche Person gespeichert', (await dave.get('/properties')).data.find((row) => row.id === daveHouse.id)?.responsible_person_id === person.id);
// Ändern und Löschen regeln allein die Rollenrechte
const readerRole = ok('Rolle nur Personen lesen', await admin.post('/admin/roles', { name: 'Personen-Leser', description: '', permissions: ['person:read'], data_scope: 'own' }));
ok('Dave nur Personen lesen', await admin.patch(`/admin/users/${uD.id}`, { role_ids: [readerRole.id] }));
check('Leser sieht Personen', (await dave.get('/people')).data.some((row) => row.id === person.id));
denied('Leser ändert Person nicht', await dave.patch(`/people/${person.id}`, { name: 'x' }), [403]);
denied('Leser legt keine Person an', await dave.post('/people', { name: 'x' }), [403]);
denied('Leser löscht keine Person', await dave.del(`/people/${teamPerson.id}`), [403]);
denied('Leser exportiert keine Personen', await dave.raw('/people/export.csv'), [403]);
denied('Leser importiert keine Personen', await dave.post('/people/import', { csv: 'Name\nX', preview: true }), [403]);
ok('Dave wieder User', await admin.patch(`/admin/users/${uD.id}`, { role_ids: [userRole.id] }));
ok('Rolle Personen-Leser löschen', await admin.del(`/admin/roles/${readerRole.id}`));
const tempPerson = ok('Person zum Löschen', await bob.post('/people', { name: 'Kurzzeit' }));
ok('Fremder löscht Person ohne Unterlagen', await dave.del(`/people/${tempPerson.id}`));
check('Löschen im Audit-Log', psql(`SELECT count(*) FROM audit_log WHERE action='people.deleted' AND entity_id='${tempPerson.id}'`) === '1');
denied('Gelöschte Person nicht mehr ändern', await alice.patch(`/people/${tempPerson.id}`, { name: 'x' }), [404]);
// CSV-Export und -Import der globalen Liste
const peopleExport = await bob.raw('/people/export.csv');
const exportText = peopleExport.buf.toString('utf8');
check('Personen-Export', peopleExport.status === 200 && /text\/csv/.test(peopleExport.headers.get('content-type')) && /personen\.csv/.test(peopleExport.headers.get('content-disposition')));
check('Export mit Kopfzeile und allen Personen', exportText.startsWith('\uFEFFID;Name;Art;Funktion;Telefon;E-Mail;Aktiv;Notiz;Geburtsdatum;Geschlecht;Adresse;Staatsangehörigkeit;Größe;Merkmale;Alias\r\n') && exportText.includes(`${person.id};Hans;Mitarbeiter;`) && exportText.includes(teamPerson.id), exportText.slice(0, 300));
check('Export im Audit-Log', psql(`SELECT count(*) FROM audit_log WHERE action='people.exported' AND user_id='${uB.id}'`) === '1');
const importCsv = `Name;Art;Telefon;Aktiv;ID\nImport Anna;Extern;+49 30 1;ja;\nhans;;;;\n;Familie;;;\nTeamer;;0171 2;;${teamPerson.id}`;
const preview = ok('Import prüfen', await bob.post('/people/import', { csv: importCsv, preview: true }));
check('Vorschau zählt richtig', preview.preview && preview.created === 1 && preview.updated === 1 && preview.skipped === 1 && preview.errors === 1, JSON.stringify(preview));
check('Vorschau nennt Zeilen und Gründe', preview.problems.some((p) => p.line === 3 && p.kind === 'skipped') && preview.problems.some((p) => p.line === 4 && p.kind === 'error' && /Name/.test(p.message)), JSON.stringify(preview.problems));
check('Vorschau schreibt nichts', psql("SELECT count(*) FROM people WHERE name='Import Anna'") === '0');
const imported = ok('Import', await bob.post('/people/import', { csv: importCsv }));
check('Import legt an und ändert', imported.created === 1 && imported.updated === 1 && !imported.preview, JSON.stringify(imported));
const anna = (await carol.get('/people')).data.find((p) => p.name === 'Import Anna');
check('Importierte Person für alle sichtbar', anna?.kind === 'external' && anna.phone === '+49 30 1' && anna.active === true, JSON.stringify(anna));
check('Import ändert nur die Spalten der Datei', (await alice.get('/people')).data.some((p) => p.id === teamPerson.id && p.phone === '0171 2' && p.function === 'Torwart' && p.name === 'Teamer'));
check('Import im Audit-Log', psql(`SELECT details->>'created' FROM audit_log WHERE action='people.imported' ORDER BY created_at DESC LIMIT 1`) === '1');
const again = ok('Gleiche Datei nochmal', await bob.post('/people/import', { csv: importCsv }));
check('Zweiter Import legt nichts doppelt an', again.created === 0 && again.updated === 0 && again.unchanged === 1 && again.skipped === 2, JSON.stringify(again));
const roundTrip = ok('Export wieder einlesen', await bob.post('/people/import', { csv: (await bob.raw('/people/export.csv')).buf.toString('utf8'), preview: true }));
check('Export und Import passen zusammen', roundTrip.created === 0 && roundTrip.updated === 0 && roundTrip.errors === 0 && roundTrip.unchanged === roundTrip.rows, JSON.stringify(roundTrip).slice(0, 300));
invalid('Import ohne Spalte Name', await bob.post('/people/import', { csv: 'Vorname;Nachname\nA;B' }));
invalid('Import mit offenem Anführungszeichen', await bob.post('/people/import', { csv: 'Name\n"offen' }));
invalid('Leerer Import', await bob.post('/people/import', { csv: '' }));
ok('Importierte Person wieder löschen', await bob.del(`/people/${anna.id}`));
// ---------- Fahrzeuge: ausgemusterte geben ihr Kennzeichen frei; Besitzer als Person erscheint in der Personenakte
const calendarIds = async (who) => (await who.get(`/calendar?from=${dayAt(-5)}&to=${dayAt(60)}`)).data.map((e) => e.id);
const oldCar = ok('Fahrzeug mit Service', await alice.post('/vehicles', { plate: 'E2E-R', make_model: 'Golf', service_due: dayAt(10), first_aid_kit_expires_on: dayAt(20) }));
const duplicatePlate = await alice.post('/vehicles', { plate: 'E2E-R', make_model: 'Polo' });
check('Kennzeichen doppelt abgelehnt', duplicatePlate.status === 400 && /Kennzeichen/.test(duplicatePlate.data?.message), JSON.stringify(duplicatePlate));
check('Service im Kalender', (await calendarIds(alice)).includes(`veh:${oldCar.id}:service`));
ok('Fahrzeug ausmustern', await alice.patch(`/vehicles/${oldCar.id}`, { status: 'retired' }));
const afterRetire = await calendarIds(alice);
check('Ausgemustert: kein Service und kein Verbandskasten im Kalender', !afterRetire.includes(`veh:${oldCar.id}:service`) && !afterRetire.includes(`veh:${oldCar.id}:kit`));
check('Ausgemustert: kein Service-Hinweis in der Verwaltung', !(await alice.get('/assets/overview')).data.vehicle_service.some((v) => v.id === oldCar.id));
const newCar = ok('Kennzeichen eines ausgemusterten Fahrzeugs neu vergeben', await alice.post('/vehicles', { plate: 'E2E-R', make_model: 'Polo' }));
const reactivate = await alice.patch(`/vehicles/${oldCar.id}`, { status: 'available' });
check('Wieder in Betrieb nur ohne doppeltes Kennzeichen', reactivate.status === 400 && /Kennzeichen/.test(reactivate.data?.message), JSON.stringify(reactivate));
const vehicleList = (await alice.get('/vehicles')).data;
check('Ausgemusterte stehen hinten', vehicleList.findIndex((v) => v.id === oldCar.id) > vehicleList.findIndex((v) => v.id === newCar.id));
check('Anderer Bereich darf dasselbe Kennzeichen haben', (await dave.post('/vehicles', { plate: 'E2E-R', make_model: 'Fiat' })).status === 200);
const ownerPerson = ok('Besitzerin anlegen', await alice.post('/people', { name: 'Hanna Halter', kind: 'external' }));
invalid('Besitzer muss eine Person sein', await alice.patch(`/vehicles/${newCar.id}`, { owner_person_id: '00000000-0000-4000-8000-000000000000' }));
ok('Besitzerin zuordnen', await alice.patch(`/vehicles/${newCar.id}`, { owner_person_id: ownerPerson.id, registered_owner: '' }));
check('Liste nennt die Besitzerin', (await alice.get('/vehicles')).data.find((v) => v.id === newCar.id)?.owner_person_name === 'Hanna Halter');
const ownerRecord = ok('Personenübersicht mit Fahrzeug', await alice.get(`/people/${ownerPerson.id}/record`));
check('Fahrzeug in der Personenübersicht', ownerRecord.vehicles?.some((v) => v.id === newCar.id && v.plate === 'E2E-R'), JSON.stringify(ownerRecord.vehicles));
check('Fremder sieht fremde Fahrzeuge nicht in der Übersicht', (await dave.get(`/people/${ownerPerson.id}/record`)).data.vehicles?.length === 0);
const ownerFile = ok('Personenakte (privat) mit Fahrzeug', await alice.get(`/person-files/${ownerPerson.id}`));
check('Fahrzeug automatisch in der Personenakte', ownerFile.owned_vehicles?.some((v) => v.id === newCar.id), JSON.stringify(ownerFile.owned_vehicles));
check('Fremder Bereich zeigt das Fahrzeug nicht', (await dave.get(`/person-files/${ownerPerson.id}`)).data.owned_vehicles?.length === 0);
const ownerDelete = await alice.del(`/people/${ownerPerson.id}`);
check('Person mit Fahrzeug lässt sich nicht löschen', ownerDelete.status === 400 && /Fahrzeuge/.test(ownerDelete.data?.message), JSON.stringify(ownerDelete));
// Personen laufen über die Personenakten (Seite „Personen“ ausgeblendet): Liste mit Schlüsselzahl und Filter „Inaktiv“, Akte mit Schlüsseln
const hansRow = (await alice.get('/person-files?q=Hans')).data.find((p) => p.id === person.id);
check('Personenliste mit Art, Funktion und Schlüsselzahl', hansRow && typeof hansRow.keys === 'number' && 'kind' in hansRow && 'function' in hansRow, JSON.stringify(hansRow));
const hansFile = ok('Personenakte mit Schlüsseln', await alice.get(`/person-files/${person.id}`));
check('Verlorener Schlüssel steht in der Personenakte', hansFile.keys?.some((k) => k.label === 'Haustür' && k.lost_at && k.object_name === 'Haus A'), JSON.stringify(hansFile.keys));
check('Fremder Bereich zeigt keine Schlüssel', (await dave.get(`/person-files/${person.id}`)).data.keys?.length === 0);
ok('Besitzerin inaktiv setzen', await alice.patch(`/people/${ownerPerson.id}`, { active: false }));
const inactiveRows = (await alice.get('/person-files?only=inactive')).data;
check('Filter „Inaktiv“', inactiveRows.some((p) => p.id === ownerPerson.id) && inactiveRows.every((p) => !p.active), inactiveRows.map((p) => p.name).join());
invalid('Unbekannter Filter', await alice.get('/person-files?only=alle'));
check('Stufe bei Schlüsseln', (await roleOf(carol, '/keys', teamKey.id)) === 2);
const teamIssue = ok('Team-Schlüssel ausgeben', await alice.post(`/keys/${teamKey.id}/assign`, { person_id: teamPerson.id }));
denied('Viewer gibt nicht aus', await carol.post(`/keys/${teamKey.id}/assign`, { person_id: teamPerson.id }));
denied('Viewer nimmt nicht zurück', await carol.post(`/assignments/${teamIssue.id}/return`, {}));
denied('Viewer meldet nicht verloren', await carol.post(`/assignments/${teamIssue.id}/lost`, {}));
ok('Editor nimmt zurück', await bob.post(`/assignments/${teamIssue.id}/return`, {}));
// Teil-Updates lassen alles andere unverändert (Zod 4 setzt bei .partial() sonst Standardwerte)
ok('Schlüssel nur umbenennen', await alice.patch(`/keys/${teamKey.id}`, { label: 'Team-Tor 2' }));
const keptKey = (await alice.get('/keys')).data.find((row) => row.id === teamKey.id);
check('Schlüssel behält Kopien und Team', keptKey.copies === 2 && keptKey.team_id === team.id && keptKey.kind === 'Haustür', JSON.stringify(keptKey).slice(0, 200));
ok('Person nur umbenennen', await alice.patch(`/people/${teamPerson.id}`, { name: 'Teamer 2' }));
const keptPerson = (await alice.get('/people')).data.find((row) => row.id === teamPerson.id);
check('Person behält Funktion, Art und Status', keptPerson.function === 'Torwart' && keptPerson.kind === 'employee' && keptPerson.active === true, JSON.stringify(keptPerson));
ok('Haus-Kosten bleiben bei Namensänderung', await alice.patch(`/properties/${house.id}`, { name: 'Haus A3' }));
check('Haus behält Kosten', Number((await alice.get('/properties')).data.find((row) => row.id === house.id).cost_amount) === 150);
check('Eintrag behält Notiz und Pause', (await alice.get(`/work-hours?from=${today}&to=${today}`)).data.items.some((row) => row.id === we.id && row.note === 'x' && row.break_minutes === 30));
const keepTx = ok('Buchung mit Details', await alice.post('/transactions', { budget_id: solo.id, type: 'income', income_kind: 'salary', amount: '1', booked_at: today, title: 'Behalten', note: 'Notiz', tags: ['a'] }));
ok('Buchung nur umbenennen', await alice.patch(`/transactions/${keepTx.id}`, { title: 'Behalten 2' }));
const keptTx = (await alice.get(`/transactions?q=Behalten`)).data.items[0];
check('Buchung behält Notiz, Tags und Art', keptTx.note === 'Notiz' && keptTx.tags.includes('a') && keptTx.income_kind === 'salary', JSON.stringify(keptTx));
ok('Testbuchung löschen', await alice.del(`/transactions/${keepTx.id}`));
const keepRule = ok('Dauerauftrag mit Abstand', await alice.post('/recurring', { name: 'Behalten', budget_id: solo.id, type: 'expense', amount: '5', frequency: 'weekly', interval: 3, start_date: future }));
ok('Dauerauftrag nur umbenennen', await alice.patch(`/recurring/${keepRule.id}`, { name: 'Behalten 2' }));
const keptRule = (await alice.get('/recurring')).data.find((row) => row.id === keepRule.id);
check('Dauerauftrag behält Abstand', keptRule.interval === 3 && keptRule.active === true, JSON.stringify(keptRule).slice(0, 200));
ok('Testauftrag löschen', await alice.del(`/recurring/${keepRule.id}`));
const keepGoal = ok('Sparziel mit Rhythmus', await alice.post('/goals', { budget_id: solo.id, name: 'Behalten', target_amount: '10', installment_frequency: 'weekly', installment_interval: 2 }));
ok('Sparziel nur umbenennen', await alice.patch(`/goals/${keepGoal.id}`, { name: 'Behalten 2' }));
const keptGoal = (await alice.get('/goals')).data.find((row) => row.id === keepGoal.id);
check('Sparziel behält Rhythmus', keptGoal.installment_frequency === 'weekly' && keptGoal.installment_interval === 2, JSON.stringify(keptGoal));
ok('Testziel löschen', await alice.del(`/goals/${keepGoal.id}`));
ok('Patch ohne scope mit team_id ignoriert', await alice.patch(`/properties/${house.id}`, { name: 'Haus A2', team_id: team.id }));
check('team_id ohne scope bleibt privat', !(await bob.get('/properties')).data.some((p) => p.id === house.id));
ok('Person Patch', await alice.patch(`/people/${person.id}`, { function: 'Chef' }));
// PIN
denied('PIN falsches Passwort', await alice.post(`/properties/${house.id}/pin`, { pin: '1234', password: 'falsch' }), [400, 401, 403]);
ok('PIN setzen', await alice.post(`/properties/${house.id}/pin`, { pin: '1234', password: uA.password }));
const reveal = ok('PIN lesen', await alice.post(`/properties/${house.id}/pin/reveal`, { password: uA.password }));
check('PIN Wert', reveal.pin === '1234', JSON.stringify(reveal));
denied('IDOR PIN', await bob.post(`/properties/${house.id}/pin/reveal`, { password: uB.password }));
check('PIN nie in Liste', !JSON.stringify((await alice.get('/properties')).data).includes('door_pin_enc'));

// ---------- Kalender
const ev = ok('Termin', await alice.post('/calendar/events', { title: 'T', type: 'personal', date: today, allDay: true, repeat: 'monthly', remind: '1d' }));
ok('Termin Team', await alice.post('/calendar/events', { title: 'TT', type: 'team', team_id: team.id, date: today, start: '10:00', end: '11:00' }));
const y = new Date().getFullYear();
const cal = ok('Kalender', await alice.get(`/calendar?from=${y}-01-01&to=${y}-12-31`));
const list = cal.events || cal;
check('Kalender eigene und Auto-Termine', list.some((e) => e.source === 'own') && list.some((e) => e.source !== 'own'), JSON.stringify([...new Set(list.map((e) => e.source))]));
const evId = String(ev.id).replace(/^own:/, '');
denied('IDOR Termin', await bob.del(`/calendar/events/${evId}`));
const ical = ok('iCal Token', await alice.post('/me/ical', {}));
const icsToken = ical.token || ical.url?.split('/').pop()?.replace('.ics', '');
const ics = await fetch(`${BASE}/api/calendar/ical/${icsToken}.ics`);
check('iCal Feed', ics.status === 200 && (await ics.text()).includes('BEGIN:VCALENDAR'), `status=${ics.status}`);
check('iCal falscher Token', (await fetch(`${BASE}/api/calendar/ical/falsch.ics`)).status === 404);
ok('Termin löschen', await alice.del(`/calendar/events/${evId}`));

// ---------- Konto / Einstellungen
const me2 = ok('Gravatar an', await alice.patch('/me', { gravatar_enabled: true, theme: 'dark', accent: 'ocean' }));
check('Gravatar gespeichert', me2.gravatar_enabled === true);
const exp = ok('DSGVO-Export', await alice.get('/me/export'));
check('Export enthält Daten', !!exp);
const k = ok('API-Key', await alice.post('/me/api-keys', { name: 'k', scope: 'read' }));
const keyVal = k.key || k.token || k.api_key;
if (keyVal) {
  const viaKey = await fetch(`${BASE}/api/budgets`, { headers: { authorization: `Bearer ${keyVal}` } });
  check('API-Key lesend', viaKey.status === 200, `status=${viaKey.status}`);
  const write = await fetch(`${BASE}/api/teams`, { method: 'POST', headers: { authorization: `Bearer ${keyVal}`, 'content-type': 'application/json' }, body: '{"name":"x"}' });
  check('Read-Key darf nicht schreiben', [401, 403].includes(write.status), `status=${write.status}`);
} else check('API-Key Wert', false, JSON.stringify(k));
const keyRow = (await alice.get('/me/api-keys')).data.find((row) => row.prefix === k.prefix); ok('Key löschen', await alice.del(`/me/api-keys/${keyRow.id}`));

// ---------- Tickets
const bug = ok('Ticket', await alice.post('/bug-reports', { title: 'Fehler im Test', description: 'Beschreibung mit mindestens zwanzig Zeichen.', steps: '' }));
check('Eigene Tickets', (await alice.get('/bug-reports')).data.items.length >= 1);
check('Bob sieht fremdes Ticket nicht', (await bob.get('/bug-reports')).data.items.length === 0);
denied('User sieht Admin-Tickets nicht', await alice.get('/admin/bug-reports'));
ok('Admin-Tickets', await admin.get('/admin/bug-reports'));
// Kommentare und Löschen
const unread = async (who, kind) => (await who.get('/notifications')).data.items.filter((item) => item.kind === kind).length;
const aliceTicketBefore = await unread(alice, 'ticket_comment');
const adminTicketBefore = await unread(admin, 'ticket_comment');
const adminComment = ok('Admin kommentiert', await admin.post(`/admin/bug-reports/${bug.id}/comments`, { body: 'Bitte <script>alert(1)</script> prüfen' }));
check('Melder wird benachrichtigt', (await unread(alice, 'ticket_comment')) === aliceTicketBefore + 1);
const reply = ok('Melder antwortet', await alice.post(`/bug-reports/${bug.id}/comments`, { body: 'Danke\nzweite Zeile' }));
check('Admin wird benachrichtigt', (await unread(admin, 'ticket_comment')) === adminTicketBefore + 1);
check('Eigener Kommentar löst keine Eigenbenachrichtigung aus', (await unread(alice, 'ticket_comment')) === aliceTicketBefore + 1);
const seen = (await alice.get('/bug-reports')).data.items.find((item) => String(item.id) === String(bug.id));
check('Melder sieht beide Kommentare mit Namen', seen.comments.length === 2 && seen.comments[1].user_name === 'alice', JSON.stringify(seen.comments).slice(0, 200));
check('Kommentar bleibt wörtlich', seen.comments[0].body.includes('<script>'), seen.comments[0].body);
check('Admin sieht Kommentare', (await admin.get('/admin/bug-reports')).data.items.find((item) => String(item.id) === String(bug.id)).comments.length === 2);
invalid('Leerer Kommentar', await alice.post(`/bug-reports/${bug.id}/comments`, { body: '   ' }));
invalid('Zu langer Kommentar', await alice.post(`/bug-reports/${bug.id}/comments`, { body: 'x'.repeat(5001) }));
invalid('Ticket-ID ungültig', await alice.post('/bug-reports/abc/comments', { body: 'x' }));
invalid('Kommentar-ID ungültig', await alice.del(`/bug-reports/${bug.id}/comments/abc`));
denied('Fremder kommentiert nicht', await bob.post(`/bug-reports/${bug.id}/comments`, { body: 'x' }));
denied('User nutzt Admin-Kommentar nicht', await bob.post(`/admin/bug-reports/${bug.id}/comments`, { body: 'x' }));
denied('Fremder löscht Kommentar nicht', await bob.del(`/bug-reports/${bug.id}/comments/${reply.id}`));
denied('Melder löscht Admin-Kommentar nicht', await alice.del(`/bug-reports/${bug.id}/comments/${adminComment.id}`));
ok('Melder löscht eigenen Kommentar', await alice.del(`/bug-reports/${bug.id}/comments/${reply.id}`));
ok('Admin löscht fremden Kommentar', await admin.del(`/admin/bug-reports/${bug.id}/comments/${adminComment.id}`));
denied('Kommentar ist weg', await admin.del(`/admin/bug-reports/${bug.id}/comments/${adminComment.id}`));
denied('Fremder löscht Ticket nicht', await bob.del(`/bug-reports/${bug.id}`));
denied('User löscht nicht über Admin-Pfad', await bob.del(`/admin/bug-reports/${bug.id}`));
const bug2 = ok('Ticket 2', await alice.post('/bug-reports', { title: 'Zweites Ticket', description: 'Beschreibung mit mindestens zwanzig Zeichen.', steps: '' }));
ok('Kommentar an Ticket 2', await alice.post(`/bug-reports/${bug2.id}/comments`, { body: 'wird mit gelöscht' }));
ok('Melder löscht eigenes Ticket', await alice.del(`/bug-reports/${bug2.id}`));
check('Ticket ist weg', !(await alice.get('/bug-reports')).data.items.some((item) => String(item.id) === String(bug2.id)));
denied('Gelöschtes Ticket nicht mehr kommentierbar', await alice.post(`/bug-reports/${bug2.id}/comments`, { body: 'x' }));
const bug3 = ok('Ticket 3', await bob.post('/bug-reports', { title: 'Drittes Ticket', description: 'Beschreibung mit mindestens zwanzig Zeichen.', steps: '' }));
ok('Admin löscht fremdes Ticket', await admin.del(`/admin/bug-reports/${bug3.id}`));
check('Löschen steht im Audit-Log', (await admin.get('/admin/audit?limit=20&q=ticket.deleted')).data.some((row) => row.action === 'ticket.deleted'));

// ---------- Notizblock
const fiveK = 'x'.repeat(50001);
const noteSolo = ok('Notiz solo', await alice.post('/notes', { title: 'Meine Notiz', body: 'Text <img src=x onerror=alert(1)>' }));
const noteTeam = ok('Notiz Team', await bob.post('/notes', { title: 'Team-Notiz', body: 'Für alle', team_id: team.id }));
const notesOf = async (who) => (await who.get('/notes')).data;
check('Eigene und Team-Notiz', (await notesOf(alice)).some((n) => n.id === noteSolo.id) && (await notesOf(alice)).some((n) => n.id === noteTeam.id));
check('Stufe in der Liste', (await notesOf(carol)).find((n) => n.id === noteTeam.id)?.level === 2);
check('Viewer sieht fremde Solo-Notiz nicht', !(await notesOf(carol)).some((n) => n.id === noteSolo.id));
check('Fremder sieht nichts', !(await notesOf(dave)).some((n) => [noteSolo.id, noteTeam.id].includes(n.id)));
denied('IDOR Notiz ändern', await bob.patch(`/notes/${noteSolo.id}`, { title: 'x' }), [404]);
denied('IDOR Notiz löschen', await dave.del(`/notes/${noteSolo.id}`), [404]);
denied('Fremder ändert Team-Notiz nicht', await dave.patch(`/notes/${noteTeam.id}`, { title: 'x' }), [404]);
denied('Viewer ändert Team-Notiz nicht', await carol.patch(`/notes/${noteTeam.id}`, { title: 'x' }), [403]);
denied('Viewer löscht Team-Notiz nicht', await carol.del(`/notes/${noteTeam.id}`), [403]);
denied('Viewer legt keine Team-Notiz an', await carol.post('/notes', { title: 'x', team_id: team.id }), [403]);
denied('Fremder legt keine Team-Notiz an', await dave.post('/notes', { title: 'x', team_id: team.id }), [404]);
ok('Owner ändert Team-Notiz', await alice.patch(`/notes/${noteTeam.id}`, { body: 'Geändert von Alice' }));
check('Team sieht Änderung und Bearbeiter', (await notesOf(bob)).find((n) => n.id === noteTeam.id)?.updated_by_name === 'alice', JSON.stringify((await notesOf(bob)).find((n) => n.id === noteTeam.id)?.updated_by_name));
const beforePin = (await notesOf(alice)).find((n) => n.id === noteSolo.id);
ok('Notiz anheften', await alice.patch(`/notes/${noteSolo.id}`, { pinned: true }));
const afterPin = await notesOf(alice);
check('Angeheftet steht oben', afterPin[0].id === noteSolo.id && afterPin[0].pinned === true);
check('Anheften zählt nicht als Bearbeitung', afterPin[0].updated_at === beforePin.updated_at, `${beforePin.updated_at} ${afterPin[0].updated_at}`);
invalid('Notiz ohne Inhalt', await alice.post('/notes', { title: '  ', body: '  ' }));
invalid('Notiz leer machen', await alice.patch(`/notes/${noteSolo.id}`, { title: '', body: '' }));
invalid('Titel zu lang', await alice.post('/notes', { title: 'x'.repeat(151) }));
invalid('Text zu lang', await alice.post('/notes', { body: fiveK }));
invalid('Notiz-ID ungültig', await alice.patch('/notes/abc', { title: 'x' }));
invalid('Team-ID ungültig', await alice.post('/notes', { title: 'x', team_id: 'abc' }));
invalid('Null-Byte im Text', await alice.post('/notes', { title: 'a\u0000b' }));
denied('Notiz nicht vorhanden', await alice.patch('/notes/00000000-0000-4000-8000-000000000000', { title: 'x' }), [404]);
ok('Notiz privat→Team', await alice.patch(`/notes/${noteSolo.id}`, { team_id: team.id }));
check('Team sieht verschobene Notiz', (await notesOf(carol)).some((n) => n.id === noteSolo.id));
denied('Viewer verschiebt nicht', await carol.patch(`/notes/${noteSolo.id}`, { team_id: null }), [403]);
ok('Notiz Team→privat', await alice.patch(`/notes/${noteSolo.id}`, { team_id: null }));
check('Team sieht sie nicht mehr', !(await notesOf(bob)).some((n) => n.id === noteSolo.id));
check('Besitzerin behält sie', (await notesOf(alice)).find((n) => n.id === noteSolo.id)?.level === 4);
const noteExtra = ok('Notiz zum Löschen', await alice.post('/notes', { body: 'nur Text, kein Titel' }));
ok('Notiz löschen', await alice.del(`/notes/${noteExtra.id}`));
denied('Gelöschte Notiz ist weg', await alice.del(`/notes/${noteExtra.id}`), [404]);

// ---------- Notiz-Tags (Server-Management, mehrere je Notiz, nur Markierung)
const defaultTags = (await alice.get('/note-tags')).data;
check('Standard-Tags vorhanden, ARCHIVE ist kein Tag', JSON.stringify(defaultTags.map((t) => t.name)) === JSON.stringify(['BLOCKED', 'INVALID', 'DONE', 'WIP']), JSON.stringify(defaultTags.map((t) => t.name)));
const tWip = defaultTags.find((t) => t.name === 'WIP'), tDone = defaultTags.find((t) => t.name === 'DONE');
denied('User liest Tag-Verwaltung nicht', await alice.get('/admin/note-tags'), [403]);
denied('User legt keinen Tag an', await alice.post('/admin/note-tags', { name: 'X' }), [403]);
denied('User ändert keinen Tag', await alice.patch(`/admin/note-tags/${tWip.id}`, { name: 'X' }), [403]);
denied('User verschiebt keinen Tag', await alice.post(`/admin/note-tags/${tWip.id}/move`, { direction: 'up' }), [403]);
denied('User löscht keinen Tag', await alice.del(`/admin/note-tags/${tWip.id}`), [403]);
const e2eTag = ok('Admin legt Tag an', await admin.post('/admin/note-tags', { name: ' E2E-Tag ', color: 'warn' }));
invalid('Tag doppelt (Groß/klein)', await admin.post('/admin/note-tags', { name: 'e2e-tag' }));
invalid('Tag ohne Namen', await admin.post('/admin/note-tags', { name: '  ' }));
invalid('Tag-Name zu lang', await admin.post('/admin/note-tags', { name: 'x'.repeat(31) }));
invalid('Unbekannte Farbe', await admin.post('/admin/note-tags', { name: 'Farbe', color: 'pink' }));
invalid('Umbenennen auf vorhandenen Namen', await admin.patch(`/admin/note-tags/${e2eTag.id}`, { name: 'wip' }));
invalid('Tag-ID ungültig', await admin.patch('/admin/note-tags/abc', { name: 'x' }));
denied('Tag nicht vorhanden', await admin.patch('/admin/note-tags/00000000-0000-4000-8000-000000000000', { name: 'x' }), [404]);
const adminTags = async () => (await admin.get('/admin/note-tags')).data;
check('Neuer Tag steht hinten, Name getrimmt', (await adminTags()).at(-1)?.name === 'E2E-Tag', JSON.stringify((await adminTags()).map((t) => t.name)));
ok('Tag nach oben', await admin.post(`/admin/note-tags/${e2eTag.id}/move`, { direction: 'up' }));
check('Reihenfolge getauscht', (await adminTags()).at(-2)?.name === 'E2E-Tag');
check('Reihenfolge gilt auch für alle', (await alice.get('/note-tags')).data.at(-2)?.id === e2eTag.id);
ok('Unterster Tag nach unten ändert nichts', await admin.post(`/admin/note-tags/${(await adminTags()).at(-1).id}/move`, { direction: 'down' }));
invalid('Richtung ungültig', await admin.post(`/admin/note-tags/${e2eTag.id}/move`, { direction: 'left' }));
const tagged = ok('Notiz mit Tags (doppelt übergeben)', await bob.post('/notes', { title: 'Getaggt', team_id: team.id, tag_ids: [tWip.id, e2eTag.id, tWip.id] }));
const taggedRow = async (who) => (await notesOf(who)).find((n) => n.id === tagged.id);
check('Tags an der Notiz, ohne Doppelte', (await taggedRow(bob))?.tag_ids?.length === 2, JSON.stringify((await taggedRow(bob))?.tag_ids));
check('Viewer sieht die Tags', (await taggedRow(carol))?.tag_ids?.includes(tWip.id));
check('Notiz ohne Tags hat leere Liste', JSON.stringify((await notesOf(alice)).find((n) => n.id === noteSolo.id)?.tag_ids) === '[]');
denied('Viewer setzt keine Tags', await carol.patch(`/notes/${tagged.id}`, { tag_ids: [] }), [403]);
denied('Fremder setzt keine Tags', await dave.patch(`/notes/${tagged.id}`, { tag_ids: [] }), [404]);
const beforeTags = await taggedRow(bob);
ok('Tags ändern', await bob.patch(`/notes/${tagged.id}`, { tag_ids: [tDone.id] }));
const afterTags = await taggedRow(bob);
check('Tags ersetzt', JSON.stringify(afterTags?.tag_ids) === JSON.stringify([tDone.id]), JSON.stringify(afterTags?.tag_ids));
check('Tags zählen nicht als Bearbeitung', afterTags?.updated_at === beforeTags?.updated_at, `${beforeTags?.updated_at} ${afterTags?.updated_at}`);
ok('Text ändern ohne tag_ids', await bob.patch(`/notes/${tagged.id}`, { body: 'mit Text' }));
check('Tags bleiben beim Bearbeiten', JSON.stringify((await taggedRow(bob))?.tag_ids) === JSON.stringify([tDone.id]));
invalid('Unbekannter Tag', await bob.patch(`/notes/${tagged.id}`, { tag_ids: ['00000000-0000-4000-8000-000000000000'] }));
invalid('Tag-ID ungültig in Notiz', await bob.post('/notes', { title: 'x', tag_ids: ['abc'] }));
invalid('Tags kein Array', await bob.post('/notes', { title: 'x', tag_ids: 'abc' }));
check('Unbekannter Tag ändert nichts', JSON.stringify((await taggedRow(bob))?.tag_ids) === JSON.stringify([tDone.id]));
ok('Zweiten Tag setzen', await bob.patch(`/notes/${tagged.id}`, { tag_ids: [tDone.id, e2eTag.id] }));
check('Admin sieht Zahl der Notizen', (await adminTags()).find((t) => t.id === e2eTag.id)?.notes === 1);
ok('Admin benennt Tag um und färbt ihn', await admin.patch(`/admin/note-tags/${e2eTag.id}`, { name: 'E2E-Tag 2', color: 'bad' }));
check('Umbenannt', (await alice.get('/note-tags')).data.some((t) => t.id === e2eTag.id && t.name === 'E2E-Tag 2' && t.color === 'bad'));
ok('Admin löscht Tag', await admin.del(`/admin/note-tags/${e2eTag.id}`));
denied('Gelöschter Tag ist weg', await admin.del(`/admin/note-tags/${e2eTag.id}`), [404]);
check('Gelöschter Tag fehlt an der Notiz, Notiz bleibt', JSON.stringify((await taggedRow(bob))?.tag_ids) === JSON.stringify([tDone.id]));
const tagAudit = (await admin.get('/admin/audit?limit=50&q=note_tag')).data.map((row) => row.action);
check('Tags im Audit-Log', ['note_tag.created', 'note_tag.updated', 'note_tag.deleted'].every((action) => tagAudit.includes(action)), JSON.stringify(tagAudit));

// ---------- Notizen archivieren (eigener Knopf, gilt für alle, die die Notiz sehen)
ok('Notiz anheften vor dem Archivieren', await bob.patch(`/notes/${tagged.id}`, { pinned: true }));
const beforeArchive = await taggedRow(bob);
ok('Notiz archivieren', await bob.patch(`/notes/${tagged.id}`, { archived: true }));
const archivedRow = await taggedRow(bob);
check('Archiviert mit Zeit und Name', Boolean(archivedRow?.archived_at) && archivedRow?.archived_by_name === 'bob', JSON.stringify(archivedRow));
check('Archivieren löst das Anheften', archivedRow?.pinned === false);
check('Archivieren zählt nicht als Bearbeitung', archivedRow?.updated_at === beforeArchive?.updated_at, `${beforeArchive?.updated_at} ${archivedRow?.updated_at}`);
check('Archiv gilt für alle in der Organisation', Boolean((await taggedRow(carol))?.archived_at));
check('Archivierte stehen hinten', (await notesOf(bob)).at(-1)?.id === tagged.id);
check('Tags bleiben im Archiv', JSON.stringify(archivedRow?.tag_ids) === JSON.stringify([tDone.id]));
invalid('Archivierte Notiz nicht anheften', await bob.patch(`/notes/${tagged.id}`, { pinned: true }));
ok('Erneut archivieren', await alice.patch(`/notes/${tagged.id}`, { archived: true }));
check('Zeitpunkt und Name bleiben', (await taggedRow(bob))?.archived_at === archivedRow?.archived_at && (await taggedRow(bob))?.archived_by_name === 'bob');
ok('Archivierte Notiz bearbeiten', await bob.patch(`/notes/${tagged.id}`, { body: 'im Archiv geändert' }));
check('Bleibt beim Bearbeiten archiviert', Boolean((await taggedRow(bob))?.archived_at));
denied('Viewer stellt nicht wieder her', await carol.patch(`/notes/${tagged.id}`, { archived: false }), [403]);
denied('Fremder stellt nicht wieder her', await dave.patch(`/notes/${tagged.id}`, { archived: false }), [404]);
invalid('archived kein Wahrheitswert', await bob.patch(`/notes/${tagged.id}`, { archived: 'ja' }));
ok('Wiederherstellen', await bob.patch(`/notes/${tagged.id}`, { archived: false }));
const restoredRow = await taggedRow(bob);
check('Wiederhergestellt, nicht wieder angeheftet', !restoredRow?.archived_at && !restoredRow?.archived_by_name && restoredRow?.pinned === false, JSON.stringify(restoredRow));

// ---------- ToDos
const todosOf = async (who) => (await who.get('/todos')).data;
const todoSolo = ok('ToDo solo', await alice.post('/todos', { title: 'Steuer abgeben', due_date: dayAt(1), note: 'Belege' }));
const todoTeam = ok('ToDo Team', await bob.post('/todos', { title: 'Team-Aufgabe', due_date: dayAt(0), team_id: team.id }));
const todoFree = ok('ToDo ohne Deadline', await alice.post('/todos', { title: 'Irgendwann' }));
check('Team-ToDo für Team sichtbar', (await todosOf(carol)).find((t) => t.id === todoTeam.id)?.level === 2);
check('Solo-ToDo nicht für Team sichtbar', !(await todosOf(bob)).some((t) => t.id === todoSolo.id));
check('Fremder sieht keine ToDos', !(await todosOf(dave)).some((t) => [todoSolo.id, todoTeam.id].includes(t.id)));
denied('IDOR ToDo ändern', await bob.patch(`/todos/${todoSolo.id}`, { title: 'x' }), [404]);
denied('IDOR ToDo löschen', await dave.del(`/todos/${todoSolo.id}`), [404]);
denied('Viewer hakt nicht ab', await carol.patch(`/todos/${todoTeam.id}`, { done: true }), [403]);
denied('Viewer löscht nicht', await carol.del(`/todos/${todoTeam.id}`), [403]);
denied('Viewer legt kein Team-ToDo an', await carol.post('/todos', { title: 'x', team_id: team.id }), [403]);
invalid('ToDo ohne Titel', await alice.post('/todos', { title: '   ' }));
invalid('ToDo Datum ungültig', await alice.post('/todos', { title: 'x', due_date: '2026-13-45' }));
invalid('ToDo Datum nicht vorhanden', await alice.post('/todos', { title: 'x', due_date: '2026-02-31' }));
invalid('ToDo Titel zu lang', await alice.post('/todos', { title: 'x'.repeat(201) }));
invalid('ToDo-ID ungültig', await alice.patch('/todos/abc', { done: true }));
ok('Editor ändert Team-ToDo', await bob.patch(`/todos/${todoTeam.id}`, { note: 'wichtig' }));
ok('Editor hakt ab', await bob.patch(`/todos/${todoTeam.id}`, { done: true }));
const doneRow = (await todosOf(alice)).find((t) => t.id === todoTeam.id);
check('Erledigt mit Name', doneRow.done_at && doneRow.done_by_name === 'bob', JSON.stringify(doneRow));
ok('Wieder öffnen', await alice.patch(`/todos/${todoTeam.id}`, { done: false }));
const reopened = (await todosOf(alice)).find((t) => t.id === todoTeam.id);
check('Geöffnet ohne Erledigt-Daten', !reopened.done_at && !reopened.done_by_name, JSON.stringify(reopened));
ok('Deadline entfernen', await alice.patch(`/todos/${todoFree.id}`, { title: 'Später' }));
check('Andere Felder bleiben', (await todosOf(alice)).find((t) => t.id === todoSolo.id).note === 'Belege');

// Deadline-Benachrichtigungen über den echten Worker-Job
const runTodoJob = () => runJob('todos.remind');
const dueNotes = async (who) => (await who.get('/notifications')).data.items.filter((item) => item.kind === 'todo_due');
const todoOverdue = ok('ToDo überfällig', await alice.post('/todos', { title: 'Überfällig', due_date: dayAt(-3) }));
const todoLater = ok('ToDo später', await alice.post('/todos', { title: 'Viel später', due_date: dayAt(30) }));
const todoDone = ok('ToDo erledigt mit Deadline', await alice.post('/todos', { title: 'Schon erledigt', due_date: dayAt(0) }));
ok('Abhaken vor dem Lauf', await alice.patch(`/todos/${todoDone.id}`, { done: true }));
ok('Carol schaltet ToDo-Glocke ab', await carol.put('/me/notification-prefs', [{ kind: 'todo_due', in_app: false, email: false }]));
runTodoJob();
const aliceDue = await dueNotes(alice);
check('Morgen fällig gemeldet', aliceDue.some((item) => item.title === 'ToDo morgen fällig: Steuer abgeben'), JSON.stringify(aliceDue.map((i) => i.title)));
check('Heute fällig gemeldet', aliceDue.some((item) => item.title === 'ToDo heute fällig: Team-Aufgabe'));
check('Überfällig gemeldet', aliceDue.some((item) => item.title === 'ToDo überfällig: Überfällig'));
check('Spätere Deadline noch nicht', !aliceDue.some((item) => item.title.includes('Viel später')));
check('Erledigt meldet nicht', !aliceDue.some((item) => item.title.includes('Schon erledigt')));
check('Ohne Deadline meldet nicht', !aliceDue.some((item) => /Später|Irgendwann/.test(item.title)));
check('Team-ToDo erreicht andere Mitglieder', (await dueNotes(bob)).some((item) => item.title === 'ToDo heute fällig: Team-Aufgabe'));
check('Solo-ToDo erreicht andere nicht', !(await dueNotes(bob)).some((item) => item.title.includes('Steuer')));
check('Abgeschaltete Benachrichtigung bleibt aus', (await dueNotes(carol)).length === 0);
check('Fremde bekommen nichts', (await dueNotes(dave)).length === 0);
const firstCount = (await dueNotes(alice)).length;
runTodoJob();
check('Zweiter Lauf meldet nicht doppelt', (await dueNotes(alice)).length === firstCount, `${firstCount} -> ${(await dueNotes(alice)).length}`);
ok('Deadline verschieben', await alice.patch(`/todos/${todoLater.id}`, { due_date: dayAt(0) }));
runTodoJob();
check('Neue Deadline meldet erneut', (await dueNotes(alice)).some((item) => item.title === 'ToDo heute fällig: Viel später'));
ok('Team-ToDo löschen', await bob.del(`/todos/${todoTeam.id}`));
ok('ToDo löschen', await alice.del(`/todos/${todoDone.id}`));
denied('Gelöschtes ToDo ist weg', await alice.del(`/todos/${todoDone.id}`), [404]);
const expNew = ok('DSGVO-Export mit Notizen und ToDos', await alice.get('/me/export'));
check('Export enthält Notizen, ToDos, Tickets', expNew.notes.some((n) => n.id === noteSolo.id) && expNew.todos.some((t) => t.id === todoSolo.id) && expNew.bug_reports.some((b) => String(b.id) === String(bug.id)));
check('Export ohne Notizen anderer', !expNew.notes.some((n) => n.id === noteTeam.id));
const protocol = ok('Team-ToDo für die Browser-Tests', await bob.post('/todos', { title: 'Team-Protokoll', due_date: dayAt(5), team_id: team.id }));
// ToDo-Deadlines stehen im Kalender: offene mit Deadline, soweit man sie lesen darf; erledigte verschwinden
const todoEvents = async (who) => (await who.get(`/calendar?from=${dayAt(-10)}&to=${dayAt(40)}`)).data.filter((e) => e.type === 'todo');
const aliceTodoEvents = await todoEvents(alice);
check('Solo-ToDo mit Deadline im Kalender', aliceTodoEvents.some((e) => e.id === `todo:${todoSolo.id}` && e.date === dayAt(1) && e.title === 'ToDo: Steuer abgeben' && e.locked && e.allDay), JSON.stringify(aliceTodoEvents));
check('Überfälliges ToDo im Kalender', aliceTodoEvents.some((e) => e.id === `todo:${todoOverdue.id}` && e.date === dayAt(-3)));
check('ToDo ohne Deadline nicht im Kalender', !aliceTodoEvents.some((e) => e.id === `todo:${todoFree.id}`));
check('Team-ToDo im Kalender der Leserin', (await todoEvents(carol)).some((e) => e.id === `todo:${protocol.id}` && e.note === 'E2E Team'));
check('Solo-ToDo nicht bei anderen', !(await todoEvents(bob)).some((e) => e.id === `todo:${todoSolo.id}`));
check('Fremde sehen keine ToDo-Termine', (await todoEvents(dave)).length === 0, JSON.stringify(await todoEvents(dave)));
const todoCal = ok('ToDo für den Kalender', await alice.post('/todos', { title: 'Kalenderprobe', due_date: dayAt(2) }));
check('Neues ToDo sofort im Kalender', (await todoEvents(alice)).some((e) => e.id === `todo:${todoCal.id}`));
ok('Kalenderprobe abhaken', await alice.patch(`/todos/${todoCal.id}`, { done: true }));
check('Erledigtes ToDo verschwindet aus dem Kalender', !(await todoEvents(alice)).some((e) => e.id === `todo:${todoCal.id}`));
const icsText = await (await fetch(`${BASE}/api/calendar/ical/${icsToken}.ics`)).text();
check('ToDo-Deadline im iCal-Abo', icsText.includes(`UID:todo:${todoSolo.id}@budget-manager`) && icsText.includes('SUMMARY:ToDo: Steuer abgeben'), icsText.slice(0, 200));
ok('Kalenderprobe löschen', await alice.del(`/todos/${todoCal.id}`));
const systemInfo = (await admin.get('/admin/system')).data;
const jobNames = systemInfo.jobs.map((job) => job.name);
// Die angezeigte Version kommt aus package.json
const codeVersion = JSON.parse(readFileSync(new URL('../../apps/api/package.json', import.meta.url), 'utf8')).version;
check('Systemübersicht zeigt die Code-Version', systemInfo.version === codeVersion, systemInfo.version);
check('Job erscheint in der Systemübersicht', jobNames.includes('todos.remind'), jobNames.join());

// ---------- Akten, Lizenzen, Schulungen, Dokumentationen (Alice Owner, Bob Editor, Carol Viewer, Dave fremd)
const upload = async (who, path, content, name, type) => {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${BASE}/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${who.token.t}` }, body: form });
  if (res.status >= 500) fives.push(`POST ${path} -> ${res.status}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};
const orgPerson = ok('Person', await alice.post('/people', { name: 'Max Muster', kind: 'external', email: '' }));
const orgPerson2 = ok('Zweite Person', await bob.post('/people', { name: 'Erika Beispiel', kind: 'external', email: '' }));
// Von Dave angelegt, der nicht in der Organisation ist: Personen sind trotzdem überall verwendbar
const otherPerson = ok('Person eines Fremden', await dave.post('/people', { name: 'Paula Privat', kind: 'family', email: '' }));

const caseFile = ok('Akte anlegen', await bob.post('/case-files', { title: 'Einbruch Lager', description: 'Sachverhalt', team_id: team.id, people: [{ person_id: orgPerson.id, role: 'Beschuldigter' }] }));
check('Aktenzeichen automatisch', /^\d{4}-0001$/.test(caseFile.file_number), caseFile.file_number);
const caseFile2 = ok('Zweite Akte', await alice.post('/case-files', { title: 'Zweite Akte', team_id: team.id }));
check('Aktenzeichen fortlaufend', /^\d{4}-0002$/.test(caseFile2.file_number), caseFile2.file_number);
invalid('Aktenzeichen doppelt', await alice.post('/case-files', { title: 'Dritte', team_id: team.id, file_number: caseFile.file_number }));
invalid('Unbekannte Person in Akte', await alice.post('/case-files', { title: 'X', team_id: team.id, people: [{ person_id: '00000000-0000-4000-8000-000000000000' }] }));
invalid('Akte ohne Titel', await alice.post('/case-files', { title: '', team_id: team.id }));
denied('Viewer legt keine Akte an', await carol.post('/case-files', { title: 'X', team_id: team.id }));
check('Viewer sieht Team-Akte', (await carol.get('/case-files')).data.some((f) => f.id === caseFile.id && f.level === 2));
denied('Fremder öffnet Akte nicht', await dave.get(`/case-files/${caseFile.id}`));
check('Fremder sieht Akte nicht in der Liste', !(await dave.get('/case-files')).data.some((f) => f.id === caseFile.id));
denied('Viewer ändert Akte nicht', await carol.patch(`/case-files/${caseFile.id}`, { title: 'Geändert' }));
denied('Fremder löscht Akte nicht', await dave.del(`/case-files/${caseFile.id}`));
ok('Person beteiligen', await bob.post(`/case-files/${caseFile.id}/people`, { person_id: orgPerson2.id, role: 'Zeuge' }));
const daveFile = ok('Fremder legt eigene Akte an', await dave.post('/case-files', { title: 'Daves Akte' }));
ok('Fremder beteiligt dieselbe Person an eigener Akte', await dave.post(`/case-files/${daveFile.id}/people`, { person_id: orgPerson.id }));
const caseEntry = ok('Eintrag', await bob.post(`/case-files/${caseFile.id}/entries`, { kind: 'Vermerk', body: 'Zeuge befragt', person_id: orgPerson2.id }));
invalid('Eintrag zu unbeteiligter Person', await bob.post(`/case-files/${caseFile.id}/entries`, { body: 'x', person_id: otherPerson.id }));
invalid('Leerer Eintrag', await bob.post(`/case-files/${caseFile.id}/entries`, { body: '' }));
denied('Viewer schreibt keinen Eintrag', await carol.post(`/case-files/${caseFile.id}/entries`, { body: 'x' }));
denied('Fremder ändert keinen Eintrag', await dave.patch(`/case-file-entries/${caseEntry.id}`, { body: 'x' }));
ok('Eintrag bearbeiten', await bob.patch(`/case-file-entries/${caseEntry.id}`, { body: 'Zeuge ausführlich befragt' }));
const pdfBytes = Buffer.from('%PDF-1.4\n% e2e\n');
const caseAttachment = ok('Anhang hochladen', await upload(bob, `/case-files/${caseFile.id}/attachments`, pdfBytes, 'protokoll.pdf', 'application/pdf'));
invalid('Dateiinhalt passt nicht zum Typ', await upload(bob, `/case-files/${caseFile.id}/attachments`, Buffer.from('kein pdf'), 'x.pdf', 'application/pdf'));
invalid('Dateityp nicht erlaubt', await upload(bob, `/case-files/${caseFile.id}/attachments`, Buffer.from('<svg/>'), 'x.svg', 'image/svg+xml'));
denied('Viewer lädt nichts hoch', await upload(carol, `/case-files/${caseFile.id}/attachments`, pdfBytes, 'x.pdf', 'application/pdf'));
const downloaded = await carol.raw(`/case-file-attachments/${caseAttachment.id}`);
check('Viewer lädt Anhang herunter', downloaded.status === 200 && downloaded.buf.slice(0, 4).toString() === '%PDF');
denied('Fremder lädt Anhang nicht', await dave.get(`/case-file-attachments/${caseAttachment.id}`));
const caseDetail = ok('Akte im Detail', await carol.get(`/case-files/${caseFile.id}`));
check('Detail mit Personen, Einträgen, Anhängen', caseDetail.people.length === 2 && caseDetail.entries[0]?.person_name === 'Erika Beispiel' && caseDetail.attachments.length === 1, JSON.stringify(caseDetail).slice(0, 240));
ok('Akte abschließen', await bob.patch(`/case-files/${caseFile.id}`, { status: 'closed' }));
check('Abschlussdatum gesetzt', (await bob.get(`/case-files/${caseFile.id}`)).data.closed_on === dayAt(0));
invalid('Abschluss vor Eröffnung', await bob.patch(`/case-files/${caseFile.id}`, { closed_on: '2000-01-01' }));
check('Suche nach beteiligter Person', (await alice.get('/case-files?q=Erika')).data.some((f) => f.id === caseFile.id));
check('Filter nach Status', (await alice.get('/case-files?status=open')).data.every((f) => f.status === 'open'));
invalid('Person mit Akte lässt sich nicht löschen', await alice.del(`/people/${orgPerson2.id}`));
ok('Person aus Akte entfernen', await bob.del(`/case-files/${caseFile.id}/people/${orgPerson2.id}`));
check('Eintrag bleibt ohne Personenbezug', (await bob.get(`/case-files/${caseFile.id}`)).data.entries[0]?.person_id === null);
ok('Akte löschen', await alice.del(`/case-files/${caseFile2.id}`));

const licType = ok('Lizenzart', await alice.post('/license-types', { name: 'Waffenschein', validity_months: 12, team_id: team.id }));
denied('Viewer legt keine Lizenzart an', await carol.post('/license-types', { name: 'X', team_id: team.id }));
invalid('Gültigkeit 0 Monate', await alice.post('/license-types', { name: 'X', validity_months: 0 }));
const license = ok('Lizenz ausstellen', await bob.post('/licenses', { type_id: licType.id, person_id: orgPerson.id, number: 'WS-1', issued_on: dayAt(-360) }));
check('Standard-Gültigkeit ergibt Ablauf in Kürze', license.valid_until >= dayAt(0) && license.valid_until <= dayAt(10), license.valid_until);
check('Lizenz läuft bald ab', (await carol.get('/licenses')).data.find((l) => l.id === license.id)?.state === 'expiring');
const otherLicense = ok('Person eines Fremden für Team-Lizenzart', await bob.post('/licenses', { type_id: licType.id, person_id: otherPerson.id, number: 'WS-2' }));
check('Lizenz zeigt Namen der Person', (await carol.get('/licenses')).data.find((l) => l.id === otherLicense.id)?.person_name === 'Paula Privat');
invalid('Unbekannte Person für Lizenz', await bob.post('/licenses', { type_id: licType.id, person_id: '00000000-0000-4000-8000-000000000000' }));
invalid('Gültig bis vor Ausstellung', await bob.post('/licenses', { type_id: licType.id, person_id: orgPerson.id, issued_on: '2026-05-01', valid_until: '2026-04-01' }));
const unlimitedLicense = ok('Unbefristete Lizenz', await bob.post('/licenses', { type_id: licType.id, person_id: orgPerson2.id, valid_until: null }));
check('Unbefristet bleibt ohne Ablauf', unlimitedLicense.valid_until === null);
denied('Viewer ändert Lizenz nicht', await carol.patch(`/licenses/${license.id}`, { status: 'revoked' }));
denied('Fremder nutzt fremde Lizenzart nicht', await dave.post('/licenses', { type_id: licType.id, person_id: orgPerson.id }));
check('Fremder sieht keine Lizenzen', !(await dave.get('/licenses')).data.some((l) => l.id === license.id));
runJob('reminders');
check('Erinnerung an ablaufende Lizenz', psql(`SELECT count(*) FROM notifications WHERE user_id='${uC.id}' AND kind='license_expiry'`) === '1');
const renewed = ok('Lizenz verlängern', await bob.post(`/licenses/${license.id}/renew`));
check('Verlängert ab bisherigem Ablauf', renewed.valid_until > license.valid_until && renewed.valid_until > dayAt(300), renewed.valid_until);
ok('Lizenz entziehen', await bob.patch(`/licenses/${license.id}`, { status: 'revoked', status_reason: 'Missbrauch' }));
invalid('Entzogene Lizenz nicht verlängern', await bob.post(`/licenses/${license.id}/renew`));
check('Filter: entzogen mit Begründung', (await alice.get('/licenses?state=revoked')).data.some((l) => l.id === license.id && l.status_reason === 'Missbrauch'));
invalid('Lizenzart mit Lizenzen nicht löschen', await alice.del(`/license-types/${licType.id}`));

const training = ok('Schulung', await alice.post('/trainings', { name: 'Erste Hilfe', validity_months: 24, team_id: team.id }));
const trainingSession = ok('Termin', await bob.post(`/trainings/${training.id}/sessions`, { session_date: dayAt(-1), start_time: '18:00', end_time: '20:00', location: 'Wache' }));
invalid('Termin endet vor Beginn', await bob.post(`/trainings/${training.id}/sessions`, { session_date: dayAt(1), start_time: '20:00', end_time: '18:00' }));
const userRecord = ok('Benutzer eintragen', await bob.post(`/trainings/${training.id}/records`, { session_id: trainingSession.id, user_id: uC.id }));
invalid('Doppelt für denselben Termin', await bob.post(`/trainings/${training.id}/records`, { session_id: trainingSession.id, user_id: uC.id }));
invalid('Fremder Benutzer als Teilnehmer', await bob.post(`/trainings/${training.id}/records`, { user_id: uD.id }));
invalid('Benutzer und Person zugleich', await bob.post(`/trainings/${training.id}/records`, { user_id: uC.id, person_id: orgPerson.id }));
ok('Person eines Fremden in Team-Schulung', await bob.post(`/trainings/${training.id}/records`, { person_id: otherPerson.id }));
const personRecord = ok('Person bestanden', await bob.post(`/trainings/${training.id}/records`, { session_id: trainingSession.id, person_id: orgPerson.id, result: 'passed' }));
check('Gültig 24 Monate ab Termin', personRecord.valid_until?.slice(0, 4) === String(Number(dayAt(-1).slice(0, 4)) + 2), personRecord.valid_until);
ok('Ergebnis erfassen', await bob.patch(`/training-records/${userRecord.id}`, { result: 'passed', valid_until: dayAt(10) }));
const trainingDetail = ok('Schulung im Detail', await carol.get(`/trainings/${training.id}`));
check('Abschlussdatum vom Termin', trainingDetail.records.find((r) => r.id === userRecord.id)?.completed_on === dayAt(-1));
denied('Viewer trägt nicht ein', await carol.post(`/trainings/${training.id}/records`, { user_id: uC.id }));
denied('Fremder öffnet Schulung nicht', await dave.get(`/trainings/${training.id}`));
denied('Fremder ändert Nachweis nicht', await dave.patch(`/training-records/${userRecord.id}`, { result: 'failed' }));
const candidates = ok('Wählbare Teilnehmer', await bob.get(`/trainings/${training.id}/candidates`));
check('Teilnehmer: Mitglieder und alle aktiven Personen', candidates.users.some((u) => u.id === uC.id) && !candidates.users.some((u) => u.id === uD.id) && candidates.people.some((p) => p.id === orgPerson.id) && candidates.people.some((p) => p.id === otherPerson.id));
const trainingOverview = ok('Schulungsübersicht', await alice.get('/trainings/overview'));
check('Übersicht nennt Nachweise', trainingOverview.some((r) => r.training_id === training.id && r.participant === 'Max Muster' && r.state === 'valid')
  && trainingOverview.some((r) => r.training_id === training.id && r.user_id === uC.id && r.state === 'expiring'));
runJob('reminders');
check('Erinnerung an ablaufenden Nachweis', psql(`SELECT count(*) FROM notifications WHERE user_id='${uA.id}' AND kind='training_expiry'`) === '1');
const orgCalendar = ok('Kalender mit Schulung und Lizenz', await carol.get(`/calendar?from=${dayAt(-5)}&to=${dayAt(400)}`));
check('Kalender zeigt Schulungstermin', orgCalendar.some((e) => e.type === 'training' && e.title === 'Schulung: Erste Hilfe' && e.start === '18:00'));
check('Kalender zeigt Ablauf des Nachweises', orgCalendar.some((e) => e.type === 'training' && e.date === dayAt(10)));

// ---------- Test im Tool (Schulungen): Alice verwaltet, Bob Mitglied, Carol Leserin, Dave fremd
const examTraining = ok('Schulung mit Test', await alice.post('/trainings', { name: 'Waffensachkunde', team_id: team.id, validity_months: 12, exam_required: true, exam_pass_percent: 75, exam_max_attempts: 2 }));
check('Test steht in der Liste', (await carol.get('/trainings')).data.some((t) => t.id === examTraining.id && t.exam_required));
const emptyExam = (await carol.get(`/trainings/${examTraining.id}`)).data.exam;
check('Ohne Fragen kein Start', emptyExam.can_start === false && /keine Fragen/.test(emptyExam.reason) && emptyExam.pass_percent === 75, JSON.stringify(emptyExam));
denied('Leserin pflegt keine Fragen', await carol.post(`/trainings/${examTraining.id}/questions`, { text: 'X', options: [{ text: 'a', correct: true }, { text: 'b' }] }), [403]);
invalid('Einfachauswahl: genau eine richtige', await alice.post(`/trainings/${examTraining.id}/questions`, { text: 'X', options: [{ text: 'a', correct: true }, { text: 'b', correct: true }] }));
invalid('Mindestens zwei Antworten', await alice.post(`/trainings/${examTraining.id}/questions`, { text: 'X', options: [{ text: 'a', correct: true }] }));
ok('Frage Einfachauswahl', await alice.post(`/trainings/${examTraining.id}/questions`, { text: 'Darf eine geladene Waffe offen getragen werden?', options: [{ text: 'Ja' }, { text: 'Nein', correct: true }] }));
const multiQuestion = ok('Frage Mehrfachauswahl', await alice.post(`/trainings/${examTraining.id}/questions`, { kind: 'multiple', text: 'Was gehört zur sicheren Aufbewahrung?', points: 3, options: [{ text: 'Waffenschrank', correct: true }, { text: 'Getrennte Munition', correct: true }, { text: 'Handschuhfach' }] }));
ok('Frage ändern', await alice.patch(`/training-questions/${multiQuestion.id}`, { explanation: 'Schrank und getrennte Munition' }));
const examQuestions = ok('Fragen mit Lösung für Verwaltende', await alice.get(`/trainings/${examTraining.id}/questions`));
denied('Lösung sieht nur, wer verwaltet', await carol.get(`/trainings/${examTraining.id}/questions`), [403]);
const rightAnswers = Object.fromEntries(examQuestions.map((x) => [x.id, x.options.filter((o) => o.correct).map((o) => o.id)]));
const wrongAnswers = Object.fromEntries(examQuestions.map((x) => [x.id, x.options.filter((o) => !o.correct).map((o) => o.id).slice(0, 1)]));
invalid('Mit Test kein manuelles Bestanden für Benutzer', await bob.post(`/trainings/${examTraining.id}/records`, { user_id: uC.id, result: 'passed' }));
ok('Personen ohne Zugang weiter von Hand', await bob.post(`/trainings/${examTraining.id}/records`, { person_id: orgPerson2.id, result: 'passed' }));
const examAttempt = ok('Test starten', await carol.post(`/trainings/${examTraining.id}/exam/start`));
check('Fragen ohne Lösung', examAttempt.questions.length === 2 && !JSON.stringify(examAttempt.questions).includes('correct') && !examAttempt.deadline);
check('Erneuter Start setzt den offenen Versuch fort', (await carol.post(`/trainings/${examTraining.id}/exam/start`)).data.id === examAttempt.id);
denied('Fremder macht den Test nicht', await dave.post(`/trainings/${examTraining.id}/exam/start`), [404]);
denied('Fremden Versuch nicht abgeben', await bob.post(`/training-attempts/${examAttempt.id}/submit`, { answers: rightAnswers }), [404]);
const examFailed = ok('Abgabe mit Fehlern', await carol.post(`/training-attempts/${examAttempt.id}/submit`, { answers: wrongAnswers }));
check('Nicht bestanden, ein Versuch übrig', examFailed.passed === false && examFailed.percent === 0 && examFailed.attempts_left === 1, JSON.stringify(examFailed));
invalid('Abgegeben ist abgegeben', await carol.post(`/training-attempts/${examAttempt.id}/submit`, { answers: rightAnswers }));
check('Nachweis nicht bestanden', psql(`SELECT result FROM training_records WHERE training_id='${examTraining.id}' AND user_id='${uC.id}'`) === 'failed');
const secondAttempt = ok('Zweiter Versuch', await carol.post(`/trainings/${examTraining.id}/exam/start`));
const examPassed = ok('Bestanden', await carol.post(`/training-attempts/${secondAttempt.id}/submit`, { answers: rightAnswers }));
check('Bestanden mit 100 %', examPassed.passed && examPassed.percent === 100 && examPassed.correct === 2 && examPassed.total === 2, JSON.stringify(examPassed));
check('Derselbe Nachweis ist jetzt bestanden und gilt 12 Monate', psql(`SELECT count(*) || ' ' || min(result) || ' ' || bool_and(valid_until > CURRENT_DATE + 300)::text FROM training_records WHERE training_id='${examTraining.id}' AND user_id='${uC.id}'`) === '1 passed true');
check('Nach dem Bestehen kein neuer Start', /schon bestanden/.test((await carol.get(`/trainings/${examTraining.id}`)).data.exam.reason));
for (let i = 0; i < 2; i++) {
  const bobAttempt = ok(`Bob Versuch ${i + 1}`, await bob.post(`/trainings/${examTraining.id}/exam/start`));
  ok(`Bob gibt falsch ab ${i + 1}`, await bob.post(`/training-attempts/${bobAttempt.id}/submit`, { answers: wrongAnswers }));
}
invalid('Keine Versuche mehr', await bob.post(`/trainings/${examTraining.id}/exam/start`));
const examDetail = ok('Versuche für Ausbilder', await alice.get(`/trainings/${examTraining.id}`));
check('Alle Versuche sichtbar', examDetail.exam.all.length === 4 && examDetail.exam.questions === 2 && examDetail.exam.points === 4);
check('Leserin sieht Versuche, aber nur Auswertungen', (await carol.get(`/trainings/${examTraining.id}`)).data.exam.all.length === 4);
const attemptDetail = ok('Antworten im Einzelnen', await alice.get(`/training-attempts/${secondAttempt.id}`));
check('Antworten mit Lösung für Ausbilder', attemptDetail.questions.length === 2 && attemptDetail.questions.every((x) => x.correct) && attemptDetail.questions.some((x) => x.options.some((o) => o.correct && o.chosen)));
const ownSummary = ok('Eigener Versuch', await carol.get(`/training-attempts/${secondAttempt.id}`));
check('Teilnehmende sehen nur die Auswertung', ownSummary.questions === undefined && ownSummary.percent === 100);
denied('Leserin setzt nicht zurück', await carol.post(`/trainings/${examTraining.id}/exam/reset`, { user_id: uB.id }), [403]);
ok('Versuche zurücksetzen', await alice.post(`/trainings/${examTraining.id}/exam/reset`, { user_id: uB.id }));
check('Nach dem Zurücksetzen wieder starten', (await bob.post(`/trainings/${examTraining.id}/exam/start`)).status === 200);

const timedTraining = ok('Schulung mit Zeitlimit und Teilnahmepflicht', await alice.post('/trainings', { name: 'Funkprüfung', team_id: team.id, exam_required: true, exam_time_limit: 5, exam_after_session: true, exam_shuffle: false }));
ok('Frage', await alice.post(`/trainings/${timedTraining.id}/questions`, { text: 'Rufname der Leitstelle?', options: [{ text: 'Florian', correct: true }, { text: 'Heros' }] }));
invalid('Test erst nach der Teilnahme', await carol.post(`/trainings/${timedTraining.id}/exam/start`));
const timedSession = ok('Termin heute', await alice.post(`/trainings/${timedTraining.id}/sessions`, { session_date: dayAt(0) }));
ok('Teilnahme eingetragen', await alice.post(`/trainings/${timedTraining.id}/records`, { session_id: timedSession.id, user_id: uC.id }));
const timedAttempt = ok('Test mit Zeitlimit', await carol.post(`/trainings/${timedTraining.id}/exam/start`));
check('Mit Abgabefrist', !!timedAttempt.deadline && new Date(timedAttempt.deadline) - new Date(timedAttempt.started_at) === 300000);
psql(`UPDATE training_attempts SET deadline=now() - interval '2 minutes' WHERE id='${timedAttempt.id}'`);
const lateResult = ok('Zu späte Abgabe', await carol.post(`/training-attempts/${timedAttempt.id}/submit`, { answers: {} }));
check('Zu spät zählt als nicht bestanden', lateResult.status === 'expired' && lateResult.passed === false);
check('Ergebnis am Termin eingetragen', psql(`SELECT result FROM training_records WHERE session_id='${timedSession.id}' AND user_id='${uC.id}'`) === 'failed');
ok('Schulung ohne Test bleibt wie bisher', await bob.patch(`/training-records/${userRecord.id}`, { result: 'passed' }));

const personOverview = ok('Personenübersicht', await carol.get(`/people/${orgPerson.id}/record`));
check('Personenübersicht vollständig', personOverview.case_files.length === 1 && personOverview.licenses.length === 1 && personOverview.trainings.length === 1, JSON.stringify(personOverview).slice(0, 240));
const daveOverview = ok('Fremder öffnet Personenübersicht', await dave.get(`/people/${orgPerson.id}/record`));
check('Fremder sieht nur eigene Unterlagen der Person', daveOverview.case_files.length === 1 && daveOverview.case_files[0].id === daveFile.id && daveOverview.licenses.length === 0 && daveOverview.trainings.length === 0, JSON.stringify(daveOverview).slice(0, 240));

// ---------- Aktensystem: Fallakte, Fahrzeuge, Verknüpfung, Strafkatalog, Anklagepunkte, Beweismittel, Fahndung, Berichte, Personenakte
// Alice Inhaberin, Bob Mitglied (Akten: Verwalten), Carol Leserin, Dave fremd
const hitFile = ok('Fallakte mit Priorität, Ort, Zeit und Sachbearbeitung', await bob.post('/case-files', {
  title: 'Raubüberfall Bank', team_id: team.id, priority: 'urgent', location: 'Pacific Standard Bank', incident_at: '2026-11-08T21:30:00.000Z', lead_user_id: uB.id,
  people: [{ person_id: orgPerson.id, role: 'Tatverdächtiger' }, { person_id: orgPerson2.id, role: 'Zeugin' }],
}));
invalid('Sachbearbeitung muss Mitglied sein', await bob.patch(`/case-files/${hitFile.id}`, { lead_user_id: uD.id }));
invalid('Unbekannte Priorität', await bob.patch(`/case-files/${hitFile.id}`, { priority: 'sofort' }));
let hit = ok('Fallakte im Detail', await carol.get(`/case-files/${hitFile.id}`));
check('Neue Felder der Akte', hit.priority === 'urgent' && hit.location === 'Pacific Standard Bank' && hit.lead_name === 'bob' && String(hit.incident_at).startsWith('2026-11-08T21:30')
  && ['links', 'vehicles', 'evidence', 'charges', 'warrants', 'reports'].every((k) => Array.isArray(hit[k])), JSON.stringify(hit).slice(0, 300));
check('Dringende Akten stehen oben', (await carol.get('/case-files')).data[0]?.id === hitFile.id);
check('Filter nach Priorität', (await carol.get('/case-files?priority=urgent')).data.every((f) => f.priority === 'urgent'));

ok('Fahrzeug erfassen', await bob.post(`/case-files/${hitFile.id}/vehicles`, { plate: 'ls-1234', description: 'Schwarzer Sultan', role: 'Fluchtfahrzeug', owner_person_id: orgPerson.id }));
invalid('Fahrzeug ohne Angaben', await bob.post(`/case-files/${hitFile.id}/vehicles`, { role: 'x' }));
denied('Leserin erfasst kein Fahrzeug', await carol.post(`/case-files/${hitFile.id}/vehicles`, { plate: 'X-1' }), [403]);
check('Suche findet die Akte über das Kennzeichen', (await carol.get('/case-files?q=LS-12')).data.some((f) => f.id === hitFile.id));

ok('Akten verknüpfen', await bob.post(`/case-files/${hitFile.id}/links`, { linked_id: caseFile.id, note: 'Selbe Täter' }));
check('Verknüpfung gilt in beide Richtungen', (await carol.get(`/case-files/${caseFile.id}`)).data.links.some((l) => l.id === hitFile.id && l.note === 'Selbe Täter'));
const alicePrivateFile = ok('Private Akte', await alice.post('/case-files', { title: 'Privat' }));
invalid('Verknüpfen nur im selben Bereich', await alice.post(`/case-files/${hitFile.id}/links`, { linked_id: alicePrivateFile.id }));
invalid('Nicht mit sich selbst', await bob.post(`/case-files/${hitFile.id}/links`, { linked_id: hitFile.id }));

denied('Leserin pflegt keinen Strafkatalog', await carol.post('/penal-codes', { team_id: team.id, code: 'X', title: 'X' }), [403]);
const robbery = ok('Strafkatalog-Eintrag', await alice.post('/penal-codes', { team_id: team.id, code: '§ 249', title: 'Raub', category: 'Verbrechen', fine: '5000', jail: 30 }));
invalid('Paragraph doppelt', await alice.post('/penal-codes', { team_id: team.id, code: '§ 249', title: 'Noch mal' }));
const penalPreview = ok('Strafkatalog-CSV prüfen', await alice.post('/penal-codes/import', { team_id: team.id, preview: true, csv: 'Paragraph;Bezeichnung;Geldstrafe;Haft\n§ 249;Schwerer Raub;7.500,00;45\n§ 315;Gefährlicher Eingriff;2000;10\n;Ohne;;' }));
check('Vorschau zählt und schreibt nichts', penalPreview.created === 1 && penalPreview.updated === 1 && penalPreview.errors === 1 && (await carol.get(`/penal-codes?team_id=${team.id}`)).data.length === 1, JSON.stringify(penalPreview));
ok('Strafkatalog per CSV', await alice.post('/penal-codes/import', { team_id: team.id, csv: 'Paragraph;Bezeichnung;Geldstrafe;Haft\n§ 249;Schwerer Raub;7.500,00;45\n§ 315;Gefährlicher Eingriff;2000;10' }));
check('CSV aktualisiert Vorhandenes und legt Neues an', (await carol.get(`/penal-codes?team_id=${team.id}`)).data.map((c) => `${c.code}:${c.title}:${c.fine}:${c.jail}`).join() === '§ 249:Schwerer Raub:7500.00:45,§ 315:Gefährlicher Eingriff:2000.00:10');
check('Fremder sieht den Strafkatalog nicht', !(await dave.get('/penal-codes')).data.some((c) => c.team_id === team.id));

const charge = ok('Anklagepunkt aus dem Katalog', await bob.post(`/case-files/${hitFile.id}/charges`, { person_id: orgPerson.id, penal_code_id: robbery.id, count: 2 }));
invalid('Anklage nur gegen Beteiligte', await bob.post(`/case-files/${hitFile.id}/charges`, { person_id: otherPerson.id, penal_code_id: robbery.id }));
invalid('Anklage ohne Tatbestand', await bob.post(`/case-files/${hitFile.id}/charges`, { person_id: orgPerson.id }));
ok('Freier Anklagepunkt', await bob.post(`/case-files/${hitFile.id}/charges`, { person_id: orgPerson.id, code: '§ 1', title: 'Sonstiges', fine: '100' }));
hit = (await carol.get(`/case-files/${hitFile.id}`)).data;
check('Anklagepunkt hält den Katalogstand fest', hit.charges.some((c) => c.id === charge.id && c.title === 'Schwerer Raub' && c.fine === '7500.00' && c.jail === 45 && c.count === 2 && c.status === 'open'));
denied('Leserin entscheidet nicht', await carol.post(`/case-file-charges/${charge.id}/decision`, { status: 'convicted' }), [403]);
ok('Verurteilt', await bob.post(`/case-file-charges/${charge.id}/decision`, { status: 'convicted', note: 'Geständig' }));
invalid('Entschiedenes lässt sich nicht ändern', await bob.patch(`/case-file-charges/${charge.id}`, { count: 1 }));

const evidence = ok('Beweismittel', await bob.post(`/case-files/${hitFile.id}/evidence`, { description: 'Pistole, Kaliber 9 mm', kind: 'Waffe', storage: 'Asservatenkammer Fach 3', found_where: 'Fluchtfahrzeug', person_id: orgPerson.id }));
check('Beweismittel nummeriert', evidence.number === 1);
ok('Übergabe ans Labor', await bob.post(`/case-file-evidence/${evidence.id}/log`, { status: 'analysis', action: 'Übergabe an Labor', note: 'Ballistik' }));
invalid('Protokoll ohne Inhalt', await bob.post(`/case-file-evidence/${evidence.id}/log`, {}));
ok('Lagerort ändern', await bob.patch(`/case-file-evidence/${evidence.id}`, { storage: 'Labor Regal 2' }));
const evidenceRow = (await carol.get(`/case-files/${hitFile.id}`)).data.evidence[0];
check('Lückenlose Übergabekette', evidenceRow.status === 'analysis' && evidenceRow.log.map((l) => l.action).join('|') === 'Sichergestellt|Status: In Untersuchung|Lagerort geändert', JSON.stringify(evidenceRow.log));
denied('Leserin löscht kein Beweismittel', await carol.del(`/case-file-evidence/${evidence.id}`), [403]);

const warrant = ok('Haftbefehl', await bob.post(`/case-files/${hitFile.id}/warrants`, { kind: 'arrest', person_id: orgPerson.id, reason: 'Dringender Tatverdacht Raub' }));
invalid('Fahrzeugfahndung braucht ein Kennzeichen', await bob.post(`/case-files/${hitFile.id}/warrants`, { kind: 'vehicle', reason: 'x' }));
invalid('Haftbefehl braucht eine Person', await bob.post(`/case-files/${hitFile.id}/warrants`, { kind: 'arrest', reason: 'x' }));
ok('Fahrzeugfahndung', await bob.post(`/case-files/${hitFile.id}/warrants`, { kind: 'vehicle', plate: 'ls-1234', reason: 'Fluchtfahrzeug' }));
check('Fahndungsliste', (await carol.get('/warrants')).data.filter((w) => w.case_file_id === hitFile.id).length === 2);
check('Abfrage nach Kennzeichen', (await carol.get('/warrants?q=LS-1234')).data.some((w) => w.kind === 'vehicle' && w.file_number === hitFile.file_number));
check('Fremder sieht keine Fahndungen', !(await dave.get('/warrants')).data.some((w) => w.case_file_id === hitFile.id));

const templateSet = ok('Standardvorlagen Polizei', await alice.post('/report-templates/defaults', { team_id: team.id, set: 'police' }));
check('Fünf Vorlagen, beim zweiten Mal keine doppelt', templateSet.created === 5 && (await alice.post('/report-templates/defaults', { team_id: team.id, set: 'police' })).data.created === 0);
denied('Leserin pflegt keine Vorlagen', await carol.post('/report-templates', { team_id: team.id, name: 'X' }), [403]);
const arrestTemplate = (await bob.get('/report-templates')).data.find((t) => t.name === 'Festnahmebericht' && t.team_id === team.id);
const report = ok('Bericht als Entwurf', await bob.post(`/case-files/${hitFile.id}/reports`, { kind: arrestTemplate.name, title: 'Festnahme am Hafen', body: arrestTemplate.body, person_ids: [orgPerson.id] }));
invalid('Bericht nur über Beteiligte', await bob.post(`/case-files/${hitFile.id}/reports`, { title: 'X', person_ids: [otherPerson.id] }));
check('Entwurf sieht die Leserin nicht', !(await carol.get(`/case-files/${hitFile.id}`)).data.reports.some((r) => r.id === report.id));
check('Entwurf sieht, wer freigibt', (await alice.get(`/case-files/${hitFile.id}`)).data.reports.some((r) => r.id === report.id && r.status === 'draft'));
ok('Einreichen', await bob.post(`/case-file-reports/${report.id}/submit`));
check('Freigabe wird gemeldet', psql(`SELECT count(*) FROM notifications WHERE user_id='${uA.id}' AND kind='report_review'`) === '1');
check('Offene Freigaben', (await alice.get('/case-file-reports/pending')).data.some((r) => r.id === report.id));
invalid('Eingereichtes nicht ändern', await bob.patch(`/case-file-reports/${report.id}`, { title: 'x' }));
denied('Vier-Augen-Prinzip', await bob.post(`/case-file-reports/${report.id}/review`, { decision: 'approve' }), [403]);
invalid('Zurückgeben braucht eine Begründung', await alice.post(`/case-file-reports/${report.id}/review`, { decision: 'return' }));
ok('Zurückgeben', await alice.post(`/case-file-reports/${report.id}/review`, { decision: 'return', note: 'Uhrzeit der Festnahme fehlt' }));
check('Zurück im Entwurf mit Anmerkung', (await bob.get(`/case-files/${hitFile.id}`)).data.reports.some((r) => r.id === report.id && r.status === 'draft' && r.review_note === 'Uhrzeit der Festnahme fehlt'));
check('Verfasser wird benachrichtigt', psql(`SELECT count(*) FROM notifications WHERE user_id='${uB.id}' AND kind='report_decided'`) === '1');
ok('Korrigieren', await bob.patch(`/case-file-reports/${report.id}`, { body: `${arrestTemplate.body}\n\nFestnahme um 21:45 Uhr` }));
ok('Erneut einreichen', await bob.post(`/case-file-reports/${report.id}/submit`));
ok('Freigeben', await alice.post(`/case-file-reports/${report.id}/review`, { decision: 'approve' }));
invalid('Freigegebener Bericht ist gesperrt', await bob.patch(`/case-file-reports/${report.id}`, { title: 'x' }));
invalid('Freigegebener Bericht bleibt', await alice.del(`/case-file-reports/${report.id}`));
const amendment = ok('Nachtrag', await bob.post(`/case-files/${hitFile.id}/reports`, { title: 'Nachtrag zur Festnahme', body: 'Zeuge nachträglich vernommen', amends_report_id: report.id }));
check('Nachtrag verweist auf den Bericht', (await bob.get(`/case-files/${hitFile.id}`)).data.reports.some((r) => r.id === amendment.id && r.number === 2 && r.amends_number === 1));
const privateReport = ok('Privater Bericht', await alice.post(`/case-files/${alicePrivateFile.id}/reports`, { title: 'Notiz', body: 'Text' }));
check('Privat ist Einreichen gleich Freigeben', (await alice.post(`/case-file-reports/${privateReport.id}/submit`)).data.status === 'approved');

denied('Leserin schreibt keine Personenakte', await carol.put(`/person-files/${orgPerson.id}`, { team_id: team.id, warnings: ['Bewaffnet'] }), [403]);
ok('Personenakte mit Warnhinweisen', await bob.put(`/person-files/${orgPerson.id}`, { team_id: team.id, warnings: ['Bewaffnet', 'Fluchtgefahr', 'Bewaffnet'], notes: 'Bekannt aus der Hafengegend', blood_type: '0+' }));
const personFile = ok('Personenakte lesen', await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Personenakte vollständig', personFile.file.warnings.join() === 'Bewaffnet,Fluchtgefahr' && personFile.file.blood_type === '0+' && personFile.level === 2
  && personFile.warrants.some((w) => w.kind === 'arrest' && w.status === 'active') && personFile.case_files.some((c) => c.id === hitFile.id && c.role === 'Tatverdächtiger')
  && personFile.totals.convictions === 1 && personFile.totals.jail === 90 && personFile.totals.fine === '15000.00'
  && personFile.reports.length === 1 && personFile.evidence.length === 1 && personFile.vehicles.length === 1, JSON.stringify(personFile.totals));
const personList = ok('Personenakten-Liste', await carol.get(`/person-files?team_id=${team.id}`));
check('Gesuchte stehen oben', personList[0]?.id === orgPerson.id && personList[0].wanted === 1 && personList[0].warnings.includes('Bewaffnet'));
check('Filter: nur Gesuchte', (await carol.get(`/person-files?team_id=${team.id}&only=wanted`)).data.every((p) => p.wanted > 0));
denied('Fremder liest die Personenakte der Organisation nicht', await dave.get(`/person-files/${orgPerson.id}?team_id=${team.id}`), [404]);
const davePersonFile = ok('Fremder sieht privat nur eigene Unterlagen', await dave.get(`/person-files/${orgPerson.id}`));
check('Private Sicht ohne Organisationsdaten', davePersonFile.file === null && !davePersonFile.warrants.length && davePersonFile.case_files.every((c) => c.id === daveFile.id));

ok('Stammdaten der Person', await bob.patch(`/people/${orgPerson.id}`, { birth_date: '1990-05-17', height_cm: 182, aliases: 'Der Schatten', features: 'Tattoo am Hals' }));
invalid('Ungültiges Geburtsdatum', await bob.patch(`/people/${orgPerson.id}`, { birth_date: '1990-02-31' }));
check('Suche über den Alias', (await carol.get('/case-files?q=Schatten')).data.some((f) => f.id === hitFile.id));
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('e2e-foto')]);
ok('Foto hochladen', await upload(bob, `/people/${orgPerson.id}/photo`, png, 'foto.png', 'image/png'));
invalid('Kein PDF als Foto', await upload(bob, `/people/${orgPerson.id}/photo`, pdfBytes, 'x.pdf', 'application/pdf'));
const photo = await carol.raw(`/people/${orgPerson.id}/photo`);
check('Foto abrufen', photo.status === 200 && photo.buf.subarray(1, 4).toString() === 'PNG');
check('Liste kennt das Foto', (await carol.get(`/person-files?team_id=${team.id}`)).data.find((p) => p.id === orgPerson.id)?.has_photo === true);
invalid('Person mit Fahndung und Akten lässt sich nicht löschen', await alice.del(`/people/${orgPerson.id}`));

// ---------- Personenakte: Fahrzeuge und Schlüssel aus allen Bereichen (Fehler vom 2026-11-10: private fehlten in der
// Akte der Organisation und umgekehrt)
const pfCar = ok('Privates Fahrzeug mit Besitzer', await alice.post('/vehicles', { plate: 'E2E-PF', make_model: 'Bravado', owner_person_id: orgPerson.id }));
const pfTeamCar = ok('Fahrzeug der Organisation mit Besitzer', await alice.post('/vehicles', { plate: 'E2E-PT', make_model: 'Vapid', owner_person_id: orgPerson.id, scope: 'team', team_id: team.id }));
const pfKey = ok('Privater Schlüssel', await alice.post('/keys', { code: 'PFK', label: 'Garage', vehicle_id: pfCar.id }));
ok('Privaten Schlüssel an die Person ausgeben', await alice.post(`/keys/${pfKey.id}/assign`, { person_id: orgPerson.id }));
const pfOrgView = ok('Personenakte im Bereich der Organisation', await alice.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Privates Fahrzeug erscheint auch in der Akte der Organisation', pfOrgView.owned_vehicles?.some((v) => v.id === pfCar.id && v.team_name === null), JSON.stringify(pfOrgView.owned_vehicles));
check('Fahrzeug der Organisation erscheint mit ihrem Namen', pfOrgView.owned_vehicles?.some((v) => v.id === pfTeamCar.id && v.team_name === 'E2E Team'), JSON.stringify(pfOrgView.owned_vehicles));
check('Privater Schlüssel erscheint auch in der Akte der Organisation', pfOrgView.keys?.some((k) => k.key_id === pfKey.id && k.team_name === null), JSON.stringify(pfOrgView.keys));
const pfPrivateView = ok('Personenakte privat', await alice.get(`/person-files/${orgPerson.id}`));
check('Fahrzeug der Organisation erscheint auch privat', pfPrivateView.owned_vehicles?.some((v) => v.id === pfTeamCar.id), JSON.stringify(pfPrivateView.owned_vehicles));
const pfCarol = ok('Leserin öffnet die Personenakte', await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Leserin sieht fremde private Fahrzeuge und Schlüssel nicht', !pfCarol.owned_vehicles?.some((v) => v.id === pfCar.id) && !pfCarol.keys?.some((k) => k.key_id === pfKey.id), JSON.stringify(pfCarol.owned_vehicles));
check('Fremder sieht weder private noch Organisations-Fahrzeuge', (await dave.get(`/person-files/${orgPerson.id}`)).data.owned_vehicles?.length === 0);

// ---------- Einträge direkt in der Personenakte (ohne Fallakte), je Bereich
denied('Leserin legt keinen Eintrag an', await carol.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, body: 'x' }), [403]);
invalid('Eintrag ohne Text', await bob.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, body: '  ' }));
invalid('Eintrag mit ungültigem Datum', await bob.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, body: 'x', entry_date: '2026-02-31' }));
denied('Fremder schreibt nicht in die Organisation', await dave.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, body: 'x' }), [403, 404]);
const pfEntry = ok('Eintrag in der Personenakte', await bob.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, kind: 'Kontrolle', body: 'Am Hafen **kontrolliert**', entry_date: dayAt(-1) }));
const pfPrivEntry = ok('Privater Eintrag', await alice.post(`/person-files/${orgPerson.id}/entries`, { body: 'Nur für mich' }));
const pfWithEntry = ok('Leserin liest Einträge', await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Eintrag mit Art, Datum und Verfasser', pfWithEntry.own_entries?.some((e) => e.id === pfEntry.id && e.kind === 'Kontrolle' && e.entry_date === dayAt(-1) && e.created_by_name), JSON.stringify(pfWithEntry.own_entries));
check('Privater Eintrag bleibt privat', !pfWithEntry.own_entries.some((e) => e.id === pfPrivEntry.id) && (await alice.get(`/person-files/${orgPerson.id}`)).data.own_entries.some((e) => e.id === pfPrivEntry.id));
check('Fremder sieht keine Einträge', (await dave.get(`/person-files/${orgPerson.id}`)).data.own_entries.length === 0);
denied('Leserin ändert keinen Eintrag', await carol.patch(`/person-file-entries/${pfEntry.id}`, { body: 'y' }), [403]);
denied('Fremder ändert keinen Eintrag', await dave.patch(`/person-file-entries/${pfEntry.id}`, { body: 'y' }), [404]);
denied('Fremder löscht keinen Eintrag', await dave.del(`/person-file-entries/${pfEntry.id}`), [404]);
denied('Bob ändert Alices privaten Eintrag nicht', await bob.patch(`/person-file-entries/${pfPrivEntry.id}`, { body: 'y' }), [404]);
ok('Eintrag ändern', await bob.patch(`/person-file-entries/${pfEntry.id}`, { body: 'Am Hafen kontrolliert, ohne Befund' }));
check('Änderung mit Bearbeiter', (await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`)).data.own_entries.some((e) => e.id === pfEntry.id && e.body === 'Am Hafen kontrolliert, ohne Befund' && e.updated_by_name));
const entryOnly = ok('Person nur mit Eintrag', await alice.post('/people', { name: 'Eva Eintrag', kind: 'external' }));
ok('Eintrag ohne sonstige Personenakte', await bob.post(`/person-files/${entryOnly.id}/entries`, { team_id: team.id, body: 'Erster Kontakt' }));
check('Filter „Mit Personenakte“ zählt Einträge', (await carol.get(`/person-files?team_id=${team.id}&only=records`)).data.some((p) => p.id === entryOnly.id));
const entryOnlyDelete = await alice.del(`/people/${entryOnly.id}`);
check('Person mit Einträgen lässt sich nicht löschen', entryOnlyDelete.status === 400 && /Personenakten/.test(entryOnlyDelete.data?.message), JSON.stringify(entryOnlyDelete));
const entryOnlyFile = (await bob.get(`/person-files/${entryOnly.id}?team_id=${team.id}`)).data;
for (const e of entryOnlyFile.own_entries) ok('Eintrag löschen', await bob.del(`/person-file-entries/${e.id}`));
ok('Ohne Einträge lässt sie sich löschen', await alice.del(`/people/${entryOnly.id}`));
check('Audit für Einträge', Number(psql("SELECT count(*) FROM audit_log WHERE action LIKE 'person_file.entry_%'")) >= 4);

// ---------- Teile des Aktensystems ausschalten (systemweit, Server-Management → Sicherheit & Einstellungen)
const switchCase = async (values) => ok('Schalter setzen', await admin.put('/admin/settings', values));
denied('Nur Admins schalten', await alice.put('/admin/settings', { 'casefiles.files': false }), [403]);
check('Alles an zu Beginn', Object.values((await bob.get('/me')).data.features?.casefiles || {}).every(Boolean), JSON.stringify((await bob.get('/me')).data.features));
await switchCase({ 'casefiles.files': false });
const meOff = (await bob.get('/me')).data.features.casefiles;
check('Ohne Fallakten auch ohne Fahndung, Vorlagen, Arten und Anklagen; Strafkatalog bleibt', !meOff.files && !meOff.wanted && !meOff.templates && !meOff.types && !meOff.charges && meOff.codes, JSON.stringify(meOff));
const offList = await bob.get('/case-files');
check('Fallakten ausgeschaltet: 403 mit Hinweis', offList.status === 403 && offList.data?.error === 'disabled' && /Fallakten/.test(offList.data?.message), JSON.stringify(offList));
denied('Akte öffnen ausgeschaltet', await bob.get(`/case-files/${hitFile.id}`), [403]);
denied('Wartende Berichte ausgeschaltet', await alice.get('/case-file-reports/pending'), [403]);
denied('Fahndungsliste ausgeschaltet', await bob.get('/warrants'), [403]);
denied('Aktenarten ausgeschaltet', await alice.get('/case-file-types'), [403]);
denied('Vorlagen ausgeschaltet', await alice.get('/report-templates'), [403]);
denied('Ohne Anmeldung trotzdem 401', await anon.get('/case-files'), [401]);
ok('Strafkatalog bleibt zum Nachschlagen', await bob.get(`/penal-codes?team_id=${team.id}`));
const pfOff = ok('Personenakte ohne Fallakten', await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Personenakte zeigt keine Akten-Teile', pfOff.case_files === null && pfOff.warrants === null && pfOff.charges === null && pfOff.reports === null && pfOff.evidence === null && pfOff.vehicles === null && pfOff.entries === null && Array.isArray(pfOff.own_entries), JSON.stringify(Object.keys(pfOff)));
const pfOffList = ok('Personenliste ohne Fallakten', await carol.get(`/person-files?team_id=${team.id}`));
check('Liste ohne Akten, Fahndungen und Vorstrafen', pfOffList.every((p) => p.files === null && p.wanted === null && p.convictions === null));
check('Personenübersicht ohne Akten', (await carol.get(`/people/${orgPerson.id}/record`)).data.case_files === null);
const offEntry = ok('Einträge gehen auch ohne Fallakten', await bob.post(`/person-files/${orgPerson.id}/entries`, { team_id: team.id, body: 'Ohne Fallakte' }));
ok('Eintrag wieder löschen', await bob.del(`/person-file-entries/${offEntry.id}`));
await switchCase({ 'casefiles.files': true, 'casefiles.penal_codes': false });
ok('Fallakten wieder da', await bob.get(`/case-files/${hitFile.id}`));
denied('Strafkatalog ausgeschaltet', await bob.get(`/penal-codes?team_id=${team.id}`), [403]);
denied('Anklagepunkte ohne Strafkatalog', await bob.post(`/case-files/${hitFile.id}/charges`, { person_id: orgPerson.id, penal_code_id: '00000000-0000-4000-8000-000000000000' }), [403]);
const pfNoCodes = ok('Personenakte ohne Strafkatalog', await carol.get(`/person-files/${orgPerson.id}?team_id=${team.id}`));
check('Ohne Strafkatalog keine Vorstrafen, Akten bleiben', pfNoCodes.charges === null && Array.isArray(pfNoCodes.case_files) && pfNoCodes.case_files.length > 0);
await switchCase({ 'casefiles.penal_codes': true, 'casefiles.types': false, 'casefiles.wanted': false, 'casefiles.report_templates': false });
denied('Aktenarten einzeln aus', await alice.get('/case-file-types'), [403]);
denied('Fahndung einzeln aus', await bob.get('/warrants'), [403]);
denied('Vorlagen einzeln aus', await alice.get('/report-templates'), [403]);
denied('Neue Akte mit Art ohne Aktenarten', await alice.post('/case-files', { title: 'Mit Art', team_id: team.id, type_id: '00000000-0000-4000-8000-000000000000' }), [403]);
const noTypeFile = ok('Neue Akte ohne Art geht', await alice.post('/case-files', { title: 'Ohne Art', team_id: team.id }));
ok('Wieder löschen', await alice.del(`/case-files/${noTypeFile.id}`));
ok('Strafkatalog wieder da', await bob.get(`/penal-codes?team_id=${team.id}`));
await switchCase({ 'casefiles.types': true, 'casefiles.wanted': true, 'casefiles.report_templates': true });
check('Alles wieder an', Object.values((await bob.get('/me')).data.features.casefiles).every(Boolean));
ok('Fahndungsliste wieder da', await bob.get('/warrants'));

// ---------- Prognose dieser und nächster Woche (Geplantes + Erfahrungswert)
denied('Prognose ohne Anmeldung', await anon.get('/stats/forecast'), [401]);
invalid('Prognose mit ungültigem Datum', await alice.get('/stats/forecast?today=2026-02-31'));
const forecastOf = async (scope = 'solo') => ok(`Prognose ${scope}`, await alice.get(`/stats/forecast?scope=${scope}&week_start=1&today=${dayAt(0)}`));
const fc0 = await forecastOf();
const [thisWeek, nextWeek] = fc0.weeks;
const isMonday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1;
check('Zwei Wochen ab Montag', fc0.weeks.length === 2 && isMonday(thisWeek.start) && isMonday(nextWeek.start) && thisWeek.start <= dayAt(0) && dayAt(0) <= thisWeek.end, JSON.stringify(fc0.weeks.map((w) => [w.start, w.end])));
const cents = (v) => Math.round(Number(v) * 100);
const sumParts = (p) => cents(p.booked) + cents(p.planned) + cents(p.recurring) + cents(p.salary) + cents(p.estimate);
check('Summen stimmen', fc0.weeks.every((w) => sumParts(w.income) === cents(w.income.total) && sumParts(w.expense) === cents(w.expense.total) && cents(w.income.total) - cents(w.expense.total) === cents(w.balance)), JSON.stringify(fc0.weeks));
check('Nächste Woche: nichts gebucht, alle 7 Tage geschätzt', cents(nextWeek.income.booked) === 0 && nextWeek.estimate_days === 7);
const fcShared0 = await forecastOf('shared');
const fcTx = ok('Vorausdatierte Ausgabe nächste Woche', await alice.post('/transactions', { budget_id: solo.id, type: 'expense', amount: '12.34', booked_at: nextWeek.start, title: 'Prognose' }));
const fcSaving = ok('Sparziel-Einzahlung zählt nicht', await alice.post('/transactions', { budget_id: solo.id, type: 'deposit', amount: '50', booked_at: nextWeek.start, title: 'Prognose Sparen' }));
const fcRule = ok('Wöchentlicher Dauerauftrag ab nächster Woche', await alice.post('/recurring', { name: 'Prognose Abo', budget_id: solo.id, type: 'income', amount: '7.50', frequency: 'weekly', interval: 1, start_date: nextWeek.start }));
const fc1 = await forecastOf();
check('Vorausdatiert zählt als geplant', cents(fc1.weeks[1].expense.planned) - cents(nextWeek.expense.planned) === 1234, JSON.stringify(fc1.weeks[1].expense));
check('Dauerauftrag zählt in seiner Woche', cents(fc1.weeks[1].income.recurring) - cents(nextWeek.income.recurring) === 750, JSON.stringify(fc1.weeks[1].income));
check('Diese Woche unverändert', JSON.stringify(fc1.weeks[0]) === JSON.stringify(thisWeek));
check('Persönliche Buchungen zählen nicht unter „Organisation“', JSON.stringify((await forecastOf('shared')).weeks) === JSON.stringify(fcShared0.weeks));
ok('Prognose-Buchung löschen', await alice.del(`/transactions/${fcTx.id}`));
ok('Prognose-Einzahlung löschen', await alice.del(`/transactions/${fcSaving.id}`));
ok('Prognose-Dauerauftrag löschen', await alice.del(`/recurring/${fcRule.id}`));
check('Wieder wie vorher', JSON.stringify((await forecastOf()).weeks) === JSON.stringify(fc0.weeks));
ok('Prognose für Leserin', await carol.get(`/stats/forecast?week_start=0&today=${dayAt(0)}`));

// ---------- Screenshot-Scanning: Bild lesen (Tesseract im Container), Vorschläge geprüft buchen
const { deflateSync, crc32 } = await import('node:zlib');
const pngChunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([len, Buffer.from(type), data, crc]);
};
const blankPng = (w, h) => {
  const header = Buffer.alloc(13); header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 0;
  const rows = Buffer.alloc((w + 1) * h, 255); for (let y = 0; y < h; y++) rows[y * (w + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]);
};
const blank = await upload(alice, `/transactions/scan?today=${dayAt(0)}`, blankPng(200, 80), 'leer.png', 'image/png');
check('Leeres Bild: keine Vorschläge', blank.status === 200 && Array.isArray(blank.data?.items) && blank.data.items.length === 0, JSON.stringify(blank));
invalid('Kaputtes PNG', await upload(alice, '/transactions/scan', png, 'kaputt.png', 'image/png'));
invalid('PDF statt Bild', await upload(alice, '/transactions/scan', pdfBytes, 'x.pdf', 'application/pdf'));
invalid('Falscher Inhalt zum Typ', await upload(alice, '/transactions/scan', pdfBytes, 'x.png', 'image/png'));
denied('Scannen nur mit Buchungsrecht', await upload(anon, '/transactions/scan', blankPng(10, 10), 'x.png', 'image/png').catch(() => ({ status: 401 })), [401]);
const soloCategory = (await alice.get('/budgets')).data.find((b) => b.id === solo.id).categories[0];
const scanImported = ok('Vorschläge buchen', await alice.post('/transactions/import', { budget_id: solo.id, items: [
  { type: 'expense', amount: '23,50', booked_at: dayAt(-1), title: 'Burger Shot', category_id: soloCategory?.id || null },
  { type: 'income', amount: '1669', booked_at: dayAt(0), title: 'Gehalt LSPD' },
] }));
check('Zwei Buchungen angelegt', scanImported.created === 2);
const importedRows = (await alice.get(`/transactions?budget_id=${solo.id}&q=Burger Shot`)).data.items;
check('Gebucht mit Quelle Import', importedRows.some((t) => t.source === 'import' && t.amount === '23.50' && t.type === 'expense' && t.booked_at.slice(0, 10) === dayAt(-1)), JSON.stringify(importedRows));
denied('Leserin bucht keine Vorschläge', await carol.post('/transactions/import', { budget_id: shared.id, items: [{ type: 'expense', amount: '1', booked_at: today }] }), [403, 404]);
denied('Fremder bucht nicht auf fremdes Konto', await dave.post('/transactions/import', { budget_id: solo.id, items: [{ type: 'expense', amount: '1', booked_at: today }] }), [403, 404]);
invalid('Kategorie eines anderen Kontos', await alice.post('/transactions/import', { budget_id: shared.id, items: [{ type: 'expense', amount: '1', booked_at: today, category_id: soloCategory?.id }] }));
invalid('Keine leere Liste', await alice.post('/transactions/import', { budget_id: solo.id, items: [] }));
invalid('Betrag 0', await alice.post('/transactions/import', { budget_id: solo.id, items: [{ type: 'expense', amount: '0', booked_at: today }] }));
invalid('Nur Einnahmen und Ausgaben', await alice.post('/transactions/import', { budget_id: solo.id, items: [{ type: 'deposit', amount: '1', booked_at: today }] }));
invalid('Höchstens 100 auf einmal', await alice.post('/transactions/import', { budget_id: solo.id, items: Array.from({ length: 101 }, () => ({ type: 'expense', amount: '1', booked_at: today })) }));
for (const t of (await alice.get(`/transactions?budget_id=${solo.id}&limit=500`)).data.items.filter((x) => x.source === 'import')) ok('Import-Buchung löschen', await alice.del(`/transactions/${t.id}`));

// ---------- Bilder zu Fahrzeugen und Akten (Bob Mitglied, Carol Leserin, Dave fremd)
const uploadImage = async (who, path, content, name, type, caption) => {
  const form = new FormData();
  // Die Bildunterschrift steht vor der Datei, sonst liest der Server sie nicht mit
  if (caption !== undefined) form.append('caption', caption);
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${BASE}/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${who.token.t}` }, body: form });
  if (res.status >= 500) fives.push(`POST ${path} -> ${res.status}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};
const uploadExists = (key) => execFileSync('docker', ['exec', `${project}-api-1`, 'sh', '-c', `test -e /data/uploads/${key} && echo da || echo weg`]).toString().trim() === 'da';
const carImage = ok('Fahrzeugbild hochladen', await uploadImage(bob, `/vehicles/${car.id}/images`, png, 'auto.png', 'image/png', 'Front links'));
invalid('Kein PDF als Fahrzeugbild', await uploadImage(bob, `/vehicles/${car.id}/images`, pdfBytes, 'x.pdf', 'application/pdf'));
invalid('Fahrzeugbild: Inhalt passt nicht zum Typ', await uploadImage(bob, `/vehicles/${car.id}/images`, Buffer.from('kein Bild'), 'x.png', 'image/png'));
denied('Leserin lädt kein Fahrzeugbild hoch', await uploadImage(carol, `/vehicles/${car.id}/images`, png, 'x.png', 'image/png'), [403]);
const carImages = ok('Fahrzeugbilder', await carol.get(`/vehicles/${car.id}/images`));
check('Fahrzeugbild mit Bildunterschrift', carImages.length === 1 && carImages[0].caption === 'Front links' && carImages[0].mime === 'image/png', JSON.stringify(carImages));
const carImageFile = await carol.raw(`/vehicle-images/${carImage.id}`);
check('Fahrzeugbild abrufen', carImageFile.status === 200 && carImageFile.headers.get('content-type') === 'image/png' && carImageFile.buf.subarray(1, 4).toString() === 'PNG');
denied('Fremder sieht Fahrzeugbilder nicht', await dave.get(`/vehicles/${car.id}/images`), [404]);
denied('Fremder lädt Fahrzeugbild nicht', await dave.get(`/vehicle-images/${carImage.id}`), [404]);
denied('Fremder lädt kein Bild hoch', await uploadImage(dave, `/vehicles/${car.id}/images`, png, 'x.png', 'image/png'), [404]);
check('Fahrzeugliste zählt die Bilder', (await carol.get('/vehicles')).data.find((v) => v.id === car.id)?.images === 1);
denied('Leserin beschriftet nicht', await carol.patch(`/vehicle-images/${carImage.id}`, { caption: 'x' }), [403]);
ok('Bildunterschrift ändern', await bob.patch(`/vehicle-images/${carImage.id}`, { caption: 'Front rechts' }));
invalid('Bildunterschrift zu lang', await bob.patch(`/vehicle-images/${carImage.id}`, { caption: 'x'.repeat(201) }));
const carImageKey = psql(`SELECT storage_key FROM vehicle_images WHERE id='${carImage.id}'`);
check('Datei liegt im Upload-Volume', uploadExists(carImageKey));
denied('Leserin löscht kein Bild', await carol.del(`/vehicle-images/${carImage.id}`), [403]);
ok('Fahrzeugbild löschen', await bob.del(`/vehicle-images/${carImage.id}`));
check('Datei des Bilds entfernt', !uploadExists(carImageKey));
check('Bild löschen im Audit-Log', psql(`SELECT count(*) FROM audit_log WHERE action IN ('vehicles.image_added','vehicles.image_deleted') AND entity_id='${car.id}'`) === '2');
const tempCar = ok('Fahrzeug zum Löschen', await alice.post('/vehicles', { plate: 'E2E-BILD', make_model: 'Bus' }));
const tempImage = ok('Bild am Fahrzeug', await uploadImage(alice, `/vehicles/${tempCar.id}/images`, png, 'bus.png', 'image/png'));
const tempKey = psql(`SELECT storage_key FROM vehicle_images WHERE id='${tempImage.id}'`);
ok('Fahrzeug mit Bild löschen', await alice.del(`/vehicles/${tempCar.id}`));
check('Bilder gehen mit dem Fahrzeug', !uploadExists(tempKey) && psql(`SELECT count(*) FROM vehicle_images WHERE vehicle_id='${tempCar.id}'`) === '0');
// Bilder einer Akte sind PNG-/JPEG-Anhänge mit Bildunterschrift
invalid('Aktenbild: kein PDF', await uploadImage(bob, `/case-files/${hitFile.id}/attachments?images=1`, pdfBytes, 'x.pdf', 'application/pdf'));
const caseImage = ok('Aktenbild hochladen', await uploadImage(bob, `/case-files/${hitFile.id}/attachments?images=1`, png, 'tatort.png', 'image/png', 'Tatort'));
check('Bild in der Akte mit Bildunterschrift', (await carol.get(`/case-files/${hitFile.id}`)).data.attachments.some((a) => a.id === caseImage.id && a.caption === 'Tatort' && a.mime === 'image/png'));
denied('Leserin beschriftet Aktenbild nicht', await carol.patch(`/case-file-attachments/${caseImage.id}`, { caption: 'x' }), [403]);
ok('Aktenbild beschriften', await bob.patch(`/case-file-attachments/${caseImage.id}`, { caption: 'Tatort, Blick nach Norden' }));
check('Bildunterschrift geändert', (await bob.get(`/case-files/${hitFile.id}`)).data.attachments.find((a) => a.id === caseImage.id)?.caption === 'Tatort, Blick nach Norden');
denied('Fremder sieht Aktenbild nicht', await dave.get(`/case-file-attachments/${caseImage.id}`), [404]);
denied('Fremder beschriftet Aktenbild nicht', await dave.patch(`/case-file-attachments/${caseImage.id}`, { caption: 'x' }), [404]);
// Akten als PDF (Wunsch des Auftraggebers vom 2026-11-11): Kopf immer, Teile wählbar; Einzelbericht
{
  const allParts = 'people,vehicles,links,entries,reports,charges,evidence,warrants,images,attachments';
  const pdf = await carol.raw(`/case-files/${hitFile.id}/pdf?parts=${allParts}`);
  check('Akten-PDF für Leserin', pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf' && pdf.buf.subarray(0, 5).toString() === '%PDF-' && pdf.buf.length > 2000, `${pdf.status} ${pdf.headers.get('content-type')} ${pdf.buf.length}`);
  check('Akten-PDF als Download mit Aktenzeichen', /attachment; filename="akte-[\w-]+\.pdf"/.test(pdf.headers.get('content-disposition') || ''), pdf.headers.get('content-disposition'));
  const headOnly = await carol.raw(`/case-files/${hitFile.id}/pdf`);
  check('Akten-PDF nur Kopf ist kleiner', headOnly.status === 200 && headOnly.buf.length < pdf.buf.length, `${headOnly.buf.length} < ${pdf.buf.length}`);
  check('Akten-PDF ignoriert unbekannte Teile', (await carol.raw(`/case-files/${hitFile.id}/pdf?parts=raketen`)).status === 200);
  denied('Akten-PDF nicht für Fremde', await dave.get(`/case-files/${hitFile.id}/pdf`), [404]);
  check('Akten-PDF im Audit-Log', Number(psql(`SELECT count(*) FROM audit_log WHERE action='case_file.exported_pdf' AND entity_id='${hitFile.id}'`)) >= 3);
  const rpdf = await carol.raw(`/case-file-reports/${report.id}/pdf`);
  check('Bericht-PDF', rpdf.status === 200 && rpdf.buf.subarray(0, 5).toString() === '%PDF-' && /bericht-[\w-]+-\d+\.pdf/.test(rpdf.headers.get('content-disposition') || ''), `${rpdf.status} ${rpdf.headers.get('content-disposition')}`);
  check('Entwurf-PDF für Verfasser', (await bob.raw(`/case-file-reports/${amendment.id}/pdf`)).status === 200);
  denied('Entwurf-PDF nicht für Leserin', await carol.get(`/case-file-reports/${amendment.id}/pdf`), [404]);
  denied('Bericht-PDF nicht für Fremde', await dave.get(`/case-file-reports/${report.id}/pdf`), [404]);
  check('Bericht-PDF im Audit-Log', Number(psql(`SELECT count(*) FROM audit_log WHERE action='case_file_report.exported_pdf'`)) >= 2);
}

ok('Haftbefehl vollstreckt', await bob.post(`/warrants/${warrant.id}/close`, { status: 'executed', note: 'Festnahme am Hafen' }));
check('Vollstreckt steht nicht mehr in der Fahndungsliste', !(await carol.get('/warrants')).data.some((w) => w.id === warrant.id) && (await carol.get('/warrants?status=all')).data.some((w) => w.id === warrant.id && w.status === 'executed'));
check('Aktensystem im Audit-Log', psql(`SELECT count(DISTINCT action) FROM audit_log WHERE action IN ('report.approved','report.returned','warrant.issued','warrant.executed','person_file.updated','casefile.charge_decided','casefile.evidence_logged','penal_code.imported')`) === '8');

const docCategory = ok('Doku-Kategorie', await alice.post('/doc-categories', { name: 'Gesetze', team_id: team.id }));
denied('Viewer legt keine Kategorie an', await carol.post('/doc-categories', { name: 'X', team_id: team.id }));
const docPage = ok('Doku-Seite', await bob.post('/doc-pages', { category_id: docCategory.id, title: 'StVO § 1', body: '# Grundregel\nDie Teilnahme am Straßenverkehr erfordert **ständige Vorsicht**.' }));
check('Suche findet Text mit Ausschnitt', (await carol.get('/doc-pages?q=Vorsicht')).data.some((p) => p.id === docPage.id && /Vorsicht/.test(p.excerpt)));
denied('Viewer ändert Seite nicht', await carol.patch(`/doc-pages/${docPage.id}`, { title: 'x' }));
denied('Fremder liest Seite nicht', await dave.get(`/doc-pages/${docPage.id}`));
check('Fremder sieht Kategorie nicht', !(await dave.get('/doc-categories')).data.some((c) => c.id === docCategory.id));
const privateCategory = ok('Private Kategorie', await alice.post('/doc-categories', { name: 'Eigene Notizen' }));
invalid('Seite nicht in anderen Bereich verschieben', await alice.patch(`/doc-pages/${docPage.id}`, { category_id: privateCategory.id }));
invalid('Kategorie mit Seiten nicht löschen', await alice.del(`/doc-categories/${docCategory.id}`));
ok('Seite bearbeiten', await bob.patch(`/doc-pages/${docPage.id}`, { body: 'Neu' }));
check('Änderung gespeichert', (await carol.get(`/doc-pages/${docPage.id}`)).data.body === 'Neu');
ok('Seite löschen', await bob.del(`/doc-pages/${docPage.id}`));
ok('Leere Kategorie löschen', await alice.del(`/doc-categories/${docCategory.id}`));

// Ein ganzes Team lässt sich mit Akten, Lizenzen und Nachweisen löschen; die (globale) Person bleibt
const dropTeam = ok('Team zum Löschen', await alice.post('/teams', { name: 'E2E Löschteam' }));
const dropPerson = ok('Person für das Löschteam', await alice.post('/people', { name: 'Lotte Löschbar', kind: 'external', email: '' }));
const dropFile = ok('Akte im Löschteam', await alice.post('/case-files', { title: 'Löschakte', team_id: dropTeam.id, people: [{ person_id: dropPerson.id }] }));
ok('Eintrag zur Person', await alice.post(`/case-files/${dropFile.id}/entries`, { body: 'Vermerk', person_id: dropPerson.id }));
const dropType = ok('Lizenzart im Löschteam', await alice.post('/license-types', { name: 'Angelschein', team_id: dropTeam.id }));
ok('Lizenz im Löschteam', await alice.post('/licenses', { type_id: dropType.id, person_id: dropPerson.id }));
const dropTraining = ok('Schulung im Löschteam', await alice.post('/trainings', { name: 'Löschkurs', team_id: dropTeam.id }));
ok('Nachweis im Löschteam', await alice.post(`/trainings/${dropTraining.id}/records`, { person_id: dropPerson.id, result: 'passed' }));
invalid('Person mit Unterlagen lässt sich nicht löschen', await alice.del(`/people/${dropPerson.id}`));
ok('Team mit Unterlagen löschen', await alice.del(`/teams/${dropTeam.id}`));
check('Unterlagen des Teams sind weg', psql(`SELECT (SELECT count(*) FROM case_files WHERE id='${dropFile.id}') + (SELECT count(*) FROM licenses WHERE person_id='${dropPerson.id}') + (SELECT count(*) FROM training_records WHERE person_id='${dropPerson.id}')`) === '0');
check('Person bleibt nach dem Löschen des Teams', psql(`SELECT count(*) FROM people WHERE id='${dropPerson.id}'`) === '1');
ok('Person ohne Unterlagen jetzt löschbar', await alice.del(`/people/${dropPerson.id}`));

// ---------- Organisationen: Ränge, Gruppen, Rechte pro Funktion
const catalog = ok('Rechte-Katalog', await alice.get('/teams/catalog'));
check('Katalog hat alle Funktionen', catalog.modules.length === 24 && catalog.levels.length === 5, JSON.stringify(catalog.modules.map((m) => m.key)));
check('Personen sind keine Funktion der Organisation', !catalog.modules.some((m) => m.key === 'person'));
check('Keine Personen-Rechte in Organisationen', psql("SELECT count(*) FROM team_permissions WHERE module='person'") === '0');
const org = ok('Organisation anlegen', await alice.post('/teams', { name: 'E2E Wache' }));
const orgOf = async (who) => (await who.get('/teams')).data.find((t) => t.id === org.id);
let orgView = await orgOf(alice);
check('Inhaberin mit Rang Leitung', orgView.is_owner && orgView.rank_name === 'Leitung', JSON.stringify(orgView));
check('Inhaberin darf alles', Object.values(orgView.levels).every((level) => level >= 3), JSON.stringify(orgView.levels));
check('Drei Standard-Ränge', orgView.ranks.map((r) => r.name).join(',') === 'Leitung,Mitglied,Leser', orgView.ranks.map((r) => r.name).join(','));
const orgRank = Object.fromEntries(orgView.ranks.map((r) => [r.name, r.id]));
const cadet = ok('Rang anlegen', await alice.post(`/teams/${org.id}/ranks`, { name: 'Anwärter' }));
invalid('Rangname doppelt', await alice.post(`/teams/${org.id}/ranks`, { name: 'Anwärter' }));
orgView = await orgOf(alice);
check('Neuer Rang ganz unten', orgView.ranks.at(-1).id === cadet.id);
ok('Rang nach oben', await alice.patch(`/team-ranks/${cadet.id}`, { move: 'up' }));
orgView = await orgOf(alice);
check('Rang über Leser', orgView.ranks.map((r) => r.name).join(',') === 'Leitung,Mitglied,Anwärter,Leser', orgView.ranks.map((r) => r.name).join(','));
ok('Rang wieder nach unten', await alice.patch(`/team-ranks/${cadet.id}`, { move: 'down' }));
invalid('Unterster Rang nicht weiter nach unten', await alice.patch(`/team-ranks/${cadet.id}`, { move: 'down' }));
ok('Bob als Mitglied', await alice.post(`/teams/${org.id}/members`, { email: uB.email, rank_id: orgRank.Mitglied }));
ok('Carol als Leser', await alice.post(`/teams/${org.id}/members`, { email: uC.email, rank_id: orgRank.Leser }));
ok('Dave als Anwärter', await alice.post(`/teams/${org.id}/members`, { email: uD.email, rank_id: cadet.id }));
invalid('Schon Mitglied', await alice.post(`/teams/${org.id}/members`, { email: uD.email, rank_id: cadet.id }));
const daveOrg = await orgOf(dave);
check('Neuer Rang hat keine Rechte', Object.values(daveOrg.levels).every((level) => level === 0), JSON.stringify(daveOrg.levels));
check('Ohne Recht keine Mitgliederliste', daveOrg.members.length === 0 && daveOrg.ranks.length === 0);
denied('Ohne Recht keine Rechte-Übersicht', await dave.get(`/teams/${org.id}/permissions`), [403]);
denied('Fremde sehen keine Rechte', await admin.get(`/teams/${org.id}/permissions`), [404]);
const setPerm = (who, body) => who.put(`/teams/${org.id}/permissions`, body);
invalid('Stufe passt nicht zur Funktion', await setPerm(alice, { subject: 'rank', subject_id: cadet.id, module: 'sport', level: 1 }));
invalid('Unbekannte Funktion', await setPerm(alice, { subject: 'rank', subject_id: cadet.id, module: 'raketen', level: 2 }));
invalid('Rang einer anderen Organisation', await setPerm(alice, { subject: 'rank', subject_id: rankMember, module: 'doc', level: 2 }));
ok('Anwärter darf an Schulungen teilnehmen', await setPerm(alice, { subject: 'rank', subject_id: cadet.id, module: 'training', level: 1 }));
check('Stufe wirkt sofort', (await orgOf(dave)).levels.training === 1);

// Gruppen und persönliche Rechte: höchstes aus Rang und Gruppen, ein persönliches Recht gilt genau so
const detectives = ok('Gruppe anlegen', await alice.post(`/teams/${org.id}/groups`, { name: 'Ermittler', description: 'Kripo' }));
ok('Gruppe darf Akten schreiben', await setPerm(alice, { subject: 'group', subject_id: detectives.id, module: 'casefile', level: 3 }));
ok('Carol in die Gruppe', await alice.patch(`/teams/${org.id}/members/${uC.id}`, { group_ids: [detectives.id] }));
check('Gruppe hebt Leser an', (await orgOf(carol)).levels.casefile === 3);
const carolFile = ok('Carol legt dank Gruppe eine Akte an', await carol.post('/case-files', { title: 'Gruppenakte', team_id: org.id }));
ok('Persönlich nur lesen', await setPerm(alice, { subject: 'user', subject_id: uC.id, module: 'casefile', level: 2 }));
check('Persönliches Recht geht vor', (await orgOf(carol)).levels.casefile === 2);
denied('Mit persönlichem Leserecht keine Akte', await carol.post('/case-files', { title: 'Nein', team_id: org.id }), [403]);
denied('Mit persönlichem Leserecht keine Einträge', await carol.post(`/case-files/${carolFile.id}/entries`, { body: 'x' }), [403]);
ok('Persönliches Recht entfernen', await setPerm(alice, { subject: 'user', subject_id: uC.id, module: 'casefile', level: null }));
check('Wieder über die Gruppe', (await orgOf(carol)).levels.casefile === 3);
const carolLevels = ok('Was darf Carol', await alice.get(`/teams/${org.id}/members/${uC.id}/levels`));
check('Stufen eines Mitglieds', carolLevels.casefile === 3 && carolLevels.members === 2, JSON.stringify(carolLevels));
denied('Fremde Stufen nur mit Verwalten', await carol.get(`/teams/${org.id}/members/${uB.id}/levels`), [403]);

// Hierarchie: Bob verwaltet Mitglieder unter seinem Rang und gibt nie mehr, als er selbst hat
ok('Mitglied darf verwalten', await setPerm(alice, { subject: 'rank', subject_id: orgRank.Mitglied, module: 'members', level: 4 }));
ok('Bob gibt Carol einen anderen niedrigeren Rang', await bob.patch(`/teams/${org.id}/members/${uC.id}`, { rank_id: cadet.id }));
denied('Bob vergibt keinen Rang über sich', await bob.patch(`/teams/${org.id}/members/${uC.id}`, { rank_id: orgRank.Leitung }), [403]);
denied('Bob ändert die Inhaberin nicht', await bob.patch(`/teams/${org.id}/members/${uA.id}`, { rank_id: orgRank.Leser }), [403]);
denied('Bob ändert seinen eigenen Rang nicht', await bob.patch(`/teams/${org.id}/members/${uB.id}`, { rank_id: orgRank.Leser }), [403]);
denied('Bob macht niemanden zum Inhaber', await bob.patch(`/teams/${org.id}/members/${uC.id}`, { is_owner: true }), [403]);
denied('Bob ändert den Rang Leitung nicht', await bob.patch(`/team-ranks/${orgRank.Leitung}`, { name: 'Chef' }), [403]);
denied('Kein Rang steigt über Bob', await bob.patch(`/team-ranks/${orgRank.Leser}`, { move: 'up' }), [400, 403]);
ok('Bob gibt Lesern Akten-Verwalten (hat er selbst)', await setPerm(bob, { subject: 'rank', subject_id: orgRank.Leser, module: 'casefile', level: 4 }));
denied('Bob gibt Lesern kein Konto-Verwalten (hat er nicht)', await setPerm(bob, { subject: 'rank', subject_id: orgRank.Leser, module: 'budget', level: 4 }), [403]);
denied('Bob gibt der Gruppe nicht mehr als er hat', await setPerm(bob, { subject: 'group', subject_id: detectives.id, module: 'budget', level: 4 }), [403]);
denied('Bob ändert die Rechte seines eigenen Rangs nicht', await setPerm(bob, { subject: 'rank', subject_id: orgRank.Mitglied, module: 'budget', level: 4 }), [403]);
ok('Bob setzt die Leser zurück', await setPerm(bob, { subject: 'rank', subject_id: orgRank.Leser, module: 'casefile', level: 2 }));
ok('Carol wieder Leser', await alice.patch(`/teams/${org.id}/members/${uC.id}`, { rank_id: orgRank.Leser }));
invalid('Benutzter Rang lässt sich nicht löschen', await alice.del(`/team-ranks/${orgRank.Leser}`));

// Aktenarten: eigene Rechte pro Art; die Zeile für die Art geht der allgemeinen vor
const staffType = ok('Aktenart anlegen', await bob.post('/case-file-types', { name: 'Personalakte', team_id: org.id }));
invalid('Aktenart doppelt', await bob.post('/case-file-types', { name: 'personalakte', team_id: org.id }));
denied('Leser legen keine Aktenart an', await carol.post('/case-file-types', { name: 'X', team_id: org.id }), [403]);
ok('Leser sehen keine Personalakten', await setPerm(alice, { subject: 'rank', subject_id: orgRank.Leser, module: 'casefile', scope_id: staffType.id, level: 0 }));
const staffFile = ok('Personalakte anlegen', await bob.post('/case-files', { title: 'Personalakte Carol', team_id: org.id, type_id: staffType.id }));
check('Über die Gruppe noch sichtbar', (await carol.get(`/case-files/${staffFile.id}`)).status === 200);
ok('Gruppe ohne Personalakten', await setPerm(alice, { subject: 'group', subject_id: detectives.id, module: 'casefile', scope_id: staffType.id, level: 0 }));
denied('Personalakte unsichtbar', await carol.get(`/case-files/${staffFile.id}`), [404]);
check('Personalakte nicht in der Liste', !(await carol.get('/case-files')).data.some((f) => f.id === staffFile.id));
check('Andere Akten weiter sichtbar', (await carol.get('/case-files')).data.some((f) => f.id === carolFile.id));
check('Aktenart für Carol unsichtbar', !(await carol.get('/case-file-types')).data.some((t) => t.id === staffType.id));
invalid('Aktenart in Benutzung', await bob.del(`/case-file-types/${staffType.id}`));

// Einzelne Akte beschränken: Ränge zählen samt allen höheren, dazu Gruppen, Mitglieder, Inhaber und Ersteller
const secretFile = ok('Akte zum Beschränken', await alice.post('/case-files', { title: 'Interne Ermittlung', team_id: org.id }));
ok('Nur für die Ermittler', await alice.put(`/case-files/${secretFile.id}/access`, { restricted: true, group_ids: [detectives.id] }));
check('Ermittlerin sieht sie', (await carol.get(`/case-files/${secretFile.id}`)).status === 200);
denied('Bob nicht in der Gruppe', await bob.get(`/case-files/${secretFile.id}`), [404]);
check('Inhaberin sieht sie', (await alice.get(`/case-files/${secretFile.id}`)).data.access?.length === 1);
check('Beschränkt in der Liste markiert', (await alice.get('/case-files')).data.find((f) => f.id === secretFile.id)?.restricted === true);
ok('Ab Rang Leser', await alice.put(`/case-files/${secretFile.id}/access`, { restricted: true, rank_ids: [orgRank.Leser] }));
check('Höherer Rang sieht sie', (await bob.get(`/case-files/${secretFile.id}`)).status === 200);
denied('Anwärter nicht', await dave.get(`/case-files/${secretFile.id}`), [404]);
const lockFile = ok('Akte von Alice', await alice.post('/case-files', { title: 'Aussperren', team_id: org.id }));
invalid('Bob sperrt sich nicht selbst aus', await bob.put(`/case-files/${lockFile.id}/access`, { restricted: true, user_ids: [uC.id] }));
invalid('Beschränkt ohne Auswahl', await alice.put(`/case-files/${lockFile.id}/access`, { restricted: true }));
invalid('Fremder Benutzer', await alice.put(`/case-files/${lockFile.id}/access`, { restricted: true, user_ids: [meAdmin.user.id] }));
denied('Leser beschränken nicht', await carol.put(`/case-files/${lockFile.id}/access`, { restricted: false }), [403]);
ok('Beschränkung aufheben', await alice.put(`/case-files/${secretFile.id}/access`, { restricted: false }));
check('Wieder für alle mit Leserecht', (await dave.get(`/case-files/${secretFile.id}`)).status === 404 && (await carol.get(`/case-files/${secretFile.id}`)).status === 200);
ok('Personalakte löschen', await bob.del(`/case-files/${staffFile.id}`));
ok('Leere Aktenart löschen', await bob.del(`/case-file-types/${staffType.id}`));
check('Rechte der Aktenart sind weg', psql(`SELECT count(*) FROM team_permissions WHERE scope_id='${staffType.id}'`) === '0');

// Schulungen: „Teilnehmen“ sieht Termine und meldet sich an, aber keine Teilnehmer und keine Ergebnisse
const tomorrowDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const orgTraining = ok('Schulung der Organisation', await alice.post('/trainings', { name: 'Funkausbildung', team_id: org.id, validity_months: 12 }));
const nextSession = ok('Kommender Termin', await alice.post(`/trainings/${orgTraining.id}/sessions`, { session_date: tomorrowDate }));
const pastSession = ok('Vergangener Termin', await alice.post(`/trainings/${orgTraining.id}/sessions`, { session_date: '2020-01-10' }));
ok('Carol hat bestanden', await alice.post(`/trainings/${orgTraining.id}/records`, { user_id: uC.id, session_id: pastSession.id, result: 'passed' }));
const daveTrainings = ok('Anwärter sieht Schulungen', await dave.get('/trainings'));
const daveTraining = daveTrainings.find((t) => t.id === orgTraining.id);
check('Ohne Ergebniszahlen', daveTraining?.level === 1 && daveTraining.valid_records === null, JSON.stringify(daveTraining));
const daveDetail = ok('Anwärter öffnet die Schulung', await dave.get(`/trainings/${orgTraining.id}`));
check('Keine Teilnehmer und Ergebnisse', daveDetail.records.length === 0 && daveDetail.sessions.length === 2);
check('Keine Übersicht', !(await dave.get('/trainings/overview')).data.some((r) => r.training_id === orgTraining.id));
ok('Selbst anmelden', await dave.post(`/training-sessions/${nextSession.id}/enroll`));
invalid('Doppelt anmelden', await dave.post(`/training-sessions/${nextSession.id}/enroll`));
invalid('Vergangener Termin', await dave.post(`/training-sessions/${pastSession.id}/enroll`));
check('Eigene Anmeldung sichtbar', (await dave.get(`/trainings/${orgTraining.id}`)).data.my_sessions.some((s) => s.session_id === nextSession.id && s.withdrawable));
denied('Anwärter trägt keine Ergebnisse ein', await dave.post(`/trainings/${orgTraining.id}/records`, { user_id: uD.id, result: 'passed' }), [403]);
denied('Anwärter sieht keine Kandidaten', await dave.get(`/trainings/${orgTraining.id}/candidates`), [403]);
check('Leitung sieht die Anmeldung', (await alice.get(`/trainings/${orgTraining.id}`)).data.records.some((r) => r.user_id === uD.id && r.result === 'registered'));
ok('Selbst abmelden', await dave.del(`/training-sessions/${nextSession.id}/enroll`));
invalid('Nicht angemeldet', await dave.del(`/training-sessions/${nextSession.id}/enroll`));
check('Carol (Leser) sieht Ergebnisse', (await carol.get(`/trainings/${orgTraining.id}`)).data.records.length === 1);
ok('Anwärter ohne Schulungen', await setPerm(alice, { subject: 'rank', subject_id: cadet.id, module: 'training', level: 0 }));
denied('Ohne Recht keine Schulung', await dave.get(`/trainings/${orgTraining.id}`), [404]);

// Dokumentationen: Rechte pro Kategorie
const internal = ok('Interne Kategorie', await alice.post('/doc-categories', { name: 'Intern', team_id: org.id }));
const publicCat = ok('Offene Kategorie', await alice.post('/doc-categories', { name: 'Gesetze', team_id: org.id }));
ok('Seite intern', await alice.post('/doc-pages', { category_id: internal.id, title: 'Dienstplan', body: 'geheim' }));
ok('Leser ohne Intern', await setPerm(alice, { subject: 'rank', subject_id: orgRank.Leser, module: 'doc', scope_id: internal.id, level: 0 }));
ok('Gruppe ohne Intern', await setPerm(alice, { subject: 'group', subject_id: detectives.id, module: 'doc', scope_id: internal.id, level: 0 }));
const carolCats = (await carol.get('/doc-categories')).data;
check('Kategorie pro Recht sichtbar', carolCats.some((c) => c.id === publicCat.id) && !carolCats.some((c) => c.id === internal.id));
check('Suche findet nichts Internes', !(await carol.get('/doc-pages?q=geheim')).data.length);
invalid('Bereich einer anderen Funktion', await setPerm(alice, { subject: 'rank', subject_id: orgRank.Leser, module: 'casefile', scope_id: internal.id, level: 2 }));

// Mitglieder, Einladungen, Inhaber
const invite = ok('Einladung mit Rang', await bob.post(`/teams/${org.id}/members`, { email: 'neuling@e2e.test', rank_id: cadet.id }));
check('Einladung offen', invite.invited === true);
check('Einladung mit Rang gelistet, ohne E-Mail', (await orgOf(bob)).invitations.some((i) => i.rank_name === 'Anwärter' && !('email' in i) && i.invited_by_name));
denied('Bob lädt nicht in die Leitung ein', await bob.post(`/teams/${org.id}/members`, { email: 'chef@e2e.test', rank_id: orgRank.Leitung }), [403]);
ok('Bob entfernt Dave', await bob.del(`/teams/${org.id}/members/${uD.id}`));
denied('Ehemalige sehen nichts', await dave.get(`/teams/${org.id}/permissions`), [404]);
invalid('Letzte Inhaberin bleibt', await alice.del(`/teams/${org.id}/members/${uA.id}`));
ok('Bob wird Inhaber', await alice.patch(`/teams/${org.id}/members/${uB.id}`, { is_owner: true }));
check('Inhaber darf alles', Object.values((await orgOf(bob)).levels).every((level) => level >= 3));
ok('Alice tritt aus', await alice.del(`/teams/${org.id}/members/${uA.id}`));
invalid('Bob ist jetzt letzter Inhaber', await bob.patch(`/teams/${org.id}/members/${uB.id}`, { is_owner: false }));
ok('Carol tritt aus', await carol.del(`/teams/${org.id}/members/${uC.id}`));
check('Gruppen der Ausgetretenen sind weg', psql(`SELECT count(*) FROM team_group_members WHERE team_id='${org.id}'`) === '0');
ok('Organisation löschen', await bob.del(`/teams/${org.id}`));
check('Ränge, Gruppen und Rechte sind weg', psql(`SELECT (SELECT count(*) FROM team_ranks WHERE team_id='${org.id}') + (SELECT count(*) FROM team_groups WHERE team_id='${org.id}') + (SELECT count(*) FROM team_permissions WHERE team_id='${org.id}')`) === '0');

// ---------- Fuhrpark (Alice Inhaberin, Bob Mitglied, Carol Leserin, Dave fremd; Organisation „E2E Team“)
{
  const fleetTeams = ok('Fuhrpark: Organisationen', await alice.get('/fleet/teams'));
  check('Fuhrpark: Inhaberin verwaltet', fleetTeams.some((t) => t.id === team.id && t.level === 4), JSON.stringify(fleetTeams));
  check('Fuhrpark: Mitglied liest nur', (await bob.get('/fleet/teams')).data.some((t) => t.id === team.id && t.level === 2));
  const gTail = ok('Fuhrpark: Gruppe anlegen', await alice.post('/fleet/groups', { team_id: team.id, name: 'Tailgater 2' }));
  const gOther = ok('Fuhrpark: Gruppe mit Fahrzeugspalte', await alice.post('/fleet/groups', { team_id: team.id, name: 'Sonstige Fahrzeuge', show_model: true, sort: 9 }));
  invalid('Fuhrpark: Gruppenname doppelt', await alice.post('/fleet/groups', { team_id: team.id, name: 'tailgater 2' }));
  denied('Fuhrpark: Mitglied legt keine Gruppe an', await bob.post('/fleet/groups', { team_id: team.id, name: 'X' }), [403]);
  denied('Fuhrpark: Fremde legen keine Gruppe an', await dave.post('/fleet/groups', { team_id: team.id, name: 'X' }), [403, 404]);
  const v1 = ok('Fuhrpark: Fahrzeug 1', await alice.post('/fleet/vehicles', { team_id: team.id, group_id: gTail.id, plate: '30 0V91M' }));
  const v2 = ok('Fuhrpark: Fahrzeug 2', await alice.post('/fleet/vehicles', { team_id: team.id, group_id: gOther.id, plate: '30 RQF0Y', model: 'Buzzard Heli' }));
  const dup = await alice.post('/fleet/vehicles', { team_id: team.id, group_id: gTail.id, plate: '30 0v91m' });
  check('Fuhrpark: doppeltes Kennzeichen abgelehnt', dup.status === 400 && /Kennzeichen/.test(dup.data.message || ''), JSON.stringify(dup));
  ok('Fuhrpark: Reihenfolge', await alice.put('/fleet/vehicles/order', { team_id: team.id, ids: [v2.id, v1.id] }));
  const c1 = ok('Fuhrpark: Runde anlegen', await alice.post('/fleet/checks', { team_id: team.id, checked_on: dayAt(-7) }));
  let detail = ok('Fuhrpark: Runde lesen', await alice.get(`/fleet/checks/${c1.id}`));
  check('Fuhrpark: Runde hat beide Fahrzeuge', detail.items.length === 2, JSON.stringify(detail.items));
  const it1 = detail.items.find((i) => i.plate === '30 0V91M');
  ok('Fuhrpark: Werte erfassen', await alice.patch(`/fleet/checks/${c1.id}`, { items: [{ id: it1.id, odometer_km: 13394, last_service_on: dayAt(-8), first_aid_kit_until: dayAt(20), accessories_complete: true, note: 'a|b' }] }));
  ok('Fuhrpark: erledigt', await alice.patch(`/fleet/checks/${c1.id}`, { done: true }));
  ok('Bob schreibt im Fuhrpark', await alice.put(`/teams/${team.id}/permissions`, { subject: 'user', subject_id: uB.id, module: 'fleet', level: 3 }));
  denied('Fuhrpark: Stufe 3 ändert erledigte Runde nicht', await bob.patch(`/fleet/checks/${c1.id}`, { items: [{ id: it1.id, odometer_km: 1 }] }), [403]);
  denied('Fuhrpark: Stufe 3 nimmt Erledigt nicht zurück', await bob.patch(`/fleet/checks/${c1.id}`, { done: false }), [403]);
  ok('Fuhrpark: Verwalten ändert erledigte Runde', await alice.patch(`/fleet/checks/${c1.id}`, { items: [{ id: it1.id, note: 'a|b\nc' }] }));
  check('Fuhrpark: Änderung nach Erledigt im Audit-Log', Number(psql(`SELECT count(*) FROM audit_log WHERE action='fleet_check.updated_after_done' AND entity_id='${c1.id}'`)) >= 1);
  const md = await alice.raw(`/fleet/checks/${c1.id}/markdown`);
  const mdText = md.buf.toString('utf8');
  check('Fuhrpark: Markdown', md.status === 200 && /^Stand: /.test(mdText) && mdText.includes('### Tailgater 2') && mdText.includes('a\\|b c') && mdText.includes('Erledigt?: ✔️'), mdText.slice(0, 400));
  check('Fuhrpark: Markdown Gruppen nach Sortierung', mdText.indexOf('### Tailgater 2') < mdText.indexOf('### Sonstige Fahrzeuge'));
  ok('Fuhrpark: Leserin sieht Markdown', await carol.get(`/fleet/checks/${c1.id}`));
  const c2 = ok('Fuhrpark: Bob legt Runde an', await bob.post('/fleet/checks', { team_id: team.id }));
  detail = ok('Fuhrpark: Runde 2 lesen', await bob.get(`/fleet/checks/${c2.id}`));
  check('Fuhrpark: Werte aus letzter Runde übernommen', detail.items.find((i) => i.plate === '30 0V91M')?.odometer_km === 13394, JSON.stringify(detail.items));
  check('Fuhrpark: Datum heute vorgegeben', String(detail.check.checked_on).slice(0, 10) === dayAt(0), JSON.stringify(detail.check));
  const list = ok('Fuhrpark: Runden', await carol.get(`/fleet/checks?team_id=${team.id}`));
  check('Fuhrpark: neueste Runde oben', list[0].id === c2.id && list.length === 2, JSON.stringify(list));
  denied('Fuhrpark: Fremde sehen Runde nicht', await dave.get(`/fleet/checks/${c1.id}`), [403, 404]);
  denied('Fuhrpark: Fremde sehen Markdown nicht', await dave.get(`/fleet/checks/${c1.id}/markdown`), [403, 404]);
  denied('Fuhrpark: Fremde sehen Fahrzeuge nicht', await dave.get(`/fleet/vehicles?team_id=${team.id}`), [403, 404]);
  invalid('Fuhrpark: Fahrzeug mit Runden nicht löschbar', await alice.del(`/fleet/vehicles/${v1.id}`));
  invalid('Fuhrpark: Gruppe mit Fahrzeugen nicht löschbar', await alice.del(`/fleet/groups/${gTail.id}`));
  ok('Fuhrpark: ausmustern', await alice.patch(`/fleet/vehicles/${v1.id}`, { active: false }));
  ok('Fuhrpark: Kennzeichen wieder frei', await alice.post('/fleet/vehicles', { team_id: team.id, group_id: gTail.id, plate: '30 0V91M' }));
  invalid('Fuhrpark: Reaktivieren mit belegtem Kennzeichen', await alice.patch(`/fleet/vehicles/${v1.id}`, { active: true }));
  const c3 = ok('Fuhrpark: Runde 3', await alice.post('/fleet/checks', { team_id: team.id }));
  const d3 = ok('Fuhrpark: Runde 3 lesen', await alice.get(`/fleet/checks/${c3.id}`));
  check('Fuhrpark: ausgemustertes fehlt in neuer Runde', !d3.items.some((i) => i.vehicle_id === v1.id) && d3.items.length === 2, JSON.stringify(d3.items));
  check('Fuhrpark: alte Runde behält es', (await alice.get(`/fleet/checks/${c1.id}`)).data.items.some((i) => i.vehicle_id === v1.id));
  denied('Fuhrpark: Mitglied löscht keine Runde', await bob.del(`/fleet/checks/${c3.id}`), [403]);
  ok('Fuhrpark: Runde löschen', await alice.del(`/fleet/checks/${c3.id}`));
}

// ---------- Umbuchungen (Wunsch des Auftraggebers vom 2026-11-11): eigene Konten direkt, Organisation mit
// „Lesen & Schreiben“ direkt, sonst und an andere Benutzer erst nach Annahme
{
  // Ohne neuen Login (Login-Limit 10/min) und ohne Alices Konten, die browser.mjs nachrechnet:
  // Bob ist Inhaber, Dave Mitglied mit Schreibrecht und Empfänger, Carol Leserin; Alice bleibt außen vor
  const [fritz, hugo, gina, ida, uF, uH, uG, uI] = [bob, dave, carol, dave, uB, uD, uC, uD];
  const uorg = ok('Umbuchung: Organisation', await fritz.post('/teams', { name: 'Umbuch-Orga' }));
  ok('Umbuchung: Hugo Mitglied', await fritz.post(`/teams/${uorg.id}/members`, { email: uH.email, rank_id: await rankIdOf(fritz, uorg.id, 'Mitglied') }));
  ok('Umbuchung: Gina Leserin', await fritz.post(`/teams/${uorg.id}/members`, { email: uG.email, rank_id: await rankIdOf(fritz, uorg.id, 'Leser') }));
  const balance = async (who, id) => (await who.get('/budgets')).data.find((b) => b.id === id);
  const uA1 = ok('Umbuchung: Konto A', await fritz.post('/budgets', { name: 'Umbuch A', type: 'solo', currency: 'EUR' }));
  const uA2 = ok('Umbuchung: Konto B', await fritz.post('/budgets', { name: 'Umbuch B', type: 'solo', currency: 'EUR' }));
  ok('Umbuchung: Startguthaben', await fritz.post('/transactions', { budget_id: uA1.id, type: 'income', amount: '500', booked_at: dayAt(0), title: 'Start' }));
  const direct = ok('Umbuchung: eigenes Konto', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'own', to_budget_id: uA2.id, amount: '100', title: 'Sparen' }));
  check('Umbuchung: eigenes Konto sofort gebucht', direct.status === 'accepted', JSON.stringify(direct));
  let a1 = await balance(fritz, uA1.id), a2 = await balance(fritz, uA2.id);
  check('Umbuchung: Salden nach eigener Umbuchung', a1.balance === '400.00' && a2.balance === '100.00', `${a1.balance} ${a2.balance}`);
  check('Umbuchung zählt als Ausgabe und Einnahme', Number(a1.expenses) === 100 && Number(a2.income) === 100, JSON.stringify({ e: a1.expenses, i: a2.income }));
  const t2 = (await fritz.get(`/transactions?budget_id=${uA2.id}`)).data;
  const transferTx = (t2.items || t2).find((t) => t.source === 'transfer');
  check('Umbuchung: Buchung mit Quelle transfer', !!transferTx && /Sparen/.test(transferTx.title), JSON.stringify(t2).slice(0, 300));
  invalid('Umbuchung: Buchung nicht änderbar', await fritz.patch(`/transactions/${transferTx.id}`, { amount: '1' }));
  invalid('Umbuchung: Buchung nicht löschbar', await fritz.del(`/transactions/${transferTx.id}`));
  invalid('Umbuchung: auf dasselbe Konto', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'own', to_budget_id: uA1.id, amount: '1', title: 'x' }));
  invalid('Umbuchung: Betrag 0', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'own', to_budget_id: uA2.id, amount: '0', title: 'x' }));
  // Benutzersuche: nur Name, keine E-Mail
  const found = ok('Umbuchung: Benutzersuche', await fritz.get('/transfers/users?q=dav'));
  check('Umbuchung: Suche findet Ida ohne E-Mail', found.some((u) => u.id === uI.id) && found.every((u) => !('email' in u)), JSON.stringify(found));
  check('Umbuchung: Suche ohne mich', !(await fritz.get('/transfers/users?q=bob')).data.some((u) => u.id === uF.id));
  // An einen anderen Benutzer: erst nach Annahme gebucht
  const idaGiro = ok('Umbuchung: Idas Konto', await ida.post('/budgets', { name: 'Ida Giro', type: 'solo', currency: 'EUR' }));
  const toIda = ok('Umbuchung: an Ida', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'user', to_user_id: uI.id, amount: '50', title: 'Miete' }));
  check('Umbuchung: an Ida wartet', toIda.status === 'pending');
  check('Umbuchung: vor Annahme nichts abgebucht', (await balance(fritz, uA1.id)).balance === '400.00');
  const incoming = ok('Umbuchung: Ida sieht offene', await ida.get('/transfers'));
  check('Umbuchung: eingehend bei Ida', incoming.incoming.some((t) => t.id === toIda.id && t.amount === '50.00'), JSON.stringify(incoming));
  check('Umbuchung: ausgehend bei Fritz', (await fritz.get('/transfers')).data.outgoing.some((t) => t.id === toIda.id));
  denied('Umbuchung: Fremde nehmen nicht an', await gina.post(`/transfers/${toIda.id}/accept`, { budget_id: idaGiro.id }), [400, 403, 404]);
  invalid('Umbuchung: Annahme auf fremdes Konto', await ida.post(`/transfers/${toIda.id}/accept`, { budget_id: uA2.id }));
  ok('Umbuchung: Ida nimmt an', await ida.post(`/transfers/${toIda.id}/accept`, { budget_id: idaGiro.id }));
  check('Umbuchung: nach Annahme abgebucht', (await balance(fritz, uA1.id)).balance === '350.00' && (await balance(ida, idaGiro.id)).balance === '50.00');
  invalid('Umbuchung: zweimal annehmen', await ida.post(`/transfers/${toIda.id}/accept`, { budget_id: idaGiro.id }));
  check('Umbuchung: Fritz benachrichtigt', (await fritz.get('/notifications')).data.items.some((n) => n.kind === 'transfer_decided'));
  // Organisationskonto: Leserin wartet auf Annahme, Mitglied mit Schreibrecht nimmt an
  const kasse = ok('Umbuchung: Organisationskonto', await fritz.post('/budgets', { name: 'Orga Kasse', type: 'shared', team_id: uorg.id, currency: 'EUR' }));
  const ginaGiro = ok('Umbuchung: Ginas Konto', await gina.post('/budgets', { name: 'Gina Giro', type: 'solo', currency: 'EUR' }));
  ok('Umbuchung: Ginas Guthaben', await gina.post('/transactions', { budget_id: ginaGiro.id, type: 'income', amount: '100', booked_at: dayAt(0), title: 'Start' }));
  const ginaTargets = ok('Umbuchung: Ziele Gina', await gina.get('/transfers/targets'));
  const ginaTeam = ginaTargets.teams.find((t) => t.team_id === uorg.id);
  check('Umbuchung: Gina sieht Organisationskonto ohne Saldo', ginaTeam?.budgets.some((b) => b.id === kasse.id && b.direct === false && !('balance' in b)), JSON.stringify(ginaTargets));
  check('Umbuchung: Fritz bucht direkt auf Organisation', (await fritz.get('/transfers/targets')).data.teams.find((t) => t.team_id === uorg.id)?.budgets.some((b) => b.id === kasse.id && b.direct));
  check('Umbuchung: Nicht-Mitglied sieht die Organisation nicht', !(await alice.get('/transfers/targets')).data.teams.some((t) => t.team_id === uorg.id));
  const toKasse = ok('Umbuchung: Gina an Organisation', await gina.post('/transfers', { from_budget_id: ginaGiro.id, target: 'team', to_budget_id: kasse.id, amount: '20', title: 'Beitrag' }));
  check('Umbuchung: Leserin wartet', toKasse.status === 'pending');
  invalid('Umbuchung: Nicht-Mitglied an Organisation', await alice.post('/transfers', { from_budget_id: solo.id, target: 'team', to_budget_id: kasse.id, amount: '1', title: 'x' }));
  check('Umbuchung: Hugo sieht eingehend für Organisation', (await hugo.get('/transfers')).data.incoming.some((t) => t.id === toKasse.id));
  check('Umbuchung: Gina nimmt eigene nicht an', ![200].includes((await gina.post(`/transfers/${toKasse.id}/accept`, {})).status));
  ok('Umbuchung: Hugo nimmt an', await hugo.post(`/transfers/${toKasse.id}/accept`, {}));
  check('Umbuchung: Organisation gutgeschrieben', (await balance(fritz, kasse.id)).balance === '20.00' && (await balance(gina, ginaGiro.id)).balance === '80.00');
  // Währung, Ablehnen, Zurückziehen, gelöschtes Quellkonto
  const bobUsd = ok('Umbuchung: Hugo USD-Konto', await hugo.post('/budgets', { name: 'Hugo USD', type: 'solo', currency: 'USD' }));
  const toHugo = ok('Umbuchung: an Hugo', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'user', to_user_id: uH.id, amount: '10', title: 'Test' }));
  invalid('Umbuchung: Annahme in anderer Währung', await hugo.post(`/transfers/${toHugo.id}/accept`, { budget_id: bobUsd.id }));
  ok('Umbuchung: Hugo lehnt ab', await hugo.post(`/transfers/${toHugo.id}/decline`, {}));
  check('Umbuchung: abgelehnt bucht nichts', (await balance(fritz, uA1.id)).balance === '350.00');
  const toRevoke = ok('Umbuchung: zum Zurückziehen', await fritz.post('/transfers', { from_budget_id: uA1.id, target: 'user', to_user_id: uI.id, amount: '5', title: 'Weg' }));
  denied('Umbuchung: nur Absender zieht zurück', await ida.post(`/transfers/${toRevoke.id}/revoke`, {}), [400, 403, 404]);
  ok('Umbuchung: zurückziehen', await fritz.post(`/transfers/${toRevoke.id}/revoke`, {}));
  invalid('Umbuchung: Zurückgezogene nicht annehmbar', await ida.post(`/transfers/${toRevoke.id}/accept`, { budget_id: idaGiro.id }));
  const temp = ok('Umbuchung: Temp-Konto', await fritz.post('/budgets', { name: 'Temp', type: 'solo', currency: 'EUR' }));
  const fromTemp = ok('Umbuchung: von Temp', await fritz.post('/transfers', { from_budget_id: temp.id, target: 'user', to_user_id: uI.id, amount: '5', title: 'Temp' }));
  ok('Umbuchung: Temp löschen', await fritz.del(`/budgets/${temp.id}`));
  check('Umbuchung: offene vom gelöschten Konto zurückgezogen', psql(`SELECT status FROM transfers WHERE id='${fromTemp.id}'`) === 'revoked');
  invalid('Umbuchung: vom gelöschten Konto nicht annehmbar', await ida.post(`/transfers/${fromTemp.id}/accept`, { budget_id: idaGiro.id }));
  check('Umbuchung: Ida hat keine offenen mehr', (await ida.get('/transfers')).data.incoming.length === 0);
  // Quelle archiviert, während die Umbuchung offen ist: Annahme scheitert und lehnt ab
  const late = ok('Umbuchung: Konto für Archiv', await fritz.post('/budgets', { name: 'Spaeter', type: 'solo', currency: 'EUR' }));
  const fromLate = ok('Umbuchung: von Archiv-Konto', await fritz.post('/transfers', { from_budget_id: late.id, target: 'user', to_user_id: uI.id, amount: '5', title: 'Spaet' }));
  ok('Umbuchung: Quelle archivieren', await fritz.patch(`/budgets/${late.id}`, { archived: true }));
  invalid('Umbuchung: Annahme bei archivierter Quelle', await ida.post(`/transfers/${fromLate.id}/accept`, { budget_id: idaGiro.id }));
  check('Umbuchung: dabei abgelehnt', psql(`SELECT status FROM transfers WHERE id='${fromLate.id}'`) === 'declined');
  // Zwei Berechtigte nehmen gleichzeitig an: genau einmal gebucht
  const race = ok('Umbuchung: für gleichzeitige Annahme', await gina.post('/transfers', { from_budget_id: ginaGiro.id, target: 'team', to_budget_id: kasse.id, amount: '1', title: 'Gleichzeitig' }));
  const raced = await Promise.all([fritz.post(`/transfers/${race.id}/accept`, {}), hugo.post(`/transfers/${race.id}/accept`, {})]);
  check('Umbuchung: gleichzeitig genau einmal angenommen', raced.filter((r) => r.status === 200).length === 1, raced.map((r) => r.status).join());
  check('Umbuchung: gleichzeitig genau einmal gebucht', psql(`SELECT count(*) FROM transactions WHERE transfer_id='${race.id}'`) === '2');
  // Prognose und Zinsjob laufen mit Umbuchungen
  ok('Umbuchung: Prognose mit Umbuchungen', await fritz.get(`/stats/forecast?scope=all&week_start=1&today=${dayAt(0)}`));
  try { runJob('interest.run'); check('Umbuchung: Zinsjob läuft', true); } catch (e) { check('Umbuchung: Zinsjob läuft', false, e.stderr?.toString()); }
}

// ---------- Musik (2026-11-13): Spotify ohne Einrichtung, Musik vom Server mit Schlüssel und Range
const spInfo = ok('Spotify-Status', await alice.get('/music/spotify'));
check('Spotify ohne Einrichtung nicht verbunden', spInfo.configured === false && spInfo.connected === false && spInfo.redirect_uri === 'http://127.0.0.1:18089/api/music/spotify/callback' && spInfo.redirect_problem === null, JSON.stringify(spInfo));
invalid('Spotify verbinden ohne Einrichtung', await alice.get('/music/spotify/connect'));
// Jeder meldet sich selbst an: App des Servers (Admin) oder eigene App (Benutzer), PKCE ohne Secret
invalid('Spotify-App des Servers mit ungültiger Client-ID', await admin.put('/admin/settings', { 'music.spotify_client_id': 'kurz' }));
ok('Spotify-App des Servers', await admin.put('/admin/settings', { 'music.spotify_client_id': 'a'.repeat(32) }));
check('Server-App gilt für alle', (await bob.get('/music/spotify')).data.configured === true && (await bob.get('/music/spotify')).data.server_app === true);
const spConnect = ok('Spotify-Anmeldung starten', await bob.get('/music/spotify/connect'));
const spUrl = new URL(spConnect.url);
check('Anmeldung per PKCE mit der Server-App', spUrl.origin === 'https://accounts.spotify.com' && spUrl.searchParams.get('client_id') === 'a'.repeat(32) && spUrl.searchParams.get('code_challenge_method') === 'S256' && spUrl.searchParams.get('code_challenge')?.length === 43 && spUrl.searchParams.get('redirect_uri') === spInfo.redirect_uri, spConnect.url);
invalid('Eigene App mit ungültiger Client-ID', await alice.put('/music/spotify/app', { client_id: 'x y' }));
ok('Eigene Spotify-App', await alice.put('/music/spotify/app', { client_id: 'b'.repeat(32) }));
check('Eigene App wird verwendet', new URL((await alice.get('/music/spotify/connect')).data.url).searchParams.get('client_id') === 'b'.repeat(32));
ok('Eigene App entfernen', await alice.put('/music/spotify/app', { client_id: null }));
// Suche im eingebetteten Player: nur mit Secret der Server-App; das Secret verlässt den Server nie
check('Suche ohne Secret nicht möglich', (await alice.get('/music/spotify/catalog?q=lofi')).status === 409);
invalid('Secret mit Sonderzeichen', await admin.put('/admin/music/spotify', { client_id: 'a'.repeat(32), client_secret: 'x"; DROP' }));
ok('Spotify-App mit Secret', await admin.put('/admin/music/spotify', { client_id: 'a'.repeat(32), client_secret: 'c'.repeat(32) }));
const spSettings = ok('Einstellungen ohne Secret', await admin.get('/admin/settings'));
check('Secret wird nie ausgeliefert', spSettings.spotify_secret_set === true && !('music.spotify_client_secret' in spSettings.values) && !JSON.stringify(spSettings).includes('c'.repeat(32)));
check('Secret verschlüsselt gespeichert', !psql("SELECT value::text FROM settings WHERE key='music.spotify_client_secret'").includes('c'.repeat(32)));
check('Suche verfügbar', (await carol.get('/music/spotify')).data.search === true);
check('Falsche Zugangsdaten: Fehlermeldung statt Absturz', [409].includes((await carol.get('/music/spotify/catalog?q=lofi')).status));
ok('Secret entfernen', await admin.put('/admin/music/spotify', { client_id: 'a'.repeat(32), client_secret: '' }));
check('Ohne Secret keine Suche', (await carol.get('/music/spotify')).data.search === false);
ok('Spotify-App des Servers entfernen', await admin.put('/admin/settings', { 'music.spotify_client_id': '' }));
// Empfehlungen: pflegt nur music:update (Admin), sehen alle mit music:read
denied('Benutzer pflegt keine Empfehlungen', await carol.post('/music/recommendations', { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }), [403]);
invalid('Empfehlung ohne Spotify-Link', await admin.post('/music/recommendations', { url: 'https://example.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }));
const rec1 = ok('Empfehlung mit Link', await admin.post('/music/recommendations', { url: 'https://open.spotify.com/intl-de/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x', note: 'Für alle' }));
check('Art und ID aus dem Link, Titel von Spotify oder Ersatz', rec1.kind === 'playlist' && rec1.spotify_id === '37i9dQZF1DXcBWIGoYBM5M' && rec1.title.length > 0, JSON.stringify(rec1));
invalid('Gleiche Empfehlung doppelt', await admin.post('/music/recommendations', { url: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' }));
const rec2 = ok('Zweite Empfehlung mit eigenem Titel', await admin.post('/music/recommendations', { url: 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy', title: 'Album der Woche', size: 'large' }));
check('Eigener Titel', rec2.title === 'Album der Woche');
const recList = ok('Empfehlungen für alle', await carol.get('/music/recommendations'));
check('Reihenfolge wie angelegt', recList.map((r) => r.id).join() === [rec1.id, rec2.id].join() && recList[1].size === 'large', JSON.stringify(recList));
ok('Empfehlung nach vorn', await admin.post(`/music/recommendations/${rec2.id}/move`, { dir: 'up' }));
check('Neue Reihenfolge', (await carol.get('/music/recommendations')).data.map((r) => r.id).join() === [rec2.id, rec1.id].join());
denied('Benutzer verschiebt nicht', await carol.post(`/music/recommendations/${rec2.id}/move`, { dir: 'down' }), [403]);
ok('Empfehlung ändern', await admin.patch(`/music/recommendations/${rec1.id}`, { title: 'Top Hits', note: '' }));
check('Geändert', (await carol.get('/music/recommendations')).data.some((r) => r.id === rec1.id && r.title === 'Top Hits' && r.note === ''));
denied('Benutzer löscht keine Empfehlung', await carol.del(`/music/recommendations/${rec1.id}`), [403]);
ok('Empfehlung entfernen', await admin.del(`/music/recommendations/${rec2.id}`));
check('CSP erlaubt nur den Spotify-Player als Frame', /frame-src https:\/\/open\.spotify\.com/.test((await fetch(`${BASE}/`)).headers.get('content-security-policy') || ''));
check('Ohne App wieder nicht eingerichtet', (await alice.get('/music/spotify')).data.configured === false);
check('Spotify steuern ohne Verbindung', (await alice.put('/music/spotify/player', { action: 'pause' })).status === 409);
invalid('Unbekannte Spotify-Aktion', await alice.put('/music/spotify/player', { action: 'explode' }));
invalid('Lautstärke über 100', await alice.put('/music/spotify/player', { action: 'volume', volume: 150 }));
const spBack = async (qs) => (await fetch(`${BASE}/api/music/spotify/callback${qs}`, { redirect: 'manual' })).headers.get('location') || '';
check('Spotify-Rückkehr mit fremdem state führt zur Musikseite', /#\/music\?spotify=error&reason=expired$/.test(await spBack('?state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code=x')));
check('Spotify-Rückkehr ohne Parameter erklärt den Grund', /#\/music\?spotify=error&reason=missing$/.test(await spBack('')));
check('Spotify-Rückkehr mit kaputtem state', /reason=state$/.test(await spBack('?state=kurz')));
ok('Spotify trennen ohne Verbindung', await alice.del('/music/spotify'));
denied('Musik ohne Anmeldung', await anon.get('/music/local'), [401]);
const lib = ok('Musik vom Server', await alice.get('/music/local'));
check('Bibliothek', lib.configured === true && Array.isArray(lib.tracks), JSON.stringify(lib).slice(0, 200));
const musicKey = ok('Wiedergabe-Schlüssel', await alice.post('/music/local/token')).token;
if (lib.tracks.length) {
  const tr = lib.tracks[0];
  const url = (p, t = musicKey) => `${BASE}/api/music/local/stream?${new URLSearchParams({ path: p, t })}`;
  const full = await fetch(url(tr.path));
  check('Titel streamen', full.status === 200 && /^audio\//.test(full.headers.get('content-type') || '') && Number(full.headers.get('content-length')) === tr.size, `${full.status} ${full.headers.get('content-type')}`);
  await full.arrayBuffer();
  const part = await fetch(url(tr.path), { headers: { range: 'bytes=0-99' } });
  check('Titel mit Range', part.status === 206 && (await part.arrayBuffer()).byteLength === 100 && part.headers.get('content-range') === `bytes 0-99/${tr.size}`, `${part.status} ${part.headers.get('content-range')}`);
  check('Range hinter dem Ende', (await fetch(url(tr.path), { headers: { range: `bytes=${tr.size}-` } })).status === 416);
  check('Stream ohne Schlüssel', (await fetch(`${BASE}/api/music/local/stream?path=${encodeURIComponent(tr.path)}`)).status === 400);
  check('Stream mit falschem Schlüssel', (await fetch(url(tr.path, 'x'.repeat(40)))).status === 401);
  check('Stream mit Zugriffs-Token statt Musik-Schlüssel', (await fetch(url(tr.path, alice.token.t))).status === 401);
  for (const p of ['../../etc/passwd', '/etc/passwd', '../../../app/src/main.js', 'Test Album/../../x.wav', 'nicht-da.mp3']) {
    check(`Stream ${p} abgelehnt`, (await fetch(url(p))).status === 404);
  }
} else console.log('HINWEIS: Musikordner leer, Stream-Prüfungen übersprungen (MUSIC_DIR mit Testdateien setzen)');
// Hochladen: Inhalt muss Audio sein; eigene Titel ändert und löscht der Hochladende, fremde nur mit music:delete (Admin)
const wav = (() => { const n = 4000, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; })();
const postMusic = async (who, content, name, folder) => {
  const form = new FormData();
  if (folder !== undefined) form.append('folder', folder);
  form.append('file', new Blob([content], { type: 'audio/wav' }), name);
  const res = await fetch(`${BASE}/api/music/files`, { method: 'POST', headers: { authorization: `Bearer ${who.token.t}` }, body: form });
  if (res.status >= 500) fives.push(`POST /music/files -> ${res.status}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};
const up = ok('Musik hochladen', await postMusic(bob, wav, 'Mein_Lied.wav', 'E2E Album'));
check('Titel aus dem Dateinamen, Ordner aus dem Feld', up.title === 'Mein Lied' && up.folder === 'E2E Album', JSON.stringify(up));
invalid('HTML als Musik', await postMusic(bob, Buffer.from('<html><script>alert(1)</script></html>'), 'boese.mp3', 'X'));
invalid('Leere Datei', await postMusic(bob, Buffer.alloc(0), 'leer.mp3', 'X'));
check('Ohne Ordner landet es in „Hochgeladen“', (ok('Hochladen ohne Ordner', await postMusic(alice, wav, 'zweites.wav'))).folder === 'Hochgeladen');
const libUp = ok('Bibliothek mit Uploads', await carol.get('/music/local'));
const upRow = libUp.tracks.find((t) => t.id === up.id);
check('Upload für alle sichtbar, ändern nur der Hochladende', upRow?.src === 'upload' && upRow.can_edit === false && upRow.uploaded_by_name && libUp.can_upload === true, JSON.stringify(upRow));
const upStream = await fetch(`${BASE}/api/music/local/stream?${new URLSearchParams({ id: up.id, t: musicKey })}`);
check('Hochgeladenen Titel streamen', upStream.status === 200 && upStream.headers.get('content-type') === 'audio/wav' && (await upStream.arrayBuffer()).byteLength === wav.length, `${upStream.status} ${upStream.headers.get('content-type')}`);
check('Stream mit path und id zugleich abgelehnt', (await fetch(`${BASE}/api/music/local/stream?${new URLSearchParams({ id: up.id, path: 'a.mp3', t: musicKey })}`)).status === 400);
denied('Fremder ändert den Titel nicht', await carol.patch(`/music/files/${up.id}`, { title: 'Weg' }), [403]);
denied('Fremder löscht den Titel nicht', await carol.del(`/music/files/${up.id}`), [403]);
ok('Eigenen Titel umbenennen', await bob.patch(`/music/files/${up.id}`, { title: 'Neuer Name', folder: 'E2E Album 2' }));
check('Umbenannt', (await bob.get('/music/local')).data.tracks.some((t) => t.id === up.id && t.title === 'Neuer Name' && t.folder === 'E2E Album 2' && t.can_edit));
const upKey = psql(`SELECT storage_key FROM music_files WHERE id='${up.id}'`);
const musicFileExists = (k) => { try { execFileSync('docker', ['exec', `${project}-api-1`, 'test', '-f', `/data/uploads/music/${k}`]); return true; } catch { return false; } };
check('Datei im Upload-Volume', musicFileExists(upKey));
ok('Admin löscht fremden Titel', await admin.del(`/music/files/${up.id}`));
check('Datei nach dem Löschen entfernt', !musicFileExists(upKey));
check('Gelöschter Titel nicht mehr abspielbar', (await fetch(`${BASE}/api/music/local/stream?${new URLSearchParams({ id: up.id, t: musicKey })}`)).status === 404);
check('Audit für Uploads', Number(psql("SELECT count(*) FROM audit_log WHERE action LIKE 'music.file_%'")) >= 3);

// ---------- Blitzer (2026-11-13): systemweit über speedcam:*, Standorte mit je einem Bild (Rechnungen entfallen)
const camNorth = ok('Blitzer-Standort anlegen', await alice.post('/speed-cameras', { name: 'E2E Highway Nord', location: 'Route 68', kind: 'fixed', speed_limit: 120 }));
invalid('Standortname doppelt', await bob.post('/speed-cameras', { name: 'e2e highway nord', speed_limit: 50 }));
invalid('Standort ohne Tempo', await bob.post('/speed-cameras', { name: 'Ohne' }));
invalid('Standort mit 0 km/h', await bob.post('/speed-cameras', { name: 'Null', speed_limit: 0 }));
invalid('Unbekannte Art', await bob.post('/speed-cameras', { name: 'X', speed_limit: 30, kind: 'laser' }));
const camMobile = ok('Mobiler Standort', await bob.post('/speed-cameras', { name: 'E2E Mobil', kind: 'mobile', speed_limit: 50 }));
check('Rechnungen gibt es nicht mehr', (await alice.get('/speed-tickets')).status === 404);
const camPhoto = async (who, id, content, name, type) => {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${BASE}/api/speed-cameras/${id}/photo`, { method: 'POST', headers: { authorization: `Bearer ${who.token.t}` }, body: form });
  if (res.status >= 500) fives.push(`POST /speed-cameras/:id/photo -> ${res.status}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};
const camPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
invalid('Kein Bild als Standortbild', await camPhoto(alice, camNorth.id, Buffer.from('%PDF-1.4'), 'x.pdf', 'application/pdf'));
invalid('Falscher Inhalt als PNG', await camPhoto(alice, camNorth.id, Buffer.from('<html>'), 'x.png', 'image/png'));
ok('Bild zum Standort', await camPhoto(alice, camNorth.id, camPng, 'nord.png', 'image/png'));
check('Standort hat Bild', (await carol.get('/speed-cameras')).data.find((c) => c.id === camNorth.id)?.has_photo === true);
const camImg = await carol.raw(`/speed-cameras/${camNorth.id}/photo`);
check('Bild für alle mit Leserecht', camImg.status === 200 && camImg.headers.get('content-type') === 'image/png' && camImg.buf.equals(camPng), String(camImg.status));
const camKey1 = psql(`SELECT photo_key FROM speed_cameras WHERE id='${camNorth.id}'`);
ok('Bild ersetzen', await camPhoto(bob, camNorth.id, camPng, 'neu.png', 'image/png'));
const camKey2 = psql(`SELECT photo_key FROM speed_cameras WHERE id='${camNorth.id}'`);
check('Altes Bild beim Ersetzen gelöscht', camKey1 !== camKey2 && !uploadExists(camKey1) && uploadExists(camKey2));
ok('Standort ändern', await bob.patch(`/speed-cameras/${camNorth.id}`, { speed_limit: 100, active: false, note: 'Baustelle' }));
check('Geändert und abgeschaltet', (await alice.get('/speed-cameras')).data.some((c) => c.id === camNorth.id && c.speed_limit === 100 && !c.active && c.note === 'Baustelle'));
ok('Bild entfernen', await bob.del(`/speed-cameras/${camNorth.id}/photo`));
check('Bild entfernt', !uploadExists(camKey2) && (await alice.raw(`/speed-cameras/${camNorth.id}/photo`)).status === 404);
invalid('Bild entfernen ohne Bild', await bob.del(`/speed-cameras/${camNorth.id}/photo`));
ok('Bild für den Mobil-Standort', await camPhoto(bob, camMobile.id, camPng, 'mobil.png', 'image/png'));
const camKey3 = psql(`SELECT photo_key FROM speed_cameras WHERE id='${camMobile.id}'`);
ok('Standort mit Bild löschen', await alice.del(`/speed-cameras/${camMobile.id}`));
check('Bild geht mit dem Standort', !uploadExists(camKey3));
check('Gelöschter Standort weg', (await alice.raw(`/speed-cameras/${camMobile.id}/photo`)).status === 404);
check('Audit für Blitzer', Number(psql("SELECT count(*) FROM audit_log WHERE action LIKE 'speedcam.%'")) >= 7);
// Ohne speedcam:* und music:read kein Zugriff (Dave kurz nur Personen lesen)
const noCamRole = ok('Rolle ohne Blitzer und Musik', await admin.post('/admin/roles', { name: 'Ohne Blitzer', description: '', permissions: ['person:read'], data_scope: 'own' }));
const daveMusicKey = (await dave.post('/music/local/token')).data.token;
ok('Dave ohne Blitzer', await admin.patch(`/admin/users/${uD.id}`, { role_ids: [noCamRole.id] }));
denied('Blitzer ohne Recht', await dave.get('/speed-cameras'), [403]);
denied('Standortbild ohne Recht', await dave.raw(`/speed-cameras/${camNorth.id}/photo`), [403]);
denied('Standort ohne Recht', await dave.post('/speed-cameras', { name: 'X', speed_limit: 30 }), [403]);
denied('Musik ohne Recht', await dave.get('/music/local'), [403]);
denied('Hochladen ohne Recht', await postMusic(dave, wav, 'x.wav', 'X'), [403]);
if (lib.tracks.length) check('Alter Musik-Schlüssel ohne Recht', (await fetch(`${BASE}/api/music/local/stream?${new URLSearchParams({ path: lib.tracks[0].path, t: daveMusicKey })}`)).status === 403);
ok('Dave wieder User', await admin.patch(`/admin/users/${uD.id}`, { role_ids: [userRole.id] }));
ok('Rolle löschen', await admin.del(`/admin/roles/${noCamRole.id}`));

// ---------- Pinnwand, Umfragen, Abwesenheiten, Discord, globale Suche (2026-11-13)
// Organisation „E2E Team“: Alice Inhaberin, Bob Mitglied (Pinnwand lesen), Carol Leserin, Dave fremd
const orgTeams = ok('Organisationen je Funktion', await bob.get('/org-teams?module=notices'));
check('Organisation mit Stufe', orgTeams.some((t) => t.id === team.id && t.level === 2), JSON.stringify(orgTeams));
check('Fremder sieht keine Organisation', (await dave.get('/org-teams?module=notices')).data.every((t) => t.id !== team.id));
const teamFull = (await alice.get('/teams')).data.find((t) => t.id === team.id);
const leadRank = teamFull.ranks.reduce((a, r) => (r.position > a.position ? r : a));
const nAll = ok('Ankündigung an alle', await alice.post('/notices', { team_id: team.id, title: 'Dienstbesprechung', body: 'Freitag **20 Uhr**', pinned: true }));
check('Empfänger benachrichtigt', nAll.recipients >= 2, JSON.stringify(nAll));
check('Glocke bei Bob', (await bob.get('/notifications')).data.items.some((n) => n.kind === 'notice' && n.title.includes('Dienstbesprechung')));
denied('Mitglied schreibt keine Ankündigung', await bob.post('/notices', { team_id: team.id, title: 'x' }), [403]);
denied('Fremder liest die Pinnwand nicht', await dave.get(`/notices?team_id=${team.id}`), [404]);
const nLead = ok('Ankündigung nur an die Leitung', await alice.post('/notices', { team_id: team.id, title: 'Nur Leitung', rank_ids: [leadRank.id] }));
const bobNotices = ok('Bob liest die Pinnwand', await bob.get(`/notices?team_id=${team.id}`));
check('Bob sieht „an alle“, nicht „nur Leitung“', bobNotices.some((n) => n.id === nAll.id && !n.read_at && n.read_count === undefined) && !bobNotices.some((n) => n.id === nLead.id), JSON.stringify(bobNotices.map((n) => n.title)));
denied('Gelesen für unsichtbare Ankündigung', await carol.post(`/notices/${nLead.id}/read`), [404]);
invalid('Fremder Rang als Ziel', await alice.post('/notices', { team_id: team.id, title: 'x', rank_ids: ['00000000-0000-0000-0000-000000000000'] }));
ok('Bob hat gelesen', await bob.post(`/notices/${nAll.id}/read`));
const reads = ok('Gelesen von', await alice.get(`/notices/${nAll.id}/reads`));
check('Gelesen von nennt Bob mit Zeit, Carol ohne', reads.some((r) => r.name === 'bob' && r.read_at) && reads.some((r) => r.name === 'carol' && !r.read_at), JSON.stringify(reads));
denied('Mitglied sieht „gelesen von“ nicht', await bob.get(`/notices/${nAll.id}/reads`), [403]);
denied('Mitglied ändert keine Ankündigung', await bob.patch(`/notices/${nAll.id}`, { title: 'y' }), [403]);
ok('Ankündigung ändern', await alice.patch(`/notices/${nAll.id}`, { title: 'Dienstbesprechung (neu)' }));
check('Änderung ohne Felder zu verlieren', (await carol.get(`/notices?team_id=${team.id}`)).data.some((n) => n.id === nAll.id && n.title === 'Dienstbesprechung (neu)' && n.pinned && n.body.includes('20 Uhr')));
ok('Ankündigung löschen', await alice.del(`/notices/${nLead.id}`));
// Umfragen
invalid('Umfrage mit einer Antwort', await alice.post('/polls', { team_id: team.id, question: 'Q', options: ['nur eine'] }));
invalid('Umfrage mit Ende in der Vergangenheit', await alice.post('/polls', { team_id: team.id, question: 'Q', options: ['a', 'b'], closes_at: '2020-01-01T00:00:00Z' }));
const pollA = ok('Anonyme Umfrage', await alice.post('/polls', { team_id: team.id, question: 'Wann treffen?', options: ['Freitag', 'Samstag'], anonymous: true }));
const pollN = ok('Namentliche Umfrage mit mehreren Antworten', await alice.post('/polls', { team_id: team.id, question: 'Welche Fahrzeuge?', options: ['Streife', 'Motorrad', 'Heli'], multiple: true }));
const pollsCarol = ok('Umfragen lesen', await carol.get(`/polls?team_id=${team.id}`));
const pa = pollsCarol.find((p) => p.id === pollA.id);
check('Ergebnis erst nach der eigenen Stimme', pa && pa.results === null && pa.can_vote, JSON.stringify(pa));
invalid('Zwei Antworten bei Einzelwahl', await carol.post(`/polls/${pollA.id}/vote`, { option_ids: pa.options.map((o) => o.id) }));
invalid('Unbekannte Antwort', await carol.post(`/polls/${pollA.id}/vote`, { option_ids: ['xyz'] }));
ok('Carol stimmt ab', await carol.post(`/polls/${pollA.id}/vote`, { option_ids: [pa.options[0].id] }));
ok('Bob stimmt ab', await bob.post(`/polls/${pollA.id}/vote`, { option_ids: [pa.options[0].id] }));
ok('Bob ändert seine Stimme', await bob.post(`/polls/${pollA.id}/vote`, { option_ids: [pa.options[1].id] }));
const paAfter = (await carol.get(`/polls?team_id=${team.id}`)).data.find((p) => p.id === pollA.id);
check('Anonym: Zahlen ohne Namen', paAfter.voters === 2 && paAfter.results.every((r) => r.count === 1 && r.names === undefined), JSON.stringify(paAfter.results));
const pn = (await bob.get(`/polls?team_id=${team.id}`)).data.find((p) => p.id === pollN.id);
ok('Mehrere Antworten', await bob.post(`/polls/${pollN.id}/vote`, { option_ids: [pn.options[0].id, pn.options[2].id] }));
const pnAfter = (await alice.get(`/polls?team_id=${team.id}`)).data.find((p) => p.id === pollN.id);
check('Namentlich: Namen je Antwort', pnAfter.results[0].names.includes('bob') && pnAfter.results[2].names.includes('bob') && pnAfter.results[1].count === 0, JSON.stringify(pnAfter.results));
denied('Fremder stimmt nicht ab', await dave.post(`/polls/${pollA.id}/vote`, { option_ids: [pa.options[0].id] }), [404]);
denied('Mitglied beendet keine Umfrage', await bob.post(`/polls/${pollA.id}/close`), [403]);
ok('Umfrage beenden', await alice.post(`/polls/${pollA.id}/close`));
invalid('Nach dem Ende keine Stimme', await carol.post(`/polls/${pollA.id}/vote`, { option_ids: [pa.options[1].id] }));
ok('Umfrage löschen', await alice.del(`/polls/${pollN.id}`));
// Abwesenheiten: eigene meldet jedes Mitglied, Leserin sieht nur ihre eigenen
const absBob = ok('Eigene Abwesenheit', await bob.post('/absences', { team_id: team.id, kind: 'vacation', starts_on: dayAt(1), ends_on: dayAt(5), note: 'Urlaub' }));
invalid('Ende vor Beginn', await bob.post('/absences', { team_id: team.id, kind: 'sick', starts_on: dayAt(3), ends_on: dayAt(1) }));
const uCarolId = (await carol.get('/me')).data.user.id;
denied('Mitglied trägt nicht für andere ein', await bob.post('/absences', { team_id: team.id, user_id: uCarolId, kind: 'sick', starts_on: dayAt(0), ends_on: dayAt(0) }), [403]);
const absCarol = ok('Leitung trägt für Carol ein', await alice.post('/absences', { team_id: team.id, user_id: uCarolId, kind: 'sick', starts_on: dayAt(0), ends_on: dayAt(1) }));
const absCarolView = ok('Carol sieht Abwesenheiten', await carol.get(`/absences?team_id=${team.id}`));
check('Ohne Leserecht nur die eigenen', absCarolView.level === 0 && absCarolView.items.length === 1 && absCarolView.items[0].id === absCarol.id, JSON.stringify(absCarolView));
check('Mitglied sieht alle', (await bob.get(`/absences?team_id=${team.id}`)).data.items.length >= 2);
check('Leitung benachrichtigt', JSON.stringify((await alice.get('/notifications')).data).includes('abwesend'));
denied('Fremde Abwesenheit ändern', await carol.patch(`/absences/${absBob.id}`, { note: 'x' }), [404]);
denied('Mitglied ändert fremde nicht', await bob.patch(`/absences/${absCarol.id}`, { note: 'x' }), [403]);
ok('Eigene ändern', await bob.patch(`/absences/${absBob.id}`, { ends_on: dayAt(6) }));
ok('Eigene löschen', await bob.del(`/absences/${absBob.id}`));
denied('Fremder sieht keine Abwesenheiten', await dave.get(`/absences?team_id=${team.id}`), [404]);
denied('Mitgliederliste ohne Stufe 3', await bob.get(`/org-members?team_id=${team.id}&module=absences`), [403]);
check('Mitgliederliste für die Leitung', (await alice.get(`/org-members?team_id=${team.id}&module=absences`)).data.some((m) => m.name === 'carol'));
// Discord
denied('Mitglied verwaltet Discord nicht', await bob.get(`/teams/${team.id}/discord`), [403]);
invalid('Kein Discord-Webhook', await alice.put(`/teams/${team.id}/discord`, { webhook_url: 'https://example.com/hook', events: ['notice'] }));
invalid('Unbekanntes Ereignis', await alice.put(`/teams/${team.id}/discord`, { webhook_url: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123', events: ['boom'] }));
ok('Discord speichern', await alice.put(`/teams/${team.id}/discord`, { webhook_url: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123', events: ['notice', 'warrant'] }));
const dc = ok('Discord lesen', await alice.get(`/teams/${team.id}/discord`));
check('Webhook nur als Endung, Ereignisse gespeichert', dc.configured && dc.webhook_hint === '…yz0123' && !JSON.stringify(dc).includes('123456789012345678') && dc.events.join() === 'notice,warrant', JSON.stringify(dc));
check('Webhook verschlüsselt gespeichert', !psql(`SELECT webhook_enc FROM team_discord WHERE team_id='${team.id}'`).includes('discord.com'));
ok('Ereignisse ändern ohne Webhook', await alice.put(`/teams/${team.id}/discord`, { events: ['notice'] }));
ok('Ankündigung mit Discord (Fehler bei Discord stört nicht)', await alice.post('/notices', { team_id: team.id, title: 'Mit Discord' }));
invalid('Test mit ungültigem Webhook', await alice.post(`/teams/${team.id}/discord/test`));
ok('Discord entfernen', await alice.put(`/teams/${team.id}/discord`, { webhook_url: '', events: [] }));
check('Entfernt', (await alice.get(`/teams/${team.id}/discord`)).data.configured === false);
// Globale Suche: nur, was man sehen darf
invalid('Suche mit einem Zeichen', await alice.get('/search?q=a'));
ok('Private Notiz', await alice.post('/notes', { title: 'Zebrastreifen-Plan', body: 'geheim' }));
const sAlice = ok('Suche', await alice.get('/search?q=zebrastreifen'));
check('Eigene Notiz gefunden', sAlice.results.some((r) => r.type === 'Notiz' && r.label === 'Zebrastreifen-Plan'), JSON.stringify(sAlice));
check('Fremde private Notiz nicht', !(await dave.get('/search?q=zebrastreifen')).data.results.length);
check('Person gefunden', (await alice.get('/search?q=Muster')).data.results.some((r) => r.type === 'Person' && r.link.startsWith('#/casefiles?person=')));
check('Ankündigung gefunden, Fremder nicht', (await carol.get('/search?q=Dienstbesprechung')).data.results.some((r) => r.type === 'Ankündigung') && !(await dave.get('/search?q=Dienstbesprechung')).data.results.some((r) => r.type === 'Ankündigung'));
check('Platzhalter werden nicht ausgewertet', (await alice.get('/search?q=%25%25')).status === 200);

// ---------- Dienstplan, Bewerbungen, Personalakte, Lager (2026-11-13, Block B)
const tpl = ok('Vorlagen (beim ersten Mal Früh, Spät, Nacht)', await bob.get(`/shift-templates?team_id=${team.id}`));
check('Drei Standardvorlagen', tpl.map((t) => t.name).join() === 'Früh,Spät,Nacht', JSON.stringify(tpl.map((t) => t.name)));
denied('Mitglied plant keine Schichten', await bob.post('/shifts', { team_id: team.id, from: dayAt(1), to: dayAt(2), template_ids: [tpl[0].id] }), [403]);
denied('Fremder sieht keinen Dienstplan', await dave.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`), [404]);
const planned = ok('Zwei Tage aus allen Vorlagen', await alice.post('/shifts', { team_id: team.id, from: dayAt(1), to: dayAt(2), template_ids: tpl.map((t) => t.id) }));
check('Sechs Schichten', planned.created === 6, JSON.stringify(planned));
check('Keine doppelten Schichten', (ok('Gleich noch einmal', await alice.post('/shifts', { team_id: team.id, from: dayAt(1), to: dayAt(2), template_ids: tpl.map((t) => t.id) }))).created === 0);
invalid('Mehr als 31 Tage', await alice.post('/shifts', { team_id: team.id, from: dayAt(1), to: dayAt(40), template_ids: [tpl[0].id] }));
let week = ok('Woche lesen', await bob.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`));
const night = week.shifts.find((s) => s.title === 'Nacht');
check('Nachtschicht dauert 8 Stunden über Mitternacht', night && (Date.parse(night.ends_at) - Date.parse(night.starts_at)) === 8 * 3600_000, JSON.stringify(night));
const earlyShift = week.shifts.find((s) => s.title === 'Früh');
const lateShift = week.shifts.find((s) => s.title === 'Spät');
check('Freie Plätze', earlyShift.free === 2 && earlyShift.mine === null);
ok('Bob trägt sich ein', await bob.post(`/shifts/${earlyShift.id}/join`));
invalid('Doppelt eintragen', await bob.post(`/shifts/${earlyShift.id}/join`));
ok('Carol trägt sich ein', await carol.post(`/shifts/${earlyShift.id}/join`));
invalid('Schicht voll', await alice.post(`/shifts/${earlyShift.id}/join`));
denied('Fremder trägt sich nicht ein', await dave.post(`/shifts/${earlyShift.id}/join`), [404]);
invalid('Nicht-Mitglied einteilen', await alice.post(`/shifts/${lateShift.id}/assign`, { user_id: uD.id }));
denied('Mitglied teilt nicht ein', await bob.post(`/shifts/${lateShift.id}/assign`, { user_id: uC.id }), [403]);
ok('Leitung teilt Bob ein', await alice.post(`/shifts/${lateShift.id}/assign`, { user_id: uB.id }));
check('Bob bekommt eine Glocke', (await bob.get('/notifications')).data.items.some((n) => n.kind === 'shift' && n.title.includes('eingeteilt')));
week = (await bob.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`)).data;
const bobLate = week.shifts.find((s) => s.id === lateShift.id).mine;
denied('Fremde Schicht nicht anbieten', await carol.post(`/shift-assignments/${bobLate.id}/offer`, {}), [403]);
ok('Bob bietet zum Tausch an', await bob.post(`/shift-assignments/${bobLate.id}/offer`, { note: 'Termin' }));
invalid('Eigene Schicht nicht übernehmen', await bob.post(`/shift-assignments/${bobLate.id}/take`));
ok('Carol übernimmt', await carol.post(`/shift-assignments/${bobLate.id}/take`));
invalid('Zweites Übernehmen', await alice.post(`/shift-assignments/${bobLate.id}/take`));
check('Bob erfährt es', (await bob.get('/notifications')).data.items.some((n) => n.kind === 'shift' && n.title.includes('übernommen')));
week = (await carol.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`)).data;
const carolLate = week.shifts.find((s) => s.id === lateShift.id);
check('Jetzt Carol eingeteilt', carolLate.mine?.status === 'assigned' && !carolLate.assignments.some((a) => a.user_id === uB.id));
ok('Carol meldet sich krank', await carol.post(`/shift-assignments/${carolLate.mine.id}/sick`));
const lateAfter = (await alice.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`)).data.shifts.find((s) => s.id === lateShift.id);
check('Krank gibt den Platz frei', lateAfter.free === 2 && lateAfter.assignments.some((a) => a.status === 'sick'));
check('Planung bekommt die Krankmeldung', (await alice.get('/notifications')).data.items.some((n) => n.kind === 'shift' && n.title.includes('Krankmeldung')));
ok('Carol trägt sich nach Genesung wieder ein', await carol.post(`/shifts/${lateShift.id}/join`));
const bobEarly = (await bob.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`)).data.shifts.find((s) => s.id === earlyShift.id).mine;
ok('Bob trägt sich aus', await bob.del(`/shift-assignments/${bobEarly.id}`));
const now = ok('Im Dienst', await carol.get(`/shifts/now?team_id=${team.id}`));
check('Im Dienst liefert Schichten und Eingestempelte', Array.isArray(now.shifts) && Array.isArray(now.clocked));
denied('Mitglied löscht keine Schicht', await bob.del(`/shifts/${earlyShift.id}`), [403]);
ok('Schicht löschen', await alice.del(`/shifts/${earlyShift.id}`));
// Bewerbungen: pflegen Mitglieder; Annahme macht einen verknüpften Benutzer zum Mitglied
denied('Mitglied ohne Recht sieht keine Bewerbungen', await bob.get(`/applications?team_id=${team.id}`), [403]);
const uF = await mk('frieda');
const ranksNow = (await alice.get('/teams')).data.find((t) => t.id === team.id).ranks;
const rkMember = ranksNow.find((r) => r.name === 'Mitglied'), rkReader = ranksNow.find((r) => r.name === 'Leser');
const appF = ok('Bewerbung anlegen', await alice.post('/applications', { team_id: team.id, name: 'Frieda Neu', contact: 'Discord frieda#1', user_id: uF.id, status: 'interview', interview_at: new Date(Date.now() + 86400000).toISOString(), body: 'Motiviert' }));
const appX = ok('Bewerbung ohne Konto', await alice.post('/applications', { team_id: team.id, name: 'Xaver Extern' }));
invalid('Fremder Rang', await alice.post('/applications', { team_id: team.id, name: 'X', rank_id: '00000000-0000-0000-0000-000000000000' }));
ok('Notiz zur Bewerbung', await alice.post(`/applications/${appF.id}/notes`, { body: 'Gespräch war gut' }));
const appDetail = ok('Bewerbung lesen', await alice.get(`/applications/${appF.id}`));
check('Notiz und Konto', appDetail.notes.length === 1 && appDetail.user_id === uF.id);
invalid('Annehmen ohne Rang', await alice.post(`/applications/${appF.id}/decide`, { decision: 'accepted' }));
const decided = ok('Annehmen mit Rang', await alice.post(`/applications/${appF.id}/decide`, { decision: 'accepted', rank_id: rkMember.id, note: 'Willkommen' }));
check('Jetzt Mitglied', decided.member?.rank === 'Mitglied' && psql(`SELECT count(*) FROM team_members WHERE team_id='${team.id}' AND user_id='${uF.id}'`) === '1');
check('Eintrag „Eingestellt“ in der Personalakte', psql(`SELECT kind FROM personnel_entries WHERE user_id='${uF.id}'`) === 'hired');
invalid('Entschiedene Bewerbung nicht ändern', await alice.patch(`/applications/${appF.id}`, { name: 'Y' }));
invalid('Nicht zweimal entscheiden', await alice.post(`/applications/${appF.id}/decide`, { decision: 'rejected' }));
ok('Ohne Konto annehmen setzt nur den Status', await alice.post(`/applications/${appX.id}/decide`, { decision: 'rejected' }));
check('Abgelehnt', (await alice.get(`/applications?team_id=${team.id}&status=rejected`)).data.items.some((a) => a.id === appX.id));
ok('Bewerbung löschen', await alice.del(`/applications/${appX.id}`));
// Personalakte: eigene sieht jedes Mitglied, Rang ändern mit den Regeln der Organisation
const pBob = ok('Bob sieht die Personalakte', await bob.get(`/personnel?team_id=${team.id}`));
check('Ohne Recht nur die eigene Zeile', pBob.level === 0 && pBob.members.length === 1 && pBob.members[0].user_id === uB.id, JSON.stringify(pBob));
check('Leitung sieht alle', (await alice.get(`/personnel?team_id=${team.id}`)).data.members.length >= 4);
denied('Fremde Personalakte ohne Recht', await bob.get(`/personnel/${uC.id}?team_id=${team.id}`), [403]);
denied('Mitglied schreibt nicht in Personalakten', await bob.post(`/personnel/${uC.id}/entries`, { team_id: team.id, kind: 'commendation' }), [403]);
const prom = ok('Beförderung mit Rang', await alice.post(`/personnel/${uC.id}/entries`, { team_id: team.id, kind: 'promotion', rank_id: rkMember.id, body: 'Gute Arbeit' }));
check('Rang geändert, Eintrag mit vorher/nachher', prom.rank?.from === 'Leser' && prom.rank?.to === 'Mitglied' && psql(`SELECT r.name FROM team_members tm JOIN team_ranks r ON r.id=tm.rank_id WHERE tm.team_id='${team.id}' AND tm.user_id='${uC.id}'`) === 'Mitglied');
ok('Verwarnung', await alice.post(`/personnel/${uC.id}/entries`, { team_id: team.id, kind: 'warning', title: 'Zu spät', body: 'Dreimal' }));
const carolRecord = ok('Carol liest ihre eigene Akte', await carol.get(`/personnel/${uC.id}?team_id=${team.id}`));
check('Eigene Einträge', carolRecord.entries.length === 2 && carolRecord.entries.some((e) => e.kind === 'warning'));
check('Carol bekommt eine Glocke', (await carol.get('/notifications')).data.items.some((n) => n.kind === 'personnel'));
ok('Zurück zur Leserin', await alice.post(`/personnel/${uC.id}/entries`, { team_id: team.id, kind: 'demotion', rank_id: rkReader.id }));
denied('Eigenen Rang nicht ändern', await alice.post(`/personnel/${uA.id}/entries`, { team_id: team.id, kind: 'promotion', rank_id: rkMember.id }), [403]);
denied('Mitglied löscht keine Einträge', await carol.del(`/personnel-entries/${carolRecord.entries[0].id}`), [403, 404]);
ok('Eintrag löschen', await alice.del(`/personnel-entries/${carolRecord.entries.find((e) => e.kind === 'warning').id}`));
// Lager
const eq = ok('Drei Funkgeräte', await alice.post('/equipment', { team_id: team.id, name: 'Funkgerät', category: 'Funk', serial: 'FUNK-', count: 3 }));
check('Fortlaufende Seriennummern', eq.ids.length === 3 && psql(`SELECT string_agg(serial, ',' ORDER BY serial) FROM equipment_items WHERE team_id='${team.id}'`) === 'FUNK-1,FUNK-2,FUNK-3');
invalid('Seriennummer doppelt', await alice.post('/equipment', { team_id: team.id, name: 'X', serial: 'funk-1' }));
const eqCarol = ok('Leserin sieht das Lager', await carol.get(`/equipment?team_id=${team.id}`));
check('Drei Stück im Lager', eqCarol.items.length === 3 && eqCarol.items.every((i) => i.status === 'available'));
denied('Fremder sieht kein Lager', await dave.get(`/equipment?team_id=${team.id}`), [404]);
denied('Mitglied gibt nicht aus', await bob.post(`/equipment/${eq.ids[0]}/issue`, { user_id: uB.id }), [403]);
invalid('An Nicht-Mitglied ausgeben', await alice.post(`/equipment/${eq.ids[0]}/issue`, { user_id: uD.id }));
ok('An Bob ausgeben', await alice.post(`/equipment/${eq.ids[0]}/issue`, { user_id: uB.id, due_on: dayAt(7) }));
invalid('Nicht doppelt ausgeben', await alice.post(`/equipment/${eq.ids[0]}/issue`, { user_id: uC.id }));
check('Bob sieht seine Ausrüstung', (await bob.get(`/equipment?team_id=${team.id}`)).data.items.some((i) => i.id === eq.ids[0] && i.holder_id === uB.id));
invalid('Ausgegebenes nicht löschen', await alice.del(`/equipment/${eq.ids[0]}`));
ok('Zurück als verloren', await alice.post(`/equipment/${eq.ids[0]}/return`, { status: 'lost', note: 'Im Einsatz verloren' }));
const hist = ok('Verlauf', await carol.get(`/equipment/${eq.ids[0]}/history`));
check('Verlauf mit Rückgabe', hist.length === 1 && hist[0].returned_at && hist[0].return_note === 'Im Einsatz verloren');
denied('Mitglied löscht nicht', await bob.del(`/equipment/${eq.ids[1]}`), [403]);
ok('Stück löschen', await alice.del(`/equipment/${eq.ids[1]}`));

// ---------- Einsätze & Funk (2026-11-13, Block C); Fahndungsboard und Bußgeldrechner nutzen vorhandene Schnittstellen
denied('Fremder sieht keine Lage', await dave.get(`/dispatch?team_id=${team.id}`), [404]);
denied('Mitglied legt keine Einheit an', await bob.post('/dispatch-units', { team_id: team.id, callsign: 'X' }), [403]);
const adam = ok('Einheit mit Besatzung', await alice.post('/dispatch-units', { team_id: team.id, callsign: 'Adam-12', kind: 'Streife', crew: [uB.id] }));
const rtw = ok('Zweite Einheit', await alice.post('/dispatch-units', { team_id: team.id, callsign: 'RTW 1', kind: 'RTW', crew: [uC.id] }));
invalid('Rufname doppelt', await alice.post('/dispatch-units', { team_id: team.id, callsign: 'adam-12' }));
invalid('Besatzung ohne Mitgliedschaft', await alice.post('/dispatch-units', { team_id: team.id, callsign: 'Z', crew: [uD.id] }));
const inc1 = ok('Einsatz mit Einheit', await bob.post('/incidents', { team_id: team.id, title: 'VU mit Verletzten', location: 'Route 68', priority: 'high', unit_ids: [adam.id] }));
check('Einsatznummer', /^E-\d{4}-\d{4,}$/.test(inc1.number), inc1.number);
let lage = ok('Lage', await carol.get(`/dispatch?team_id=${team.id}`));
check('Einheit im Einsatz mit Status 3', lage.units.find((u) => u.id === adam.id)?.status === 3 && lage.units.find((u) => u.id === adam.id).incident_number === inc1.number, JSON.stringify(lage.units));
const inc2 = ok('Zweiter Einsatz', await bob.post('/incidents', { team_id: team.id, title: 'Ruhestörung' }));
invalid('Einheit nicht in zwei Einsätzen', await bob.post(`/incidents/${inc2.id}/units`, { unit_ids: [adam.id] }));
denied('Leserin setzt fremden Status nicht', await carol.put(`/dispatch-units/${adam.id}/status`, { status: 4 }), [403]);
ok('Besatzung setzt eigenen Status', await carol.put(`/dispatch-units/${rtw.id}/status`, { status: 1, note: 'frei' }));
invalid('Status 7 gibt es nicht', await bob.put(`/dispatch-units/${adam.id}/status`, { status: 7 }));
ok('Status 4 am Einsatzort', await bob.put(`/dispatch-units/${adam.id}/status`, { status: 4 }));
ok('Lagemeldung', await bob.post('/dispatch-log', { team_id: team.id, incident_id: inc1.id, text: 'Zwei Verletzte, RTW nachgefordert' }));
denied('Leserin schreibt nicht ins Funkbuch', await carol.post('/dispatch-log', { team_id: team.id, text: 'x' }), [403]);
ok('RTW nachalarmieren', await bob.post(`/incidents/${inc1.id}/units`, { unit_ids: [rtw.id] }));
const incDetail = ok('Einsatz lesen', await carol.get(`/incidents/${inc1.id}`));
check('Verlauf mit Status und Meldung', incDetail.entries.some((e) => e.kind === 'status' && e.status === 4) && incDetail.entries.some((e) => e.text.includes('RTW nachgefordert')) && incDetail.units.length === 2, JSON.stringify(incDetail.entries.map((e) => e.text)));
ok('RTW freigeben', await bob.del(`/incidents/${inc1.id}/units/${rtw.id}`));
check('Freigegeben heißt Status 1', (await bob.get(`/dispatch?team_id=${team.id}`)).data.units.find((u) => u.id === rtw.id).status === 1);
const funkbuch = ok('Funkbuch', await carol.get(`/dispatch-log?team_id=${team.id}`));
check('Funkbuch mit Statuswechseln', funkbuch.filter((e) => e.kind === 'status').length >= 4);
invalid('Laufenden Einsatz nicht löschen', await alice.del(`/incidents/${inc1.id}`));
ok('Einsatz abschließen', await bob.post(`/incidents/${inc1.id}/close`, { note: 'Übergabe an Krankenhaus' }));
check('Einheiten wieder frei', (await bob.get(`/dispatch?team_id=${team.id}`)).data.units.find((u) => u.id === adam.id).status === 1);
invalid('Nicht zweimal abschließen', await bob.post(`/incidents/${inc1.id}/close`, {}));
const incFile = ok('Fallakte der Organisation', await alice.post('/case-files', { team_id: team.id, title: 'VU Route 68' }));
denied('Leserin übernimmt nicht in die Akte', await carol.post(`/incidents/${inc1.id}/case-file`, { case_file_id: incFile.id }), [403]);
const linked = ok('In die Fallakte übernehmen', await bob.post(`/incidents/${inc1.id}/case-file`, { case_file_id: incFile.id }));
check('Eintrag „Einsatz“ mit Verlauf', linked.file_number === incFile.file_number && psql(`SELECT count(*) FROM case_file_entries WHERE case_file_id='${incFile.id}' AND kind='Einsatz' AND body LIKE '%RTW nachgefordert%'`) === '1');
check('Einsatz kennt die Akte', (await bob.get(`/incidents/${inc1.id}`)).data.case_file?.id === incFile.id);
denied('Mitglied löscht keinen Einsatz', await bob.del(`/incidents/${inc1.id}`), [403]);
ok('Einsatz löschen', await alice.del(`/incidents/${inc1.id}`));
ok('Zweiten Einsatz abschließen', await bob.post(`/incidents/${inc2.id}/close`, {}));
check('Fahndungsliste mit Foto-Kennzeichen', (await alice.get('/warrants?status=all')).data.every((w) => 'person_has_photo' in w));

// ---------- Rechnungen, Angebote, Kasse, Lohnzettel (2026-11-13, Block D)
denied('Leserin schreibt keine Rechnung', await carol.post('/invoices', { team_id: team.id, recipient_kind: 'text', recipient_name: 'X', items: [{ text: 'a', qty: 1, price: 1 }] }), [403]);
denied('Fremder sieht keine Rechnungen', await dave.get(`/invoices?team_id=${team.id}`), [404]);
invalid('Rechnung ohne Position', await bob.post('/invoices', { team_id: team.id, recipient_kind: 'text', recipient_name: 'X', items: [] }));
invalid('Preis mit drei Nachkommastellen', await bob.post('/invoices', { team_id: team.id, recipient_kind: 'text', recipient_name: 'X', items: [{ text: 'a', qty: 1, price: '1.234' }] }));
invalid('Freitext ohne Namen', await bob.post('/invoices', { team_id: team.id, recipient_kind: 'text', items: [{ text: 'a', qty: 1, price: 1 }] }));
const inv = ok('Rechnung an eine Person', await bob.post('/invoices', { team_id: team.id, recipient_kind: 'person', recipient_person_id: orgPerson.id, items: [{ text: 'Reparatur', qty: 1, price: '199,99' }, { text: 'Arbeitszeit', qty: '1,5', price: 80 }], due_on: dayAt(14), issue: true }));
check('Rechnungsnummer', /^R-\d{4}-\d{4,}$/.test(inv.number), inv.number);
const invRow = ok('Rechnung lesen', await carol.get(`/invoices/${inv.id}`));
check('Summe in Cent gerechnet, Empfänger kopiert', invRow.total === '319.99' && invRow.recipient_name === 'Max Muster' && invRow.status === 'open' && invRow.items[1].line === '120.00', JSON.stringify(invRow));
const invPdf = await bob.raw(`/invoices/${inv.id}/pdf`);
check('Rechnung als PDF', invPdf.status === 200 && invPdf.buf.subarray(0, 4).toString() === '%PDF', String(invPdf.status));
denied('Leserin markiert nicht bezahlt', await carol.post(`/invoices/${inv.id}/paid`, { budget_id: shared.id }), [403]);
const paid = ok('Bezahlt auf das Konto der Organisation', await bob.post(`/invoices/${inv.id}/paid`, { budget_id: shared.id, paid_on: dayAt(0) }));
check('Einnahme gebucht', psql(`SELECT type || ' ' || amount || ' ' || source FROM transactions WHERE id='${paid.transaction_id}'`) === 'income 319.99 invoice');
invalid('Nicht zweimal bezahlen', await bob.post(`/invoices/${inv.id}/paid`, { budget_id: shared.id }));
invalid('Bezahlte Rechnung nicht ändern', await bob.patch(`/invoices/${inv.id}`, { note: 'x' }));
invalid('Bezahlte Rechnung nicht löschen', await alice.del(`/invoices/${inv.id}`));
const offer = ok('Angebot an eine Organisation', await bob.post('/invoices', { team_id: team.id, kind: 'offer', recipient_kind: 'team', recipient_team_id: team.id, items: [{ text: 'Wartung', qty: 2, price: 50 }], issue: true }));
check('Angebotsnummer', /^A-\d{4}-\d{4,}$/.test(offer.number));
const converted = ok('Angebot wird Rechnung', await bob.post(`/invoices/${offer.id}/convert`));
check('Rechnung als Entwurf, Angebot angenommen', /^R-/.test(converted.number) && (await bob.get(`/invoices/${offer.id}`)).data.status === 'accepted' && (await bob.get(`/invoices/${converted.id}`)).data.status === 'draft');
ok('Entwurf ändern', await bob.patch(`/invoices/${converted.id}`, { items: [{ text: 'Wartung', qty: 3, price: 50 }] }));
check('Summe neu', (await bob.get(`/invoices/${converted.id}`)).data.total === '150.00');
denied('Mitglied storniert nicht', await bob.post(`/invoices/${converted.id}/status`, { status: 'cancelled' }), [403]);
ok('Stornieren', await alice.post(`/invoices/${converted.id}/status`, { status: 'cancelled' }));
invalid('Storniert nicht bezahlen', await bob.post(`/invoices/${converted.id}/paid`, { budget_id: shared.id }));
ok('Storniertes löschen', await alice.del(`/invoices/${converted.id}`));
// Kasse: ein Konto der Organisation, Tagesabschluss bucht die Differenz
denied('Mitglied legt keine Kasse an', await bob.post('/cash-registers', { team_id: team.id, name: 'X', budget_id: shared.id }), [403]);
const reg = ok('Kasse auf dem Konto der Organisation', await alice.post('/cash-registers', { team_id: team.id, name: 'Theke', budget_id: shared.id }));
invalid('Zweite Kasse auf demselben Konto', await alice.post('/cash-registers', { team_id: team.id, name: 'Theke 2', budget_id: shared.id }));
ok('Bareinnahme', await bob.post(`/cash-registers/${reg.id}/entries`, { type: 'income', amount: '50,00', title: 'Verkauf' }));
ok('Barausgabe', await bob.post(`/cash-registers/${reg.id}/entries`, { type: 'expense', amount: 12.5, title: 'Wechselgeld-Einkauf' }));
invalid('Betrag 0', await bob.post(`/cash-registers/${reg.id}/entries`, { type: 'income', amount: 0, title: 'x' }));
denied('Leserin bucht nicht in der Kasse', await carol.post(`/cash-registers/${reg.id}/entries`, { type: 'income', amount: 1, title: 'x' }), [403]);
const regView = ok('Kasse lesen', await carol.get(`/cash-registers/${reg.id}`));
check('Tagesbuchungen und Bestand', regView.entries.filter((t) => t.source === 'cash').length === 2 && regView.entries.some((t) => t.source === 'invoice'), JSON.stringify(regView.entries));
const counted = (Number(regView.balance) - 2.5).toFixed(2);
const closing = ok('Tagesabschluss mit Fehlbetrag', await bob.post(`/cash-registers/${reg.id}/close`, { counted, note: 'Zählung Abend' }));
check('Differenz −2,50 gebucht', closing.difference === '-2.50' && psql(`SELECT count(*) FROM transactions WHERE budget_id='${shared.id}' AND title LIKE 'Kassenfehlbetrag%' AND amount=2.50`) === '1', JSON.stringify(closing));
const regAfter = (await bob.get(`/cash-registers/${reg.id}`)).data;
check('Bestand entspricht der Zählung', regAfter.balance === counted && regAfter.closings.length === 1, `${regAfter.balance} ${counted}`);
check('Abschluss ohne Differenz bucht nichts', (ok('Abschluss stimmt', await bob.post(`/cash-registers/${reg.id}/close`, { counted }))).difference === '0.00');
check('Kassenübersicht', (await carol.get(`/cash?team_id=${team.id}`)).data.registers.some((r) => r.id === reg.id && r.balance === counted));
// Lohnzettel: eigener immer, fremder nur mit „Lesen & Schreiben“ beim Stundenzettel
const slip = await bob.raw(`/work-hours/payslip.pdf?month=${month}`);
check('Eigener Lohnzettel', slip.status === 200 && slip.buf.subarray(0, 4).toString() === '%PDF');
check('Lohnzettel eines Mitglieds mit Recht', (await bob.raw(`/work-hours/payslip.pdf?month=${month}&user_id=${uA.id}`)).status === 200);
denied('Lohnzettel ohne Recht', await carol.get(`/work-hours/payslip.pdf?month=${month}&user_id=${uB.id}`), [403]);
denied('Lohnzettel ohne gemeinsame Organisation', await carol.get(`/work-hours/payslip.pdf?month=${month}&user_id=${uD.id}`), [403]);
invalid('Ungültiger Monat', await bob.get('/work-hours/payslip.pdf?month=2026-13'));

// ---------- Funktionen systemweit ein- und ausschalten (2026-11-13)
const modsOn = ok('Alle Funktionen an', await alice.get('/me')).features.modules;
check('Schalter in /me', Object.keys(modsOn).length === 16 && Object.values(modsOn).every(Boolean), JSON.stringify(modsOn));
denied('Nur mit Einstellungsrecht', await alice.put('/admin/settings', { 'modules.music': false }), [403]);
ok('Musik, Kasse, Discord und Suche aus', await admin.put('/admin/settings', { 'modules.music': false, 'modules.cash': false, 'modules.discord': false, 'modules.search': false, 'modules.absences': false }));
check('Schalter in /me ausgeschaltet', (await alice.get('/me')).data.features.modules.music === false);
const offMusic = await alice.get('/music/local');
check('Musik ausgeschaltet: 403 disabled', offMusic.status === 403 && offMusic.data.error === 'disabled' && /Funktionen/.test(offMusic.data.message), JSON.stringify(offMusic.data));
check('Musik-Stream ohne Anmeldung auch aus', (await fetch(`${BASE}/api/music/local/stream?path=a.mp3&t=${'x'.repeat(30)}`)).status === 403);
check('Kasse aus', (await alice.get(`/cash?team_id=${team.id}`)).status === 403);
check('Discord-Einstellungen aus', (await alice.get(`/teams/${team.id}/discord`)).status === 403);
check('Suche aus', (await alice.get('/search?q=Muster')).status === 403);
check('Abwesenheiten aus, auch nicht im Dienstplan', (await alice.get(`/absences?team_id=${team.id}`)).status === 403 && (await alice.get(`/shifts?team_id=${team.id}&from=${dayAt(0)}&to=${dayAt(6)}`)).data.absences.length === 0);
check('Andere Funktionen laufen weiter', (await alice.get(`/notices?team_id=${team.id}`)).status === 200 && (await alice.get('/speed-cameras')).status === 200);
ok('Wieder einschalten', await admin.put('/admin/settings', { 'modules.music': true, 'modules.cash': true, 'modules.discord': true, 'modules.search': true, 'modules.absences': true }));
check('Daten bleiben nach dem Einschalten', (await alice.get(`/cash?team_id=${team.id}`)).data.registers.length === 1 && (await alice.get('/music/local')).status === 200);

// ---------- Admin
for (const p of ['/admin/overview', '/admin/users', '/admin/roles', '/admin/groups', '/admin/teams', '/admin/settings', '/admin/system', '/admin/audit?limit=10', '/admin/api-keys', '/admin/webhooks', '/admin/backups', '/admin/note-tags']) ok(`GET ${p}`, await admin.get(p));
check('Audit-Export', (await admin.raw('/admin/audit/export.csv')).status === 200);
check('User-Export', (await admin.raw('/admin/users/export.csv')).status === 200);
ok('App-Name setzen', await admin.put('/admin/settings', { 'general.app_name': 'E2E Finanz' }));
check('App-Name öffentlich', (await anon.get('/auth/config')).data.app_name === 'E2E Finanz');
const group = ok('Gruppe', await admin.post('/admin/groups', { name: 'G1' }));
ok('Gruppe löschen', await admin.del(`/admin/groups/${group.id}`));
const role = ok('Rolle', await admin.post('/admin/roles', { name: 'Buchhalter', description: '', permissions: ['budget:read'], data_scope: 'own' }));
ok('Rolle löschen', await admin.del(`/admin/roles/${role.id}`));
const hook = ok('Webhook', await admin.post('/admin/webhooks', { url: 'http://localhost:9/x', events: ['budget_80'] }));
ok('Webhook löschen', await admin.del(`/admin/webhooks/${hook.id}`));
const backup = await admin.post('/admin/backups', {});
check('Backup erstellen', backup.status === 200, JSON.stringify(backup.data).slice(0, 300));
const backups = ok('Backups', await admin.get('/admin/backups'));
check('Backup erscheint', backups.length >= 1 || backups.files?.length >= 1, JSON.stringify(backups).slice(0, 200));
// Benutzer-Teil-Update darf Rollen nicht leeren
ok('Benutzer nur umbenennen', await admin.patch(`/admin/users/${uC.id}`, { name: 'carol' }));
check('Benutzer behält Rollen', (await admin.get('/admin/users')).data.find((row) => row.id === uC.id).roles.includes('User'));
// Validierungsmeldungen sind deutsch und nennen das Feld verständlich
const reportError = await alice.post('/reports/saved', { kind: 'monthly', rhythm: 'monthly', recipients: ['kaputt'] });
check('Meldung zu Empfängern', reportError.status === 400 && reportError.data.message === 'Empfänger 1 ist keine gültige E-Mail-Adresse', reportError.data.message);
const titleError = await alice.post('/notes', { title: 'x'.repeat(151) });
check('Meldung zu langem Titel', titleError.data.message === 'Titel darf höchstens 150 Zeichen lang sein', titleError.data.message);
const missingError = await alice.post('/todos', {});
check('Meldung zu fehlendem Feld', missingError.data.message === 'Titel fehlt', missingError.data.message);
// Proxy ohne TRUST_PROXY fällt im Admin-Bereich auf
const viaProxy = await fetch(`${BASE}/api/admin/settings`, { headers: { authorization: `Bearer ${admin.token.t}`, 'x-forwarded-for': '203.0.113.9' } });
check('Proxy-Hinweis bei fehlendem TRUST_PROXY', (await viaProxy.json()).env.proxy_not_trusted === true);
check('Kein Proxy-Hinweis ohne Proxy', (await admin.get('/admin/settings')).data.env.proxy_not_trusted === false);
// Benachrichtigungs-Schalter gelten für alle Arten
ok('Dave schaltet Team-Meldungen ab', await dave.put('/me/notification-prefs', [{ kind: 'team_added', in_app: false, email: false }]));
const switchTeam = ok('Team für Schalter-Test', await alice.post('/teams', { name: 'Schalter' }));
ok('Dave hinzufügen', await alice.post(`/teams/${switchTeam.id}/members`, { email: uD.email }));
// Dave hat schon frühere Meldungen dieser Art (Organisationstest); gezählt wird die zum Schalter-Team
const daveTeamNotes = async (title = '') => (await dave.get('/notifications')).data.items.filter((item) => item.kind === 'team_added' && item.title.includes(title)).length;
check('Abgeschaltete Art erscheint nicht', (await daveTeamNotes()) === 0);
const daveUnread = (await dave.get('/notifications')).data.unread;
ok('Dave schaltet sie wieder an', await dave.put('/me/notification-prefs', [{ kind: 'team_added', in_app: true, email: false }]));
check('Danach ist sie wieder sichtbar', (await daveTeamNotes('Schalter')) === 1);
check('Zähler folgt dem Schalter', (await dave.get('/notifications')).data.unread === daveUnread + (await daveTeamNotes()));
ok('Team für Schalter-Test löschen', await alice.del(`/teams/${switchTeam.id}`));
// Mailversand, wenn ein Test-SMTP läuft (MAILPIT=http://localhost:18025)
if (process.env.MAILPIT) {
  const mails = async (to, subject) => {
    const { messages } = await (await fetch(`${process.env.MAILPIT}/api/v1/messages?limit=200`)).json();
    return messages.filter((message) => message.To.some((address) => address.Address === to) && message.Subject.includes(subject)).length;
  };
  const mailsAfter = async (to, subject, count) => { for (let i = 0; i < 25; i++) { if ((await mails(to, subject)) >= count) return true; await new Promise((resolve) => setTimeout(resolve, 200)); } return false; };
  ok('Mailversand einschalten', await admin.put('/admin/settings', { 'mail.enabled': true }));
  const commentsBefore = await mails(uA.email, 'Neuer Kommentar zu Ticket');
  ok('Kommentar ohne Mail-Wahl', await admin.post(`/admin/bug-reports/${bug.id}/comments`, { body: 'ohne Mail' }));
  await new Promise((resolve) => setTimeout(resolve, 800));
  check('Ohne Wahl keine Mail', (await mails(uA.email, 'Neuer Kommentar zu Ticket')) === commentsBefore);
  ok('Alice wählt Mail für Kommentare', await alice.put('/me/notification-prefs', [{ kind: 'ticket_comment', in_app: true, email: true }]));
  ok('Kommentar mit Mail-Wahl', await admin.post(`/admin/bug-reports/${bug.id}/comments`, { body: 'mit Mail' }));
  check('Kommentar kommt per Mail', await mailsAfter(uA.email, 'Neuer Kommentar zu Ticket', commentsBefore + 1));
  // Nur E-Mail, ohne Glocke: Der Job läuft zweimal, die Mail darf nur einmal kommen
  ok('Alice: ToDo nur per Mail', await alice.put('/me/notification-prefs', [{ kind: 'todo_due', in_app: false, email: true }]));
  const mailTodo = ok('ToDo für Mail', await alice.post('/todos', { title: 'Mail-Aufgabe', due_date: dayAt(0) }));
  runTodoJob();
  check('ToDo-Deadline kommt per Mail', await mailsAfter(uA.email, 'ToDo heute fällig: Mail-Aufgabe', 1));
  psql(`UPDATE todos SET last_reminder=NULL WHERE id='${mailTodo.id}'`);
  runTodoJob();
  await new Promise((resolve) => setTimeout(resolve, 800));
  check('Mail kommt nur einmal', (await mails(uA.email, 'ToDo heute fällig: Mail-Aufgabe')) === 1);
  check('Glocke bleibt aus', !(await alice.get('/notifications')).data.items.some((item) => item.title.includes('Mail-Aufgabe')));
  // Ältere Arten: E-Mail-Schalter wirkt jetzt auch dort
  ok('Dave wählt Mail für Team-Meldungen', await dave.put('/me/notification-prefs', [{ kind: 'team_added', in_app: true, email: true }]));
  const mailTeam = ok('Team für Mail-Test', await alice.post('/teams', { name: 'MailTeam' }));
  ok('Dave hinzufügen für Mail', await alice.post(`/teams/${mailTeam.id}/members`, { email: uD.email }));
  check('Team-Meldung kommt per Mail', await mailsAfter(uD.email, 'zu „MailTeam“', 1));
  ok('Team für Mail-Test löschen', await alice.del(`/teams/${mailTeam.id}`));
  ok('Alice: ToDo wieder normal', await alice.put('/me/notification-prefs', [{ kind: 'todo_due', in_app: true, email: false }, { kind: 'ticket_comment', in_app: true, email: false }]));
  ok('Testaufgabe löschen', await alice.del(`/todos/${mailTodo.id}`));
}
// Zugang gilt bis einschließlich zum Ablaufdatum
ok('Ablauf heute', await admin.patch(`/admin/users/${uD.id}`, { expires_at: dayAt(0) }));
const expiringLogin = await anon.post('/auth/login', { email: uD.email, password: uD.password });
check('Am letzten Tag noch gültig', expiringLogin.status === 200, JSON.stringify(expiringLogin.data));
const expiringClient = client({ t: expiringLogin.data.access_token });
ok('Sitzung am letzten Tag aktiv', await expiringClient.get('/me'));
ok('Ablauf gestern', await admin.patch(`/admin/users/${uD.id}`, { expires_at: dayAt(-1) }));
denied('Abgelaufene Sitzung endet sofort', await expiringClient.get('/me'), [401]);
denied('Abgelaufen meldet sich nicht an', await anon.post('/auth/login', { email: uD.email, password: uD.password }), [403]);
ok('Ablauf entfernen', await admin.patch(`/admin/users/${uD.id}`, { expires_at: null }));
ok('Ohne Ablauf wieder aktiv', await expiringClient.get('/me'));
ok('User sperren', await admin.patch(`/admin/users/${uD.id}`, { status: 'disabled' }));
denied('Deaktivierter Login', await anon.post('/auth/login', { email: uD.email, password: uD.password }), [400, 401, 403, 423]);
// browser.mjs prüft mit Dave den einmaligen Design-Dialog
ok('User wieder aktiv', await admin.patch(`/admin/users/${uD.id}`, { status: 'active' }));

// ---------- Darstellung V2: Version, Hintergrund, Dashboard-Layout (je Benutzer)
const putFile = async (who, path, content, name, type) => {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${BASE}/api${path}`, { method: 'PUT', headers: { authorization: `Bearer ${who.token.t}` }, body: form });
  if (res.status >= 500) fives.push(`PUT ${path} -> ${res.status}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};
const uiStart = ok('Darstellung lesen', await carol.get('/me')).user;
check('Neue Benutzer starten in V1 mit Standardwerten', uiStart.ui_version === 'v1' && uiStart.ui_prefs.background === 'dusk' && uiStart.ui_prefs.dashboard === null && uiStart.has_background === false, JSON.stringify(uiStart.ui_prefs));
check('Design-Dialog steht noch aus', uiStart.ui_choice_seen === false);
invalid('Design-Dialog lässt sich nicht zurücksetzen', await carol.patch('/me', { ui_choice_seen: false }));
check('„Später“ merkt sich den Dialog', (ok('Design-Dialog geschlossen', await carol.patch('/me', { ui_choice_seen: true }))).ui_choice_seen === true);
check('Wahl eines Designs erledigt den Dialog', (ok('Bob wählt V1', await bob.patch('/me', { ui_version: 'v1' }))).ui_choice_seen === true);
const uiPrefs = { background: 'night', blur: 10, opacity: 70, dim: 35, lite: false, dashboard: { order: ['timer', 'kpis'], hidden: ['fleet'], spans: { timer: 6 } } };
const uiSaved = ok('Auf V2 wechseln mit eigenem Layout', await carol.patch('/me', { ui_version: 'v2', ui_prefs: uiPrefs }));
check('V2 und Layout gespeichert', uiSaved.ui_version === 'v2' && JSON.stringify(uiSaved.ui_prefs) === JSON.stringify(uiPrefs), JSON.stringify(uiSaved.ui_prefs));
check('Layout gilt nur für Carol', (await alice.get('/me')).data.user.ui_prefs.dashboard === null);
invalid('Unbekannte Version abgelehnt', await carol.patch('/me', { ui_version: 'v5' }));
check('V3 und V4 wählbar', (ok('Carol wählt V3', await carol.patch('/me', { ui_version: 'v3' }))).ui_version === 'v3' && (ok('Carol wählt V4', await carol.patch('/me', { ui_version: 'v4', ui_prefs: uiPrefs }))).ui_version === 'v4');
invalid('Unvollständige Darstellung abgelehnt', await carol.patch('/me', { ui_prefs: { blur: 5 } }));
invalid('Unschärfe außerhalb des Bereichs abgelehnt', await carol.patch('/me', { ui_prefs: { ...uiPrefs, blur: 99 } }));
invalid('Unbekanntes Feld abgelehnt', await carol.patch('/me', { ui_prefs: { ...uiPrefs, css: 'body{}' } }));
invalid('Ungültige Modulbreite abgelehnt', await carol.patch('/me', { ui_prefs: { ...uiPrefs, dashboard: { order: [], hidden: [], spans: { kpis: 5 } } } }));
psql(`UPDATE users SET ui_prefs = jsonb_set(ui_prefs, '{dashboard,order}', '["gibtsnicht","kpis","kpis"]') WHERE email='carol@e2e.test'`);
check('Unbekannte Module fallen beim Lesen weg', JSON.stringify((await carol.get('/me')).data.user.ui_prefs.dashboard.order) === '["kpis"]');
denied('Ohne eigenes Bild kein Hintergrund', await carol.get('/me/background'), [404]);
invalid('PDF als Hintergrund abgelehnt', await putFile(carol, '/me/background', pdfBytes, 'x.pdf', 'application/pdf'));
invalid('Falscher Inhalt als Hintergrund abgelehnt', await putFile(carol, '/me/background', Buffer.from('kein bild'), 'x.png', 'image/png'));
const bgUser = ok('Hintergrund hochladen', await putFile(carol, '/me/background', png, 'hintergrund.png', 'image/png'));
check('Hintergrund vermerkt', bgUser?.has_background === true && !!bgUser.background_updated_at, JSON.stringify(bgUser));
const bgKey1 = psql("SELECT background_key FROM users WHERE email='carol@e2e.test'");
const bgFile = await carol.raw('/me/background');
check('Hintergrund abrufbar', bgFile.status === 200 && bgFile.buf.equals(png) && bgFile.headers.get('content-type') === 'image/png', `${bgFile.status} ${bgFile.headers.get('content-type')}`);
check('Hintergrund nicht öffentlich', (await anon.raw('/me/background')).status === 401);
check('Andere sehen ihr eigenes (kein) Bild', (await alice.raw('/me/background')).status === 404);
ok('Eigenes Bild wählen', await carol.patch('/me', { ui_prefs: { ...uiPrefs, background: 'custom' } }));
ok('Hintergrund ersetzen', await putFile(carol, '/me/background', png, 'neu.png', 'image/png'));
const bgKey2 = psql("SELECT background_key FROM users WHERE email='carol@e2e.test'");
check('Altes Bild beim Ersetzen gelöscht', bgKey1 !== bgKey2 && !uploadExists(bgKey1) && uploadExists(bgKey2));
const bgGone = ok('Hintergrund löschen', await carol.del('/me/background'));
check('Nach dem Löschen Vorlage statt eigenem Bild', bgGone.has_background === false && bgGone.ui_prefs.background === 'dusk', JSON.stringify(bgGone.ui_prefs));
check('Bild aus dem Upload-Volume entfernt', !uploadExists(bgKey2));
ok('Carol zurück auf V1', await carol.patch('/me', { ui_version: 'v1' }));
const uE = await mk('erwin');
const erwin = await login(uE.email, uE.password);
ok('Hintergrund eines später gelöschten Benutzers', await putFile(erwin, '/me/background', png, 'bild.png', 'image/png'));
const erwinKey = psql(`SELECT background_key FROM users WHERE id='${uE.id}'`);
ok('Benutzer löschen', await admin.del(`/admin/users/${uE.id}`));
check('Hintergrund geht mit dem Konto', !!erwinKey && !uploadExists(erwinKey));

// ---------- Aufräum-Kaskaden
ok('Konto löschen entfernt Budgetbezug', await alice.del(`/budgets/${shared.id}`));
check('Budgets nach Kontolöschung konsistent', (await alice.get('/spending-budgets')).status === 200);

// ---------- Rate-Limits: nur dort, wo Passwörter oder Codes geprüft werden
const statuses = (requests) => Promise.all(requests).then((rows) => rows.map((row) => row.status));
const burst = (count, make) => statuses(Array.from({ length: count }, make));
check('Kein allgemeines Limit auf der API', (await burst(350, () => fetch(`${BASE}/api/auth/config`))).every((status) => status === 200));
check('Kein allgemeines Limit auf statischen Dateien', (await burst(350, () => fetch(`${BASE}/${assetBase}js/app.js`))).every((status) => status === 200));
check('Kein Limit beim Erneuern der Sitzung', !(await burst(30, () => fetch(`${BASE}/api/auth/refresh`, { method: 'POST' }))).includes(429));
const passwordTries = [];
for (let i = 0; i < 12; i++) passwordTries.push((await alice.post('/me/password', { current: 'falsch', password: 'egal-egal-egal' })).status);
check('Passwort ändern bleibt begrenzt', passwordTries.includes(429) && passwordTries[0] === 400, passwordTries.join());
const reveals = [];
for (let i = 0; i < 7; i++) reveals.push((await alice.post(`/properties/${house.id}/pin/reveal`, { password: 'falsch' })).status);
check('Tür-PIN bleibt begrenzt', reveals.includes(429), reveals.join());
const loginTries = [];
for (let i = 0; i < 12; i++) loginTries.push((await anon.post('/auth/login', { email: 'niemand@e2e.test', password: 'falsch' })).status);
check('Login bleibt begrenzt', loginTries.includes(429), loginTries.join());

// ---------- Ergebnis
check('keine 5xx-Antworten', fives.length === 0, `\n  ${fives.join('\n  ')}`);
console.log(`\nAPI-E2E: ${results.pass} bestanden, ${results.fail.length} fehlgeschlagen`);
if (results.fail.length) { console.log(results.fail.map((f) => ` - ${f}`).join('\n')); process.exit(1); }
