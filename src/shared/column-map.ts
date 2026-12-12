// Which of the tool's fields a spreadsheet column can be pointed at, and what each one does.
//
// Auto-detection stays the default and handles almost every file. This exists for the cases it
// cannot: a column called something nobody could have guessed, two plausible columns where the
// wrong one wins, or a sheet where the meaning is genuinely ambiguous from the header alone
// ("Notes" — is that a call, or is it research?).
//
// Shared between the parser and the mapping UI on purpose. One list, so a field can never appear
// in the dropdown and then be ignored by the parser, or be honoured by the parser and invisible in
// the UI. The labels and hints here are what the user actually reads.

/** Every tool field a column can be mapped to. */
export type MappableField =
  | 'name'
  | 'lastName'
  | 'title'
  | 'company'
  | 'linkedin'
  | 'transcript'
  | 'pointers'
  | 'disposition'
  | 'callDate'
  | 'phones'
  | 'emails'
  | 'signalPostText'
  | 'signalPostUrl'
  | 'signalPostedDate'
  | 'signalLeadReason'
  | 'signalLocation'
  | 'signalAudience'

export type FieldGroup = 'person' | 'context' | 'contact' | 'signal'

export interface FieldSpec {
  id: MappableField
  label: string
  /** What the tool does with this column, in the user's terms. */
  hint: string
  group: FieldGroup
  /** Accepts several columns at once (a sheet often has three phone columns). */
  multi?: boolean
  /** Required for the file to be usable at all. */
  required?: boolean
  /** A wrong choice here does something worse than leave a field blank — shown in red. */
  caution?: string
}

export const FIELD_GROUP_LABELS: Record<FieldGroup, string> = {
  person: 'Who they are',
  context: 'What you know about them',
  contact: 'Contact details (reference only)',
  signal: 'Job-post / signal list'
}

/**
 * The catalogue, in the order the mapping panel shows it.
 *
 * `caution` is not decoration. Two of these fields decide something the tool can never take back:
 * the LinkedIn URL decides WHO gets messaged, and the transcript column decides whether a message
 * may say "as we discussed". Both are called out where the choice is made rather than buried in a
 * help page nobody opens.
 */
export const MAPPABLE_FIELDS: FieldSpec[] = [
  {
    id: 'linkedin',
    label: 'LinkedIn profile URL',
    hint: 'The personal profile link (linkedin.com/in/…). Every row needs one.',
    group: 'person',
    required: true,
    caution: 'This decides who gets contacted. A company page is not enough to message someone.'
  },
  { id: 'name', label: 'Name (or first name)', hint: 'Used in the message and to verify the right chat is open.', group: 'person' },
  { id: 'lastName', label: 'Last name', hint: 'Joined to the first name, so nobody is left as a bare first name.', group: 'person' },
  { id: 'title', label: 'Job title', hint: 'Given to the drafter as a known fact about them.', group: 'person' },
  { id: 'company', label: 'Company', hint: 'Given to the drafter, and used to tell a current job move from old history.', group: 'person' },

  {
    id: 'transcript',
    label: 'Call transcript',
    hint: 'The conversation itself. A message may reference it.',
    group: 'context',
    caution:
      'Only map a column here if you actually SPOKE to these people. It is what permits "as we discussed" in a message.'
  },
  {
    id: 'pointers',
    label: 'Research pointers / notes',
    hint: 'Things you know about them that are NOT a conversation. A message never implies you spoke.',
    group: 'context'
  },
  {
    id: 'disposition',
    label: 'Disposition / outcome',
    hint: 'The outcome tag from the last contact. Shapes the tone and the ask.',
    group: 'context'
  },
  {
    id: 'callDate',
    label: 'Call date',
    hint: 'When you spoke, so the message can reflect how long ago it was.',
    group: 'context',
    caution: 'Mapping a general "date added" column here would tell the tool a call happened when it did not.'
  },

  { id: 'phones', label: 'Phone number(s)', hint: 'Shown on the prospect row for reference. Never used to contact anyone.', group: 'contact', multi: true },
  { id: 'emails', label: 'Email address(es)', hint: 'Shown on the prospect row for reference. Never used to contact anyone.', group: 'contact', multi: true },

  {
    id: 'signalPostText',
    label: 'Post text',
    hint: 'What they published. Mapping this turns the row into a signal row, read as something you saw in public.',
    group: 'signal'
  },
  { id: 'signalPostUrl', label: 'Post link', hint: 'The post\'s own permalink, so the campaign can reply on it.', group: 'signal' },
  { id: 'signalPostedDate', label: 'Posted date', hint: 'When they posted it.', group: 'signal' },
  { id: 'signalLeadReason', label: "Why it's a lead", hint: 'Your own note on why this post is worth acting on.', group: 'signal' },
  { id: 'signalLocation', label: 'Location', hint: 'Where the role or the person is.', group: 'signal' },
  {
    id: 'signalAudience',
    label: 'Agency vs direct',
    hint: 'Says whether the poster is an agency or the end company, which changes what the message offers.',
    group: 'signal'
  }
]

/**
 * The user's explicit choices.
 *
 * Three states per field, and the difference between the last two is the entire point:
 *  - key ABSENT       → auto-detect, the default
 *  - key set to a header → use exactly this column
 *  - key set to `null`   → use NO column, deliberately
 *
 * Without that third state there is no way to say "there is no transcript here, stop picking one",
 * which is the most common reason to open this panel at all.
 */
export type ColumnMapping = Partial<Record<MappableField, string | string[] | null>>

const FIELDS_BY_ID = new Map(MAPPABLE_FIELDS.map((f) => [f.id, f]))

/** True when the mapping says anything at all — used to show "custom mapping" in the UI. */
export function hasMapping(mapping: ColumnMapping | undefined): boolean {
  return !!mapping && Object.keys(mapping).length > 0
}

/**
 * Drop anything in a mapping that does not name a real column in THIS file.
 *
 * A mapping outlives the file it was made for: the user saves a campaign setup, then uploads next
 * month's export with a renamed column. Silently keeping the stale name would map that field to a
 * column of empty strings and look like the data was simply missing. Dropping it falls back to
 * auto-detection, which is the better wrong answer, and the UI reports what was dropped.
 */
export function pruneMapping(
  mapping: ColumnMapping | undefined,
  headers: string[]
): { mapping: ColumnMapping; dropped: MappableField[] } {
  const known = new Set(headers)
  const out: ColumnMapping = {}
  const dropped: MappableField[] = []
  for (const [key, value] of Object.entries(mapping ?? {})) {
    const field = key as MappableField
    if (!FIELDS_BY_ID.has(field)) continue
    // An explicit "none" needs no column to exist, so it always survives.
    if (value === null) {
      out[field] = null
      continue
    }
    if (Array.isArray(value)) {
      const kept = value.filter((v) => known.has(v))
      if (kept.length > 0) out[field] = kept
      else if (value.length > 0) dropped.push(field)
      continue
    }
    if (typeof value === 'string') {
      if (known.has(value)) out[field] = value
      else dropped.push(field)
    }
  }
  return { mapping: out, dropped }
}

/** Read a single-column field out of a mapping. `undefined` means "not specified — auto-detect". */
export function mappedSingle(mapping: ColumnMapping | undefined, field: MappableField): string | null | undefined {
  const value = mapping?.[field]
  if (value === undefined) return undefined
  if (value === null) return null
  return Array.isArray(value) ? value[0] ?? null : value
}

/** Read a multi-column field. `undefined` means "not specified — auto-detect". */
export function mappedMulti(mapping: ColumnMapping | undefined, field: MappableField): string[] | undefined {
  const value = mapping?.[field]
  if (value === undefined) return undefined
  if (value === null) return []
  return Array.isArray(value) ? value : [value]
}
