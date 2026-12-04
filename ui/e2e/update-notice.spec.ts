import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('context-lens-analytics-consent', 'denied')
  })
})

test('a newer release adds one accessible, unobtrusive toolbar link', async ({ page }) => {
  let checks = 0
  await page.route('**/api/version', async (route) => {
    checks++
    await route.fulfill({ json: { currentVersion: '1.9.0', latestVersion: '1.10.0', updateAvailable: true } })
  })
  await page.goto('/')
  const link = page.getByRole('link', { name: 'Context Lens 1.10.0 is available. View release notes (opens in a new tab)' })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', 'https://github.com/larsderidder/context-lens/releases')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(link).toHaveAttribute('target', '_blank')
  for (const state of ['normal', 'hover']) {
    if (state === 'hover') {
      await link.hover()
    }
    const contrast = await link.evaluate((element) => {
      const style = getComputedStyle(element)
      let background = style.backgroundColor
      if (background === 'rgba(0, 0, 0, 0)') {
        background = getComputedStyle(element.closest('header')!).backgroundColor
      }
      function luminance(color: string) {
        const channels = color.match(/\d+/g)!.slice(0, 3).map((value) => {
          const channel = Number(value) / 255
          if (channel <= 0.04045) {
            return channel / 12.92
          }
          return ((channel + 0.055) / 1.055) ** 2.4
        })
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
      }
      const foreground = luminance(style.color)
      const surface = luminance(background)
      return (Math.max(foreground, surface) + 0.05) / (Math.min(foreground, surface) + 0.05)
    })
    expect(contrast).toBeGreaterThanOrEqual(4.5)
  }
  await page.mouse.move(0, 100)
  await link.focus()
  await expect(link).toBeFocused()
  await page.screenshot({ path: test.info().outputPath('update-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(link).toBeVisible()
  const bounds = await link.boundingBox()
  expect(bounds).not.toBeNull()
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
  expect(bounds!.height).toBeGreaterThanOrEqual(24)
  await page.screenshot({ path: test.info().outputPath('update-mobile.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  // Opening a local UI action does not start another version check.
  await page.getByRole('button', { name: 'Paste', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
  expect(checks).toBe(1)
})

for (const latestVersion of ['1.9.0', '1.8.0', null]) {
  test(`no update link for latest=${latestVersion}`, async ({ page }) => {
    await page.route('**/api/version', async (route) => {
      await route.fulfill({ json: { currentVersion: '1.9.0', latestVersion, updateAvailable: false } })
    })
    const response = page.waitForResponse('**/api/version')
    await page.goto('/')
    await response
    await expect(page.locator('.update-notice')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Paste', exact: true })).toBeVisible()
  })
}

test('an unavailable version endpoint leaves the UI usable without a notice', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => {
    errors.push(error.message)
  })
  await page.route('**/api/version', async (route) => {
    await route.abort('failed')
  })
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Paste', exact: true })).toBeVisible()
  await expect(page.locator('.update-notice')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('shared viewers neither query the local version endpoint nor show a notice', async ({ page }) => {
  let checks = 0
  await page.addInitScript(() => {
    ;(window as unknown as Record<string, unknown>).__CONTEXTLENS_SHARED_SESSION_URL__ = 'https://shared.example.test/session.lhar.json'
  })
  await page.route('https://shared.example.test/session.lhar.json', async (route) => {
    await route.fulfill({ json: { lhar: { sessions: [], entries: [] } } })
  })
  await page.route('**/api/version', async (route) => {
    checks++
    await route.fulfill({ json: { currentVersion: '1.9.0', latestVersion: '2.0.0', updateAvailable: true } })
  })
  await page.goto('/')
  await expect(page.locator('.connection.shared')).toContainText('Shared')
  await expect(page.locator('.update-notice')).toHaveCount(0)
  expect(checks).toBe(0)
})
