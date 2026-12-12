// A restarted campaign showing "Paused" while it was actually running.
//
// Restart stops the old runner and starts a new one — but the old one only exits at its next
// checkpoint, which can be seconds later inside a pacing sleep. Its teardown then wrote the final
// status, guarded only by "is the campaign still 'running'?". That guard cannot tell "the run I
// belong to" from "a different run that started after me": the NEW run had just set 'running', so
// the OLD runner marked the campaign paused underneath it.
//
// What the user saw: restart → a few seconds → Resume/Stop buttons with no explanation → pressing
// Resume reports the genuinely-live new run as "a previous run still finishing".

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
import { CampaignRunner } from '../src/main/runner.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restart-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

function makeCampaign(): Campaign {
  const c = store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'Restart test',
      type: 'transcript',
      goal: 'Reconnect.',
      toneBrief: '',
      styleGuide: null,
      genericTemplate: '',
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      actions: { connect: true, message: true, likes: false, comments: false }
    }
  })
  store.addProspects([
    {
      campaignId: c.id,
      name: 'Sam Ruiz',
      title: '',
      company: '',
      linkedinUrl: 'https://www.linkedin.com/in/sam-ruiz/',
      transcript: 'We spoke about scaling to 40 people.',
      state: 'unknown' as const,
      status: 'pending' as const,
      connectionNote: null,
      directMessage: null,
      confidence: null,
      approved: false,
      reviewReason: null,
      sentAt: null
    }
  ])
  return c
}

function runnerFor(campaign: Campaign, isCurrent?: () => boolean): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
    driver: new DryRunDriver(() => {}),
    withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
    claude: {
      setUsageContext: () => {},
      setModel: () => {},
      providerLabel: 'Claude Code',
      draftFromTranscript: async (): Promise<Draft> => ({ message: 'Following up on scaling to 40.', confidence: 0.95, concern: '' }),
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli,
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {},
    isCurrent
  })
}

describe('a superseded runner', () => {
  it('does NOT write the campaign status once it has been replaced', async () => {
    const campaign = makeCampaign()
    // The new run is live and owns the campaign.
    store.setCampaignStatus(campaign.id, 'running')

    // The old runner finishes winding down and reaches its teardown. It is no longer current.
    await runnerFor(campaign, () => false).run(campaign)

    // It must have left the running campaign completely alone.
    expect(store.getCampaign(campaign.id)!.status).toBe('running')
  })

  it('DOES write the status when it is still the current run', async () => {
    const campaign = makeCampaign()
    await runnerFor(campaign, () => true).run(campaign)
    expect(store.getCampaign(campaign.id)!.status).not.toBe('running')
  })

  it('behaves as before when the app does not supply an identity', async () => {
    const campaign = makeCampaign()
    await runnerFor(campaign).run(campaign)
    expect(store.getCampaign(campaign.id)!.status).not.toBe('running')
  })

  it('records WHY it paused, so the dashboard has something to show', async () => {
    const campaign = makeCampaign()
    // Leave a prospect waiting so the run ends 'paused' rather than 'done'.
    store.addProspects([
      {
        campaignId: campaign.id,
        name: 'Held Back',
        title: '',
        company: '',
        linkedinUrl: 'https://www.linkedin.com/in/held-back/',
        transcript: 'x',
        state: 'unknown' as const,
        status: 'needs-review' as const,
        connectionNote: 'A draft.',
        directMessage: null,
        confidence: 0.5,
        approved: false,
        reviewReason: 'Held.',
        sentAt: null
      }
    ])
    await runnerFor(campaign, () => true).run(campaign)
    const after = store.getCampaign(campaign.id)!
    // Either it finished, or it paused WITH a reason attached — never paused silently.
    if (after.status === 'paused') expect(after.haltReason).toBeTruthy()
  })
})
