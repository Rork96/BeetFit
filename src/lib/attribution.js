// Which ad brought this install: the utm tags of the first link it was opened from, plus `hook` (the ad's angle,
// picks the welcome headline). First touch only, kept on the phone and sent with the funnel counters.
// Campaign names only: click IDs (fbclid, gclid) are never read.
const KEY = 'beetfit_att'
const FIELDS = { utm_source: 'source', utm_medium: 'medium', utm_campaign: 'campaign', utm_content: 'content', utm_term: 'term', hook: 'hook' }
export const HOOKS = ['checkin', 'camera', 'plan', 'food']

export function captureAttribution(search = typeof location === 'undefined' ? '' : location.search) {
  try {
    const p = new URLSearchParams(search), a = {}
    for (const [q, k] of Object.entries(FIELDS)) { const v = (p.get(q) || '').trim(); if (v) a[k] = v.slice(0, 120) }
    if (a.hook && !HOOKS.includes(a.hook)) delete a.hook
    if (!Object.keys(a).length || localStorage.getItem(KEY)) return null
    localStorage.setItem(KEY, JSON.stringify(a))
    return a
  } catch { return null }
}

export function attribution() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null } catch { return null }
}

export const adHook = () => attribution()?.hook || null
