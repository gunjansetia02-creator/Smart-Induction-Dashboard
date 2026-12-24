// Joiner messages are paused (Gunjan, 24 Dec 2026): Mokshi's joiner portal
// reads our progress API and triggers the communication from there, so this
// dashboard must not email or calendar-invite Kites as well. Everything else
// (materials, quizzes, doubts, HR view, API, mails to HR) keeps working.
//
// To resume: set this to false and deploy. Check the backlog first — the
// week-1 check-in looks back 45 days and the welcome email 7 days, so anyone
// not messaged in that window would get theirs on the next run.
export const KITE_MESSAGES_PAUSED: boolean = true

export const KITE_MESSAGES_PAUSED_NOTE =
  "Messages to joiners from this dashboard are paused; they go from Mokshi's joiner portal."

// The only people this dashboard may still write to while paused.
function hrRecipients(): Set<string> {
  return new Set([
    process.env.HR_EMAIL    ?? 'Gunjan.setia@koenig-solutions.com',
    process.env.RASHI_EMAIL ?? 'rashi.oberoi@koenig-solutions.com',
  ].map(e => e.trim().toLowerCase()))
}

type Person = { emailAddress?: { address?: string } }

// Last line of defence, called for every Graph write: refuses a mail or
// calendar event that would reach anyone outside HR while paused, whichever
// feature it came from.
export function assertNoKiteRecipients(body: unknown): void {
  if (!KITE_MESSAGES_PAUSED) return
  const b = (body ?? {}) as { message?: Record<string, Person[] | undefined>; attendees?: Person[] }
  const people = [
    ...(b.message?.toRecipients ?? []),
    ...(b.message?.ccRecipients ?? []),
    ...(b.message?.bccRecipients ?? []),
    ...(b.attendees ?? []),
  ]
  const allowed = hrRecipients()
  if (people.some(p => !allowed.has((p.emailAddress?.address ?? '').trim().toLowerCase()))) {
    throw new Error(KITE_MESSAGES_PAUSED_NOTE)
  }
}
