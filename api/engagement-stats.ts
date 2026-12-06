import type { VercelRequest, VercelResponse } from '@vercel/node'
import crypto from 'crypto'

// GET /api/engagement-stats  (admin only; header x-admin-token)
// Counts for the admin "Engagement" tab: GA4 engagement per site (last 30 days
// vs the 30 before), newsletter subscribers per site, and ACHE Study Smart
// members. Counts only: no names or emails ever leave this function.

// Same admin password check as api/admin-leads.ts (SHA-256 of the x-admin-token header).
const PWD_HASH = 'bdb8ef9d9f9b64b5b74f75931e144f589f7b0ab405d3c77c3c773684e40d6c1b'
const SB_URL = 'https://kolxfjisvizwayyrlzyx.supabase.co'
const ACHE_COUNTS_URL = 'https://jujausywufjkprcghduy.supabase.co/functions/v1/admin-engagement-counts'

const PROPERTIES = [
  { id: '496433313', name: 'quantum5dconsulting.com' },
  { id: '546933895', name: 'quantum5d.ai' },
  { id: '526612193', name: 'ACHE Study Smart' },
]

const RANGES = [
  { name: 'cur', startDate: '30daysAgo', endDate: 'yesterday' },
  { name: 'prev', startDate: '60daysAgo', endDate: '31daysAgo' },
]

// GA4 events counted as "expert clicks" (sent by public/js/q5d-events.js on quantum5d.ai).
const EXPERT_EVENTS = ['ask_question_click', 'invite_to_speak_click', 'newsletter_signup', 'share_click']

const DAY = 86400000

function sha256(s: string) {
  return crypto.createHash('sha256').update(s).digest('hex')
}

// ---------------- GA4 auth (same service account as api/ga4-stats.ts) ----------------
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GA4_BASE = 'https://analyticsdata.googleapis.com/v1beta/properties'
let cachedToken: { token: string; expiresAt: number } | null = null

function base64url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input) : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function getAccessToken(): Promise<string> {
  const raw = process.env.GA4_SERVICE_ACCOUNT_KEY
  if (!raw) throw new Error('GA4 not configured')
  const sa = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as { client_email: string; private_key: string }
  const now = Math.floor(Date.now() / 1000)
  if (cachedToken && cachedToken.expiresAt > now) return cachedToken.token

  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  }))
  const sign = crypto.createSign('RSA-SHA256')
  sign.update(header + '.' + claims)
  const jwt = header + '.' + claims + '.' + base64url(sign.sign(sa.private_key))

  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(jwt),
  })
  if (!resp.ok) throw new Error('GA4 token exchange failed: ' + resp.status)
  const data = await resp.json()
  cachedToken = { token: data.access_token, expiresAt: now + 3000 }
  return data.access_token
}

interface GAReport {
  dimensionHeaders?: Array<{ name: string }>
  rows?: Array<{ dimensionValues?: Array<{ value: string }>; metricValues?: Array<{ value: string }> }>
}

// Turn a report into rows of { range, dims: {name: value}, m: [numbers] }.
// GA4 adds a "dateRange" dimension when a request has 2+ date ranges.
function readRows(rep: GAReport) {
  const names = (rep.dimensionHeaders || []).map((d) => d.name)
  return (rep.rows || []).map((row) => {
    const dims: Record<string, string> = {}
    names.forEach((n, i) => { dims[n] = (row.dimensionValues || [])[i]?.value || '' })
    return {
      range: dims.dateRange || 'cur',
      dims,
      m: (row.metricValues || []).map((v) => Number(v.value) || 0),
    }
  })
}

function byRange(rep: GAReport, metricIndex: number, filter?: (dims: Record<string, string>) => boolean) {
  const out = { cur: 0, prev: 0 }
  for (const r of readRows(rep)) {
    if (filter && !filter(r.dims)) continue
    if (r.range === 'cur' || r.range === 'prev') out[r.range] += r.m[metricIndex] || 0
  }
  return out
}

async function ga4Site(token: string, propertyId: string) {
  const resp = await fetch(GA4_BASE + '/' + propertyId + ':batchRunReports', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        // 0. New vs returning users
        { dateRanges: RANGES, dimensions: [{ name: 'newVsReturning' }], metrics: [{ name: 'activeUsers' }] },
        // 1. Engagement time: total engaged seconds and active users
        { dateRanges: RANGES, metrics: [{ name: 'userEngagementDuration' }, { name: 'activeUsers' }] },
        // 2. Top 5 blog pages by views (current period)
        {
          dateRanges: [RANGES[0]],
          dimensions: [{ name: 'pagePath' }],
          metrics: [{ name: 'screenPageViews' }],
          dimensionFilter: { filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value: '/blog/' } } },
          orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
          limit: 5,
        },
        // 3. Sessions from LinkedIn (source contains linkedin or lnkd.in)
        {
          dateRanges: RANGES,
          dimensions: [{ name: 'sessionSource' }],
          metrics: [{ name: 'sessions' }],
          dimensionFilter: { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'PARTIAL_REGEXP', value: 'linkedin|lnkd\\.in', caseSensitive: false } } },
        },
        // 4. Expert-click events
        {
          dateRanges: RANGES,
          dimensions: [{ name: 'eventName' }],
          metrics: [{ name: 'eventCount' }],
          dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: EXPERT_EVENTS } } },
        },
      ],
    }),
  })
  if (!resp.ok) throw new Error('GA4 ' + resp.status)
  const reports: GAReport[] = (await resp.json()).reports || []

  const newUsers = byRange(reports[0], 0, (d) => d.newVsReturning === 'new')
  const returning = byRange(reports[0], 0, (d) => d.newVsReturning === 'returning')
  const engaged = byRange(reports[1], 0)
  const active = byRange(reports[1], 1)
  const avg = (r: 'cur' | 'prev') => (active[r] ? Math.round(engaged[r] / active[r]) : 0)

  const events: Record<string, { cur: number; prev: number }> = {}
  for (const name of EXPERT_EVENTS) events[name] = byRange(reports[4], 0, (d) => d.eventName === name)

  return {
    error: null as string | null,
    new_users: newUsers,
    returning_users: returning,
    avg_engagement_seconds: { cur: avg('cur'), prev: avg('prev') },
    top_blog_pages: readRows(reports[2]).map((r) => ({ path: r.dims.pagePath, views: r.m[0] })),
    linkedin_sessions: byRange(reports[3], 0),
    expert_events: events,
  }
}

// ---------------- Newsletter subscribers (Supabase leads table) ----------------
// Bot rule (same test as isSuspiciousEmail in both api/subscribe.ts files, plus
// rows already marked status = 'bot'): a Gmail address with 3+ dots or a double
// dot before the @, any address with a double dot, or 3+ one-letter pieces
// between dots (a.b.c.d style).
function isLikelyBot(status: string, email: string): boolean {
  if (status === 'bot') return true
  const e = (email || '').toLowerCase().trim()
  const local = e.split('@')[0] || ''
  const domain = e.split('@')[1] || ''
  if (/\.\./.test(local)) return true
  if (domain === 'gmail.com' && (local.match(/\./g) || []).length >= 3) return true
  if (local.split('.').filter((p) => p.length === 1).length >= 3) return true
  return false
}

// Which site a row came from. Both sites save source = 'newsletter'; they differ in
// how they save the rest: quantum5d.ai uses double opt-in (message "confirm:<token>",
// then "Newsletter signup (confirmed)"); quantum5dconsulting.com saves status
// "subscribed" with message "Newsletter signup" or "Lead magnet: ...".
function siteOf(status: string, message: string): string {
  const m = message || ''
  if (m.indexOf('confirm:') === 0 || m.indexOf('(confirmed)') >= 0) return 'quantum5d.ai'
  if (status === 'subscribed' || status === 'unsubscribed' || m.indexOf('Lead magnet:') === 0) return 'quantum5dconsulting.com'
  return 'unknown'
}

async function subscriberCounts() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Server misconfigured')
  const r = await fetch(SB_URL + '/rest/v1/leads?source=eq.newsletter&select=status,message,email,created_at&limit=100000', {
    headers: { apikey: key, Authorization: 'Bearer ' + key },
  })
  if (!r.ok) throw new Error('Supabase ' + r.status)
  const rows: Array<{ status: string; message: string; email: string; created_at: string }> = await r.json()

  const blank = () => ({ active: 0, new_30d: 0, awaiting_confirmation: 0, unsubscribed: 0, likely_bots: 0 })
  const out: Record<string, ReturnType<typeof blank>> = {
    'quantum5d.ai': blank(),
    'quantum5dconsulting.com': blank(),
    unknown: blank(),
  }
  const now = Date.now()
  for (const row of rows) {
    const s = out[siteOf(row.status, row.message)]
    if (isLikelyBot(row.status, row.email)) { s.likely_bots++; continue }
    if (row.status === 'confirmed' || row.status === 'subscribed') {
      s.active++
      if (now - Date.parse(row.created_at) <= 30 * DAY) s.new_30d++
    } else if (row.status === 'pending') {
      s.awaiting_confirmation++
    } else if (row.status === 'unsubscribed') {
      s.unsubscribed++
    }
  }
  return out
}

// ---------------- ACHE Study Smart (counts-only edge function) ----------------
async function acheCounts(adminToken: string) {
  const r = await fetch(ACHE_COUNTS_URL, { headers: { 'x-admin-token': adminToken } })
  const body = await r.json().catch(() => ({}))
  if (!r.ok || body.error) throw new Error('ACHE ' + r.status + (body.error ? ' ' + body.error : ''))
  return {
    paying_members: body.paying_members,
    paying_members_period_end_passed: body.paying_members_period_end_passed,
    signups_30d: body.signups_30d,
    signups_prev_30d: body.signups_prev_30d,
  }
}

function errMsg(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Admin-only data: never cache. No CORS headers: admin.html is same-origin.
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

  const adminToken = (req.headers['x-admin-token'] as string) || ''
  if (!adminToken || sha256(adminToken) !== PWD_HASH) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  // Every source is fetched on its own; one failing shows "not available" for that part only.
  const gaPromise = getAccessToken().then(
    (token) => Promise.all(PROPERTIES.map((p) => ga4Site(token, p.id).catch((e) => ({ error: errMsg(e) })))),
    (e) => PROPERTIES.map(() => ({ error: errMsg(e) })),
  )
  const [ga, subs, ache] = await Promise.all([
    gaPromise,
    subscriberCounts().catch((e) => ({ error: errMsg(e) })),
    acheCounts(adminToken).catch((e) => ({ error: errMsg(e) })),
  ])

  const subsError = 'error' in subs ? (subs.error as string) : null
  const subsFor = (name: string) => (subsError ? { error: subsError } : { error: null, ...(subs as Record<string, object>)[name] })

  return res.status(200).json({
    generated_at: new Date().toISOString(),
    periods: { cur: 'Last 30 days (to yesterday)', prev: 'The 30 days before that' },
    bot_rule: 'Marked as bot, or a Gmail address with 3+ dots or a double dot, or an address with 3+ one-letter pieces between dots.',
    sites: PROPERTIES.map((p, i) => ({
      id: p.id,
      name: p.name,
      ga4: ga[i],
      subscribers: p.name === 'ACHE Study Smart' ? null : subsFor(p.name),
    })),
    subscribers_site_unknown: subsError ? null : (subs as Record<string, object>).unknown,
    ache: ache,
  })
}
