import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { getRecentJoinersWithStatus } from '@/lib/data/get-joiners'
import { getJoinerStatuses } from '@/lib/data/get-joiner-statuses'
import { supabase } from '@/lib/supabase'

// Read-only joiner progress API for other systems and agents.
//
//   GET /api/v1/joiners?days=60            all India joiners who joined in the last N days
//   GET /api/v1/joiners?email=a@koenig...  one joiner
//   Header: Authorization: Bearer <INDUCTION_API_KEY>   (or x-api-key: <key>)
//
// Deliberately leaves out phone, personal email and PIP status — callers get
// induction progress only. Never returns demo data: if PMS is unreachable the
// call fails with 503 instead of handing back fake joiners.

export const dynamic = 'force-dynamic'

function authorised(req: NextRequest): boolean {
  const expected = process.env.INDUCTION_API_KEY
  if (!expected) return false
  const header = req.headers.get('authorization') ?? ''
  const given = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : (req.headers.get('x-api-key') ?? '').trim()
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function GET(req: NextRequest) {
  if (!process.env.INDUCTION_API_KEY) {
    return NextResponse.json({ error: 'API not configured' }, { status: 503 })
  }
  if (!authorised(req)) {
    return NextResponse.json({ error: 'Invalid or missing API key' }, { status: 401 })
  }

  const q = req.nextUrl.searchParams
  const email = q.get('email')?.trim().toLowerCase() || null
  const days = Math.min(Math.max(Number(q.get('days')) || 60, 1), 365)

  const { joiners, live, error } = await getRecentJoinersWithStatus(email ? 365 : days)
  if (!live) {
    return NextResponse.json({ error: 'Employee data (PMS) is unavailable right now, try again later', detail: error }, { status: 503 })
  }

  const list = email ? joiners.filter(j => j.email.toLowerCase() === email) : joiners
  if (email && list.length === 0) {
    return NextResponse.json({ error: 'No India-based joiner with that email in the last 365 days' }, { status: 404 })
  }

  const [statuses, { data: attempts }] = await Promise.all([
    getJoinerStatuses(list.map(j => ({ email: j.email, dept: j.dept }))),
    supabase.from('material_quiz_attempts').select('employee_email, material_id, passed'),
  ])

  const quizzesPassed = (addr: string) =>
    new Set((attempts ?? []).filter(a => a.passed && a.employee_email?.toLowerCase() === addr.toLowerCase()).map(a => a.material_id)).size

  const data = list.map(j => {
    const s = statuses[j.email]
    return {
      name: j.name,
      email: j.email,
      designation: j.designation,
      department: j.dept,
      dateOfJoining: j.doj,
      baseLocation: j.baseLocation ?? null,
      reportingManager: j.reportingManager ?? null,
      materialsTotal: s?.materialsTotal ?? 0,
      materialsComplete: s?.materialsComplete ?? 0,
      materialsPercent: s?.materialsPercent ?? 0,
      quizzesPassed: quizzesPassed(j.email),
      openDoubts: s?.openDoubts ?? 0,
      loggedIn: s?.loggedIn ?? false,
      welcomeEmailSent: s?.welcomeEmailSent ?? false,
      remindersSent: s?.remindersSent ?? 0,
      inductionComplete: s?.inductionComplete ?? false,
    }
  })

  return NextResponse.json({
    generatedAt: new Date().toISOString(),
    windowDays: email ? null : days,
    count: data.length,
    joiners: data,
  })
}
