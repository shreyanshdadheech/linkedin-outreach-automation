// "Has the message actually been posted?" — the check that decides whether a person is recorded
// as messaged.
//
// This has now been wrong twice, both times permissively, and permissive is the direction that
// cannot be recovered from: a prospect marked messaged is never retried, so a send that never
// happened disappears. First it treated a vanished compose box as proof. Then, in the fix for
// that, it matched the composer's own WRAPPER elements — the form and the overlay both "contain"
// the typed text — so every message was reported sent the instant it was typed, while the words
// still sat in the box.
//
// Hence a real DOM and real assertions instead of a script buried in a template string. The
// function under test is the same source the driver serialises into the page.

import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { threadHasMessage, type ScanRoot } from '../src/main/driver/thread-scan.js'
import { SELECTORS } from '../src/main/driver/selectors.js'

const ROWS = [...SELECTORS.threadMessages]
const MESSAGE = 'hi igor, will you be at dreamforce'

const dom = (body: string): ScanRoot =>
  new JSDOM(`<!doctype html><html><body>${body}</body></html>`).window.document as unknown as ScanRoot

/** The composer as LinkedIn renders it: an editable box nested inside a form inside the overlay. */
const composerHolding = (text: string): string => `
  <div id="msg-overlay">
    <div class="msg-overlay-conversation-bubble">
      <form class="msg-form">
        <div class="msg-form__msg-content-container">
          <div class="msg-form__contenteditable" contenteditable="true" data-lo-compose="1" role="textbox">
            <p>${text}</p>
          </div>
        </div>
        <button class="msg-form__send-button" type="submit">Send</button>
      </form>
    </div>
  </div>`

/** A message that has actually been posted, as a row in the conversation list. */
const postedRow = (text: string): string => `
  <ul class="msg-s-message-list-content">
    <li class="msg-s-message-list__event">
      <div class="msg-s-event-listitem">
        <p class="msg-s-event-listitem__body">${text}</p>
      </div>
    </li>
  </ul>`

/**
 * The shape that actually matters, and the one the previous fixtures missed: LinkedIn renders each
 * open conversation as an <li> in the overlay's bubble list, and the composer lives INSIDE that
 * li. So the list item the scan looks at contains the unsent draft — which is how a draft came to
 * be counted as a posted message.
 */
const bubbleWithComposer = (draft: string, posted = ''): string => `
  <div id="msg-overlay" class="msg-overlay-list-bubble">
    <ul>
      <li class="msg-overlay-conversation-bubble">
        ${posted ? `<ul class="msg-s-message-list-content"><li class="msg-s-message-list__event"><p class="msg-s-event-listitem__body">${posted}</p></li></ul>` : ''}
        <form class="msg-form">
          <div class="msg-form__contenteditable" contenteditable="true" data-lo-compose="1" role="textbox">
            <p>${draft}</p>
          </div>
        </form>
      </li>
    </ul>
  </div>`

describe('the real overlay shape: a composer inside a conversation list item', () => {
  it('does not count the draft as sent, even though the list item contains it', () => {
    // Without the "wraps the composer" exclusion this returns true, and every message in the run
    // is recorded as sent while the text is still sitting in the box.
    expect(threadHasMessage(dom(bubbleWithComposer('Hi Igor, will you be at Dreamforce?')), MESSAGE, ROWS)).toBe(false)
  })

  it('still finds the message once it has actually been posted in that same bubble', () => {
    // The composer is empty and the words are now a real row: this is a genuine send and must be
    // recognised, or a sent message gets reported as failed and re-sent.
    const html = bubbleWithComposer('', 'Hi Igor, will you be at Dreamforce?')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(true)
  })

  it('does not confuse a draft with an identical message posted earlier', () => {
    // Posted once, and the same text typed again but not yet sent. The posted row is real, so
    // true is correct here — what must not happen is the draft alone producing it.
    const html = bubbleWithComposer('Hi Igor, will you be at Dreamforce?', 'Hi Igor, will you be at Dreamforce?')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(true)
    // …and with only the draft, false.
    expect(threadHasMessage(dom(bubbleWithComposer('Hi Igor, will you be at Dreamforce?')), MESSAGE, ROWS)).toBe(false)
  })
})

describe('a draft sitting in the composer', () => {
  it('is NOT a sent message', () => {
    // The exact regression: the text is typed, nothing has been sent, and this must say so.
    expect(threadHasMessage(dom(composerHolding('Hi Igor, will you be at Dreamforce?')), MESSAGE, ROWS)).toBe(false)
  })

  it('is not a sent message even when the composer carries no tag', () => {
    // The tag is set by the driver and could be lost to a React re-render. The contenteditable
    // itself still has to disqualify every wrapper around it.
    const html = composerHolding('Hi Igor, will you be at Dreamforce?').replace(' data-lo-compose="1"', '')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(false)
  })

  it('is not a sent message when the composer is a plain textarea', () => {
    const html = `
      <div id="msg-overlay">
        <div class="msg-overlay-conversation-bubble">
          <form class="msg-form">
            <textarea>Hi Igor, will you be at Dreamforce?</textarea>
          </form>
        </div>
      </div>`
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(false)
  })

  it('is not a sent message when the overlay ALSO holds an unrelated earlier message', () => {
    // A half-real conversation: an old posted message plus our unsent draft. The old one does not
    // match, so the answer must still be "not sent".
    const html = postedRow('Thanks for connecting!') + composerHolding('Hi Igor, will you be at Dreamforce?')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(false)
  })
})

describe('a message that really was posted', () => {
  it('is found as a conversation row', () => {
    expect(threadHasMessage(dom(postedRow('Hi Igor, will you be at Dreamforce?')), MESSAGE, ROWS)).toBe(true)
  })

  it('is found even once the composer has been cleared and is still on the page', () => {
    // The ordinary success shape: LinkedIn posts the message as a row and empties the box.
    const html = postedRow('Hi Igor, will you be at Dreamforce?') + composerHolding('')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(true)
  })

  it('is found as a list item in an overlay that uses no known row class', () => {
    const html = `
      <div class="msg-overlay-conversation-bubble">
        <ul><li><span>Hi Igor, will you be at Dreamforce?</span></li></ul>
      </div>`
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(true)
  })

  it('matches regardless of case and extra whitespace', () => {
    const html = postedRow('HI  IGOR,\n  WILL YOU   BE AT DREAMFORCE?')
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(true)
  })
})

describe('what it refuses to count', () => {
  it('does not match an arbitrary div that happens to contain the text', () => {
    // The permissive scan that caused the regression looked at every div inside a messaging
    // container. A stray wrapper is not a posted message.
    const html = `<div id="msg-overlay"><div><div>Hi Igor, will you be at Dreamforce?</div></div></div>`
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(false)
  })

  it('does not match text outside any messaging container at all', () => {
    const html = `<main><p>Hi Igor, will you be at Dreamforce?</p></main>`
    expect(threadHasMessage(dom(html), MESSAGE, ROWS)).toBe(false)
  })

  it('returns false for an empty needle rather than matching everything', () => {
    expect(threadHasMessage(dom(postedRow('anything at all')), '', ROWS)).toBe(false)
  })

  it('returns false on an empty page', () => {
    expect(threadHasMessage(dom(''), MESSAGE, ROWS)).toBe(false)
  })
})
