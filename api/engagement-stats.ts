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

// GA4 events counted as "expert clicks" (sent by public/js/q5d-events.js on quantum5d.ai).
const EXPERT_EVENTS = ['ask_question_click', 'invite_to_speak_click', 'newsletter_signup', 'share_click']

const DAY = 86400000

// ---------------- Date range ----------------
// ?range=7d | 30d (default) | 90d | ytd. Anything else is refused (400).
// Whole days in US Eastern time ending yesterday; "prev" is the same number of
// days just before. Same rule as the ACHE admin-engagement-counts function.
const TZ = 'America/New_York'
const RANGE_DAYS: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 }
const RANGE_NAMES = ['7d', '30d', '90d', 'ytd']
const RANGE_LABELS: Record<string, string> = {
  '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', ytd: 'Year to date',
}

function etToday(now: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now))
}
function addDays(d: string, n: number): string {
  return new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10)
}
function tzOffsetMs(t: number): number {
  const p: Record<string, string> = {}
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(t))) p[x.type] = x.value
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t
}
// Start of an Eastern calendar day, as a UTC instant.
function etDayStart(d: string): number {
  return Date.parse(d + 'T00:00:00Z') - tzOffsetMs(Date.parse(d + 'T12:00:00Z'))
}
type Periods = { days: number; cur: { start: string; end: string }; prev: { start: string; end: string } }
function rangePeriods(range: string, now: number): Periods {
  const today = etToday(now)
  const yesterday = addDays(today, -1)
  let start: string, end: string
  if (range === 'ytd') {
    start = today.slice(0, 4) + '-01-01'
    end = yesterday < start ? today : yesterday
  } else {
    end = yesterday
    start = addDays(end, -(RANGE_DAYS[range] - 1))
  }
  const days = Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1
  const prevEnd = addDays(start, -1)
  const prevStart = addDays(prevEnd, -(days - 1))
  return { days, cur: { start, end }, prev: { start: prevStart, end: prevEnd } }
}
function gaRanges(p: Periods) {
  return [
    { name: 'cur', startDate: p.cur.start, endDate: p.cur.end },
    { name: 'prev', startDate: p.prev.start, endDate: p.prev.end },
  ]
}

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

async function ga4Site(token: string, propertyId: string, per: Periods) {
  const RANGES = gaRanges(per)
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

async function subscriberCounts(per: Periods) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Server misconfigured')
  const r = await fetch(SB_URL + '/rest/v1/leads?source=eq.newsletter&select=status,message,email,created_at&limit=100000', {
    headers: { apikey: key, Authorization: 'Bearer ' + key },
  })
  if (!r.ok) throw new Error('Supabase ' + r.status)
  const rows: Array<{ status: string; message: string; email: string; created_at: string }> = await r.json()

  // Totals (active, awaiting, unsubscribed, bots) are all-time. new_in_range counts
  // active subscribers who signed up in the chosen range (cur) and the one before (prev).
  const blank = () => ({
    active: 0, new_in_range: { cur: 0, prev: 0 }, awaiting_confirmation: 0, unsubscribed: 0, likely_bots: 0,
  })
  const out: Record<string, ReturnType<typeof blank>> = {
    'quantum5d.ai': blank(),
    'quantum5dconsulting.com': blank(),
    unknown: blank(),
  }
  const curFrom = etDayStart(per.cur.start)
  const curTo = etDayStart(addDays(per.cur.end, 1))
  const prevFrom = etDayStart(per.prev.start)
  const prevTo = etDayStart(addDays(per.prev.end, 1))
  for (const row of rows) {
    const s = out[siteOf(row.status, row.message)]
    if (isLikelyBot(row.status, row.email)) { s.likely_bots++; continue }
    if (row.status === 'confirmed' || row.status === 'subscribed') {
      s.active++
      const t = Date.parse(row.created_at)
      if (t >= curFrom && t < curTo) s.new_in_range.cur++
      else if (t >= prevFrom && t < prevTo) s.new_in_range.prev++
    } else if (row.status === 'pending') {
      s.awaiting_confirmation++
    } else if (row.status === 'unsubscribed') {
      s.unsubscribed++
    }
  }
  return out
}

// Failed newsletter confirm emails (quantum5d.ai double opt-in), saved on the lead row by
// api/subscribe.ts. Counts in the chosen range and the one before, plus the latest one's
// Eastern date. Reads only the timestamp column: no names or emails.
async function confirmFailures(per: Periods) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Server misconfigured')
  const r = await fetch(
    SB_URL + '/rest/v1/leads?source=eq.newsletter&confirm_email_failed_at=not.is.null&select=confirm_email_failed_at&limit=100000',
    { headers: { apikey: key, Authorization: 'Bearer ' + key } },
  )
  if (!r.ok) throw new Error('Supabase ' + r.status)
  const rows: Array<{ confirm_email_failed_at: string }> = await r.json()
  const curFrom = etDayStart(per.cur.start)
  const curTo = etDayStart(addDays(per.cur.end, 1))
  const prevFrom = etDayStart(per.prev.start)
  const prevTo = etDayStart(addDays(per.prev.end, 1))
  let cur = 0
  let prev = 0
  let latest = 0
  for (const row of rows) {
    const t = Date.parse(row.confirm_email_failed_at)
    if (!isFinite(t)) continue
    if (t > latest) latest = t
    if (t >= curFrom && t < curTo) cur++
    else if (t >= prevFrom && t < prevTo) prev++
  }
  return { error: null, in_range: { cur, prev }, latest_date: latest ? etToday(latest) : null }
}

// ---------------- ACHE Study Smart (counts-only edge function) ----------------
async function acheCounts(adminToken: string, range: string) {
  const r = await fetch(ACHE_COUNTS_URL + '?range=' + encodeURIComponent(range), { headers: { 'x-admin-token': adminToken } })
  const body = await r.json().catch(() => ({}))
  if (!r.ok || body.error) throw new Error('ACHE ' + r.status + (body.error ? ' ' + body.error : ''))
  if (!body.signups_range || body.range !== range) throw new Error('ACHE range not supported')
  return {
    paying_members: body.paying_members,
    paying_members_period_end_passed: body.paying_members_period_end_passed,
    signups_in_range: body.signups_range,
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

  const rawRange = req.query.range
  const range = rawRange === undefined ? '30d' : rawRange
  if (typeof range !== 'string' || RANGE_NAMES.indexOf(range) < 0) {
    return res.status(400).json({ error: 'Unknown range. Use 7d, 30d, 90d or ytd.' })
  }
  const per = rangePeriods(range, Date.now())

  // Every source is fetched on its own; one failing shows "not available" for that part only.
  const gaPromise = getAccessToken().then(
    (token) => Promise.all(PROPERTIES.map((p) => ga4Site(token, p.id, per).catch((e) => ({ error: errMsg(e) })))),
    (e) => PROPERTIES.map(() => ({ error: errMsg(e) })),
  )
  const [ga, subs, ache, confirmFailed] = await Promise.all([
    gaPromise,
    subscriberCounts(per).catch((e) => ({ error: errMsg(e) })),
    acheCounts(adminToken, range).catch((e) => ({ error: errMsg(e) })),
    confirmFailures(per).catch((e) => ({ error: errMsg(e) })),
  ])

  const subsError = 'error' in subs ? (subs.error as string) : null
  const subsFor = (name: string) => (subsError ? { error: subsError } : { error: null, ...(subs as Record<string, object>)[name] })

  return res.status(200).json({
    generated_at: new Date().toISOString(),
    range,
    range_label: RANGE_LABELS[range],
    periods: per,
    bot_rule: 'Marked as bot, or a Gmail address with 3+ dots or a double dot, or an address with 3+ one-letter pieces between dots.',
    sites: PROPERTIES.map((p, i) => ({
      id: p.id,
      name: p.name,
      ga4: ga[i],
      subscribers: p.name === 'ACHE Study Smart' ? null : subsFor(p.name),
    })),
    subscribers_site_unknown: subsError ? null : (subs as Record<string, object>).unknown,
    confirm_emails_failed: confirmFailed,
    ache: ache,
  })
}
