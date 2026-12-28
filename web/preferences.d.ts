export type PreferredProfile = { provider: string; model: string } | null;
export interface Preferences {
  theme: string;
  size: string;
  compact: boolean;
  rail: boolean;
  wide: boolean;
  submit: string;
  suggest: boolean;
  shortcuts: boolean;
  motion: boolean;
  finished: boolean;
  attention: boolean;
  reviewAlerts: boolean;
  links: string;
  profile: PreferredProfile;
  mobileBackground: boolean;
  mobileCache: boolean;
  desktopAlerts: boolean;
  [key: string]: any;
}
export const defaults: Preferences;
export const choices: Record<string, Record<string, string>>;
export function validPreferences(value: unknown): Preferences;
