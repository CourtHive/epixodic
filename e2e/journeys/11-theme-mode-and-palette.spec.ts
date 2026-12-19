import { test, expect, type Page } from '@playwright/test';
import { goToArchive } from '../helpers/app-bridge';

/**
 * Mode and palette (services/theme/themeService.ts).
 *
 * epixodic follows the shared courthive-components palettes: `data-theme` on <html> is the mode, `data-palette` the
 * palette, and every `--ep-*` token is an alias of a `--chc-*` one. The stored keys are `theme` (kept from before the
 * palettes, so a user's existing choice survives) and one palette per mode, `palette_light` and `palette_dark`.
 */

const html = (page: Page) =>
  page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    palette: document.documentElement.dataset.palette,
  }));

const store = (page: Page, entries: Record<string, string>) =>
  page.addInitScript((e) => {
    // Only on the first load of the test, so a value the app writes later is not overwritten on reload.
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const [k, v] of Object.entries(e)) localStorage.setItem(k, v);
  }, entries);

/** The settings panel opens from the scoring screen of a new match. */
async function openSettings(page: Page) {
  await page.getByRole('button', { name: /New Match/ }).click();
  await page.locator('.settings:visible').first().click();
  await expect(page.locator('#ep-palette')).toBeVisible();
}

const options = (page: Page) => page.locator('#ep-palette option').allTextContents();

test.describe('Journey 11 — theme mode and palette', () => {
  test('a mode the user already chose wins over the device setting', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await store(page, { theme: 'dark' });
    await goToArchive(page);
    expect(await html(page)).toEqual({ theme: 'dark', palette: 'midnight' });
  });

  test('with no choice stored the device decides, and a change on the device follows', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await goToArchive(page);
    expect(await html(page)).toEqual({ theme: 'dark', palette: 'midnight' });
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => html(page)).toEqual({ theme: 'light', palette: 'courtside' });
  });

  test('an unknown stored palette falls back to the default for its mode', async ({ page }) => {
    await store(page, { theme: 'light', palette_light: 'no-such-palette' });
    await goToArchive(page);
    expect(await html(page)).toEqual({ theme: 'light', palette: 'courtside' });
  });

  test('each mode keeps its own palette through a mode switch and a reload', async ({ page }) => {
    await store(page, { theme: 'light' });
    await goToArchive(page);
    await openSettings(page);

    expect(await options(page)).toEqual(['Courtside', 'Linen', 'Slate']);
    await page.locator('#ep-palette').selectOption('linen');
    expect(await html(page)).toEqual({ theme: 'light', palette: 'linen' });

    await page.locator('#ep-dark-mode').check();
    expect(await options(page)).toEqual(['Midnight', 'Graphite']);
    await expect(page.locator('#ep-palette')).toHaveValue('midnight');
    await page.locator('#ep-palette').selectOption('graphite');
    expect(await html(page)).toEqual({ theme: 'dark', palette: 'graphite' });

    await page.locator('#ep-dark-mode').uncheck();
    expect(await html(page)).toEqual({ theme: 'light', palette: 'linen' });
    await expect(page.locator('#ep-palette')).toHaveValue('linen');

    await page.reload();
    await goToArchive(page);
    expect(await html(page)).toEqual({ theme: 'light', palette: 'linen' });
    const stored = await page.evaluate(() => [
      localStorage.getItem('palette_light'),
      localStorage.getItem('palette_dark'),
    ]);
    expect(stored).toEqual(['linen', 'graphite']);
  });

  test('the --ep-* tokens resolve to the chosen palette', async ({ page }) => {
    await store(page, { theme: 'light', palette_light: 'linen' });
    await goToArchive(page);
    const read = () =>
      page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        const v = (name: string) => s.getPropertyValue(name).trim();
        return { ep: v('--ep-page-bg'), chc: v('--chc-bg-secondary') };
      });
    const linen = await read();
    expect(linen.ep).not.toBe('');
    expect(linen.ep).toBe(linen.chc);

    // Not vacuous: the same token reads differently in another palette.
    await page.evaluate(() => (document.documentElement.dataset.palette = 'courtside'));
    const courtside = await read();
    expect(courtside.ep).toBe(courtside.chc);
    expect(courtside.ep).not.toBe(linen.ep);
  });
});
