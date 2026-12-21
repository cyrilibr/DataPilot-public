// `capture` is read once at import, so each case loads the module afresh.
const load = async (search: string, ua?: string) => {
  vi.resetModules()
  window.history.replaceState(null, '', `/${search}`)
  if (ua) vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  return (await import('./motion')).capture
}
afterEach(() => { vi.restoreAllMocks(); window.history.replaceState(null, '', '/') })

describe('capture mode', () => {
  it('is on only when the page asks for it with ?still', async () => {
    expect(await load('?still')).toBe(true)
    expect(await load('?theme=dark&still')).toBe(true)
  })
  it('is never inferred from a headless browser, so audits see the page users see', async () => {
    expect(await load('', 'Mozilla/5.0 HeadlessChrome/140.0 Safari/537.36')).toBe(false)
    expect(await load('?scenario=slow')).toBe(false)
  })
})
