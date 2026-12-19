function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function isLight(hex: string): boolean {
  return luminance(hex) > 0.179;
}

/**
 * `/_hk/theme/<id>.css`: the app's colours for framework pages (the join page), as overrides of the
 * framework's CSS variables. Loaded after `/_hk/hk.css`, so it wins in light and dark mode alike.
 */
export function themeCss(app: { themeColor: string; backgroundColor: string }): string {
  const light = isLight(app.backgroundColor);
  return `:root {
  color-scheme: ${light ? 'light' : 'dark'};
  --hk-accent: ${app.themeColor};
  --hk-accent-fg: ${isLight(app.themeColor) ? '#000000' : '#ffffff'};
  --hk-bg: ${app.backgroundColor};
  --hk-fg: ${light ? '#1c1917' : '#f5f5f4'};
  --hk-muted: ${light ? '#57534e' : '#a8a29e'};
  --hk-card: ${light ? '#ffffff' : 'rgb(255 255 255 / 0.08)'};
}
`;
}
