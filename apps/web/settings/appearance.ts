import { z } from 'zod';

export const appearance = z.object({
  mode: z.enum(['system', 'light', 'dark']),
  color: z.enum(['green', 'blue', 'purple', 'orange']),
});
export type Appearance = z.infer<typeof appearance>;
export const appearanceKey = 'halo.appearance';
export const defaultAppearance: Appearance = { mode: 'system', color: 'green' };

export function parseAppearance(value: string | null): Appearance {
  try {
    const parsed = appearance.safeParse(value === null ? undefined : JSON.parse(value));
    return parsed.success ? parsed.data : defaultAppearance;
  } catch { return defaultAppearance; }
}

export function applyAppearance(value: Appearance): void {
  document.documentElement.dataset.theme = value.color;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', value.mode === 'system' ? 'light dark' : value.mode);
}
