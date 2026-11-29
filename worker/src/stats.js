// Funnel counters, nothing personal: one row per (day, event, who), so a count is "distinct devices that did it that day".
// `who` is the random device id (or user id for server-side events); it is never returned, only counted.
// Read with GET /api/stats and the STATS_KEY secret in the x-stats-key header. Without the secret the endpoint does not exist.
export const EVENTS = ['open', 'welcome', 'plan_built', 'paywall_view', 'trial_start', 'signin', 'checkout_open', 'paid', 'first_log', 'first_snap',
  // What people actually do: a day with food logged, a session finished, a habit proved, the weekly check-in shown and acted on.
  'log_day', 'session_done', 'habit_done', 'checkin_seen', 'checkin_done', 'push_on', 'tour_open']
// Order of the funnel as the owner reads it. `open` is reach, not a step.
// The trial now starts by itself after the plan, so the PRO screen comes later, usually from the check-in or the trial's end.
export const FUNNEL = ['welcome', 'plan_built', 'trial_start', 'log_day', 'checkin_seen', 'paywall_view', 'checkout_open', 'paid']

export async function ensureStatsSchema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS evt (day TEXT NOT NULL, name TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY (day, name, who))').run()
}

export async function track(db, name, who, now = Date.now()) {
  if (!EVENTS.includes(name) || !who) return false
  await ensureStatsSchema(db)
  await db.prepare('INSERT OR IGNORE INTO evt (day, name, who) VALUES (?, ?, ?)').bind(new Date(now).toISOString().slice(0, 10), name, who).run()
  return true
}

// Where an install came from: the utm tags of its first link (first touch, one row per install). Campaign names only.
const ATT = ['source', 'medium', 'campaign', 'content', 'term', 'hook']
export function cleanAtt(a) {
  if (!a || typeof a !== 'object') return null
  const o = {}
  for (const k of ATT) {
    const v = typeof a[k] === 'string' ? a[k].trim().replace(/[^\w .:+|/-]/g, '').slice(0, 120) : ''
    if (v) o[k] = v
  }
  return Object.keys(o).length ? o : null
}
export async function ensureAttSchema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS att (who TEXT PRIMARY KEY, day TEXT NOT NULL, source TEXT, medium TEXT, campaign TEXT, content TEXT, term TEXT, hook TEXT)').run()
}
export async function attribute(db, who, a, now = Date.now()) {
  const c = cleanAtt(a)
  if (!c || !who) return false
  await ensureAttSchema(db)
  await db.prepare('INSERT OR IGNORE INTO att (who, day, source, medium, campaign, content, term, hook) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(who, new Date(now).toISOString().slice(0, 10), ...ATT.map(k => c[k] ?? null)).run()
  return true
}

// The funnel per ad: distinct people at each step, grouped by campaign + content (the creative).
// 'paid' is counted per account (u:<id>), so it is traced back to the account's devices.
async function byAd(db, since) {
  await ensureAttSchema(db)
  const { results } = await db.prepare(`SELECT COALESCE(a.campaign, '') AS campaign, COALESCE(a.content, '') AS content, COALESCE(a.source, '') AS source, e.name, COUNT(DISTINCT e.who) AS n
    FROM evt e LEFT JOIN att a ON a.who = e.who WHERE e.day >= ? AND e.who NOT LIKE 'u:%' GROUP BY 1, 2, 3, 4`).bind(since).all()
  let paid = []
  try {
    paid = (await db.prepare(`SELECT COALESCE(a.campaign, '') AS campaign, COALESCE(a.content, '') AS content, COALESCE(a.source, '') AS source, 'paid' AS name, COUNT(DISTINCT e.who) AS n
      FROM evt e LEFT JOIN devices d ON d.user_id = substr(e.who, 3) LEFT JOIN att a ON a.who = d.device_id
      WHERE e.day >= ? AND e.name = 'paid' GROUP BY 1, 2, 3`).bind(since).all()).results
  } catch { /* no devices table yet: nobody has signed in */ }
  const rows = {}
  for (const r of [...results, ...paid]) {
    const k = r.campaign || r.content || r.source ? `${r.source}|${r.campaign}|${r.content}` : '(direct)'
    const row = rows[k] ||= { source: r.source || null, campaign: r.campaign || null, content: r.content || null, steps: {} }
    row.steps[r.name] = (row.steps[r.name] || 0) + r.n
  }
  return Object.values(rows).sort((x, y) => (y.steps.welcome || 0) - (x.steps.welcome || 0)).slice(0, 40)
}

export async function report(db, days = 14, now = Date.now()) {
  await ensureStatsSchema(db)
  const n = Math.min(90, Math.max(1, Math.round(+days) || 14))
  const since = new Date(now - (n - 1) * 864e5).toISOString().slice(0, 10)
  const { results } = await db.prepare('SELECT day, name, COUNT(*) AS n FROM evt WHERE day >= ? GROUP BY day, name ORDER BY day').bind(since).all()
  const byDay = {}
  for (const r of results) (byDay[r.day] ||= {})[r.name] = r.n
  // Totals count a device once per day it did the thing, so a person who returns on day 2 counts twice in `open` but the funnel
  // below uses distinct people over the whole window.
  const { results: u } = await db.prepare('SELECT name, COUNT(DISTINCT who) AS n FROM evt WHERE day >= ? GROUP BY name').bind(since).all()
  const people = Object.fromEntries(u.map(r => [r.name, r.n]))
  const funnel = FUNNEL.map((name, i) => ({ name, people: people[name] || 0, ofPrev: i && people[FUNNEL[i - 1]] ? +((people[name] || 0) / people[FUNNEL[i - 1]]).toFixed(3) : null }))
  return { days: n, since, people, funnel, byDay, byAd: await byAd(db, since) }
}

// Usage counts are kept 13 months (privacy policy, section 6).
export async function pruneStats(db, now = Date.now()) {
  await ensureStatsSchema(db)
  const cut = new Date(now - 396 * 864e5).toISOString().slice(0, 10)
  await db.prepare('DELETE FROM evt WHERE day < ?').bind(cut).run()
  await ensureAttSchema(db)
  await db.prepare('DELETE FROM att WHERE day < ?').bind(cut).run()
}
