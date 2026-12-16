import { defineSettingsContribution } from '@core/primitives/settings/api';
import {
  DEFAULT_CINETIC_SETTINGS,
  cineticSettingsSchema,
  type CineticSettings,
} from '../api/cinetic-model';

/** Cinetic v3 hareket tasarımı stüdyosu ayarları (varsayılan açık). */
export const cineticSettingsContribution = defineSettingsContribution<'cinetic', CineticSettings>({
  key: 'cinetic',
  schema: cineticSettingsSchema,
  defaults: DEFAULT_CINETIC_SETTINGS,
});
