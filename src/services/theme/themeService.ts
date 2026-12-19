/**
 * Light or dark mode, and one palette per mode, from the shared courthive-components palettes (Courtside, Linen,
 * Slate light; Midnight, Graphite dark). The mode is `data-theme` on <html>, the palette `data-palette`; every
 * `--ep-*` token (styles/theme.css) is an alias of a `--chc-*` token, so both follow.
 *
 * Storage keeps the keys epixodic already used: `theme` is 'light' or 'dark' once the user has chosen, and absent
 * while the device's setting decides. Each mode remembers its own palette, so switching mode and back keeps both.
 */
import { applyThemePalette, getThemePalettes, resolveThemePalette, type ThemeMode } from 'courthive-components';
import { browserStorage } from '../../state/browserStorage';

const THEME_KEY = 'theme';
const PALETTE_KEYS: Record<ThemeMode, string> = { light: 'palette_light', dark: 'palette_dark' };

const deviceMode = (): ThemeMode =>
  globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

/** The mode the user chose, or the device's when they have not. */
export function currentMode(): ThemeMode {
  const saved = browserStorage.get(THEME_KEY);
  return saved === 'dark' || saved === 'light' ? saved : deviceMode();
}

/** The palette shown in `mode`: the stored choice, or that mode's default. */
export function paletteFor(mode: ThemeMode): string {
  return resolveThemePalette(mode, browserStorage.get(PALETTE_KEYS[mode]));
}

/** The palettes a user can choose in `mode`. */
export function palettesFor(mode: ThemeMode): { id: string; name: string }[] {
  return getThemePalettes(mode).map(({ id, name }) => ({ id, name }));
}

function apply(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode;
  applyThemePalette(mode, paletteFor(mode));
}

export function setMode(mode: ThemeMode): void {
  browserStorage.set(THEME_KEY, mode);
  apply(mode);
}

export function setPalette(mode: ThemeMode, paletteId: string): void {
  browserStorage.set(PALETTE_KEYS[mode], resolveThemePalette(mode, paletteId));
  if (currentMode() === mode) apply(mode);
}

/** Apply the stored mode and palette, and follow the device's mode while the user has not chosen one. */
export function initTheme(): void {
  apply(currentMode());
  globalThis.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!browserStorage.get(THEME_KEY)) apply(currentMode());
  });
}
