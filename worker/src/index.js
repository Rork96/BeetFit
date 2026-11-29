// BeetFit — one Cloudflare Worker serves the web app (static assets from ../dist) and the API.
import { CHAINS } from './chains.js'
//   POST /api/device               issue a signed per-install token (no account needed)
//   GET  /api/health
//   GET  /api/food/barcode/:code   Open Food Facts product → normalized per-100 g macros (cached 7 days)
//   GET  /api/food/search?q=       Open Food Facts text search (+ USDA FoodData Central when USDA_API_KEY is set)
//   POST /api/snap                 JPEG body → Gemini vision → [{ name, grams, kcal, p, c, f, confidence }]
//   /api/sync, /api/pair           cross-device sync (D1), 6-digit pairing codes
//   /api/auth/*                    accounts: email code, Google, Apple; sign out; delete account
//   /api/coach/*                   coach mode: invite codes, client overview, messages, target overrides
//   /api/push/*                    Web Push subscriptions; a 15-minute cron sends daily reminders
//   /api/media                     exercise demo clips (R2): upload, delete, public GET with Range
//   POST /api/chat                 Beet, the in-app assistant (Gemini)
//   POST /api/program/review       AI review of the generated program: notes + validated exercise swaps (Gemini)
//   /api/billing/*                 PRO: config, status, device trial, Stripe checkout + portal; Stripe and RevenueCat webhooks
//   /api/evt, /api/stats           funnel counters (distinct devices per day per event); stats read needs STATS_KEY
//   everything else                → static assets (SPA fallback to index.html)
//
// /api/food/* and /api/snap need `Authorization: Bearer <device token>`. Tokens are HMAC-signed with
// DEVICE_SECRET, so they can't be forged; KV (binding RATE) caps token issue per IP and photos per device.
// Set ALLOW_UNSIGNED=1 only for local `wrangler dev`.

import { sendPush, vapidPublic } from './webpush.js'
import { reviewProgram } from './review.js'
import { getMail, setMail, unsubscribe, unsubToken, runMail } from './mailrem.js'
import { authConfig, ensureAuthSchema, accountOf, startEmail, verifyEmail, verifyGoogle, verifyApple, signIn, signOut, deleteUser, cleanEmail } from './auth.js'
import { cleanPrefs, cleanEvents, validTz, nextDue, message, eventMessage, localDay, localHour, overdueClients, digestMessage } from './reminders.js'
import { track, report, pruneStats, attribute } from './stats.js'
import { billingOn, billingConfig, ensureBillingSchema, entitlement, checkout, portal, startTrial, verifyStripe, stripeEvent, revenuecatEvent, cancelBilling, FREE, PRO } from './billing.js'

import { serveMedia, mediaRoutes, deleteClips } from './media.js'
import { fixSauce } from '../../src/data/sauces.js'

const OFF = 'https://world.openfoodfacts.org'
const UA = 'BeetFit/0.3 (https://beetfit.wealthifai.xyz)' // OFF asks for AppName/Version (contact)
const SNAP_DAILY_LIMIT = 30      // per device
const SNAP_IP_DAILY_LIMIT = 80   // per IP, stops token farming
const DEVICE_IP_DAILY_LIMIT = 10 // new tokens per IP per day
const CHAT_DAILY_LIMIT = 40      // Beet chat messages per device
const CHAT_IP_DAILY_LIMIT = 150

export default {
  // Cron (wrangler.toml [triggers]): send the reminders that came due.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminders(env, event.scheduledTime || Date.now()))
    ctx.waitUntil(runCoachDigest(env, event.scheduledTime || Date.now()).catch(() => {}))
    ctx.waitUntil(runTrialNotes(env, event.scheduledTime || Date.now()).catch(() => {}))
    if (env.DB) ctx.waitUntil(pruneStats(env.DB, event.scheduledTime || Date.now()).catch(() => {}))
    ctx.waitUntil(runMail(env, event.scheduledTime || Date.now(), { origin: env.APP_ORIGIN || 'https://beetfit.wealthifai.xyz', accountOf, getDoc: async (db, id) => parse((await db.prepare('SELECT data FROM docs WHERE user_id = ?').bind(id).first())?.data) }).catch(() => {}))
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 })
    }
    const cors = corsHeaders(req, env)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    const ip = req.headers.get('cf-connecting-ip') || 'local'
    try {
      if (url.pathname === '/api/health') {
        const out = { ok: true, device: !!env.DEVICE_SECRET, sync: !!env.DB, push: !!env.VAPID_JWK, auth: authConfig(env), billing: { web: !!(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_MONTH && env.STRIPE_PRICE_YEAR), webhook: !!env.STRIPE_WEBHOOK_SECRET, store: !!env.REVENUECAT_WEBHOOK_AUTH }, gemini: !!env.GEMINI_API_KEY, usda: !!env.USDA_API_KEY, kv: !!env.RATE, model: env.GEMINI_MODEL || 'gemini-2.5-flash' }
        // ?check=gemini makes one tiny real call so a bad key or retired model shows up here. Cached 5 min.
        if (url.searchParams.get('check') === 'gemini' && env.GEMINI_API_KEY) {
          return withCache(new Request(url.origin + '/api/health?check=gemini'), ctx, 300, async () => json({ ...out, geminiCheck: await geminiPing(env) }), cors)
        }
        return json(out, 200, { ...cors, 'cache-control': 'no-store' })
      }

      if (url.pathname === '/api/device' && req.method === 'POST') {
        if (!env.DEVICE_SECRET) return json({ error: 'not_configured' }, 503, cors)
        if (!(await underLimit(env, `dev:${ip}`, DEVICE_IP_DAILY_LIMIT))) return json({ error: 'daily_limit' }, 429, cors)
        return json({ token: await issueToken(env.DEVICE_SECRET) }, 200, { ...cors, 'cache-control': 'no-store' })
      }

      if (url.pathname === '/api/auth/config') return json(authConfig(env), 200, { ...cors, 'cache-control': 'no-store' })

      // Billing: public price list, and the two webhooks (signed by Stripe / shared secret from RevenueCat).
      if (url.pathname === '/api/billing/config') return json(await billingConfig(env), 200, { ...cors, 'cache-control': 'no-store' })
      if (url.pathname === '/api/billing/stripe-webhook' && req.method === 'POST') {
        const raw = await req.text()
        if (!env.DB || !(await verifyStripe(env.STRIPE_WEBHOOK_SECRET, raw, req.headers.get('stripe-signature')))) return json({ error: 'bad_signature' }, 400)
        const evt = JSON.parse(raw)
        const r = await stripeEvent(env, env.DB, evt)
        const o = evt.data?.object
        if (evt.type === 'checkout.session.completed' && o?.client_reference_id && o.payment_status !== 'unpaid') await track(env.DB, 'paid', 'u:' + o.client_reference_id).catch(() => {})
        if (r.notify) notify(ctx, env, r.notify.userId, r.notify.payload)
        return json({ received: true })
      }
      if (url.pathname === '/api/billing/revenuecat' && req.method === 'POST') {
        const h = req.headers.get('authorization') || '', want = env.REVENUECAT_WEBHOOK_AUTH
        if (!env.DB || !want || (h !== want && h !== `Bearer ${want}`)) return json({ error: 'unauthorized' }, 401)
        return json(await revenuecatEvent(env.DB, await req.json().catch(() => null)))
      }

      // Funnel numbers for the owner. The endpoint answers 404 until STATS_KEY is set, so it cannot be probed.
      if (url.pathname === '/api/stats' && req.method === 'GET') {
        const want = env.STATS_KEY, got = req.headers.get('x-stats-key') || ''
        if (!env.DB || !want || got.length !== want.length || [...got].reduce((d, c, i) => d | (c.charCodeAt(0) ^ want.charCodeAt(i)), 0) !== 0) return json({ error: 'not_found' }, 404)
        return json(await report(env.DB, url.searchParams.get('days')), 200, { 'cache-control': 'no-store' })
      }

      // One-click unsubscribe from the email check-in: signed link, no sign-in (works from any mail app).
      if (url.pathname === '/api/mail/unsub' && (req.method === 'GET' || req.method === 'POST')) {
        const u = url.searchParams.get('u') || '', t = url.searchParams.get('t') || ''
        if (!env.DB || !env.DEVICE_SECRET || !u || t !== (await unsubToken(env.DEVICE_SECRET, u))) return new Response('This link is not valid.', { status: 400, headers: { 'content-type': 'text/plain' } })
        await ensureAuthSchema(env.DB)
        await unsubscribe(env.DB, u)
        return new Response('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0c0d11;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:360px;padding:24px"><h2>Unsubscribed</h2><p style="color:#aaa">No more BeetFit check-in emails. You can turn them back on in Settings → Reminders.</p></div>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      }

      if (url.pathname === '/api/push/key') {
        if (!env.VAPID_JWK) return json({ error: 'push_not_configured' }, 503, cors)
        return json({ key: vapidPublic(env.VAPID_JWK) }, 200, cors)
      }

      const clip = url.pathname.match(/^\/api\/media\/(ex\/.+)$/)
      if (clip && (req.method === 'GET' || req.method === 'HEAD')) return serveMedia(req, env, decodeURIComponent(clip[1]), cors)

      const device = await authenticate(req, env)
      if (!device) return json({ error: 'unauthorized' }, 401, cors)

      if (url.pathname === '/api/media' || url.pathname.startsWith('/api/media/')) {
        if (req.method === 'POST' && !(await burstOk(env, `clip:${ip}`))) return json({ error: 'slow_down' }, 429, { ...cors, 'retry-after': '60' })
        let owner = 'd-' + device.id
        if (env.DB) { await ensureSchema(env.DB); owner = await userOf(env.DB, device.id) }
        const pro = req.method === 'POST' ? (await tierOf(env, device)).pro : true
        return mediaRoutes(req, url, env, { owner, pro, under: (k, n) => underLimit(env, k, n), json, cors })
      }

      const bc = url.pathname.match(/^\/api\/food\/barcode\/(\d{6,14})$/)
      if (bc && req.method === 'GET') return withCache(req, ctx, 60 * 60 * 24 * 7, () => barcode(bc[1]), cors)

      if (url.pathname === '/api/food/search' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 80)
        if (q.length < 2) return json({ items: [] }, 200, cors)
        return withCache(req, ctx, 60 * 60 * 24, () => search(q, env), cors)
      }

      if (url.pathname === '/api/evt' && req.method === 'POST') {
        if (!env.DB) return json({ ok: false }, 200, cors)
        if (!(await underLimit(env, `evt:${device.id}`, 80))) return json({ ok: false }, 200, cors)
        const b = await req.json().catch(() => ({}))
        if (b?.att) await attribute(env.DB, device.id, b.att).catch(() => {})
        return json({ ok: await track(env.DB, String(b?.name || ''), device.id).catch(() => false) }, 200, cors)
      }

      if (url.pathname === '/api/snap' && req.method === 'POST') {
        if (!env.GEMINI_API_KEY) return json({ error: 'snap_not_configured' }, 503, cors)
        if (!(await burstOk(env, `snap:${ip}`))) return json({ error: 'slow_down' }, 429, { ...cors, 'retry-after': '60' })
        const tier = await tierOf(env, device)
        if (!(await underLimit(env, `snapip:${ip}`, SNAP_IP_DAILY_LIMIT)) || !(await underLimit(env, `snap:${device.id}`, tier.snaps))) {
          return json({ error: 'daily_limit', pro: tier.pro, limit: tier.snaps }, 429, cors)
        }
        const buf = await req.arrayBuffer()
        if (!buf.byteLength || buf.byteLength > 4 * 1024 * 1024) return json({ error: 'bad_image' }, 400, cors)
        const result = await snap(buf, req.headers.get('content-type') || 'image/jpeg', env)
        if (env.DB) ctx?.waitUntil?.(track(env.DB, 'first_snap', device.id).catch(() => {}))
        return json(result, 200, cors)
      }
      if (url.pathname === '/api/chat' && req.method === 'POST') {
        if (!env.GEMINI_API_KEY) return json({ error: 'chat_not_configured' }, 503, cors)
        if (!(await burstOk(env, `chat:${ip}`))) return json({ error: 'slow_down' }, 429, { ...cors, 'retry-after': '60' })
        const tier = await tierOf(env, device)
        if (!(await underLimit(env, `chatip:${ip}`, CHAT_IP_DAILY_LIMIT)) || !(await underLimit(env, `chat:${device.id}`, tier.chats))) {
          return json({ error: 'daily_limit', pro: tier.pro, limit: tier.chats }, 429, cors)
        }
        const body = await req.json().catch(() => null)
        if (!body || !Array.isArray(body.messages) || !body.messages.length) return json({ error: 'bad_request' }, 400, cors)
        return json(await chat(body, env), 200, cors)
      }
      if (url.pathname === '/api/mail/rem') {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error: 'email_not_configured' }, 503, cors)
        await ensureSchema(env.DB); await ensureAuthSchema(env.DB)
        const uid = await userOf(env.DB, device.id)
        if (!(await accountOf(env.DB, uid))?.email) return json({ error: 'sign_in_first' }, 403, cors)
        if (req.method === 'GET') return json(await getMail(env.DB, uid), 200, { ...cors, 'cache-control': 'no-store' })
        if (req.method === 'POST') {
          if (!(await underLimit(env, `mailset:${uid}`, 30))) return json({ error: 'daily_limit' }, 429, cors)
          return json(await setMail(env.DB, uid, await req.json().catch(() => ({}))), 200, { ...cors, 'cache-control': 'no-store' })
        }
      }
      if (url.pathname === '/api/program/review' && req.method === 'POST') {
        if (!env.GEMINI_API_KEY) return json({ error: 'review_not_configured' }, 503, cors)
        if (!(await underLimit(env, `reviewip:${ip}`, 20)) || !(await underLimit(env, `review:${device.id}`, 4))) return json({ error: 'daily_limit' }, 429, cors)
        const body = await req.json().catch(() => null)
        const r = await reviewProgram(body, env)
        return json(r, r.error ? 400 : 200, cors)
      }
      if (url.pathname.startsWith('/api/billing/')) {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        return await billingRoutes(req, url, env, device, cors, ip)
      }
      if (url.pathname.startsWith('/api/push')) {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        return await pushRoutes(req, url, env, device, cors, ctx)
      }
      if (url.pathname.startsWith('/api/coach')) {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        return await coachRoutes(req, url, env, device, ip, cors, ctx)
      }
      if (url.pathname.startsWith('/api/auth/')) {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        return await authRoutes(req, url, env, device, ip, cors)
      }
      if (url.pathname.startsWith('/api/sync') || url.pathname.startsWith('/api/pair')) {
        if (!env.DB) return json({ error: 'sync_not_configured' }, 503, cors)
        return await syncRoutes(req, url, env, device, ip, cors, ctx)
      }
      return json({ error: 'not_found' }, 404, cors)
    } catch (e) {
      return json({ error: 'server_error', detail: String(e?.message || e).slice(0, 200) }, 502, cors)
    }
  }
}

// ---------- Open Food Facts ----------

function normalizeOff(p, code) {
  const n = p.nutriments || {}
  const kcal = n['energy-kcal_100g'] ?? (n['energy_100g'] != null ? n['energy_100g'] / 4.184 : null)
  if (kcal == null) return null
  const servingG = Math.round(parseFloat(String(p.serving_size || '').match(/([\d.]+)\s*g/i)?.[1])) || null
  return {
    source: 'off',
    code: code || p.code,
    name: p.product_name || p.generic_name || 'Unnamed product',
    brand: (p.brands || '').split(',')[0].trim() || null,
    image: p.image_front_small_url || null,
    per100: { kcal: Math.round(kcal), p: r1(n.proteins_100g), c: r1(n.carbohydrates_100g), f: r1(n.fat_100g) },
    servingG
  }
}

async function barcode(code) {
  const fields = 'code,product_name,generic_name,brands,nutriments,serving_size,image_front_small_url'
  const res = await fetch(`${OFF}/api/v2/product/${code}.json?fields=${fields}`, { headers: { 'User-Agent': UA } })
  if (res.status === 404) return json({ found: false, code }, 404)
  if (!res.ok) throw new Error(`off ${res.status}`)
  const data = await res.json()
  const item = data.status === 1 ? normalizeOff(data.product, code) : null
  return item ? json({ found: true, item }) : json({ found: false, code }, 404)
}

// Popular products first (unique_scans_n), Canadian shelf first, then ranked by how well the name matches every word typed.
const OFF_FIELDS = 'code,product_name,brands,nutriments,serving_size,image_front_small_url'
const offUrl = (host, q, extra = '') => `https://${host}/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&json=1&page_size=20&sort_by=unique_scans_n&fields=${OFF_FIELDS}${extra}`

export function rankFoods(items, q) {
  const toks = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const score = it => {
    const hay = `${it.brand || ''} ${it.name}`.toLowerCase()
    const name = it.name.toLowerCase()
    const hit = toks.filter(t => hay.includes(t)).length
    if (!toks.length) return 0
    return hit * 10 + (hit === toks.length ? 20 : 0) + (name.startsWith(toks[0]) ? 6 : 0) - Math.min(8, name.length / 12)
  }
  const seen = new Set()
  return items
    .filter(it => { const k = (it.brand || '') + '|' + it.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
    .map((it, i) => ({ it, s: score(it), i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map(x => x.it)
}

// Restaurant / meal-kit items (worker/src/chains.js). Matched locally so they rank above random OFF products.
export function chainMatches(q, list = CHAINS) {
  const toks = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (!toks.length) return []
  return list.filter(it => { const hay = `${it.brand} ${it.name}`.toLowerCase(); return toks.every(t => hay.includes(t)) })
    .map(it => ({ source: 'chain', code: `chain:${it.brand}:${it.name}`.toLowerCase().replace(/\s+/g, '-'), name: it.name, brand: it.brand, image: null, per100: it.per100, servingG: it.servingG || null }))
}
async function search(q, env) {
  const offGet = url => fetch(url, { headers: { 'User-Agent': UA } })
    .then(r => (r.ok ? r.json() : { products: [] }))
    .then(d => (d.products || []).map(p => normalizeOff(p)).filter(Boolean))
    .catch(() => [])
  const caP = offGet(offUrl('ca.openfoodfacts.org', q))
  const worldP = offGet(offUrl('world.openfoodfacts.org', q))
  const usdaP = env.USDA_API_KEY
    ? fetch(`https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${env.USDA_API_KEY}&query=${encodeURIComponent(q)}&pageSize=8&dataType=Foundation,SR%20Legacy`)
        .then(r => (r.ok ? r.json() : { foods: [] }))
        .then(d => (d.foods || []).map(normalizeUsda).filter(Boolean))
        .catch(() => [])
    : Promise.resolve([])
  const [usda, ca, world] = await Promise.all([usdaP, caP, worldP])
  const all = rankFoods([...usda, ...ca, ...world], q)
  return json({ items: [...chainMatches(q), ...all].slice(0, 20) })
}

function normalizeUsda(f) {
  const get = id => f.foodNutrients?.find(n => n.nutrientId === id || n.nutrientNumber === String(id))?.value
  const kcal = get(1008) ?? get(208)
  if (kcal == null) return null
  return { source: 'usda', code: `fdc:${f.fdcId}`, name: f.description, brand: null, image: null,
    per100: { kcal: Math.round(kcal), p: r1(get(1003) ?? get(203)), c: r1(get(1005) ?? get(205)), f: r1(get(1004) ?? get(204)) }, servingG: null }
}

// ---------- Gemini meal recognition ----------

const SNAP_PROMPT = `You are a nutrition assistant. Identify every distinct food or drink visible in this photo.
For each item estimate the portion in grams (or ml for drinks, treat 1 ml = 1 g) and its total kcal, protein, carbs and fat for that portion.
Use typical restaurant/home recipes when ingredients are hidden, and do not under-estimate fat: photo estimates tend to run low.
Sauces: list every visible sauce, dressing, mayo, ketchup, cheese or butter as its own item, named plainly ("Ranch dressing", "Ketchup"), with grams (a tablespoon is about 15 g; a drizzle 10–15 g; a generous pour 30 g). Salads, wraps, burgers, bowls, fries and pasta are usually dressed even when it is hard to see: then add one "Dressing / sauce (likely)" item of about 15 g with confidence 0.3.
Do not add cooking oil you cannot see — the app asks the user about it separately. Set confidence 0–1 for how sure you are about the portion size.
Title: 2–4 words describing the plate, lowercase, e.g. "chicken & rice". If there is no food, return an empty items list.`

const SNAP_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' }, grams: { type: 'NUMBER' }, kcal: { type: 'NUMBER' },
          p: { type: 'NUMBER' }, c: { type: 'NUMBER' }, f: { type: 'NUMBER' }, confidence: { type: 'NUMBER' }
        },
        required: ['name', 'grams', 'kcal', 'p', 'c', 'f', 'confidence']
      }
    }
  },
  required: ['title', 'items']
}

// ---------- Beet chat ----------

const BEET_SYSTEM = `You are Beet, the coach inside the BeetFit app (training, food logging, camera rep counting, progress).
Answer like a sharp, friendly personal trainer and nutrition coach: short, concrete, practical. Use the user's numbers from CONTEXT when they matter (targets, what they ate today, their plan, recent weights, check-ins, pain reports) and say which number you used.
Format: plain text. At most ~120 words unless the user asks for more. Up to 5 short bullet lines with "- " when listing. No headings, no tables, no emoji.
Reply in the language the user writes in.
Scope: workouts, exercise technique and swaps, meals and macros, hydration, sleep, recovery, habits, motivation, and how to use BeetFit (log food by photo or barcode, camera counts reps, warm-up, swap an exercise with the ⋯ menu, report pain, weekly check-in, sync, coach code). For other topics, say briefly that you help with training and food.
Safety: you are not a doctor. For chest pain, fainting, sharp or worsening joint pain, or symptoms of illness, tell them to stop and get medical help. Don't diagnose. Don't recommend eating below their calorie target, losing more than about 1% of body weight a week, or skipping meals to compensate. If they describe restricting, bingeing, purging or guilt about food, respond with care, don't give numbers, and suggest talking to a doctor or an eating-disorder helpline.
Never invent data you don't have; if CONTEXT lacks something, ask or give a general answer.`

async function chat(body, env) {
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash'
  const msgs = body.messages.slice(-16).map(m => ({
    role: m.role === 'model' ? 'model' : 'user',
    parts: [{ text: cleanText(m.text, 1500) || '…' }]
  }))
  if (msgs[0].role !== 'user') msgs.shift()
  const context = cleanText(body.context, 4000)
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: `${BEET_SYSTEM}\n\nCONTEXT (today is ${cleanText(body.today, 10) || 'unknown'}):\n${context || 'none'}` }] },
      contents: msgs,
      generationConfig: { temperature: 0.6, maxOutputTokens: 700, thinkingConfig: { thinkingBudget: 0 } },
      safetySettings: [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
    })
  })
  if (res.status === 429) throw new Error('gemini_rate_limited')
  if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 160)}`)
  const data = await res.json()
  const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim()
  return { text: text || 'I couldn’t answer that one. Try asking it another way.', model }
}

async function geminiPing(env) {
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash'
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with the single word: ok' }] }], generationConfig: { maxOutputTokens: 5 } })
    })
    if (res.ok) return { ok: true, status: 200 }
    const body = await res.json().catch(() => ({}))
    return { ok: false, status: res.status, error: String(body.error?.message || '').slice(0, 200) }
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e).slice(0, 200) }
  }
}

async function snap(buf, mimeType, env) {
  const t0 = Date.now()
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash'
  const data64 = toBase64(buf)
  // Latency: 2.5 Flash "thinks" by default (several seconds). For reading a plate it adds little, so switch it
  // off, ask for a medium-resolution image (fewer tokens) and cap the answer. If the model rejects the
  // option, retry once without it.
  const call = lean => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ inlineData: { mimeType, data: data64 } }, { text: SNAP_PROMPT }] }],
      generationConfig: {
        responseMimeType: 'application/json', responseSchema: SNAP_SCHEMA, temperature: 0.2,
        ...(lean ? { maxOutputTokens: 900, mediaResolution: 'MEDIA_RESOLUTION_MEDIUM', ...(/2\.5-flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}) } : {})
      }
    })
  })
  let res = await call(true)
  if (res.status === 400) res = await call(false)
  if (res.status === 429) throw new Error('gemini_rate_limited')
  if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 160)}`)
  const data = await res.json()
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '{}'
  const out = JSON.parse(text)
  const items = (out.items || []).slice(0, 8).map(i => fixSauce({
    name: String(i.name).slice(0, 60),
    grams: Math.max(1, Math.round(i.grams)),
    kcal: Math.max(0, Math.round(i.kcal)),
    p: r1(i.p), c: r1(i.c), f: r1(i.f),
    confidence: Math.max(0, Math.min(1, +i.confidence || 0))
  }))
  return { title: String(out.title || '').slice(0, 40), items, model, ms: Date.now() - t0 }
}

// ---------- device tokens ----------
// token = <uuid>.<issued unix>.<base64url HMAC-SHA256(secret, "<uuid>.<issued>")>

async function issueToken(secret) {
  const body = `${crypto.randomUUID()}.${Math.floor(Date.now() / 1000)}`
  return `${body}.${b64url(await hmac(new TextEncoder().encode(secret), body))}`
}

async function authenticate(req, env) {
  const raw = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
  if (!raw) return env.ALLOW_UNSIGNED === '1' ? { id: 'dev' } : null
  if (!env.DEVICE_SECRET) return null
  const parts = raw.split('.')
  if (parts.length !== 3) return null
  const [id, ts, sig] = parts
  if (!/^[0-9a-f-]{36}$/.test(id) || !/^\d{9,11}$/.test(ts)) return null
  const want = b64url(await hmac(new TextEncoder().encode(env.DEVICE_SECRET), `${id}.${ts}`))
  return timingSafeEqual(want, sig) ? { id } : null
}

async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)))
}

// ---------- sync (Cloudflare D1) ----------
// One JSON document per user. Devices map to users; a 6-digit pairing code links a new device to an
// existing user. Optimistic concurrency: PUT carries the rev it was based on, a stale rev gets 409 + server copy.

const MAX_DOC = 900 * 1024
let schemaReady = false

async function ensureSchema(db) {
  if (schemaReady) return
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS docs (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS pairs (code TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS coaches (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, coach_id TEXT NOT NULL, client_id TEXT NOT NULL UNIQUE, since INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, link_id TEXT NOT NULL, by TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE INDEX IF NOT EXISTS messages_link ON messages (link_id, id)'),
    db.prepare('CREATE TABLE IF NOT EXISTS overrides (link_id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)')
  ])
  // Added after the first release: the light per-user summary coaches see in their client list.
  try { await db.prepare('ALTER TABLE docs ADD COLUMN summary TEXT').run() } catch { /* already there */ }
  schemaReady = true
}

async function userOf(db, deviceId) {
  const row = await db.prepare('SELECT user_id FROM devices WHERE device_id = ?').bind(deviceId).first()
  const now = Date.now()
  if (row) { await db.prepare('UPDATE devices SET seen = ? WHERE device_id = ?').bind(now, deviceId).run(); return row.user_id }
  const userId = crypto.randomUUID()
  await db.prepare('INSERT INTO devices (device_id, user_id, created, seen) VALUES (?, ?, ?, ?)').bind(deviceId, userId, now, now).run()
  return userId
}

async function readDoc(db, userId) {
  const row = await db.prepare('SELECT data, rev, updated FROM docs WHERE user_id = ?').bind(userId).first()
  const devices = (await db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').bind(userId).first())?.n || 1
  return row ? { rev: row.rev, updated: row.updated, data: JSON.parse(row.data), devices } : { rev: 0, updated: 0, data: null, devices }
}

async function syncRoutes(req, url, env, device, ip, cors, ctx) {
  const db = env.DB
  await ensureSchema(db)
  const userId = await userOf(db, device.id)

  if (url.pathname === '/api/sync' && req.method === 'GET') return json(await readDoc(db, userId), 200, { ...cors, 'cache-control': 'no-store' })

  if (url.pathname === '/api/sync' && req.method === 'PUT') {
    const raw = await req.text()
    if (raw.length > MAX_DOC) return json({ error: 'too_large' }, 413, cors)
    let body
    try { body = JSON.parse(raw) } catch { return json({ error: 'bad_json' }, 400, cors) }
    if (!body || typeof body.data !== 'object' || !Number.isInteger(body.baseRev)) return json({ error: 'bad_request' }, 400, cors)
    const cur = await readDoc(db, userId)
    if (cur.rev !== body.baseRev) return json({ error: 'conflict', ...cur }, 409, cors)
    const rev = cur.rev + 1, now = Date.now()
    const prevSummary = (await db.prepare('SELECT summary FROM docs WHERE user_id = ?').bind(userId).first())?.summary
    const res = await db.prepare(
      'INSERT INTO docs (user_id, data, rev, updated, summary) VALUES (?1, ?2, ?3, ?4, ?6) ON CONFLICT(user_id) DO UPDATE SET data = ?2, rev = ?3, updated = ?4, summary = ?6 WHERE docs.rev = ?5'
    ).bind(userId, JSON.stringify(body.data), rev, now, cur.rev, body.summary && typeof body.summary === 'object' ? JSON.stringify(body.summary).slice(0, 4000) : null).run()
    if (!res.meta.changes) return json({ error: 'conflict', ...(await readDoc(db, userId)) }, 409, cors)
    await tellCoach(ctx, env, db, userId, prevSummary, body.summary)
    return json({ rev, updated: now, devices: cur.devices }, 200, cors)
  }

  if (url.pathname === '/api/pair' && req.method === 'POST') {
    if (!(await underLimit(env, `paircreate:${userId}`, 20))) return json({ error: 'daily_limit' }, 429, cors)
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0')
    const expires = Date.now() + 10 * 60 * 1000
    await db.batch([
      db.prepare('DELETE FROM pairs WHERE user_id = ? OR expires < ?').bind(userId, Date.now()),
      db.prepare('INSERT OR REPLACE INTO pairs (code, user_id, expires) VALUES (?, ?, ?)').bind(code, userId, expires)
    ])
    return json({ code, expires }, 200, cors)
  }

  if (url.pathname === '/api/pair/claim' && req.method === 'POST') {
    // 10 tries per IP per day: guessing 1 of 1,000,000 codes in a 10-minute window is not practical.
    if (!(await underLimit(env, `pairclaim:${ip}`, 10))) return json({ error: 'too_many_tries' }, 429, cors)
    const { code } = await req.json().catch(() => ({}))
    if (!/^\d{6}$/.test(code || '')) return json({ error: 'bad_code' }, 400, cors)
    const pair = await db.prepare('SELECT user_id, expires FROM pairs WHERE code = ?').bind(code).first()
    if (!pair || pair.expires < Date.now()) return json({ error: 'bad_code' }, 404, cors)
    if (pair.user_id === userId) return json({ error: 'same_device' }, 400, cors)
    await db.batch([
      db.prepare('UPDATE devices SET user_id = ? WHERE device_id = ?').bind(pair.user_id, device.id),
      db.prepare('DELETE FROM pairs WHERE code = ?').bind(code)
    ])
    return json(await readDoc(db, pair.user_id), 200, cors)
  }

  if (url.pathname === '/api/sync/leave' && req.method === 'POST') {
    // Unlink this device: it gets a fresh empty user next time. The last device of a user without an account
    // takes the server copy with it (nobody could ever reach it again).
    const row = await db.prepare('SELECT user_id FROM devices WHERE device_id = ?').bind(device.id).first()
    await db.prepare('DELETE FROM devices WHERE device_id = ?').bind(device.id).run()
    if (row) {
      await ensureAuthSchema(db)
      const left = await db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').bind(row.user_id).first()
      const ids = await db.prepare('SELECT COUNT(*) AS n FROM identities WHERE user_id = ?').bind(row.user_id).first()
      if (!left?.n && !ids?.n) {
        await deleteUser(db, row.user_id)
        await deleteClips(env, row.user_id).catch(() => {})
      }
    }
    return json({ ok: true }, 200, cors)
  }

  return json({ error: 'not_found' }, 404, cors)
}

// ---------- accounts ----------
async function authRoutes(req, url, env, device, ip, cors) {
  const db = env.DB
  await ensurePushSchema(db)
  await ensureAuthSchema(db)
  await ensureBillingSchema(db)
  const userId = await userOf(db, device.id)
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
  const out = (v, status = 200) => json(v, status, { ...cors, 'cache-control': 'no-store' })
  const fail = r => out({ error: r.error }, r.status || 400)

  if (url.pathname === '/api/auth/me' && req.method === 'GET') return out({ account: await accountOf(db, userId), config: authConfig(env) })

  if (url.pathname === '/api/auth/email/start' && req.method === 'POST') {
    if (!(await underLimit(env, `mailip:${ip}`, 10)) || !(await underLimit(env, `mail:${cleanEmail(body.email)}`, 5))) return out({ error: 'too_many_tries' }, 429)
    const r = await startEmail(db, env, body.email)
    return r.error ? fail(r) : out({ ok: true })
  }

  let who = null
  if (url.pathname === '/api/auth/email/verify' && req.method === 'POST') {
    if (!(await underLimit(env, `authtry:${ip}`, 40))) return out({ error: 'too_many_tries' }, 429)
    who = await verifyEmail(db, env, body.email, body.code)
  } else if (url.pathname === '/api/auth/google' && req.method === 'POST') {
    who = await verifyGoogle(env, body.credential)
  } else if (url.pathname === '/api/auth/apple' && req.method === 'POST') {
    who = await verifyApple(env, body.idToken)
  }
  if (who) {
    if (who.error) return fail(who)
    const r = await signIn(db, userId, device.id, who)
    return out({ result: r.status, account: await accountOf(db, r.userId), ...(r.status === 'switched' ? { doc: await readDoc(db, r.userId) } : {}) })
  }

  if (url.pathname === '/api/auth/signout' && req.method === 'POST') {
    await signOut(db, device.id)
    return out({ ok: true })
  }
  if (url.pathname === '/api/auth/delete' && req.method === 'POST') {
    if (body.confirm !== 'DELETE') return out({ error: 'confirm' }, 400)
    await cancelBilling(env, db, userId) // no charges after the account is gone
    await deleteUser(db, userId)
    await deleteClips(env, userId).catch(() => {}) // their exercise demo clips in R2
    return out({ ok: true })
  }
  return out({ error: 'not_found' }, 404)
}

// ---------- billing ----------

// Daily AI limits for this device: free or PRO. Billing off (no keys) → the old generous limits for everyone.
async function tierOf(env, device) {
  if (!billingOn(env) || !env.DB) return { pro: true, snaps: SNAP_DAILY_LIMIT, chats: CHAT_DAILY_LIMIT }
  await ensureSchema(env.DB)
  const ent = await entitlement(env.DB, await userOf(env.DB, device.id))
  return ent.pro ? { pro: true, ...PRO } : { pro: false, ...FREE }
}

async function billingRoutes(req, url, env, device, cors, ip = 'local') {
  const db = env.DB
  await ensureSchema(db)
  await ensureAuthSchema(db)
  const userId = await userOf(db, device.id)
  const out = (v, status = 200) => json(v, status, { ...cors, 'cache-control': 'no-store' })
  const origin = env.APP_ORIGIN || url.origin

  if (url.pathname === '/api/billing/status' && req.method === 'GET') {
    // "state", not "status": the client's api() wrapper puts the HTTP code in `status`.
    const { customer, status, ...ent } = await entitlement(db, userId)
    const on = billingOn(env)
    const lim = ent.pro ? PRO : FREE
    const usage = on ? {
      snaps: { used: Math.min(await usedToday(env, `snap:${device.id}`), lim.snaps), limit: lim.snaps },
      chats: { used: Math.min(await usedToday(env, `chat:${device.id}`), lim.chats), limit: lim.chats },
      clients: { limit: lim.clients }
    } : null
    return out({ ...ent, state: status, on, usage, manage: !!customer, appUserId: userId })
  }
  // 14 days of PRO on this install: no account, no card. Paying later is what needs an account.
  if (url.pathname === '/api/billing/trial' && req.method === 'POST') {
    if (!billingOn(env)) return out({ error: 'billing_not_configured' }, 503)
    if (!(await underLimit(env, `trialip:${ip}`, 5))) return out({ error: 'too_many_tries' }, 429)
    const r = await startTrial(db, userId)
    if (r.error) return out(r, 409)
    await track(db, 'trial_start', device.id).catch(() => {})
    return out({ ...r, ...(await entitlement(db, userId)), customer: undefined })
  }
  if (!env.STRIPE_SECRET_KEY) return out({ error: 'billing_not_configured' }, 503)
  // No account needed to pay: Stripe asks for the email. The app then offers to save PRO to an account (signing in moves it).
  const account = await accountOf(db, userId)
  if (url.pathname === '/api/billing/checkout' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}))
    const r = await checkout(env, db, userId, { plan: body.plan, origin, email: account?.email })
    if (!r.error) await track(db, 'checkout_open', device.id).catch(() => {})
    return r.error ? out(r, 400) : out(r)
  }
  if (url.pathname === '/api/billing/portal' && req.method === 'POST') {
    const r = await portal(env, db, userId, origin)
    return r.error ? out(r, 400) : out(r)
  }
  return out({ error: 'not_found' }, 404)
}

// ---------- coach mode ----------
// A coach is any user who set a coach name; they get a 6-character invite code. A client joins with it
// (one coach per client). The coach then reads the client's synced doc, messages them and can override
// calorie / protein targets. Either side can end the link.

const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // no 0/O/1/I/L
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_ABC[b % CODE_ABC.length]).join('')
const cleanText = (t, max) => String(t || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max)
const parse = t => { try { return t ? JSON.parse(t) : null } catch { return null } }

async function thread(db, linkId, limit = 100) {
  const { results } = await db.prepare('SELECT id, by, text, at, seen FROM messages WHERE link_id = ? ORDER BY id DESC LIMIT ?').bind(linkId, limit).all()
  return results.reverse().map(m => ({ ...m, seen: !!m.seen }))
}

async function override(db, linkId) {
  const row = await db.prepare('SELECT data, at FROM overrides WHERE link_id = ?').bind(linkId).first()
  return row ? { ...parse(row.data), at: row.at } : null
}

async function coachRoutes(req, url, env, device, ip, cors, ctx) {
  const db = env.DB
  await ensureSchema(db)
  const me = await userOf(db, device.id)
  const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}))
  const path = url.pathname.replace(/\/+$/, '')
  const ok = (v, s = 200) => json(v, s, { ...cors, 'cache-control': 'no-store' })
  const err = (e, s = 400) => json({ error: e }, s, cors)

  // ----- client side -----
  if (path === '/api/coach/peek' && req.method === 'POST') {
    if (!(await underLimit(env, `coachtry:${ip}`, 30))) return err('too_many_tries', 429)
    const code = cleanText(body.code, 12).toUpperCase()
    const c = await db.prepare('SELECT user_id, name FROM coaches WHERE code = ?').bind(code).first()
    if (!c) return err('bad_code', 404)
    if (c.user_id === me) return err('own_code')
    if (await coachFull(env, db, c.user_id, me)) return err('coach_full', 409)
    return ok({ name: c.name })
  }
  if (path === '/api/coach/join' && req.method === 'POST') {
    if (!(await underLimit(env, `coachtry:${ip}`, 30))) return err('too_many_tries', 429)
    const code = cleanText(body.code, 12).toUpperCase()
    const c = await db.prepare('SELECT user_id, name FROM coaches WHERE code = ?').bind(code).first()
    if (!c) return err('bad_code', 404)
    if (c.user_id === me) return err('own_code')
    if (await coachFull(env, db, c.user_id, me)) return err('coach_full', 409)
    const id = crypto.randomUUID(), now = Date.now()
    await db.prepare('INSERT INTO links (id, coach_id, client_id, since) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(client_id) DO UPDATE SET id = ?1, coach_id = ?2, since = ?4')
      .bind(id, c.user_id, me, now).run()
    return ok({ coach: { name: c.name, since: now }, msgs: [], override: null })
  }
  const asClient = await db.prepare('SELECT l.id, l.since, l.coach_id, c.name FROM links l JOIN coaches c ON c.user_id = l.coach_id WHERE l.client_id = ?').bind(me).first()
  if (path === '/api/coach/link' && req.method === 'GET') {
    if (!asClient) return ok({ coach: null })
    return ok({ coach: { name: asClient.name, since: asClient.since }, msgs: await thread(db, asClient.id), override: await override(db, asClient.id) })
  }
  if (path === '/api/coach/leave' && req.method === 'POST') {
    if (asClient) await dropLink(db, asClient.id)
    return ok({ ok: true })
  }
  if (path === '/api/coach/msg' && req.method === 'POST') {
    if (!asClient) return err('no_coach', 404)
    const res = await postMsg(env, db, me, asClient.id, 'client', body.text, ok, err)
    if (res.status === 200) {
      const doc = await db.prepare('SELECT summary FROM docs WHERE user_id = ?').bind(me).first()
      const who = parse(doc?.summary)?.name || 'Your client'
      notify(ctx, env, asClient.coach_id, { title: who, body: cleanText(body.text, 140), url: '/?coach=1', tag: `coach-${asClient.id}` })
    }
    return res
  }
  if (path === '/api/coach/seen' && req.method === 'POST') {
    if (asClient) await db.prepare("UPDATE messages SET seen = 1 WHERE link_id = ? AND by = 'coach'").bind(asClient.id).run()
    return ok({ ok: true })
  }

  // ----- coach side -----
  if (path === '/api/coach/setup' && req.method === 'POST') {
    const name = cleanText(body.name, 40)
    if (name.length < 2) return err('bad_name')
    const cur = await db.prepare('SELECT code FROM coaches WHERE user_id = ?').bind(me).first()
    if (cur) {
      await db.prepare('UPDATE coaches SET name = ? WHERE user_id = ?').bind(name, me).run()
      return ok({ name, code: cur.code })
    }
    for (let i = 0; i < 5; i++) {
      const code = newCode()
      try {
        await db.prepare('INSERT INTO coaches (user_id, name, code, created) VALUES (?, ?, ?, ?)').bind(me, name, code, Date.now()).run()
        return ok({ name, code })
      } catch { /* code collision, try another */ }
    }
    return err('server_busy', 503)
  }
  const coach = await db.prepare('SELECT name, code FROM coaches WHERE user_id = ?').bind(me).first()
  if (path === '/api/coach/code' && req.method === 'POST') {
    if (!coach) return err('not_coach', 403)
    for (let i = 0; i < 5; i++) {
      const code = newCode()
      try { await db.prepare('UPDATE coaches SET code = ? WHERE user_id = ?').bind(code, me).run(); return ok({ name: coach.name, code }) } catch { /* collision */ }
    }
    return err('server_busy', 503)
  }
  if (path === '/api/coach/clients' && req.method === 'GET') {
    if (!coach) return ok({ coach: null, clients: [] })
    const { results } = await db.prepare(
      `SELECT l.id, l.since, d.summary, d.updated,
        (SELECT COUNT(*) FROM messages m WHERE m.link_id = l.id AND m.by = 'client' AND m.seen = 0) AS unread
       FROM links l LEFT JOIN docs d ON d.user_id = l.client_id WHERE l.coach_id = ? ORDER BY l.since DESC LIMIT 200`
    ).bind(me).all()
    return ok({ coach, cap: await coachCap(env, db, me, results.length), clients: results.map(r => ({ id: r.id, since: r.since, updated: r.updated || 0, unread: r.unread, summary: parse(r.summary) })) })
  }
  const m = path.match(/^\/api\/coach\/client\/([0-9a-f-]{36})(?:\/(msg|override|remove|seen))?$/)
  if (m) {
    if (!coach) return err('not_coach', 403)
    const link = await db.prepare('SELECT id, client_id, since FROM links WHERE id = ? AND coach_id = ?').bind(m[1], me).first()
    if (!link) return err('not_found', 404)
    if (!m[2] && req.method === 'GET') {
      const doc = await db.prepare('SELECT data, updated FROM docs WHERE user_id = ?').bind(link.client_id).first()
      return ok({ id: link.id, since: link.since, updated: doc?.updated || 0, data: parse(doc?.data), msgs: await thread(db, link.id), override: await override(db, link.id) })
    }
    if (m[2] === 'msg' && req.method === 'POST') {
      const res = await postMsg(env, db, me, link.id, 'coach', body.text, ok, err)
      if (res.status === 200) notify(ctx, env, link.client_id, { title: `Coach · ${coach.name}`, body: cleanText(body.text, 140), url: '/?chat=coach', tag: 'coach' })
      return res
    }
    if (m[2] === 'seen' && req.method === 'POST') {
      await db.prepare("UPDATE messages SET seen = 1 WHERE link_id = ? AND by = 'client'").bind(link.id).run()
      return ok({ ok: true })
    }
    if (m[2] === 'override' && req.method === 'PUT') {
      const n = (v, lo, hi) => (Number.isFinite(+v) && +v >= lo && +v <= hi ? Math.round(+v) : null)
      const prev = (await override(db, link.id)) || {}
      const o = { kcal: n(body.kcal, 900, 6000), protein: n(body.protein, 30, 400), note: cleanText(body.note, 280) || null }
      // The program is its own field: a targets save that doesn't mention it keeps it; null withdraws it.
      const prog = 'program' in body ? cleanProgram(body.program) : prev.program || null
      const at = Date.now()
      if (prog) { o.program = prog; o.progAt = 'program' in body ? at : prev.progAt || at }
      if (o.kcal == null && o.protein == null && !o.note && !prog) {
        await db.prepare('DELETE FROM overrides WHERE link_id = ?').bind(link.id).run()
        return ok({ override: null })
      }
      await db.prepare('INSERT OR REPLACE INTO overrides (link_id, data, at) VALUES (?, ?, ?)').bind(link.id, JSON.stringify(o), at).run()
      if ('program' in body && prog) notify(ctx, env, link.client_id, { title: `Coach · ${coach.name}`, body: 'Built you a new training program. Open Today to apply it.', url: '/', tag: 'coach-program' })
      return ok({ override: { ...o, at } })
    }
    if (m[2] === 'remove' && req.method === 'POST') { await dropLink(db, link.id); return ok({ ok: true }) }
  }
  return err('not_found', 404)
}

// A coach-built program: up to 7 days of up to 14 exercises. Ids refer to the app's exercise library; names cover custom ones.
export function cleanProgram(raw) {
  if (!Array.isArray(raw)) return null
  const num = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : d)
  const days = raw.slice(0, 7).map((d, i) => ({
    name: cleanText(d?.name, 40) || `Day ${i + 1}`,
    ...(d?.run ? { run: true } : {}),
    exercises: (Array.isArray(d?.exercises) ? d.exercises : []).slice(0, 14).map(e => ({
      id: cleanText(e?.id, 40), name: cleanText(e?.name, 60),
      sets: num(e?.sets, 1, 10, 3), reps: cleanText(e?.reps, 16) || '10', rest: num(e?.rest, 0, 600, 75)
    })).filter(e => e.name)
  })).filter(d => d.exercises.length)
  return days.length ? days : null
}

async function postMsg(env, db, me, linkId, by, raw, ok, err) {
  const text = cleanText(raw, 1000)
  if (!text) return err('empty')
  if (!(await underLimit(env, `msg:${me}`, 200))) return err('daily_limit', 429)
  const at = Date.now()
  const r = await db.prepare('INSERT INTO messages (link_id, by, text, at) VALUES (?, ?, ?, ?)').bind(linkId, by, text, at).run()
  return ok({ msg: { id: r.meta?.last_row_id ?? null, by, text, at, seen: false } })
}

async function dropLink(db, linkId) {
  await db.batch([
    db.prepare('DELETE FROM messages WHERE link_id = ?').bind(linkId),
    db.prepare('DELETE FROM overrides WHERE link_id = ?').bind(linkId),
    db.prepare('DELETE FROM links WHERE id = ?').bind(linkId)
  ])
}

// ---------- push notifications ----------
// Browsers hand us an endpoint on their vendor's push service; only those hosts are accepted,
// so the Worker can't be pointed at arbitrary URLs.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/]
const okEndpoint = e => { try { const u = new URL(e); return u.protocol === 'https:' && PUSH_HOSTS.some(r => r.test(u.hostname)) } catch { return false } }

async function ensurePushSchema(db) {
  await ensureSchema(db)
  await db.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, tz TEXT NOT NULL, prefs TEXT NOT NULL, next_at INTEGER, next_kind TEXT, created INTEGER NOT NULL, fails INTEGER NOT NULL DEFAULT 0)').run()
  await db.prepare('CREATE INDEX IF NOT EXISTS push_due ON push_subs (next_at)').run()
  try { await db.prepare('ALTER TABLE push_subs ADD COLUMN events TEXT').run() } catch { /* already there */ }
}

async function pushRoutes(req, url, env, device, cors, ctx) {
  const db = env.DB
  if (!env.VAPID_JWK) return json({ error: 'push_not_configured' }, 503, cors)
  await ensurePushSchema(db)
  const me = await userOf(db, device.id)
  const body = await req.json().catch(() => ({}))
  const ok = v => json(v, 200, { ...cors, 'cache-control': 'no-store' })

  if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
    const sub = body.sub || {}
    if (!okEndpoint(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return json({ error: 'bad_subscription' }, 400, cors)
    const tz = validTz(body.tz) ? body.tz : 'UTC'
    const prefs = cleanPrefs(body.prefs)
    const events = cleanEvents(body.events)
    const due = nextDue(prefs, tz, Date.now(), events)
    await db.prepare(`INSERT INTO push_subs (endpoint, user_id, p256dh, auth, tz, prefs, next_at, next_kind, created, events) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(endpoint) DO UPDATE SET user_id = ?2, p256dh = ?3, auth = ?4, tz = ?5, prefs = ?6, next_at = ?7, next_kind = ?8, fails = 0, events = ?10`)
      .bind(sub.endpoint, me, String(sub.keys.p256dh).slice(0, 200), String(sub.keys.auth).slice(0, 60), tz, JSON.stringify(prefs), due?.at ?? null, due?.kind ?? null, Date.now(), JSON.stringify(events)).run()
    return ok({ ok: true, prefs, events: events.length, next: due })
  }
  if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    await db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').bind(String(body.endpoint || ''), me).run()
    return ok({ ok: true })
  }
  if (url.pathname === '/api/push/test' && req.method === 'POST') {
    const row = await db.prepare('SELECT * FROM push_subs WHERE endpoint = ? AND user_id = ?').bind(String(body.endpoint || ''), me).first()
    if (!row) return json({ error: 'not_subscribed' }, 404, cors)
    const r = await sendPush({ endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth }, { title: 'BeetFit', body: 'Notifications are on. Reminders come at the times you picked.', url: '/', tag: 'test' }, env, { urgency: 'high' })
    if (r.gone) await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(row.endpoint).run()
    return ok({ ok: r.ok, pushStatus: r.status }) // not "status": the client wrapper uses that for the HTTP code
  }
  return json({ error: 'not_found' }, 404, cors)
}

// A client's session just became complete (first sync where today's training is done): ping their coach once.
// Proof for both sides that the app did its job: what was done, how much the camera verified, the form score.
export async function tellCoach(ctx, env, db, clientId, prevSummary, next) {
  const t = next && typeof next === 'object' ? next.train : null
  if (!t || !t.done || !Number.isFinite(t.sets)) return false
  const before = parse(prevSummary)?.train
  if (before?.done && before.date === t.date) return false
  const link = await db.prepare('SELECT id, coach_id FROM links WHERE client_id = ?').bind(clientId).first()
  if (!link) return false
  const who = String(next.name || 'Your client').slice(0, 40)
  const bits = [String(t.name || 'Session').split('—').pop().trim().slice(0, 40), `${t.sets}${t.planned ? `/${t.planned}` : ''} sets`]
  if (t.cam > 0) bits.push(`${t.cam} camera-verified`)
  if (Number.isFinite(t.form)) bits.push(`form ${t.form}%`)
  notify(ctx, env, link.coach_id, { title: `${who} trained`, body: bits.join(' · '), url: '/?coach=1', tag: `session-${link.id}` })
  return true
}

// Push to every device of a user (coach messages). Runs after the response.
function notify(ctx, env, userId, payload) {
  if (!env.VAPID_JWK || !env.DB) return
  const job = (async () => {
    await ensurePushSchema(env.DB)
    const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth, prefs FROM push_subs WHERE user_id = ?').bind(userId).all()
    await Promise.all(results.filter(r => parse(r.prefs)?.coach !== false).map(async r => {
      const res = await sendPush(r, payload, env, { urgency: 'high', topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) }).catch(() => ({ ok: false }))
      if (res.gone) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(r.endpoint).run()
    }))
  })().catch(() => {})
  if (ctx?.waitUntil) ctx.waitUntil(job)
  return job
}

// Once a day, 18:00 in the coach's own time zone (the cron runs every 15 min, so the 18:00–18:14 window fires once):
// which of their clients have gone quiet on training. Silent when nobody is overdue.
export async function runCoachDigest(env, now = Date.now()) {
  if (!env.VAPID_JWK || !env.DB) return 0
  const db = env.DB
  await ensureSchema(db); await ensurePushSchema(db)
  const { results: subs } = await db.prepare('SELECT user_id, tz FROM push_subs WHERE user_id IN (SELECT user_id FROM coaches) GROUP BY user_id').all()
  let sent = 0
  for (const sub of subs) {
    const tz = validTz(sub.tz) ? sub.tz : 'UTC'
    const { hour, minute } = localHour(now, tz)
    if (hour !== 18 || minute >= 15) continue
    const { results } = await db.prepare('SELECT l.client_id AS id, d.summary FROM links l JOIN docs d ON d.user_id = l.client_id WHERE l.coach_id = ?').bind(sub.user_id).all()
    const msg = digestMessage(overdueClients(results.map(r => ({ id: r.id, summary: parse(r.summary) })), localDay(now, tz)))
    if (!msg) continue
    await notify(null, env, sub.user_id, msg); sent++
  }
  return sent
}

// The free device trial has no Stripe behind it to announce its end, so the Worker does: one push, two days before,
// at noon in the person's own time zone (the 12:00–12:14 cron tick). Only for people still on the trial alone.
export const trialEndingMessage = () => ({ title: 'PRO ends in 2 days', body: 'No card on file, so it just stops and nothing is charged. Your plan and logs stay. Keep PRO from Settings.', url: '/?pro=1', tag: 'trial' })
export async function runTrialNotes(env, now = Date.now()) {
  if (!env.VAPID_JWK || !env.DB || !billingOn(env)) return 0
  const db = env.DB
  await ensurePushSchema(db); await ensureBillingSchema(db)
  // Ends between 1.5 and 2.5 days from now: exactly one local noon falls inside that band.
  const { results } = await db.prepare("SELECT p.user_id, p.tz FROM push_subs p JOIN subs s ON s.user_id = p.user_id WHERE s.source = 'trial' AND s.status = 'trialing' AND s.period_end > ? AND s.period_end <= ? GROUP BY p.user_id")
    .bind(now + 1.5 * 864e5, now + 2.5 * 864e5).all()
  let sent = 0
  for (const row of results) {
    const { hour, minute } = localHour(now, validTz(row.tz) ? row.tz : 'UTC')
    if (hour !== 12 || minute >= 15) continue
    const ent = await entitlement(db, row.user_id)
    if (!ent.pro || ent.source !== 'trial') continue // already paying
    await notify(null, env, row.user_id, trialEndingMessage()); sent++
  }
  return sent
}

export async function runReminders(env, now = Date.now()) {
  if (!env.VAPID_JWK || !env.DB) return { sent: 0 }
  const db = env.DB
  await ensurePushSchema(db)
  const { results } = await db.prepare('SELECT * FROM push_subs WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT 200').bind(now).all()
  const docs = new Map()
  let sent = 0, quiet = 0
  for (const row of results) {
    const prefs = cleanPrefs(parse(row.prefs))
    const events = (parse(row.events) || []).filter(e => e && e.at > now - 3 * 3600e3)
    // Missed by more than 2 h (Worker paused, clock jump): skip rather than nag at the wrong time.
    if (now - row.next_at < 2 * 3600 * 1000) {
      if (!docs.has(row.user_id)) docs.set(row.user_id, parse((await db.prepare('SELECT data FROM docs WHERE user_id = ?').bind(row.user_id).first())?.data))
      const day = localDay(row.next_at, row.tz)
      const msg = row.next_kind === 'event'
        ? eventMessage(events.find(e => e.at === row.next_at), docs.get(row.user_id), day)
        : message(row.next_kind, docs.get(row.user_id), day, prefs)
      if (msg) {
        const r = await sendPush(row, msg, env, { ttl: 2 * 3600, topic: (msg.tag || row.next_kind).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) }).catch(() => ({ ok: false }))
        if (r.gone) { await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(row.endpoint).run(); continue }
        if (r.ok) sent++
      } else quiet++
    }
    const left = events.filter(e => e.at > row.next_at)
    const due = nextDue(prefs, row.tz, Math.max(now, row.next_at) + 1000, left)
    await db.prepare('UPDATE push_subs SET next_at = ?, next_kind = ?, events = ? WHERE endpoint = ?').bind(due?.at ?? null, due?.kind ?? null, JSON.stringify(left), row.endpoint).run()
  }
  return { due: results.length, sent, quiet }
}

// Free coaches can have FREE.clients linked clients; PRO coaches more. Billing off → no cap.
// Existing links are never cut: the cap only blocks new joins.
async function coachCap(env, db, coachId, count) {
  if (!billingOn(env)) return { on: false, used: count, limit: null, pro: true }
  const ent = await entitlement(db, coachId)
  const limit = (ent.pro ? PRO : FREE).clients
  return { on: true, used: count, limit, pro: ent.pro }
}
async function coachFull(env, db, coachId, clientId) {
  if (!billingOn(env)) return false
  const already = await db.prepare('SELECT 1 AS x FROM links WHERE coach_id = ? AND client_id = ?').bind(coachId, clientId).first()
  if (already) return false
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM links WHERE coach_id = ?').bind(coachId).first())?.n || 0
  const cap = await coachCap(env, db, coachId, n)
  return cap.used >= cap.limit
}

// ---------- helpers ----------

// Today's count for a limit key without spending a use (for the usage meters).
async function usedToday(env, key) {
  if (!env.RATE) return 0
  return +(await env.RATE.get(`${key}:${new Date().toISOString().slice(0, 10)}`)) || 0
}

// Per-minute cap from the Workers rate-limit binding (wrangler.toml → [[ratelimits]] BURST). Not bound → no cap.
async function burstOk(env, key) {
  if (!env.BURST?.limit) return true
  try { return (await env.BURST.limit({ key })).success } catch { return true }
}

async function underLimit(env, key, max) {
  if (!env.RATE) return true // KV not bound → no per-user cap (Gemini's own quota still applies)
  const k = `${key}:${new Date().toISOString().slice(0, 10)}`
  const n = +(await env.RATE.get(k)) || 0
  if (n >= max) return false
  await env.RATE.put(k, String(n + 1), { expirationTtl: 60 * 60 * 26 })
  return true
}

async function withCache(req, ctx, ttl, produce, cors) {
  const cache = caches.default
  const key = new Request(new URL(req.url).toString(), { method: 'GET' }) // cache key ignores the token
  const hit = await cache.match(key)
  if (hit) return addHeaders(hit, cors)
  const res = await produce()
  if (res.status === 200 || res.status === 404) {
    const copy = new Response(res.clone().body, res)
    copy.headers.set('cache-control', `public, max-age=${res.status === 200 ? ttl : 3600}`)
    ctx.waitUntil(cache.put(key, copy))
  }
  return addHeaders(res, cors)
}

function corsHeaders(req, env) {
  const origin = req.headers.get('origin') || ''
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim())
  const ok = allowed.includes('*') || allowed.includes(origin)
  return {
    'access-control-allow-origin': ok ? origin || '*' : allowed[0],
    'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400',
    vary: 'origin'
  }
}

function addHeaders(res, extra) {
  const r = new Response(res.body, res)
  for (const [k, v] of Object.entries(extra)) r.headers.set(k, v)
  return r
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const r1 = v => (v == null || isNaN(v) ? 0 : Math.round(v * 10) / 10)
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

export { authenticate, issueToken, normalizeOff, normalizeUsda }
