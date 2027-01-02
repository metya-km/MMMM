// Envoi des notifications MUGHole OS (exécuté par GitHub Actions toutes les 15 minutes).
// Lit le secret MUGHOLE_PUSH (une ou plusieurs « clés de notifications », une par appareil),
// envoie les rappels dont l'heure est passée depuis le passage précédent. N'affiche jamais le contenu des clés.
// Le fichier d'état (STATE_FILE) garde l'heure du dernier passage : chaque rappel part une seule fois,
// même si GitHub lance le passage en retard.
import fs from 'node:fs';
import webpush from 'web-push';

const DEFAULT_WINDOW = 20; // minutes, si aucun passage précédent n'est connu
const MAX_WINDOW = 600; // GitHub passe en réalité toutes les 3 à 8 h : on rattrape jusqu'à 10 h, mais un seul rappel (le dernier)
const LATE = 20; // au-delà de 20 min, c'est un rattrapage
const QUIET = [23 * 60, 7 * 60]; // jamais de rattrapage entre 23 h et 7 h
const STATE_FILE = process.env.STATE_FILE || '';
const raw = process.env.MUGHOLE_PUSH || '';
const test = process.env.TEST === 'true';
const blobs = raw.split(/\s+/).filter((b) => b.startsWith('MUGHOLE1.'));
if (!blobs.length) {
  console.log(
    raw.trim()
      ? 'Le secret MUGHOLE_PUSH ne contient pas de clé valide (une clé commence par « MUGHOLE1. ») : rien à envoyer. Dans l’app, touche « Copier ma clé » puis remplace la valeur du secret.'
      : 'Aucune clé de notifications dans le secret MUGHOLE_PUSH (secret absent ou vide) : rien à envoyer.',
  );
  process.exit(0);
}

const minute = (d) => Math.floor(d.getTime() / 60000);
// GitHub ne passe que 3 à 7 fois par jour : un passage ATTEND donc le prochain rappel s'il tombe dans les WAIT_MINUTES,
// l'envoie à l'heure, puis s'arrête. Sans WAIT_MINUTES (tests), un seul tour.
const WAIT = test ? 0 : Number(process.env.WAIT_MINUTES || 0);
const TICK = Number(process.env.TICK_MS || 20_000);
let since = null;
if (STATE_FILE && fs.existsSync(STATE_FILE)) {
  try {
    const t = new Date(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).last);
    if (!Number.isNaN(t.getTime())) since = t;
  } catch {
    /* état illisible : on repart de la fenêtre par défaut */
  }
}
let sent = 0;
let failed = 0;
const hosts = new Set();

/** Un tour : envoie ce qui est dû depuis `since`. Rend le nombre de minutes avant le prochain rappel (Infinity si aucun). */
async function pass(now) {
const span = since ? minute(now) - minute(since) : DEFAULT_WINDOW;
const WINDOW = Math.max(0, Math.min(MAX_WINDOW, span));
let next = Infinity;
for (const b of blobs) {
  let c;
  try {
    c = JSON.parse(Buffer.from(b.slice('MUGHOLE1.'.length), 'base64url').toString('utf8'));
  } catch {
    console.log('Une clé illisible a été ignorée.');
    failed++;
    continue;
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: c.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const nowMin = Number(parts.hour) * 60 + Number(parts.minute);
  for (const x of c.slots || []) {
    const [h, m] = String(x.time).split(':').map(Number);
    next = Math.min(next, (h * 60 + m - nowMin + 1439) % 1440 + 1);
  }
  const due = test
    ? [{ id: 'test', title: 'Test MUGHole OS', body: 'Les notifications arrivent même app fermée. 💛' }]
    : (c.slots || [])
        .map((s) => {
          const [h, m] = String(s.time).split(':').map(Number);
          return { s, late: (nowMin - (h * 60 + m) + 1440) % 1440 };
        })
        // rappel dû si son heure est dans ]passage précédent ; maintenant] ; la nuit, seulement s'il est à l'heure ; jamais un rappel de la veille
        .filter(({ late }) => late < WINDOW && (late < LATE || (nowMin >= QUIET[1] && nowMin < QUIET[0] && late <= nowMin)))
        .sort((a, b) => a.late - b.late)
        .filter(({ late }, i) => i === 0 || late < LATE)
        .map(({ s }) => s);
  if (!due.length) continue;
  webpush.setVapidDetails(c.subject, c.vapid.publicKey, c.vapid.privateKey);
  for (const s of due) {
    try {
      await webpush.sendNotification(c.sub, JSON.stringify({ ...s, date, threshold: c.threshold }), { TTL: 3 * 3600, urgency: 'high' });
      sent++;
      hosts.add(/^https:\/\/[^/]*apple\.com\//.test(c.sub.endpoint || '') ? 'Apple (iPhone, iPad, Mac)' : 'un autre appareil (PC ou Android)');
    } catch (e) {
      failed++;
      const code = e && e.statusCode;
      console.log(`Échec d’envoi (${code || 'réseau'})${code === 404 || code === 410 ? ' : abonnement expiré. Dans l’app, « Mettre à jour sur cet appareil », puis remplace la clé dans GitHub.' : ''}`);
    }
  }
}
since = now;
if (STATE_FILE && !test) fs.writeFileSync(STATE_FILE, JSON.stringify({ last: now.toISOString() }));
return next;
}

const start = Date.now();
const clock = () => new Date((process.env.NOW ? new Date(process.env.NOW).getTime() : start) + (Date.now() - start) * Number(process.env.SPEED || 1));
const end = minute(clock()) + WAIT;
let next = await pass(clock());
if (WAIT && minute(clock()) + next <= end) console.log('Un rappel arrive bientôt : ce passage l’attend pour l’envoyer à l’heure.');
while (minute(clock()) + next <= end) {
  await new Promise((r) => setTimeout(r, TICK));
  const now = clock();
  if (minute(now) > minute(since)) next = await pass(now);
}
console.log(`${sent} notification(s) envoyée(s)${failed ? `, ${failed} échec(s)` : ''}${hosts.size ? ` vers ${[...hosts].join(' et ')}` : ''}.`);
if (failed && !sent) process.exit(1);
