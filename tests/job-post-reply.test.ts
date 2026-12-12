// Replying ON the job post, as well as messaging the person.
//
// A job post is the one place where a brief offer is the ON-TOPIC public reply: they asked for
// something out loud. But the comment still goes out publicly, permanently, under the user's name,
// into a thread of applicants — so what it may say is tighter than an ordinary comment, not looser.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { CampaignRunner, postIdFromUrl } from '../src/main/runner.js'
import { validateJobPostComment } from '../src/main/claude/engagement.js'
import { normalizePostUrl, parseCsv } from '../src/main/csv.js'
import type { AiCli, CommentDraft, Draft } from '../src/main/claude/cli.js'
import type { Campaign, ProspectPost, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()
const PERMALINK = 'https://www.linkedin.com/feed/update/urn:li:activity:7401234567890123456/'

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jobreply-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

describe('normalizePostUrl', () => {
  it('accepts the real post shapes', () => {
    expect(normalizePostUrl(PERMALINK)).toBe(PERMALINK)
    expect(normalizePostUrl('https://www.linkedin.com/posts/anita-rao_hiring-activity-123')).toBeTruthy()
  })

  it('refuses anything that is not a LinkedIn post — this URL gets NAVIGATED to', () => {
    expect(normalizePostUrl('')).toBeUndefined()
    expect(normalizePostUrl('not a url')).toBeUndefined()
    expect(normalizePostUrl('https://example.com/feed/update/urn:li:activity:1/')).toBeUndefined()
    expect(normalizePostUrl('https://www.linkedin.com/in/anita-rao')).toBeUndefined() // a profile, not a post
  })
})

describe('postIdFromUrl', () => {
  it('pulls the activity urn the comment box is matched against', () => {
    expect(postIdFromUrl(PERMALINK)).toBe('urn:li:activity:7401234567890123456')
    expect(postIdFromUrl('https://www.linkedin.com/feed/')).toBeNull()
  })
})

describe('validateJobPostComment', () => {
  const post: ProspectPost = { id: 'urn:li:activity:1', text: 'We are hiring a Marketing Cloud developer.', age: '', repost: false, alreadyLiked: false, url: PERMALINK }
  const check = (text: string): ReturnType<typeof validateJobPostComment> =>
    validateJobPostComment({ text, post, prospectName: 'Anita Rao', senderGrounding: 'Shreyansh Dadheech' })

  it('ALLOWS the brief offer that an ordinary comment would forbid', () => {
    // This is the whole point: they asked in public, so answering is on topic.
    expect(check('Anita, we have Marketing Cloud people who could help here. Happy to share more if useful.').ok).toBe(true)
  })

  it('blocks contact details — a public comment carrying them is an advert', () => {
    expect(check('Anita, mail me at you@example.com and we can help.').ok).toBe(false)
    expect(check('Anita, see genetrix.tech/sfmc for what we do.').ok).toBe(false)
    expect(check('Anita, call me on +91 98765 43210.').ok).toBe(false)
  })

  it('blocks hard CTAs, which read as a pitch to everyone in the thread', () => {
    expect(check('Anita, DM me and we can sort this out.').ok).toBe(false)
    expect(check('Anita, book a call with us this week.').ok).toBe(false)
  })

  it('blocks anything that reads like APPLYING — it sits in a thread of candidates', () => {
    expect(check("Anita, I'm interested in this role and would love to chat.").ok).toBe(false)
    expect(check('Anita, please consider my profile for this.').ok).toBe(false)
  })

  it('keeps it short, and refuses invented numbers', () => {
    expect(check('Anita, ' + 'we can help with this. '.repeat(20)).ok).toBe(false)
    const invented = check('Anita, we have cut delivery time by 40 percent for teams like yours.')
    expect(invented.ok).toBe(false)
    expect(invented.problems.join(' ')).toMatch(/40/)
  })

  it('still refuses to mention a call that never happened', () => {
    expect(check('Anita, great speaking with you about this. We can help.').ok).toBe(false)
  })
})

describe('the campaign replies on the post', () => {
  function seed(over: { postUrl?: string; comments?: boolean; likes?: boolean } = {}): Campaign {
    const campaign = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        name: 'SFMC job posts',
        type: 'transcript',
        goal: 'Offer delivery help to teams hiring for Marketing Cloud.',
        toneBrief: '',
        styleGuide: null,
        genericTemplate: '',
        dryRun: true,
        withdrawStaleInvites: false,
        withdrawOlderThanDays: 30,
        actions: { connect: false, message: false, likes: over.likes ?? false, comments: over.comments ?? true }
      }
    })
    store.addProspects([
      {
        campaignId: campaign.id,
        name: 'Anita Rao',
        title: 'Head of Marketing Ops',
        company: 'Zeta Retail',
        linkedinUrl: 'https://www.linkedin.com/in/anita-rao-sfmc/',
        transcript: 'They published this job post on LinkedIn. "We are hiring a Marketing Cloud developer."',
        contextKind: 'pointers' as const,
        signalKind: 'job-post' as const,
        audience: 'direct' as const,
        signalPostUrl: over.postUrl,
        state: 'not-connected' as ProspectState,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    return campaign
  }

  function runnerFor(campaign: Campaign, claude: AiCli): CampaignRunner {
    return new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
      claude,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
  }

  function fakeClaude(calls: string[]): AiCli {
    return {
      setUsageContext: () => {},
      setModel: () => {},
      providerLabel: 'Claude Code',
      draftJobPostComment: async (): Promise<CommentDraft> => {
        calls.push('job-post-reply')
        return {
          message: 'Anita, we have Marketing Cloud people who could help here. Happy to share more if useful.',
          postSummary: 'They are hiring a Marketing Cloud developer.',
          rationale: 'Offers delivery help without pitching.',
          confidence: 0.9,
          concern: ''
        }
      },
      draftComment: async (): Promise<CommentDraft> => {
        calls.push('feed-comment')
        return { message: 'x', postSummary: '', rationale: '', confidence: 0.9, concern: '' }
      },
      draftFromTranscript: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' }),
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli
  }

  it('drafts a reply on the post and holds it for review — never posts it unasked', async () => {
    const calls: string[] = []
    const campaign = seed({ postUrl: PERMALINK })
    await runnerFor(campaign, fakeClaude(calls)).run(campaign)

    const p = store.listProspects(campaign.id)[0]!
    expect(calls).toContain('job-post-reply')
    expect(p.pendingComment?.url).toBe(PERMALINK)
    expect(p.pendingComment?.postId).toBe('urn:li:activity:7401234567890123456')
    expect(p.pendingComment?.text).toMatch(/Happy to share more/)
    // Public and permanent: it waits for a human, like every other comment.
    expect(p.status).toBe('needs-review')
  })

  it('replaces the activity-feed scan — one public touch, and the job post is the relevant one', async () => {
    const calls: string[] = []
    const campaign = seed({ postUrl: PERMALINK })
    await runnerFor(campaign, fakeClaude(calls)).run(campaign)

    expect(calls).toContain('job-post-reply')
    expect(calls).not.toContain('feed-comment')
  })

  it('does nothing special when the list carried no post link', async () => {
    const calls: string[] = []
    const campaign = seed({ postUrl: undefined })
    await runnerFor(campaign, fakeClaude(calls)).run(campaign)

    expect(calls).not.toContain('job-post-reply')
    expect(store.listProspects(campaign.id)[0]!.pendingComment).toBeFalsy()
  })

  it('does nothing when the campaign does not comment', async () => {
    const calls: string[] = []
    const campaign = seed({ postUrl: PERMALINK, comments: false })
    await runnerFor(campaign, fakeClaude(calls)).run(campaign)

    expect(calls).not.toContain('job-post-reply')
  })

  // The order of operations, which is the whole point of a job-post list: the row already names the
  // post, so there is nothing to go looking for. Open THAT post, react to it, and only then follow
  // the author to their profile to check the connection and send.
  describe('post first, then the profile', () => {
    it('never scans the activity feed when the row named a post', async () => {
      const calls: string[] = []
      const campaign = seed({ postUrl: PERMALINK, likes: true })
      const seen: string[] = []
      class WatchfulDriver extends DryRunDriver {
        constructor() {
          super(() => {})
        }
        override async readRecentPosts(url: string, max: number): Promise<ProspectPost[]> {
          seen.push('read-feed')
          return super.readRecentPosts(url, max)
        }
        override async likePost(url: string, postId: string, permalink?: string): ReturnType<DryRunDriver['likePost']> {
          seen.push(`like:${permalink ?? url}`)
          return super.likePost(url, postId, permalink)
        }
      }
      const runner = new CampaignRunner({
        store,
        governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
        driver: new WatchfulDriver(),
        withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
        claude: fakeClaude(calls),
        tier: 'sales-navigator',
        log: () => {},
        onProspectUpdate: () => {},
        onProgress: () => {}
      })
      await runner.run(campaign)

      // It went to the post the list named, and never went hunting through their profile.
      expect(seen).toContain(`like:${PERMALINK}`)
      expect(seen).not.toContain('read-feed')
      expect(calls).not.toContain('feed-comment')
    })

    it('likes AND drafts a reply on that post when both actions are on', async () => {
      const campaign = seed({ postUrl: PERMALINK, likes: true, comments: true })
      await new CampaignRunner({
        store,
        governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
        driver: new DryRunDriver(() => {}),
        withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
        claude: fakeClaude([]),
        tier: 'sales-navigator',
        log: () => {},
        onProspectUpdate: () => {},
        onProgress: () => {}
      }).run(campaign)

      const p = store.listProspects(campaign.id)[0]!
      expect((p.engagements ?? []).some((e) => e.kind === 'like' && e.url === PERMALINK)).toBe(true)
      expect(p.pendingComment?.url).toBe(PERMALINK)
    })
  })
})

describe('the post link survives the CSV', () => {
  it('is captured from the Post column', () => {
    const headers =
      "Location,Date,Posted by,Role / headline,Company,Contact email,Type,Likes,Comments,Why it's a lead (AI),Post text,Profile,Post"
    const row = [
      '"Pune, India"',
      '2026-08-20',
      'Anita Rao',
      'Head of Marketing Ops',
      'Zeta Retail',
      'anita@zeta.com',
      'Direct',
      '48',
      '12',
      '"Short on capacity."',
      '"We are hiring a Marketing Cloud developer."',
      'http://www.linkedin.com/in/anita-rao-sfmc',
      PERMALINK
    ].join(',')
    const p = parseCsv([headers, row].join('\n')).accepted[0]!
    expect(p.signalPostUrl).toBe(PERMALINK)
    expect(p.audience).toBe('direct')
  })
})

// The bug that made all of this dead code: the CSV read the signal fields correctly, and
// createCampaign then hand-listed the fields it copied onto the prospect and dropped them. The
// job-post flow never fired because every prospect looked like an ordinary cold lead.
describe('the signal fields survive campaign creation', () => {
  it('carries signalKind, audience and signalPostUrl onto the stored prospect', () => {
    const campaign = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        name: 'x',
        type: 'transcript',
        goal: 'g',
        toneBrief: '',
        styleGuide: null,
        genericTemplate: '',
        dryRun: true,
        withdrawStaleInvites: false,
        withdrawOlderThanDays: 30
      }
    })
    store.addProspects([
      {
        campaignId: campaign.id,
        name: 'Anita Rao',
        title: '',
        company: '',
        linkedinUrl: 'https://www.linkedin.com/in/anita-rao-sfmc/',
        transcript: 'post',
        contextKind: 'pointers' as const,
        signalKind: 'job-post' as const,
        audience: 'agency' as const,
        signalPostUrl: PERMALINK,
        state: 'unknown' as ProspectState,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    const p = store.listProspects(campaign.id)[0]!
    expect(p.signalKind).toBe('job-post')
    expect(p.audience).toBe('agency')
    expect(p.signalPostUrl).toBe(PERMALINK)
  })
})
