import type { VercelRequest, VercelResponse } from '@vercel/node'

// GET /api/confirm-fail-alert   (Vercel cron, daily 13:00 UTC = 8 AM Eastern in winter)
// Counts leads rows whose confirm_email_failed_at is in the 24 hours before the run.
// 0 -> sends nothing. 1 or more -> ONE email to ADMIN_EMAIL via Resend with the count,
// and for each failure only its time, error text and email domain (never the address).
// Auth: Authorization: Bearer CRON_SECRET (what Vercel cron sends). Refuses with 401
// when the header is missing or wrong, and also when CRON_SECRET is not set.
// ?test=1 sends the email even at 0 and puts "TEST" in the subject (manual check only).

const SB_URL_DEFAULT = 'https://kolxfjisvizwayyrlzyx.supabase.co'
const FROM = 'Quantum 5D <alerts@quantum5dconsulting.com>'
const WINDOW_MS = 24 * 3600 * 1000

export type FailRow = { confirm_email_failed_at: string; confirm_email_error: string | null; email: string | null }

export function emailDomain(email: string | null): string {
  const s = String(email || '')
  const at = s.lastIndexOf('@')
  return at >= 0 && at < s.length - 1 ? s.slice(at + 1).toLowerCase() : 'unknown'
}

export function buildAlert(rows: FailRow[], test: boolean) {
  const n = rows.length
  const subject = (test ? 'TEST ' : '') + 'Q5D alert: confirm email failed (' + n + ')'
  const lines = [
    n + ' newsletter confirm email' + (n === 1 ? '' : 's') + ' failed in the last 24 hours.',
    '',
  ]
  rows.forEach(function (r, i) {
    lines.push((i + 1) + '. ' + r.confirm_email_failed_at
      + ' | error: ' + String(r.confirm_email_error || 'unknown').slice(0, 100)
      + ' | domain: ' + emailDomain(r.email))
  })
  if (n) lines.push('')
  lines.push('Check the Engagement tab: https://quantum5d.ai/admin')
  if (test) lines.push('', 'This is a TEST send to check delivery.')
  return { subject, text: lines.join('\n') }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.CRON_SECRET || ''
  const auth = String(req.headers.authorization || '')
  if (!secret || auth !== 'Bearer ' + secret) return res.status(401).json({ error: 'Unauthorized' })

  const sbUrl = process.env.SUPABASE_URL || SB_URL_DEFAULT
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const resendKey = process.env.RESEND_API_KEY || ''
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim()
  if (!sbKey || !resendKey || !adminEmail) return res.status(500).json({ error: 'Missing configuration' })

  const test = req.query.test === '1'
  const now = Date.now()
  const since = new Date(now - WINDOW_MS).toISOString()
  const until = new Date(now).toISOString()

  const q = sbUrl + '/rest/v1/leads?select=confirm_email_failed_at,confirm_email_error,email'
    + '&confirm_email_failed_at=gte.' + encodeURIComponent(since)
    + '&confirm_email_failed_at=lt.' + encodeURIComponent(until)
    + '&order=confirm_email_failed_at.asc&limit=1000'
  let rows: FailRow[]
  try {
    const r = await fetch(q, { headers: { apikey: sbKey, Authorization: 'Bearer ' + sbKey } })
    if (!r.ok) {
      console.error('CONFIRM_FAIL_ALERT_QUERY_FAILED status=' + r.status)
      return res.status(502).json({ error: 'Query failed' })
    }
    rows = await r.json()
  } catch (e) {
    console.error('CONFIRM_FAIL_ALERT_QUERY_FAILED error=' + (e instanceof Error ? e.name : 'unknown'))
    return res.status(502).json({ error: 'Query failed' })
  }

  const count = rows.length
  if (count === 0 && !test) return res.status(200).json({ count: 0, sent: false, since, until })

  const mail = buildAlert(rows, test)
  try {
    const s = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [adminEmail], subject: mail.subject, text: mail.text }),
    })
    if (!s.ok) {
      let name = ''
      try { name = String(((await s.json()) || {}).name || '') } catch (_) { /* no body */ }
      console.error('CONFIRM_FAIL_ALERT_SEND_FAILED status=' + s.status + ' error=' + (name || 'unknown'))
      return res.status(502).json({ count, sent: false, error: 'Send failed' })
    }
    const body = await s.json().catch(function () { return {} })
    return res.status(200).json({ count, sent: true, test, id: (body && body.id) || null, since, until })
  } catch (e) {
    console.error('CONFIRM_FAIL_ALERT_SEND_FAILED error=' + (e instanceof Error ? e.name : 'unknown'))
    return res.status(502).json({ count, sent: false, error: 'Send failed' })
  }
}
