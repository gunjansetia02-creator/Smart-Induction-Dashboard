import { NextRequest, NextResponse } from 'next/server'
import { sendWelcomeEmail, type NewJoiner } from '@/lib/automation/welcome-email'
import { addAllToMondayMeeting } from '@/lib/automation/meeting-invite'
import { KITE_MESSAGES_PAUSED, KITE_MESSAGES_PAUSED_NOTE } from '@/lib/kite-messages'
import { supabase } from '@/lib/supabase'

interface RequestBody {
  joiners?: NewJoiner[]
  skipEmail?: boolean
  dryRun?: boolean
}

export async function POST(req: NextRequest) {
  let body: RequestBody
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const joiners = body.joiners ?? []
  if (joiners.length === 0) {
    return NextResponse.json({ error: 'joiners array is required and must not be empty' }, { status: 422 })
  }
  if (joiners.some(j => !j.name || !j.email)) {
    return NextResponse.json({ error: 'Each joiner must have name and email' }, { status: 422 })
  }

  // Dry run: report exactly what would happen, without calling Microsoft Graph at all.
  // Used for demo/fallback data so a fake mock email never becomes a real calendar invitee.
  if (body.dryRun) {
    const results = joiners.map(j => ({
      name: j.name,
      email: j.email,
      email_sent: body.skipEmail ? 'skipped' : 'simulated (dry run — no real email sent)',
      meeting_sent: 'simulated (dry run — no real invite sent)',
    }))
    return NextResponse.json({ processed: joiners.length, dryRun: true, results })
  }

  if (KITE_MESSAGES_PAUSED) return NextResponse.json({ error: KITE_MESSAGES_PAUSED_NOTE }, { status: 409 })

  const emailResults = body.skipEmail
    ? joiners.map(() => ({ status: 'fulfilled' as const, value: undefined }))
    : await Promise.allSettled(joiners.map(j => sendWelcomeEmail(j)))

  const meetingResult = await addAllToMondayMeeting(joiners)
    .then(() => 'invited' as const)
    .catch((e: Error) => `failed: ${e.message}`)

  const results = joiners.map((j, i) => ({
    name: j.name,
    email: j.email,
    email_sent: body.skipEmail
      ? 'skipped'
      : emailResults[i].status === 'fulfilled'
        ? true
        : (emailResults[i] as PromiseRejectedResult).reason?.message,
    meeting_sent: meetingResult,
  }))

  const allOk = (body.skipEmail || emailResults.every(r => r.status === 'fulfilled')) && meetingResult === 'invited'

  // Record what actually went out, per joiner, so the UI can show a real "invite sent" status
  const now = new Date().toISOString()
  await Promise.all(
    results.map((r) => {
      const update: Record<string, unknown> = { employee_email: r.email, updated_at: now }
      if (!body.skipEmail && r.email_sent === true) update.welcome_email_sent_at = now
      if (meetingResult === 'invited') update.meeting_invite_sent_at = now
      if (Object.keys(update).length <= 2) return null // nothing new to record for this joiner
      return supabase.from('joiner_communications').upsert(update, { onConflict: 'employee_email' })
    })
  )

  return NextResponse.json({ processed: joiners.length, meeting: meetingResult, results }, { status: allOk ? 200 : 207 })
}
