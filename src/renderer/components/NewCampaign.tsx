// The campaign wizard: type, goal, tone (written brief OR distilled from examples), the
// generic template, dry-run, and the validated CSV upload. Everything the user asked to
// be asked at the start of a campaign is asked here.

import { useEffect, useMemo, useRef, useState } from 'react'
import { bridge } from '../bridge.js'
import { mergeProspectSources } from '../../shared/prospect-merge.js'
import { AI_PROVIDER_LABELS, dispositionKey } from '../../shared/types.js'
import { dispositionCard } from '../../shared/dispositions.js'
import { campaignBlockers } from '../../shared/campaign-readiness.js'
import {
  CONTEXT_SECTIONS,
  buildContextPrompt,
  composeCampaignContext,
  contextToConfig,
  looksLikeThePrompt,
  parseCampaignContext
} from '../../shared/campaign-context.js'
import {
  FIELD_GROUP_LABELS,
  MAPPABLE_FIELDS,
  hasMapping,
  type ColumnMapping,
  type FieldGroup,
  type MappableField
} from '../../shared/column-map.js'
import { CONNECTION_NOTE_LIMIT_LINKEDIN_MAX } from '../../shared/types.js'
import type {
  AiProvider,
  CampaignConfig,
  CampaignDraft,
  CampaignType,
  CsvParseResult,
  SavedCampaignSetup
} from '../../shared/types.js'

/** A blank form, for a campaign-chat handoff when no settings were ever saved. */
const EMPTY_DRAFT: CampaignDraft = {
  name: '',
  type: 'pitch',
  goal: '',
  toneMode: 'brief',
  toneBrief: '',
  examples: '',
  styleGuide: null,
  genericTemplate: '',
  dryRun: true,
  withdrawStaleInvites: false,
  withdrawOlderThanDays: 30
}

export function NewCampaign(props: { onCreated: (campaignId: string) => void }): JSX.Element {
  const [name, setName] = useState('')
  const [type, setType] = useState<CampaignType>('transcript')
  /**
   * Everything the campaign needs to know, in one box — usually an assistant's answer to the
   * prompt this screen generates. It replaces nine separate inputs (goal, four pitch fields, tone
   * or examples, comment goal, two post filters, and the name-as-purpose toggle). The fields the
   * drafting prompts read are derived from it by `contextToConfig`; see shared/campaign-context.ts.
   */
  const [contextText, setContextText] = useState('')
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  /** Generic campaigns: the CONNECTION-REQUEST note (shown when Connection requests are on). */
  const [genericTemplate, setGenericTemplate] = useState('')
  /** Generic campaigns: the message for people you are ALREADY connected to (shown when Messages
   * are on). Left empty it falls back to the connection note, which is what used to happen to
   * everyone regardless. */
  const [genericMessageTemplate, setGenericMessageTemplate] = useState('')
  const [dryRun, setDryRun] = useState(true)
  /** What this campaign is allowed to do. Messaging on by default; engagement opt-in. */
  const [actConnect, setActConnect] = useState(true)
  const [actMessage, setActMessage] = useState(true)
  const [actLikes, setActLikes] = useState(false)
  const [actComments, setActComments] = useState(false)
  const [autoSendSafeComments, setAutoSendSafeComments] = useState(false)
  const [senderContext, setSenderContext] = useState('')
  /** Which Claude CLI model drafts this campaign ('' = the CLI's own default). */
  const [model, setModel] = useState('')
  /** Who the messages come FROM. Asked here (start of a campaign) but saved globally, so it is
   * filled in already next time. Without it the AI guesses a role — and guessing "you run the
   * company" puts a false claim in a stranger's inbox. */
  const [sender, setSender] = useState({ name: '', role: '', company: '', about: '' })
  const [lessons, setLessons] = useState<string[]>([])
  /** The auto-fill from your own LinkedIn must be REVIEWED before it's used — a wrong role here
   * would be repeated in every message of the campaign. */
  const [senderReviewed, setSenderReviewed] = useState(false)
  const [senderMsg, setSenderMsg] = useState<string | null>(null)
  /** Per-disposition action overrides, keyed by dispositionKey. Set from the uploaded sheet's tags. */
  const [dispositionActions, setDispositionActions] = useState<
    Record<string, { connect: boolean; message: boolean; likes: boolean; comments: boolean }>
  >({})
  const [withdrawStale, setWithdrawStale] = useState(false)
  const [withdrawDays, setWithdrawDays] = useState(30)
  /** Which CLI drafts — decides what the model field offers. Read once on mount. */
  const [provider, setProvider] = useState<AiProvider>('claude')
  const [providerLabel, setProviderLabel] = useState('Claude Code')
  /** Is each CLI actually installed? Probed here so the picker below can show one ready and the
   * other unavailable, rather than offering a switch to something that isn't there. */
  const [cliStatus, setCliStatus] = useState<Record<AiProvider, { available: boolean; version: string | null; hint?: string }> | null>(null)
  const [cliSwitching, setCliSwitching] = useState<AiProvider | null>(null)
  const [cliNote, setCliNote] = useState<{ ok: boolean; text: string } | null>(null)
  /** Named setups the user saved deliberately (distinct from the auto-saved last-used draft). */
  const [setups, setSetups] = useState<SavedCampaignSetup[]>([])
  const [setupMsg, setSetupMsg] = useState<string | null>(null)
  /** Set when Create is pressed on a form that isn't ready — makes the reasons impossible to miss. */
  const [showBlockers, setShowBlockers] = useState(false)

  const [parse, setParse] = useState<(CsvParseResult & { error?: string }) | null>(null)
  const [csvContent, setCsvContent] = useState<string | null>(null)
  /** Manual column overrides. Empty = everything auto-detected, which is the normal case. */
  const [mapping, setMapping] = useState<ColumnMapping>({})
  const [showMapping, setShowMapping] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  /** People who appeared in BOTH the uploaded CSV and the Sales Navigator list. */
  const [mergeInfo, setMergeInfo] = useState<{ count: number; names: string[] } | null>(null)
  /** Result of reading a Sales Navigator list the user has open (read-only import). */
  const [salesNav, setSalesNav] = useState<Awaited<ReturnType<typeof bridge.invoke<'readSalesNavList'>>> | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  /** The campaign-chat plan this form came from, so the campaign is linked to it in memory. */
  const [intelligenceId, setIntelligenceId] = useState<string | undefined>(undefined)

  // Track whether the saved draft has been loaded, so we don't overwrite it with the
  // empty initial state before hydration runs.
  const hydrated = useRef(false)

  /** The form as it stands, in the shape both the auto-save and a named setup are stored in. One
   * function so a field can never be persisted by one path and forgotten by the other. */
  function currentDraft(): CampaignDraft {
    // The derived fields are stored alongside the raw box so an older build reading this draft
    // still finds a goal, a tone and an offer where it expects them.
    const derived = contextToConfig(contextText, type)
    return {
      name,
      type,
      contextText,
      goal: derived.goal,
      commentGoal: derived.commentGoal,
      toneMode: 'brief',
      toneBrief: derived.toneBrief,
      examples: '',
      styleGuide: null,
      genericTemplate,
      genericMessageTemplate,
      likeCriteria: derived.likeCriteria,
      commentCriteria: derived.commentCriteria,
      pitch: derived.pitch,
      dryRun,
      withdrawStaleInvites: withdrawStale,
      withdrawOlderThanDays: withdrawDays,
      actions: { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments },
      autoSendSafeComments,
      senderContext,
      model,
      deriveGoalFromName: false,
      columnMapping: mapping
    }
  }

  /** Put a stored draft back into the form. Used for the auto-save on mount AND for loading a
   * saved setup, so the two can never drift apart. */
  function applyDraft(draft: CampaignDraft): void {
    setName(draft.name)
    setType(draft.type)
    // A setup saved before the single box has its context spread across separate fields. Rebuild
    // the box from them, so loading it shows everything it already knew rather than an empty box
    // that would wipe all of it on the next save.
    setContextText(composeCampaignContext(draft))
    setGenericTemplate(draft.genericTemplate)
    setGenericMessageTemplate(draft.genericMessageTemplate ?? '')
    setDryRun(draft.dryRun)
    setWithdrawStale(draft.withdrawStaleInvites ?? false)
    setWithdrawDays(draft.withdrawOlderThanDays ?? 30)
    // Older drafts stored one `messaging` flag covering both; it expands to both.
    setActConnect(draft.actions?.connect ?? draft.actions?.messaging ?? true)
    setActMessage(draft.actions?.message ?? draft.actions?.messaging ?? true)
    setActLikes(draft.actions?.likes ?? false)
    setActComments(draft.actions?.comments ?? false)
    setAutoSendSafeComments(draft.autoSendSafeComments ?? false)
    setSenderContext(draft.senderContext ?? '')
    setModel(draft.model ?? '')
    setMapping(draft.columnMapping ?? {})
  }

  async function saveSetup(): Promise<void> {
    const suggested = name.trim() || 'Untitled setup'
    const chosen = window.prompt('Save these campaign settings as:', suggested)
    if (chosen === null) return
    setSetups(await bridge.invoke('saveCampaignSetup', chosen, currentDraft()))
    setSetupMsg(`Saved as "${chosen.trim() || 'Untitled setup'}". Your prospect list is not part of it.`)
    setTimeout(() => setSetupMsg(null), 6000)
  }

  function loadSetup(setup: SavedCampaignSetup): void {
    applyDraft(setup.draft)
    setSetupMsg(`Loaded "${setup.name}". Upload the list you want to run it against.`)
    setTimeout(() => setSetupMsg(null), 6000)
  }

  async function removeSetup(setup: SavedCampaignSetup): Promise<void> {
    if (!window.confirm(`Delete the saved setup "${setup.name}"? This does not touch any campaign.`)) return
    setSetups(await bridge.invoke('deleteCampaignSetup', setup.id))
  }

  // On mount, restore the last-used settings (everything except the CSV, which always
  // starts fresh so an old list is never silently reused).
  useEffect(() => {
    void (async () => {
      const draft = await bridge.invoke('getCampaignDraft')
      // A campaign planned in the campaign chat arrives here once, with its list.
      const handoff = await bridge.invoke('takeChatHandoff')
      if (handoff) {
        applyDraft({ ...(draft ?? EMPTY_DRAFT), ...handoff.draft } as CampaignDraft)
        setIntelligenceId(handoff.intelligenceId)
        setParse({
          accepted: handoff.prospects,
          rejected: [],
          duplicatesRemoved: 0,
          withTranscript: handoff.prospects.filter((a) => a.contextKind === 'call').length,
          withPointers: handoff.prospects.filter((a) => a.contextKind === 'pointers').length
        })
      } else if (draft) applyDraft(draft)
      hydrated.current = true
    })()
    void (async () => {
      setSetups(await bridge.invoke('listCampaignSetups'))
    })()
    void (async () => {
      const [state, learned] = await Promise.all([bridge.invoke('getAppState'), bridge.invoke('getWritingLessons')])
      setProvider(state.aiProvider)
      setProviderLabel(state.aiProviderLabel)
      setCliStatus(await bridge.invoke('aiProviderStatus'))
      setSender({
        name: state.auth.senderName ?? '',
        role: state.auth.senderRole ?? '',
        company: state.auth.senderCompany ?? '',
        about: state.auth.senderAbout ?? ''
      })
      setLessons(learned)
      // Already filled in from a previous campaign → treat as reviewed; don't nag every time.
      if ((state.auth.senderName ?? '').trim() && (state.auth.senderCompany ?? '').trim()) setSenderReviewed(true)
    })()
  }, [])

  // Auto-save the form as it changes — debounced so it's not a write per keystroke.
  useEffect(() => {
    if (!hydrated.current) return
    const t = setTimeout(() => {
      void bridge
        .invoke('saveCampaignDraft', currentDraft())
        .then(() => {
          setSaved(true)
          setTimeout(() => setSaved(false), 1500)
        })
    }, 500)
    return () => clearTimeout(t)
  }, [name, type, contextText, genericTemplate, genericMessageTemplate, dryRun, withdrawStale, withdrawDays, actConnect, actMessage, actLikes, actComments, autoSendSafeComments, senderContext, model, mapping])

  // Persist the sender identity globally as it's typed, so it's remembered for every campaign.
  useEffect(() => {
    if (!hydrated.current) return
    const t = setTimeout(() => void bridge.invoke('setSenderProfile', sender), 500)
    return () => clearTimeout(t)
  }, [sender])

  /** Read the sender's OWN LinkedIn profile and propose the four fields, for review. */
  async function autofillSender(): Promise<void> {
    setBusy('sender')
    setSenderMsg(null)
    try {
      const res = await bridge.invoke('readSenderProfile')
      if (!res.ok || !res.profile) {
        setSenderMsg(res.reason ?? 'Could not read your profile.')
        return
      }
      const p = res.profile
      setSender({ name: p.name ?? '', role: p.role ?? '', company: p.company ?? '', about: p.about ?? '' })
      setSenderReviewed(false)
      setSenderMsg('Read from your LinkedIn profile. Check each field, fix anything wrong, then confirm.')
    } finally {
      setBusy(null)
    }
  }

  /**
   * Read the Sales Navigator list the user currently has open and fold it into the prospect list.
   * Read-only by design: the user navigates Sales Nav themselves, because the tool navigating it
   * gets the LinkedIn session revoked.
   */
  async function importSalesNav(): Promise<void> {
    setBusy('salesnav')
    setSalesNav(null)
    try {
      const res = await bridge.invoke('readSalesNavList')
      setSalesNav(res)
      if (res.ok && res.accepted && res.accepted.length > 0) {
        // Fold into whatever is already loaded. Matching is by PERSON, not URL: a Trellis CSV
        // carries the vanity link (/in/brycedamuth/) while Sales Navigator only exposes the member
        // id (/in/ACwAA…/), so a URL-keyed merge would import the same human twice and message
        // them twice. Transcripts always survive the merge.
        const existing = parse?.accepted ?? []
        const { merged, mergedCount, mergedNames } = mergeProspectSources(existing, res.accepted)
        setMergeInfo(mergedCount > 0 ? { count: mergedCount, names: mergedNames.slice(0, 6) } : null)
        setParse({
          ...(parse ?? { rejected: [], duplicatesRemoved: 0 }), // keep the CSV's detected columns
          accepted: merged,
          rejected: parse?.rejected ?? [],
          duplicatesRemoved: parse?.duplicatesRemoved ?? 0,
          withTranscript: merged.filter((a) => a.contextKind === 'call').length,
          withPointers: merged.filter((a) => a.contextKind === 'pointers').length
        })
      }
    } finally {
      setBusy(null)
    }
  }

  /** Clear an imported Sales Navigator list (and anything else loaded) so you can start over. */
  function resetSalesNav(): void {
    setSalesNav(null)
    setMergeInfo(null)
    setParse(null)
    setCsvContent(null)
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0]
    if (!file) return
    const content = await file.text()
    setCsvContent(content)
    setBusy('csv')
    // A mapping made for a DIFFERENT file must not silently apply to this one. Anything that still
    // names a real column here survives `pruneMapping` in the parser; the rest falls back to
    // auto-detection and is reported, rather than mapping a field to a column of empty strings.
    const result = await bridge.invoke('parseCsv', content, mapping)
    setParse(result)
    setBusy(null)
  }

  /**
   * Re-read the file with a changed column mapping.
   *
   * Re-parsing throws away everything derived from the old parse, which includes any Sales
   * Navigator rows merged in on top — so the merge is re-applied afterwards. Without that, opening
   * the mapping panel after a Sales Nav import would quietly delete those people.
   */
  async function applyMapping(next: ColumnMapping): Promise<void> {
    setMapping(next)
    if (!csvContent) return
    await reparse(() => bridge.invoke('parseCsv', csvContent, next))
  }

  /** Every re-read of the file goes through here, so the Sales Navigator merge is never lost. */
  async function reparse(read: () => Promise<CsvParseResult & { error?: string }>): Promise<void> {
    setBusy('csv')
    try {
      const result = await read()
      if (salesNav?.ok && salesNav.accepted && salesNav.accepted.length > 0 && !result.error) {
        const { merged, mergedCount, mergedNames } = mergeProspectSources(result.accepted, salesNav.accepted)
        setMergeInfo(mergedCount > 0 ? { count: mergedCount, names: mergedNames.slice(0, 6) } : null)
        setParse({
          ...result,
          accepted: merged,
          withTranscript: merged.filter((a) => a.contextKind === 'call').length,
          withPointers: merged.filter((a) => a.contextKind === 'pointers').length
        })
      } else {
        setParse(result)
      }
    } finally {
      setBusy(null)
    }
  }

  /** What a field is currently bound to: the manual pick, else whatever was auto-detected. */
  function boundColumn(field: MappableField): string | null {
    const manual = mapping[field]
    if (manual !== undefined) return Array.isArray(manual) ? manual.join(', ') || null : manual
    const c = parse?.columns
    if (!c) return null
    switch (field) {
      case 'name':
        return c.name
      case 'title':
        return c.title
      case 'company':
        return c.company
      case 'linkedin':
        return c.linkedin
      case 'transcript':
        return c.transcript
      case 'pointers':
        return c.pointers
      case 'disposition':
        return c.disposition
      case 'callDate':
        return c.callDate
      case 'phones':
        return c.phones.join(', ') || null
      case 'emails':
        return c.emails.join(', ') || null
      case 'signalPostText':
        return c.signal?.postText ?? null
      case 'signalPostUrl':
        return c.signal?.postUrl ?? null
      case 'signalPostedDate':
        return c.signal?.postedDate ?? null
      case 'signalLeadReason':
        return c.signal?.leadReason ?? null
      case 'signalLocation':
        return c.signal?.location ?? null
      case 'signalAudience':
        return c.signal?.audience ?? null
      // 'lastName' is joined into the name and never reported separately by the parser, so there
      // is nothing to echo back beyond the manual pick handled above.
      default:
        return null
    }
  }

  // Primary path: resolve the dial-sheet links against a CSV the user downloaded from the
  // dial sheet (no Google login — sidesteps Google blocking embedded browsers).
  async function onReferenceFile(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0]
    if (!file || !csvContent) return
    const reference = await file.text()
    await reparse(() => bridge.invoke('parseCsvWithReference', csvContent, reference, mapping))
  }

  // Fallback path: try reading the sheet via a Google login (often blocked by Google).
  async function connectGoogle(): Promise<void> {
    await bridge.invoke('connectGoogle')
  }

  async function resolveLinks(): Promise<void> {
    if (!csvContent) return
    await reparse(() => bridge.invoke('resolveWithGoogle', csvContent, mapping))
  }

  /**
   * Switch which CLI drafts this campaign's messages.
   *
   * Only reachable for a CLI that actually answered the version probe, so this cannot put the
   * campaign on an assistant that isn't installed. The full check still runs on switch, because
   * "the binary exists" and "it is logged in and will answer a prompt" are different claims, and
   * finding out mid-campaign is the failure this avoids.
   */
  async function pickProvider(next: AiProvider): Promise<void> {
    if (next === provider || cliSwitching) return
    if (!cliStatus?.[next]?.available) return
    setCliSwitching(next)
    setCliNote(null)
    try {
      const res = await bridge.invoke('setAiProvider', next)
      const state = await bridge.invoke('getAppState')
      setProvider(state.aiProvider)
      setProviderLabel(state.aiProviderLabel)
      // A model alias belongs to the CLI that understands it — 'opus' means nothing to Codex — so
      // the field resets to that CLI's own default rather than silently carrying a dead value.
      setModel('')
      setCliNote({
        ok: res.ok,
        text: res.ok
          ? `${AI_PROVIDER_LABELS[next]} is ready${res.version ? ` (v${res.version})` : ''}. This campaign will be drafted through it.`
          : res.reason ?? 'That assistant did not respond as expected.'
      })
    } catch (err) {
      setCliNote({ ok: false, text: err instanceof Error ? err.message : 'Could not switch.' })
    } finally {
      setCliSwitching(null)
      setCliStatus(await bridge.invoke('aiProviderStatus'))
    }
  }

  async function create(): Promise<void> {
    // The button is deliberately NOT disabled, so a click on a blocked form answers the question
    // "why can't I create this?" rather than doing nothing.
    if (blockers.length > 0) {
      setErr(null)
      setShowBlockers(true)
      jumpTo(blockers[0]!.anchor)
      return
    }
    if (!parse || parse.accepted.length === 0) {
      setErr('Upload a CSV with at least one valid row first.')
      return
    }
    setBusy('create')
    setErr(null)
    const config: CampaignConfig = {
      name: name.trim() || 'Untitled campaign',
      type,
      intelligenceId,
      // Goal, tone, offer / claims / never-say / ask, post filters and comment style, all derived
      // from the one box. The raw text is kept too, so the editor shows the user's own words.
      ...derivedContext,
      // Post criteria are stored only for the action they belong to, so turning Likes off can
      // never leave a stale filter shaping what gets commented on.
      likeCriteria: actLikes ? derivedContext.likeCriteria : '',
      commentCriteria: actComments ? derivedContext.commentCriteria : '',
      commentGoal: actComments ? derivedContext.commentGoal : '',
      // The two hand-written templates are only meaningful on a generic campaign, and each is
      // only sent if its action is on — so neither is stored when it could not be used.
      genericTemplate: type === 'generic' && actConnect ? genericTemplate.trim() : '',
      genericMessageTemplate: type === 'generic' && actMessage ? genericMessageTemplate.trim() : '',
      dryRun,
      withdrawStaleInvites: withdrawStale,
      withdrawOlderThanDays: Math.max(1, Math.round(withdrawDays)),
      actions: { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments },
      autoSendSafeComments,
      senderContext: senderContext.trim(),
      model: model.trim() || undefined,
      // Capture an explicit action map for every disposition in the list (what the UI shows), so
      // each person is routed by their disposition. Empty when the sheet has no dispositions.
      dispositionActions: uniqueDispos.length
        ? Object.fromEntries(
            uniqueDispos.map((d) => [
              d.key,
              dispositionActions[d.key] ?? { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments }
            ])
          )
        : undefined
    }
    const campaign = await bridge.invoke('createCampaign', config, parse.accepted)
    setBusy(null)
    props.onCreated(campaign.id)
  }

  // The one context box, read the way the drafting prompts will read it. Shown back to the user
  // as "what the tool understood", so a section that did not parse is visible before it matters.
  const parsedContext = useMemo(() => parseCampaignContext(contextText), [contextText])
  const derivedContext = useMemo(() => contextToConfig(contextText, type), [contextText, type])
  const contextPrompt = buildContextPrompt({
    campaignName: name,
    type,
    actions: { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments },
    sender
  })
  const pastedThePrompt = looksLikeThePrompt(contextText)

  async function copyContextPrompt(): Promise<void> {
    await navigator.clipboard.writeText(contextPrompt).catch(() => undefined)
    setPromptCopied(true)
    setTimeout(() => setPromptCopied(false), 2500)
  }

  // Every reason this can't be created yet, each naming itself. Computed in `campaign-readiness.ts`
  // so it is a pure function the tests can pin down, rather than a boolean buried in a component.
  const blockers = campaignBlockers({
    type,
    prospectCount: parse?.accepted.length ?? 0,
    parseError: parse?.error ?? null,
    actions: { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments },
    senderReviewed,
    senderName: sender.name,
    goal: derivedContext.goal,
    deriveGoalFromName: false,
    pitchBrief: derivedContext.pitch?.brief ?? ''
  })
  const ready = blockers.length === 0
  // Counted with merge fields at their longest realistic value, since {{firstName}} expands at send
  // time — a template that fits in the box but not once a name is in it would fail on the wire.
  const genericTemplateLength = genericTemplate
    .replace(/\{\{\s*firstName\s*\}\}/gi, 'Bhupendra')
    .replace(/\{\{\s*name\s*\}\}/gi, 'Bhupendra Singh').length

  /** Scroll a blocked field into view and flash it, so "fix this" has somewhere to point. */
  function jumpTo(anchor: string): void {
    const el = document.getElementById(anchor)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.style.transition = 'box-shadow 0.3s'
    el.style.boxShadow = '0 0 0 2px var(--amber)'
    setTimeout(() => (el.style.boxShadow = ''), 1600)
  }

  // Unique dispositions in the uploaded list — deduped by normalized key, first-seen label kept for
  // display. Drives the per-disposition action mapping below.
  const uniqueDispos = useMemo(() => {
    const map = new Map<string, string>()
    for (const a of parse?.accepted ?? []) {
      const raw = (a.disposition ?? '').trim()
      if (!raw) continue
      const key = dispositionKey(raw)
      if (!map.has(key)) map.set(key, raw)
    }
    return Array.from(map.entries()).map(([key, label]) => ({ key, label }))
  }, [parse])

  const dispoActionsFor = (key: string): { connect: boolean; message: boolean; likes: boolean; comments: boolean } =>
    dispositionActions[key] ?? { connect: actConnect, message: actMessage, likes: actLikes, comments: actComments }
  const toggleDispoAction = (key: string, action: 'connect' | 'message' | 'likes' | 'comments'): void => {
    const cur = dispoActionsFor(key)
    setDispositionActions((prev) => ({ ...prev, [key]: { ...cur, [action]: !cur[action] } }))
  }

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">
          New campaign
          <span
            style={{
              marginLeft: 10,
              color: 'var(--teal)',
              opacity: saved ? 1 : 0,
              transition: 'opacity 0.3s',
              textTransform: 'none',
              letterSpacing: 0
            }}
          >
            ✓ saved
          </span>
        </div>
        <h1>Set the campaign up</h1>
        <p className="page-sub">
          The goal and tone are set per campaign. Everything here auto-saves as you type and comes back
          next time — only the uploaded list starts fresh each campaign. Use{' '}
          <strong>Save these settings</strong> at the bottom to keep a named setup you can load again.
        </p>
      </div>

      {/* SAVED SETUPS. The auto-save above only remembers the LAST thing you typed; these are
          deliberate, named, and survive each other. The prospect list is never part of one. */}
      {setups.length > 0 && (
        <div className="card">
          <div className="card-head">
            <span className="card-title">Saved setups</span>
            <span className="card-num">{setups.length}</span>
          </div>
          <p className="field-hint" style={{ marginTop: 0, marginBottom: 10 }}>
            Load one to fill this form back in. Settings only — you still choose the list it runs against.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {setups.map((setup) => (
              <div
                key={setup.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  border: '1px solid var(--line-soft)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '6px 8px 6px 10px'
                }}
              >
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ border: 'none', padding: 0 }}
                  onClick={() => loadSetup(setup)}
                  title={`Load "${setup.name}" — saved ${new Date(setup.savedAt).toLocaleString()}`}
                >
                  {setup.name}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ border: 'none', padding: '0 2px', opacity: 0.6 }}
                  onClick={() => void removeSetup(setup)}
                  title={`Delete "${setup.name}"`}
                  aria-label={`Delete ${setup.name}`}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <span className="card-title">Basics</span>
          <span className="card-num">01</span>
        </div>
        <label className="field">
          <span className="field-label">Campaign name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Q3 warm follow-ups" />
        </label>

        {/* WHO IS SENDING. Without these the AI invents a role — it decided the sender RAN the
            company — and it used to introduce itself by name in every message ("This is Shreyansh"),
            which is the clearest tell of an automated DM. Saved globally, so it's asked once. */}
        <div
          id="blk-sender"
          style={{
            marginTop: 14,
            marginBottom: 14,
            padding: '12px 14px',
            background: 'var(--panel)',
            border: '1px solid var(--line-soft)',
            borderRadius: 8
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ fontWeight: 600, marginBottom: 2 }}>Who is sending these messages?</div>
            <button className="btn btn-ghost btn-sm" onClick={() => void autofillSender()} disabled={busy === 'sender'}>
              {busy === 'sender' ? 'Reading your profile…' : '↓ Fill from my LinkedIn'}
            </button>
          </div>
          <div className="field-hint" style={{ marginTop: 0, marginBottom: 10 }}>
            The AI writes as this person and states nothing beyond what you fill in here. It never
            introduces itself by name in a message, because LinkedIn already shows who you are.
          </div>
          {senderMsg && (
            <div className="notice notice-warn" style={{ marginTop: 0, marginBottom: 10 }}>
              {senderMsg}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label className="field" style={{ margin: 0 }}>
              <span className="field-label">Your name</span>
              <input
                type="text"
                value={sender.name}
                onChange={(e) => { setSenderReviewed(false); setSender((v) => ({ ...v, name: e.target.value })) }}
                placeholder="Shreyansh Saha"
              />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span className="field-label">Your role</span>
              <input
                type="text"
                value={sender.role}
                onChange={(e) => { setSenderReviewed(false); setSender((v) => ({ ...v, role: e.target.value })) }}
                placeholder="Partnerships (not the founder, unless you are)"
              />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span className="field-label">Your company</span>
              <input
                type="text"
                value={sender.company}
                onChange={(e) => { setSenderReviewed(false); setSender((v) => ({ ...v, company: e.target.value })) }}
                placeholder="Genetrix Technology"
              />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span className="field-label">What the company does</span>
              <input
                type="text"
                value={sender.about}
                onChange={(e) => { setSenderReviewed(false); setSender((v) => ({ ...v, about: e.target.value })) }}
                placeholder="Salesforce Marketing Cloud delivery, based in Pune"
              />
            </label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
            {senderReviewed ? (
              <span className="tag tag-sent">✓ Confirmed — used for every message</span>
            ) : (
              <button
                className="btn btn-primary btn-sm"
                onClick={() => {
                  void bridge.invoke('setSenderProfile', sender)
                  setSenderReviewed(true)
                  setSenderMsg(null)
                }}
                disabled={!sender.name.trim()}
                title="Confirm these details are correct"
              >
                These are correct
              </button>
            )}
            {!senderReviewed && (
              <span className="field-hint" style={{ margin: 0 }}>
                Confirm before creating the campaign — whatever is here goes into every message.
              </span>
            )}
          </div>

          {lessons.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="field-label" style={{ marginBottom: 6 }}>
                What the AI has learned from your rewrites
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {lessons.map((l) => (
                  <div key={l} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5 }}>
                    <span style={{ flex: 1 }}>• {l}</span>
                    <button
                      className="btn btn-ghost btn-sm"
                      title="Forget this"
                      onClick={() => {
                        void bridge.invoke('removeWritingLesson', l)
                        setLessons((cur) => cur.filter((x) => x !== l))
                      }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <div className="field-hint" style={{ marginTop: 6 }}>
                Every note you give when rewriting a draft is applied to all future messages.
              </div>
            </div>
          )}
        </div>

        {/* --- who drafts ------------------------------------------------------------------
            The same choice as the one in Setup, surfaced here because it belongs to the decision
            you are making right now: this campaign's messages are written by whichever of these is
            selected. A CLI that did not answer the version probe is shown greyed and cannot be
            picked — offering a switch to something that isn't installed only produces a failure
            several minutes into a run. */}
        <label className="field">
          <span className="field-label">Who drafts these messages</span>
          <div className="seg" style={{ marginTop: 8 }}>
            {(['claude', 'codex'] as AiProvider[]).map((id) => {
              const status = cliStatus?.[id]
              const probing = cliStatus === null
              const ready = status?.available === true
              const selected = provider === id
              return (
                <button
                  key={id}
                  className={`seg-opt cli-opt${ready ? ' cli-opt-ready' : ''}`}
                  aria-pressed={selected}
                  disabled={!ready || cliSwitching !== null}
                  title={ready ? status?.version ?? '' : status?.hint ?? 'Checking…'}
                  onClick={() => void pickProvider(id)}
                >
                  <div className="seg-opt-title">
                    <span className={`cli-led${ready ? ' cli-led-on' : ''}`} />
                    {selected && ready ? '✓ ' : ''}
                    {AI_PROVIDER_LABELS[id]}
                  </div>
                  <div className="seg-opt-desc">
                    {probing
                      ? 'Checking…'
                      : ready
                        ? selected
                          ? `Drafting this campaign${status?.version ? ` · v${status.version}` : ''}`
                          : 'Installed — click to use it'
                        : 'Not installed on this Mac'}
                  </div>
                </button>
              )
            })}
          </div>
          <span className="field-hint">
            {cliSwitching
              ? `Switching to ${AI_PROVIDER_LABELS[cliSwitching]}…`
              : cliStatus && !cliStatus.claude.available && !cliStatus.codex.available
                ? 'Neither assistant is installed, so nothing can be drafted. Install one and check it on the Setup screen.'
                : 'Runs on your own login, no API key. Both follow the same prompts, validators and sending limits — the choice changes who writes, never what the tool is allowed to send.'}
          </span>
          {cliNote && (
            <div className={`notice ${cliNote.ok ? 'notice-ok' : 'notice-warn'}`} style={{ marginTop: 10, marginBottom: 0 }}>
              {cliNote.text}
            </div>
          )}
        </label>

        <label className="field">
          <span className="field-label">Campaign type</span>
          <div className="seg">
            <button className="seg-opt" aria-pressed={type === 'transcript'} onClick={() => setType('transcript')}>
              <div className="seg-opt-title">Personalized</div>
              <div className="seg-opt-desc">
                Claude drafts each message from that person's own context — a call you had, research
                pointers, or a signal like a job they just posted.
              </div>
            </button>
            <button className="seg-opt" aria-pressed={type === 'pitch'} onClick={() => setType('pitch')}>
              <div className="seg-opt-title">Product pitch</div>
              <div className="seg-opt-desc">
                You describe what you're selling and how you want it explained. Claude writes a bespoke
                message for each person from that brief.
              </div>
            </button>
            <button className="seg-opt" aria-pressed={type === 'generic'} onClick={() => setType('generic')}>
              <div className="seg-opt-title">Generic</div>
              <div className="seg-opt-desc">
                Template for cold prospects. Claude is used only where a conversation is already going.
              </div>
            </button>
          </div>
        </label>

        <label className="field" id="blk-actions">
          <span className="field-label">Actions</span>
          <div className="seg" style={{ marginTop: 8 }}>
            <button className="seg-opt" aria-pressed={actConnect} onClick={() => setActConnect((v) => !v)}>
              <div className="seg-opt-title">{actConnect ? '✓ ' : ''}Connection requests</div>
              <div className="seg-opt-desc">To people you are NOT connected to yet, with a note.</div>
            </button>
            <button className="seg-opt" aria-pressed={actMessage} onClick={() => setActMessage((v) => !v)}>
              <div className="seg-opt-title">{actMessage ? '✓ ' : ''}Messages</div>
              <div className="seg-opt-desc">To people you are ALREADY connected to.</div>
            </button>
            <button className="seg-opt" aria-pressed={actLikes} onClick={() => setActLikes((v) => !v)}>
              <div className="seg-opt-title">{actLikes ? '✓ ' : ''}Like posts</div>
            </button>
            <button className="seg-opt" aria-pressed={actComments} onClick={() => setActComments((v) => !v)}>
              <div className="seg-opt-title">{actComments ? '✓ ' : ''}Comment on posts</div>
            </button>
          </div>
          <span className="field-hint">
            {!actConnect && !actMessage && !actLikes && !actComments
              ? 'Pick at least one.'
              : !actConnect && !actMessage
                ? 'Engagement only — nobody will be messaged or sent a connection request.'
                : !actConnect
                  ? 'Existing connections only — anyone you have not connected with yet is left alone.'
                  : !actMessage
                    ? 'New connections only — people you are already connected to are left alone.'
                    : 'Likes and comments only happen when a post is genuinely worth it.'}
          </span>
        </label>

        {/* ---- Per-action setup ---------------------------------------------------------
            One panel per action you turned on, and nothing for the ones you didn't. Each action
            sends a different thing to a different audience — a 300-character note to a stranger,
            a message to someone you already know, a like, a public comment — so each gets its own
            box rather than sharing one and pretending the difference doesn't exist. */}
        {(actConnect || actMessage || actComments) && (
          <div className="act-panels">
            {actConnect && (
              <div className="act-panel">
                <div className="act-panel-tag">Connection requests</div>
                {type === 'generic' ? (
                  <label className="field" style={{ marginBottom: 0 }}>
                    <span className="field-label">The note sent with every connection request</span>
                    <textarea
                      value={genericTemplate}
                      onChange={(e) => setGenericTemplate(e.target.value)}
                      rows={4}
                      placeholder="Hi {{firstName}}, we haven't met but I work with teams on … — would love to connect."
                    />
                    {/* Counted against LinkedIn's REAL limit, and shown live, because this text is
                        sent exactly as written — nothing rewrites it and nothing trims it. */}
                    <span className="field-hint">
                      <span
                        style={{
                          color: genericTemplateLength > CONNECTION_NOTE_LIMIT_LINKEDIN_MAX ? 'var(--red, #c0392b)' : undefined,
                          fontWeight: genericTemplateLength > CONNECTION_NOTE_LIMIT_LINKEDIN_MAX ? 600 : undefined
                        }}
                      >
                        {genericTemplateLength} / {CONNECTION_NOTE_LIMIT_LINKEDIN_MAX} characters
                      </span>{' '}
                      as a connection note (LinkedIn's limit). Sent exactly as you write it — it is never
                      shortened or rewritten. Over the limit, it is held for review instead of being cut.
                      <br />
                      Use <span className="mono">{'{{firstName}}'}</span> or <span className="mono">{'{{name}}'}</span>. Empty =
                      skip cold prospects.
                    </span>
                  </label>
                ) : (
                  <span className="field-hint" style={{ marginTop: 0 }}>
                    {type === 'pitch'
                      ? 'Claude writes each note from your pitch brief below — under 270 characters, one person at a time.'
                      : "Claude writes each note from that person's own context in your list — under 270 characters, one person at a time."}
                  </span>
                )}
              </div>
            )}

            {actMessage && (
              <div className="act-panel">
                <div className="act-panel-tag">Messages to existing connections</div>
                {type === 'generic' ? (
                  <label className="field" style={{ marginBottom: 0 }}>
                    <span className="field-label">The message sent to people you are already connected to</span>
                    <textarea
                      value={genericMessageTemplate}
                      onChange={(e) => setGenericMessageTemplate(e.target.value)}
                      rows={5}
                      placeholder={
                        "Hi {{firstName}} — we're connected here but haven't spoken properly. I work on … and thought it might be worth 20 minutes. Open to it?"
                      }
                    />
                    <span className="field-hint">
                      {genericMessageTemplate.trim().length} characters. No 300-character limit here — that
                      one only applies to connection notes. Sent exactly as you write it.
                      <br />
                      Use <span className="mono">{'{{firstName}}'}</span> or <span className="mono">{'{{name}}'}</span>.{' '}
                      {genericMessageTemplate.trim()
                        ? 'Anyone already in a conversation with you gets a Claude-written reply instead, so the thread still makes sense.'
                        : actConnect
                          ? 'Empty = your connection note above is reused for them.'
                          : 'Empty = existing connections are skipped.'}
                    </span>
                  </label>
                ) : (
                  <span className="field-hint" style={{ marginTop: 0 }}>
                    {type === 'pitch'
                      ? 'Claude writes each message from your pitch brief below, using whatever your list knows about that person.'
                      : "Claude writes each message from that person's own context in your list. Where a conversation already exists, it is read first and the message continues it."}
                  </span>
                )}
              </div>
            )}

            {/* Comments keep ONE setting of their own: whether a short congratulation may post
                unreviewed. Which posts deserve a comment, and how a comment should sound, are part of
                the campaign context below — they were two more boxes here asking for the same kind
                of thing in a different place. */}
            {actComments && (
              <div className="act-panel">
                <div className="act-panel-tag">Comment on posts</div>
                <label className="check" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={autoSendSafeComments}
                    onChange={(e) => setAutoSendSafeComments(e.target.checked)}
                  />
                  <span>Let short congratulations post without review (only clear good news, under 60 chars)</span>
                </label>
                <span className="field-hint">
                  Otherwise every comment waits in the review queue — comments are public and permanent.
                  Which posts to comment on, and how comments should sound, go in the campaign context below.
                </span>
              </div>
            )}
          </div>
        )}


      </div>

      {/* --- CAMPAIGN CONTEXT ------------------------------------------------------------
          One box for everything the campaign needs to know. It replaced nine separate inputs that
          appeared under different combinations of type and actions and overlapped each other. The
          prompt is built for THIS campaign (who is sending, the type, the actions), so the assistant
          only asks for what is actually missing and only writes the sections this campaign uses. */}
      <div className="card" id="blk-context">
        <div className="card-head">
          <span className="card-title">Campaign context</span>
          <span className="card-num">02</span>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          Everything the tool needs to know about this campaign goes in one box: the goal, what you
          offer, what it may and may not say, the ask, the tone, and which posts to engage with. The
          easiest way to fill it is to let an AI assistant write it for you.
        </p>

        <div className="ctx-step">
          <span className="ctx-step-num">1</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="ctx-step-title">Copy this prompt into ChatGPT or Claude</div>
            <div className="field-hint" style={{ marginTop: 2 }}>
              It already knows who you are, the campaign type and what it will do. Replace the line
              under MY NOTES with what you know, and it will ask you anything it still needs.
            </div>
            <div className="btn-row" style={{ marginTop: 10 }}>
              <button className="btn btn-primary btn-sm" onClick={() => void copyContextPrompt()}>
                {promptCopied ? '✓ Copied' : 'Copy prompt'}
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => setPromptOpen((v) => !v)}>
                {promptOpen ? 'Hide prompt' : 'Show prompt'}
              </button>
            </div>
            {promptOpen && <pre className="ctx-prompt">{contextPrompt}</pre>}
          </div>
        </div>

        <div className="ctx-step">
          <span className="ctx-step-num">2</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="ctx-step-title">Paste its answer here</div>
            <textarea
              value={contextText}
              onChange={(e) => setContextText(e.target.value)}
              rows={12}
              style={{ marginTop: 8 }}
              placeholder={
                'CAMPAIGN GOAL:\nMeet Salesforce teams attending Dreamforce for a coffee with our founder.\n\nWHAT WE OFFER:\n…\n\nTHE ASK:\n…\n\nTONE AND FORMAT:\n…'
              }
            />
            <span className="field-hint">
              You can also write it yourself — plain text works, and the headings are only needed if
              you want the tool to treat parts of it differently.
            </span>

            {pastedThePrompt && (
              <div className="notice notice-warn" style={{ marginTop: 10, marginBottom: 0 }}>
                This looks like the prompt itself rather than the assistant's answer. Paste the prompt
                into ChatGPT or Claude, then paste what it writes back here.
              </div>
            )}

            {/* WHAT THE TOOL READ. A heading the parser did not recognise is a section the drafter
                will never see, so it is shown before it matters rather than discovered in a draft. */}
            {contextText.trim() && !pastedThePrompt && (
              <div className="ctx-read">
                <div className="ctx-read-title">What the tool read</div>
                {parsedContext.freeform ? (
                  <div className="field-hint" style={{ marginTop: 4 }}>
                    No headings found, so the whole box is used as the campaign{' '}
                    {type === 'pitch' ? 'offer' : 'goal'}. That works; headings just let the tool
                    treat the ask, the tone and the never-say list as separate instructions.
                  </div>
                ) : (
                  CONTEXT_SECTIONS.filter((sec) => {
                    const writes = actConnect || actMessage
                    if (sec.key === 'goal' || sec.key === 'offer') return true
                    if (['proof', 'avoid', 'ask', 'tone'].includes(sec.key)) return writes || parsedContext.recognized.includes(sec.key)
                    if (sec.key === 'likeCriteria') return actLikes || parsedContext.recognized.includes(sec.key)
                    return actComments || parsedContext.recognized.includes(sec.key)
                  }).map((sec) => {
                    const value = parsedContext[sec.key]
                    const offWhy =
                      sec.key === 'likeCriteria' && !actLikes
                        ? 'not used: likes are off'
                        : (sec.key === 'commentCriteria' || sec.key === 'commentStyle') && !actComments
                          ? 'not used: comments are off'
                          : ['proof', 'avoid', 'ask', 'tone'].includes(sec.key) && !(actConnect || actMessage)
                            ? 'not used: this campaign sends no messages'
                            : ''
                    const required = sec.key === 'offer' && type === 'pitch'
                    return (
                      <div key={sec.key} className={`ctx-read-row${value ? '' : ' ctx-read-missing'}`}>
                        <span className="ctx-read-mark">{value ? '✓' : required ? '!' : '—'}</span>
                        <span className="ctx-read-label">{sec.label}</span>
                        <span className="ctx-read-value">
                          {offWhy
                            ? offWhy
                            : value
                              ? value.replace(/\s+/g, ' ').slice(0, 90) + (value.length > 90 ? '…' : '')
                              : required
                                ? 'needed: a pitch campaign has nothing to say without it'
                                : 'not given'}
                        </span>
                      </div>
                    )
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="card" id="blk-list">
        <div className="card-head">
          <span className="card-title">Prospect list</span>
          <span className="card-num">03</span>
        </div>
        <p className="field-hint" style={{ marginTop: 0, marginBottom: 10 }}>
          Upload a CSV (Name, Title, Company, LinkedIn URL, and a personalization column), or import a
          Sales Navigator list below. A LinkedIn URL is required on every row.
          {type === 'pitch' && (
            <>
              {' '}A personalization column is <strong>optional</strong> here — the offer brief carries the
              message. Where a row does have a <span className="mono">Transcript</span> or{' '}
              <span className="mono">Pointers</span> column, it is used to choose which part of the offer
              to lead with (and a transcript row may reference the call).
            </>
          )}
          {type === 'transcript' && (
            <>
              {' '}Personalization can come from any of three places.{' '}
              <strong>A call you had</strong> — a <span className="mono">Transcript</span> column (may reference it). <strong>Research</strong> — a{' '}
              <span className="mono">Pointers</span>/<span className="mono">Notes</span> column.{' '}
              <strong>A signal they published</strong> — a <span className="mono">Post text</span> column, read
              together with <span className="mono">Why it's a lead</span>,{' '}
              <span className="mono">Posted by</span>, <span className="mono">Role / headline</span>,{' '}
              <span className="mono">Location</span>, <span className="mono">Date</span>,{' '}
              <span className="mono">Post</span> and <span className="mono">Type</span>, so a job-post export
              works as-is. A <span className="mono">Type</span> that says <em>agency</em> or{' '}
              <em>direct</em> changes the angle: an end company hears about the work getting done, an
              agency hears that you can take delivery or add people to their team. When a{' '}
              <span className="mono">Post</span> link is present and <strong>Comment on posts</strong> is on,
              the campaign also leaves a short public reply on that job post (held for your approval,
              like every comment) instead of scanning their feed for something to react to. The last two never claim you
              spoke. An optional <span className="mono">Disposition</span> column (e.g. "bad time short",
              "interested", "not interested") acts as an emotion card, shaping the tone and the ask.
            </>
          )}
        </p>
        <input type="file" accept=".csv,text/csv" onChange={onFile} style={{ padding: 8 }} />
        {busy === 'csv' && (
          <div className="progress-note" style={{ marginTop: 12 }}>
            <span className="spin" /> Reading the list…
          </div>
        )}

        {/* Sales Navigator import. Guided and READ-ONLY: the user navigates Sales Nav themselves
            (the tool navigating it revokes the LinkedIn session), and the app only reads the page
            already on screen. */}
        <div className="notice" style={{ marginTop: 16 }}>
          <strong>Or import from a Sales Navigator list</strong>
          <ol style={{ margin: '8px 0 10px 18px', padding: 0, fontSize: 12.5, lineHeight: 1.8 }}>
            <li>Open the LinkedIn window (the Show LinkedIn button).</li>
            <li>Click <strong>Sales Nav</strong>, then open the saved list you want.</li>
            <li>
              <strong>Scroll to the bottom of the list</strong> so every lead has loaded — the tool can
              only read what is on screen.
            </li>
            <li>Come back here and press the button below.</li>
          </ol>
          <div className="btn-row">
            <button className="btn btn-sm" onClick={() => void importSalesNav()} disabled={busy === 'salesnav'}>
              {busy === 'salesnav' ? 'Reading your list…' : 'Read my Sales Navigator list'}
            </button>
            {(salesNav || (parse?.accepted?.length ?? 0) > 0) && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={resetSalesNav}
                title="Clear the imported list and start the prospect list over"
              >
                Reset import
              </button>
            )}
          </div>
          <span className="field-hint" style={{ display: 'block', marginTop: 8 }}>
            You do the navigating; the tool only reads. It never opens Sales Navigator itself.
          </span>
          {salesNav && (
            <div className={`notice ${salesNav.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 12 }}>
              {salesNav.ok ? (
                <>
                  Read <strong>{salesNav.accepted?.length ?? 0}</strong> lead
                  {(salesNav.accepted?.length ?? 0) === 1 ? '' : 's'} from “{salesNav.listName}”.
                  {typeof salesNav.reportedTotal === 'number' &&
                    (salesNav.accepted?.length ?? 0) < salesNav.reportedTotal && (
                      <div style={{ marginTop: 6 }}>
                        ⚠︎ The list says it has <strong>{salesNav.reportedTotal}</strong>. Scroll further down
                        the list so the rest load, then read it again.
                      </div>
                    )}
                  {mergeInfo && (
                    <div style={{ marginTop: 8 }}>
                      ✓ <strong>{mergeInfo.count}</strong> of them were already in your uploaded list and were
                      combined rather than added twice ({mergeInfo.names.join(', ')}
                      {mergeInfo.count > mergeInfo.names.length ? ', …' : ''}). Their call transcripts were kept.
                    </div>
                  )}
                  {/* Show what actually landed in each field. Sales Navigator's columns move
                      around, so this is the fastest way to catch a title in the company slot
                      before a campaign is built on it. */}
                  {(salesNav.accepted?.length ?? 0) > 0 && (
                    <div style={{ marginTop: 10 }}>
                      <div className="field-hint" style={{ margin: '0 0 6px' }}>
                        Check these look right before creating the campaign:
                      </div>
                      <div style={{ fontSize: 12.5, lineHeight: 1.7 }}>
                        {salesNav.accepted!.slice(0, 5).map((a) => (
                          <div key={a.linkedinUrl} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <strong>{a.name || '(no name)'}</strong>
                            <span className="row-sub">title: {a.title || '—'}</span>
                            <span className="row-sub">company: {a.company || '—'}</span>
                          </div>
                        ))}
                        {(salesNav.accepted?.length ?? 0) > 5 && (
                          <div className="row-sub">…and {(salesNav.accepted?.length ?? 0) - 5} more</div>
                        )}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                salesNav.reason
              )}
            </div>
          )}
        </div>

        {parse?.error && <div className="notice notice-err" style={{ marginTop: 14 }}>{parse.error}</div>}

        {parse?.needsGoogle && (
          <div className="notice notice-warn" style={{ marginTop: 14 }}>
            <strong>{parse.pendingCount} row{parse.pendingCount === 1 ? '' : 's'}</strong> point to a Google
            Sheet instead of a direct LinkedIn URL (this is how Trellis exports work). The LinkedIn URLs live
            in that dial sheet — give the tool a copy so it can look them up.
            <div style={{ marginTop: 12, fontWeight: 600, fontSize: 12.5, color: 'var(--text)' }}>
              Upload the dial sheet (recommended)
            </div>
            <span className="field-hint" style={{ margin: '4px 0 8px', display: 'block' }}>
              In your browser (already signed in), open the dial sheet, choose{' '}
              <span className="mono">File → Download → Comma-separated values</span>, and upload it here. Make
              sure it's the tab your links point to, downloaded in full (turn off any filter first). No Google
              login needed.
            </span>
            <input type="file" accept=".csv,text/csv" onChange={onReferenceFile} style={{ padding: 8 }} />

            <div className="divider" style={{ margin: '14px 0 10px' }} />
            <span className="field-hint" style={{ margin: 0, display: 'block' }}>
              Or try a Google login (note: Google frequently blocks sign-in from apps like this, so the upload
              above is more reliable):
            </span>
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button className="btn btn-sm" onClick={connectGoogle}>
                Connect Google
              </button>
              <button className="btn btn-sm" onClick={resolveLinks} disabled={busy === 'csv'}>
                I've signed in — resolve links
              </button>
            </div>
          </div>
        )}

        {parse && !parse.error && (
          <div style={{ marginTop: 16 }}>
            <div className="notice notice-ok">
              <strong>{parse.accepted.length}</strong> prospect{parse.accepted.length === 1 ? '' : 's'} accepted
              {parse.resolvedFromSheets ? ` · ${parse.resolvedFromSheets} resolved from the dial sheet` : ''}
              {parse.duplicatesRemoved > 0 && ` · ${parse.duplicatesRemoved} duplicate${parse.duplicatesRemoved === 1 ? '' : 's'} removed`}
              {parse.rejected.length > 0 && ` · ${parse.rejected.length} rejected`}
              {/* The split is worth showing plainly: it is the difference between a message that
                  may reference a call and one that must never imply you have spoken. */}
              {type === 'transcript' && parse.accepted.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 12.5 }}>
                  ├─ <strong>{parse.withTranscript ?? 0}</strong> with call transcripts — messages may
                  reference the call
                  <br />
                  └─ <strong>{parse.withPointers ?? 0}</strong> with personalization pointers — messages will
                  never claim you spoke
                </div>
              )}
            </div>
            {/* WHAT WE READ FROM THE FILE. Without this, uploading a CRM export that has no
                transcript column looks identical to uploading the dial report — everyone silently
                becomes "research only" and the messages lose the call context. */}
            {parse.columns && (
              <div
                // A pitch campaign is EXPECTED to have no personalization column — the offer brief
                // is the message — so the missing-transcript warning would be noise there.
                className={
                  parse.columns.transcript || parse.columns.pointers || parse.columns.signal || type === 'pitch'
                    ? 'notice'
                    : 'notice notice-warn'
                }
                style={
                  parse.columns.transcript || parse.columns.pointers || parse.columns.signal || type === 'pitch'
                    ? { marginTop: 10, background: 'var(--panel)', border: '1px solid var(--line-soft)' }
                    : { marginTop: 10 }
                }
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>
                    Columns detected
                    {hasMapping(mapping) && (
                      <span style={{ color: 'var(--amber)', fontWeight: 400 }}> · edited by you</span>
                    )}
                  </div>
                  {(parse.headers?.length ?? 0) > 0 && (
                    <button
                      className="btn btn-ghost btn-sm"
                      style={{ flex: 'none' }}
                      onClick={() => setShowMapping((v) => !v)}
                    >
                      {showMapping ? 'Done mapping' : 'Map columns yourself'}
                    </button>
                  )}
                </div>

                {/* A saved mapping that named columns this file does not have. Said out loud,
                    because a field that quietly fell back to auto-detection looks exactly like a
                    field that was never mapped. */}
                {parse.mappingDropped && parse.mappingDropped.length > 0 && (
                  <div className="notice notice-warn" style={{ marginTop: 8, marginBottom: 8 }}>
                    This file has no column for{' '}
                    {parse.mappingDropped
                      .map((f) => MAPPABLE_FIELDS.find((x) => x.id === f)?.label ?? f)
                      .join(', ')}
                    , so {parse.mappingDropped.length === 1 ? 'that field is' : 'those fields are'} back to
                    auto-detection. Map {parse.mappingDropped.length === 1 ? 'it' : 'them'} by hand if the
                    column was renamed.
                  </div>
                )}

                {showMapping ? (
                  /* --- the mapping panel ---------------------------------------------------
                     Auto-detection is still doing the work; this only overrides it. Each row shows
                     what is bound right now, so "Auto" is never a mystery — it names the column it
                     picked. */
                  <div style={{ marginTop: 10 }}>
                    <p className="field-hint" style={{ marginTop: 0 }}>
                      Leave a field on <strong>Auto</strong> and the tool picks the column, which is
                      right almost every time. Override one when it guessed wrong, or choose{' '}
                      <strong>None</strong> to tell it a field genuinely is not in this file.
                      Changing anything re-reads the file immediately.
                    </p>
                    {(['person', 'context', 'contact', 'signal'] as FieldGroup[]).map((group) => (
                      <div key={group} style={{ marginTop: 14 }}>
                        <div
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            letterSpacing: '0.08em',
                            textTransform: 'uppercase',
                            color: 'var(--amber)',
                            marginBottom: 6
                          }}
                        >
                          {FIELD_GROUP_LABELS[group]}
                        </div>
                        {MAPPABLE_FIELDS.filter((f) => f.group === group).map((f) => {
                          const manual = mapping[f.id]
                          const auto = manual === undefined
                          const bound = boundColumn(f.id)
                          return (
                            <div key={f.id} style={{ marginBottom: 10 }}>
                              <div
                                style={{
                                  display: 'flex',
                                  gap: 10,
                                  alignItems: 'center',
                                  flexWrap: 'wrap'
                                }}
                              >
                                <span style={{ fontSize: 12.5, minWidth: 168 }}>
                                  {f.label}
                                  {f.required && <span style={{ color: 'var(--amber)' }}> *</span>}
                                </span>
                                <select
                                  value={auto ? '__auto__' : manual === null ? '__none__' : String(manual)}
                                  disabled={busy === 'csv'}
                                  style={{ flex: 1, minWidth: 190, padding: '6px 8px' }}
                                  onChange={(e) => {
                                    const v = e.target.value
                                    const next = { ...mapping }
                                    if (v === '__auto__') delete next[f.id]
                                    else if (v === '__none__') next[f.id] = null
                                    else next[f.id] = f.multi ? [v] : v
                                    void applyMapping(next)
                                  }}
                                >
                                  <option value="__auto__">
                                    Auto{bound ? ` — using "${bound}"` : ' — nothing found'}
                                  </option>
                                  <option value="__none__">None — this file has no such column</option>
                                  {(parse.headers ?? []).map((h) => (
                                    <option key={h} value={h}>
                                      {h}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div
                                className="field-hint"
                                style={{ marginTop: 3, marginLeft: 0, display: 'block' }}
                              >
                                {f.hint}
                                {f.caution && (
                                  <>
                                    {' '}
                                    <span style={{ color: 'var(--red, #c0392b)' }}>{f.caution}</span>
                                  </>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ))}
                    {hasMapping(mapping) && (
                      <button
                        className="btn btn-sm"
                        style={{ marginTop: 6 }}
                        onClick={() => void applyMapping({})}
                        disabled={busy === 'csv'}
                      >
                        Reset everything to Auto
                      </button>
                    )}
                  </div>
                ) : (
                <div style={{ fontSize: 12.5, lineHeight: 1.7 }}>
                  {(
                    [
                      ['Transcript', parse.columns.transcript],
                      ['Pointers / notes', parse.columns.pointers],
                      ['Disposition', parse.columns.disposition],
                      ['Name', parse.columns.name],
                      ['Company', parse.columns.company],
                      ['LinkedIn', parse.columns.linkedin]
                    ] as Array<[string, string | null]>
                  ).map(([label, col]) => (
                    <div key={label}>
                      {col ? '✓' : '—'} {label}:{' '}
                      {col ? <span className="mono">{col}</span> : <span style={{ opacity: 0.7 }}>not found</span>}
                    </div>
                  ))}
                  {parse.columns.phones.length > 0 && (
                    <div>✓ Phone: <span className="mono">{parse.columns.phones.join(', ')}</span></div>
                  )}
                  {parse.columns.emails.length > 0 && (
                    <div>✓ Email: <span className="mono">{parse.columns.emails.join(', ')}</span></div>
                  )}
                  {parse.columns.signal && (
                    <div style={{ marginTop: 6 }}>
                      ✓ <strong>Signal list detected</strong> — these are read together into one piece of
                      context per person:
                      <div style={{ marginLeft: 12 }}>
                        {(
                          [
                            ['Post text', parse.columns.signal.postText],
                            ["Why it's a lead", parse.columns.signal.leadReason],
                            ['Posted', parse.columns.signal.postedDate],
                            ['Location', parse.columns.signal.location],
                            ['Post link', parse.columns.signal.postUrl],
                            ['Agency vs direct', parse.columns.signal.audience]
                          ] as Array<[string, string | null]>
                        )
                          .filter(([, col]) => col)
                          .map(([label, col]) => (
                            <div key={label}>
                              · {label}: <span className="mono">{col}</span>
                            </div>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
                )}
                {!parse.columns.transcript && !parse.columns.pointers && !parse.columns.signal && (
                  <div style={{ marginTop: 8 }}>
                    {type === 'pitch' ? (
                      <>
                        No personalization column, which is fine for a pitch campaign — the offer brief
                        carries the message. Nothing will reference a call.
                      </>
                    ) : (
                      <>
                        No transcript or pointers column, so every message will be written from the profile
                        alone and will never reference a call. If this list should have call transcripts,
                        you may have uploaded the CRM export instead of the dial report.
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {parse.rejected.length > 0 && (
              <div className="notice notice-warn">
                <strong>Rejected rows:</strong>
                <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                  {parse.rejected.slice(0, 12).map((r) => (
                    <li key={r.row}>
                      Row {r.row}: {r.reason}
                    </li>
                  ))}
                  {parse.rejected.length > 12 && <li>…and {parse.rejected.length - 12} more.</li>}
                </ul>
              </div>
            )}

            {/* Per-disposition action routing — only when the sheet actually had dispositions. */}
            {uniqueDispos.length > 0 && (
              <div className="notice" style={{ marginTop: 12, background: 'var(--panel)', border: '1px solid var(--line-soft)' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Actions by disposition</div>
                <div className="field-hint" style={{ marginTop: 0, marginBottom: 10 }}>
                  Choose what each disposition gets. e.g. "Not interested" → likes only; "Interested" → a
                  message. Each person is routed by their own disposition; anything left unset uses the
                  campaign's actions above.
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {uniqueDispos.map((d) => {
                    const a = dispoActionsFor(d.key)
                    const meaning = dispositionCard(d.label)?.label
                    return (
                      <div
                        key={d.key}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          flexWrap: 'wrap',
                          padding: '8px 10px',
                          background: 'var(--bg)',
                          border: '1px solid var(--line-soft)',
                          borderRadius: 8
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>{d.label}</div>
                          {meaning && meaning.toLowerCase() !== d.label.toLowerCase() && (
                            <div className="row-sub" style={{ fontSize: 11.5 }}>{meaning}</div>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                          {(['connect', 'message', 'likes', 'comments'] as const).map((act) => (
                            <button
                              key={act}
                              className="btn btn-sm"
                              aria-pressed={a[act]}
                              onClick={() => toggleDispoAction(d.key, act)}
                              style={{
                                background: a[act] ? 'var(--teal)' : 'transparent',
                                color: a[act] ? '#fff' : 'var(--muted)',
                                border: `1px solid ${a[act] ? 'var(--teal)' : 'var(--line-soft)'}`
                              }}
                            >
                              {act === 'connect' ? 'Connect' : act === 'message' ? 'Message' : act === 'likes' ? 'Like' : 'Comment'}
                            </button>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Before you run</span>
          <span className="card-num">04</span>
        </div>
        <button className="seg-opt" aria-pressed={dryRun} onClick={() => setDryRun(!dryRun)} style={{ width: '100%' }}>
          <div className="seg-opt-title">{dryRun ? '✓ ' : ''}Dry run — no LinkedIn actions</div>
          <div className="seg-opt-desc">
            Runs the whole campaign for real — every draft, every check, every limit decision — and sends
            nothing. Strongly recommended for the first run of any campaign. Uncheck only when you've seen
            what it would do.
          </div>
        </button>

        <button
          className="seg-opt"
          aria-pressed={withdrawStale}
          onClick={() => setWithdrawStale(!withdrawStale)}
          style={{ width: '100%', marginTop: 10 }}
        >
          <div className="seg-opt-title">{withdrawStale ? '✓ ' : ''}Withdraw stale pending invites first</div>
          <div className="seg-opt-desc">
            Before sending, the tool opens your Sent-invitations page and withdraws pending connection
            requests older than the age below (a big pending backlog is itself a LinkedIn risk). You get a
            downloadable list afterwards. On a dry run it only shows what it would withdraw.
          </div>
        </button>

        {withdrawStale && (
          <label className="field" style={{ marginTop: 12 }}>
            <span className="field-label">Withdraw invites older than (days)</span>
            <input
              type="number"
              min={1}
              value={withdrawDays}
              onChange={(e) => setWithdrawDays(Number(e.target.value) || 30)}
              style={{ maxWidth: 140 }}
            />
          </label>
        )}

        <label className="field" style={{ marginTop: 16 }}>
          <span className="field-label">Model for drafting</span>
          {/* Claude's CLI takes stable aliases, so a dropdown is safe. Codex takes model IDs that
              change often, so it gets a free-text box rather than a list that would go stale. */}
          {provider === 'codex' ? (
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Leave empty for your Codex CLI's default"
              style={{ maxWidth: 320 }}
            />
          ) : (
            <select value={model} onChange={(e) => setModel(e.target.value)} style={{ maxWidth: 320 }}>
              <option value="">Default (your Claude CLI's own setting)</option>
              <option value="opus">Opus — most capable</option>
              <option value="sonnet">Sonnet — faster, lighter</option>
              <option value="haiku">Haiku — fastest, cheapest</option>
            </select>
          )}
          <span className="field-hint" style={{ marginTop: 6 }}>
            Which model writes this campaign's messages and comments. Drafting runs through{' '}
            <strong>{providerLabel}</strong> under your own login, so availability depends on your plan.
            {provider === 'codex'
              ? ' Type a model name only if you want to override it — anything your codex CLI accepts works.'
              : ' Leave on Default to use whatever the CLI is configured to.'}{' '}
            You can change which assistant drafts in Setup.
          </span>
        </label>

        {err && <div className="notice notice-err" style={{ marginTop: 14 }}>{err}</div>}

        {setupMsg && <div className="notice notice-ok" style={{ marginTop: 14 }}>{setupMsg}</div>}

        {/* WHY THE BUTTON WON'T GO. Shown as soon as it's pressed, and kept visible while anything
            is still missing, so the answer never has to be hunted for. */}
        {!ready && showBlockers && (
          <div className="notice notice-warn" style={{ marginTop: 14 }}>
            <strong>
              {blockers.length === 1
                ? 'One thing is missing before this campaign can be created:'
                : `${blockers.length} things are missing before this campaign can be created:`}
            </strong>
            <ul style={{ margin: '10px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {blockers.map((b) => (
                <li key={b.id}>
                  <strong>{b.what}.</strong> {b.fix}{' '}
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '1px 8px', marginLeft: 2 }}
                    onClick={() => jumpTo(b.anchor)}
                  >
                    Take me there
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="btn-row" style={{ marginTop: 16 }}>
          {/* Never disabled while idle: a greyed-out button that swallows the click is exactly how
              this became impossible to diagnose. Pressing it either creates, or says what's wrong. */}
          <button
            className={ready ? 'btn btn-primary' : 'btn'}
            onClick={create}
            disabled={busy === 'create'}
            title={ready ? undefined : 'Not ready yet — press to see what is missing'}
          >
            {busy === 'create' ? 'Creating…' : dryRun ? 'Create dry-run campaign' : 'Create campaign'}
          </button>
          {/* Save WITHOUT creating. Needs no prospect list and no sender review — the whole point is
              to put a half-finished setup down and come back to it. */}
          <button className="btn btn-ghost" onClick={() => void saveSetup()} title="Save these settings to reuse later, without creating a campaign">
            Save these settings
          </button>
          {!ready && !showBlockers && (
            <span className="field-hint" style={{ margin: 0 }}>
              {blockers.length === 1 ? `${blockers[0]!.what}.` : `${blockers.length} things still needed.`}{' '}
              <button
                className="btn btn-ghost btn-sm"
                style={{ padding: '1px 8px' }}
                onClick={() => setShowBlockers(true)}
              >
                What's missing?
              </button>
            </span>
          )}
        </div>
      </div>
    </>
  )
}
