import { NextRequest, NextResponse } from 'next/server'
import { fetchAllEmployees, filterRecentJoiners } from '@/lib/automation/pms-client'
import { sendWelcomeEmail }      from '@/lib/automation/welcome-email'
import { addAllToMondayMeeting } from '@/lib/automation/meeting-invite'
import { isIndiaBasedLocation }  from '@/lib/automation/india-location'
import { KITE_MESSAGES_PAUSED, KITE_MESSAGES_PAUSED_NOTE } from '@/lib/kite-messages'
import { supabase } from '@/lib/supabase'

export async function GET(req: NextRequest) {
  const auth          = req.headers.get('authorization') ?? ''
  const cronSecret    = process.env.CRON_SECRET
  const webhookSecret = process.env.WEBHOOK_SECRET

  const ok = (cronSecret && auth === `Bearer ${cronSecret}`) ||
             (webhookSecret && auth === `Bearer ${webhookSecret}`)
  if (!ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (KITE_MESSAGES_PAUSED) return NextResponse.json({ message: KITE_MESSAGES_PAUSED_NOTE, processed: 0 })

  let allEmployees
  try {
    allEmployees = await fetchAllEmployees()
  } catch (err) {
    return NextResponse.json({ error: `PMS fetch failed: ${(err as Error).message}` }, { status: 502 })
  }

  // A 7-day lookback, not just "DOJ === today" — so a single missed run (this
  // route returning 401 due to a misconfigured CRON_SECRET, a PMS hiccup, a
  // mid-deploy gap, etc.) doesn't permanently skip someone. Safe to run daily
  // since anyone already emailed gets filtered out below.
  const recentJoiners = filterRecentJoiners(allEmployees)
  if (recentJoiners.length === 0) {
    return NextResponse.json({ message: 'No joiners in the last 7 days', processed: 0 })
  }

  // Only India-based joiners get the auto welcome email + meeting invite —
  // overseas offices are handled separately.
  const indiaJoiners = recentJoiners.filter(emp => isIndiaBasedLocation(emp['Base Location']))
  const skippedOverseas = recentJoiners.length - indiaJoiners.length

  // Map PMS employees to joiner objects, skip anyone with no email
  const candidates = indiaJoiners
    .map(emp => ({
      name:       emp['Name']         ?? 'New Joiner',
      email:      emp['Office Email'] ?? emp['Personal Email'] ?? '',
      department: emp['Department']   ?? undefined,
    }))
    .filter(j => j.email !== '')

  if (candidates.length === 0) {
    return NextResponse.json({
      message: skippedOverseas > 0
        ? `${skippedOverseas} recent joiner(s) found but all are overseas — no India-based joiners to email`
        : 'Recent joiners found but none have an email in PMS',
      processed: 0,
    })
  }

  // Skip anyone already sent a welcome email — this is what makes the wider
  // 7-day window safe to re-run every day without spamming people.
  const { data: alreadySent } = await supabase
    .from('joiner_communications')
    .select('employee_email')
    .in('employee_email', candidates.map(c => c.email))
    .not('welcome_email_sent_at', 'is', null)

  const sentEmails = new Set((alreadySent ?? []).map(r => r.employee_email.toLowerCase()))
  const joiners = candidates.filter(j => !sentEmails.has(j.email.toLowerCase()))

  if (joiners.length === 0) {
    return NextResponse.json({
      message: `${candidates.length} recent India-based joiner(s) found, all already emailed`,
      processed: 0,
      skippedOverseas,
    })
  }

  // Send personalised welcome email to each joiner
  const emailResults = await Promise.allSettled(joiners.map(j => sendWelcomeEmail(j)))

  // Add ALL joiners to ONE shared Monday meeting
  const meetingResult = await addAllToMondayMeeting(joiners)
    .then(() => 'invited' as const)
    .catch((e: Error) => `failed: ${e.message}`)

  const results = joiners.map((j, i) => ({
    name:         j.name,
    email:        j.email,
    email_sent:   emailResults[i].status === 'fulfilled'
                    ? true
                    : (emailResults[i] as PromiseRejectedResult).reason?.message,
    meeting_sent: meetingResult,
  }))

  // Record what actually went out so tomorrow's run (and the "already
  // emailed" check above) knows not to touch these again.
  const now = new Date().toISOString()
  await Promise.all(
    results.map((r) => {
      const update: Record<string, unknown> = { employee_email: r.email, updated_at: now }
      if (r.email_sent === true) update.welcome_email_sent_at = now
      if (meetingResult === 'invited') update.meeting_invite_sent_at = now
      if (Object.keys(update).length <= 2) return null
      return supabase.from('joiner_communications').upsert(update, { onConflict: 'employee_email' })
    })
  )

  return NextResponse.json({
    message:   `Processed ${joiners.length} joiner(s) — 1 shared meeting${skippedOverseas > 0 ? ` (${skippedOverseas} overseas joiner(s) skipped)` : ''}`,
    processed: joiners.length,
    skippedOverseas,
    alreadyEmailed: candidates.length - joiners.length,
    meeting:   meetingResult,
    results,
  })
}
