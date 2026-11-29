import { describe, it, expect, afterEach, vi } from 'vitest'
import { captureAttribution, attribution, adHook } from './attribution.js'

function storage() {
  const m = new Map()
  vi.stubGlobal('localStorage', { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) })
}

describe('attribution', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('keeps the utm tags and hook of the first link, never click ids', () => {
    storage()
    captureAttribution('?utm_source=ig&utm_campaign=bf_wide&utm_content=vid_checkin_2&hook=checkin&fbclid=abc&gclid=x')
    expect(attribution()).toEqual({ source: 'ig', campaign: 'bf_wide', content: 'vid_checkin_2', hook: 'checkin' })
    expect(adHook()).toBe('checkin')
  })
  it('first touch wins', () => {
    storage()
    captureAttribution('?utm_campaign=first')
    captureAttribution('?utm_campaign=second&hook=camera')
    expect(attribution()).toEqual({ campaign: 'first' })
  })
  it('ignores links without tags and unknown hooks', () => {
    storage()
    expect(captureAttribution('?tab=meals')).toBe(null)
    captureAttribution('?hook=<script>')
    expect(attribution()).toBe(null)
  })
})
