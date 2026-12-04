// The user settings' defaults, alone: app.js needs only these, and imported
// from constants.js it carried the whole of it (24.8 KB of source: the light
// models' table, the color math) in the app's instance, which with the
// shortcut card stays loaded after the app is left (~136 KB, memory test
// 2026-12-04). constants.js exports them too, for everyone else.
// Plain JS, no @zos imports: the side service and the settings page use them.

export const PRESET_TYPES = {
  COLOR: 'COLOR', // Preset che usano HUE e SAT (per luci colorate)
  CT: 'CT', // Preset che usano CT (per luci CT o colorate)
  WHITE: 'WHITE' // Preset che usano solo BRI (per luci bianche)
};

export const DEFAULT_PRESETS = [
  { id: '1', hex: '#C99F2A', bri: 200, hue: 8000, sat: 200, type: PRESET_TYPES.COLOR },
  { id: '2', hex: '#5BDED5', bri: 220, hue: 32000, sat: 150, type: PRESET_TYPES.COLOR },
  { id: '3', hex: '#B50000', bri: 180, hue: 0, sat: 254, type: PRESET_TYPES.COLOR },
  { id: '4', hex: '#CCDDFF', bri: 254, ct: 153, type: PRESET_TYPES.CT },
  { id: '5', hex: '#FFB044', bri: 254, ct: 500, type: PRESET_TYPES.CT },
  { id: '6', hex: '#280063', bri: 100, hue: 48000, sat: 254, type: PRESET_TYPES.COLOR },
  { id: '7', hex: '#FFFFFF', bri: 50, type: PRESET_TYPES.WHITE }
];

export const DEFAULT_USER_SETTINGS = {
  default_tab: 'ROOMS',
  show_scenes: true,
  display_order: 'LIGHTS_FIRST',
  favorite_colors: DEFAULT_PRESETS
}
