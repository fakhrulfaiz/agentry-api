import { describe, expect, it } from 'vitest'
import { runShowApp, showAppRunner, ShowAppError, SHOW_APP_HTML_MAX } from '../src/mount-show-app.ts'

describe('show_app', () => {
  it('makes an id when none is given and keeps the one given', () => {
    expect(runShowApp({ title: 'Tip calc', html: '<p>hi</p>' })).toMatchObject({ title: 'Tip calc', app_id: expect.stringMatching(/^app_[0-9a-f]{12}$/u) })
    expect(runShowApp({ title: 'Tip calc', html: '<p>hi</p>', app_id: 'app_abc123' }).app_id).toBe('app_abc123')
  })

  it('echoes the kind, app when none is given, and refuses an unknown one', () => {
    expect(runShowApp({ title: 'x', html: '<p/>', kind: 'slides' }).kind).toBe('slides')
    expect(runShowApp({ title: 'x', html: '<p/>' }).kind).toBe('app')
    expect(() => runShowApp({ title: 'x', html: '<p/>', kind: 'x' })).toThrow(ShowAppError)
  })

  it('refuses html over the size limit and a missing title', () => {
    expect(() => runShowApp({ title: 'x', html: 'a'.repeat(SHOW_APP_HTML_MAX + 1) })).toThrow(/too large/u)
    expect(() => runShowApp({ html: '<p/>' })).toThrow(ShowAppError)
    expect(() => runShowApp({ title: 'x'.repeat(121), html: '<p/>' })).toThrow(/too long/u)
  })

  it('keeps the kind of a deck it replaces when the call names none', () => {
    const run = showAppRunner()
    const { app_id } = run({ title: 'Pitch', kind: 'slides', html: '<section class="slide"></section>' })
    expect(run({ title: 'Pitch', app_id, html: '<section class="slide">2</section>' }).kind).toBe('slides')
    expect(run({ title: 'Pitch', app_id, kind: 'page', html: '<p/>' }).kind).toBe('page')
  })
})
