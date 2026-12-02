import type { VercelRequest, VercelResponse } from '@vercel/node'
import crypto from 'crypto'

// GA4 property IDs. Each site is reported on its own; numbers are never added
// across sites (a person who visits two sites would otherwise count twice).
const PROPERTIES = [
  { id: '496433313', name: 'quantum5dconsulting.com' },
  { id: '546933895', name: 'quantum5d.ai' },
  { id: '526612193', name: 'ACHE Study Smart' },
]

// Visitor/session totals for these periods come back in one report per site.
const TOTAL_RANGES = [
  { name: 'd7', startDate: '7daysAgo', endDate: 'yesterday' },
  { name: 'prev7', startDate: '14daysAgo', endDate: '8daysAgo' },
  { name: 'd30', startDate: '30daysAgo', endDate: 'yesterday' },
  { name: 'd90', startDate: '90daysAgo', endDate: 'yesterday' },
]

// Same admin password check as api/admin-leads.ts (SHA-256 of the x-admin-token header).
const PWD_HASH = 'bdb8ef9d9f9b64b5b74f75931e144f589f7b0ab405d3c77c3c773684e40d6c1b'

function sha256(s: string) {
  return crypto.createHash('sha256').update(s).digest('hex')
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GA4_BASE = 'https://analyticsdata.googleapis.com/v1beta/properties'
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly'

// In-memory token cache
let cachedToken: { token: string; expiresAt: number } | null = null

function base64url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input) : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function getServiceAccountKey(): { client_email: string; private_key: string } | null {
  const raw = process.env.GA4_SERVICE_ACCOUNT_KEY
  if (!raw) return null
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8')
    return JSON.parse(decoded)
  } catch {
    return null
  }
}

async function getAccessToken(sa: { client_email: string; private_key: string }): Promise<string> {
  const now = Math.floor(Date.now() / 1000)

  // Return cached token if still valid (with 10min buffer)
  if (cachedToken && cachedToken.expiresAt > now) {
    return cachedToken.token
  }

  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  }))

  const signInput = header + '.' + claims
  const sign = crypto.createSign('RSA-SHA256')
  sign.update(signInput)
  const signature = base64url(sign.sign(sa.private_key))

  const jwt = signInput + '.' + signature

  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(jwt),
  })

  if (!resp.ok) {
    const text = await resp.text()
    throw new Error('Token exchange failed: ' + resp.status + ' ' + text)
  }

  const data = await resp.json()
  // Cache for 50 minutes (tokens last 60)
  cachedToken = { token: data.access_token, expiresAt: now + 3000 }
  return data.access_token
}

async function runReport(
  token: string,
  propertyId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const resp = await fetch(GA4_BASE + '/' + propertyId + ':runReport', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!resp.ok) {
    const text = await resp.text()
    throw new Error('GA4 API error for property ' + propertyId + ': ' + resp.status + ' ' + text)
  }

  return resp.json()
}

interface GARow {
  dimensionValues?: Array<{ value: string }>
  metricValues?: Array<{ value: string }>
}

function extractDimensionMetric(
  report: Record<string, unknown>,
  dimIndex: number,
  metricIndex: number
): Array<{ key: string; value: number }> {
  const rows = (report as { rows?: GARow[] }).rows || []
  return rows.map((row) => ({
    key: (row.dimensionValues || [])[dimIndex]?.value || '(unknown)',
    value: parseInt((row.metricValues || [])[metricIndex]?.value || '0', 10),
  }))
}

// Read one metric per named date range from a multi-range report.
// GA4 adds a "dateRange" dimension holding the range name when there are 2+ ranges.
function metricByRange(report: Record<string, unknown>, metricIndex: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of TOTAL_RANGES) out[r.name] = 0
  const rows = (report as { rows?: GARow[] }).rows || []
  for (const row of rows) {
    const range = (row.dimensionValues || [])[0]?.value || ''
    if (range in out) out[range] = parseInt((row.metricValues || [])[metricIndex]?.value || '0', 10)
  }
  return out
}

async function siteStats(token: string, p: { id: string; name: string }) {
  const [totals, topPagesReport, sourceReport, dailyReport] = await Promise.all([
    // --- 1. Visitors, sessions, pageviews for 7d / prior 7d / 30d / 90d ---
    runReport(token, p.id, {
      dateRanges: TOTAL_RANGES,
      metrics: [{ name: 'totalUsers' }, { name: 'sessions' }, { name: 'screenPageViews' }],
    }),
    // --- 2. Top pages (last 30d) ---
    runReport(token, p.id, {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'yesterday' }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
      limit: 10,
    }),
    // --- 3. Traffic sources (last 30d) ---
    runReport(token, p.id, {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'yesterday' }],
      dimensions: [{ name: 'sessionSource' }],
      metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: 10,
    }),
    // --- 4. Daily visitors (last 30d for trend chart) ---
    runReport(token, p.id, {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'yesterday' }],
      dimensions: [{ name: 'date' }],
      metrics: [{ name: 'totalUsers' }],
      orderBys: [{ dimension: { dimensionName: 'date' }, desc: false }],
    }),
  ])

  const users = metricByRange(totals, 0)
  const sessions = metricByRange(totals, 1)
  const views = metricByRange(totals, 2)

  return {
    id: p.id,
    name: p.name,
    error: null as string | null,
    visitors_7d: users.d7,
    sessions_7d: sessions.d7,
    pageviews_7d: views.d7,
    visitors_prev_7d: users.prev7,
    sessions_prev_7d: sessions.prev7,
    visitors_30d: users.d30,
    sessions_30d: sessions.d30,
    visitors_90d: users.d90,
    sessions_90d: sessions.d90,
    top_pages: extractDimensionMetric(topPagesReport, 0, 0).map((i) => ({ pagePath: i.key, views: i.value })),
    traffic_sources: extractDimensionMetric(sourceReport, 0, 0).map((i) => ({ source: i.key, sessions: i.value })),
    daily_visitors: extractDimensionMetric(dailyReport, 0, 0).map((i) => ({ date: i.key, users: i.value })),
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Admin-only data: never cache at the CDN, or an unauthenticated request
  // could be served a copy fetched by a signed-in admin. admin.html is same-origin.
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') return res.status(405).end()

  // Verify admin password
  const token = (req.headers['x-admin-token'] as string) || ''
  if (!token || sha256(token) !== PWD_HASH) {
    return res.status(401).json({ error: 'Unauthorized', data: null })
  }

  const sa = getServiceAccountKey()
  if (!sa) {
    return res.status(200).json({ error: 'GA4 not configured', data: null })
  }

  try {
    const token = await getAccessToken(sa)

    // One block per site. A failure on one property is reported on that site
    // only, so the other sites still show their numbers.
    const sites = await Promise.all(
      PROPERTIES.map(async (p) => {
        try {
          return await siteStats(token, p)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('GA4 stats error for ' + p.name + ':', message)
          return { id: p.id, name: p.name, error: message }
        }
      })
    )

    return res.status(200).json({ error: null, data: { sites } })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('GA4 stats error:', message)
    return res.status(500).json({ error: message, data: null })
  }
}
