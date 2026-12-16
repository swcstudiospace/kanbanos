# KanbanOS brand assets

Original artwork. Every mark and the wordmark are hand-built SVG geometry (the wordmark is monoline strokes, no font files), so no third-party typeface or artwork licence applies.

| Asset                     | Source (edit this)                                     | Exported                                                                                       |
| ------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| App icon / mark           | `assets/brand/src/mark.svg`, `mark-dark.svg`           | `assets/brand/dist/icons/<size>x<size>.png`, `public/logo/icons/*`, `packages/desktop/build/*` |
| Lockup (mark + wordmark)  | `assets/brand/src/lockup-light.svg`, `lockup-dark.svg` | n/a                                                                                            |
| README banner             | `assets/brand/src/banner-light.svg`, `banner-dark.svg` | `assets/brand/dist/banner-{light,dark}.png`                                                    |
| Social preview (1280x640) | `assets/brand/src/social-preview-{light,dark}.svg`     | `assets/brand/dist/social-preview-{light,dark}.png`                                            |

Palette (direction C, "K monogram"): light bg `#FFF7ED`, ink `#1C1917`, accent `#EA580C`; dark bg `#14110F`, ink `#FAFAF9`, accent `#FB923C`.
Contrast (WCAG 2.1, ink on bg): light 16.5:1, dark 18.0:1. Accent on bg: light 3.4:1 (graphic use, meets the 3:1 non-text minimum), dark 8.3:1.

## Re-export

PNG: headless Chrome (`google-chrome --headless=new --no-sandbox --hide-scrollbars --force-device-scale-factor=1 --default-background-color=00000000 --window-size=<w>,<h> --screenshot=<out>.png file://<svg>`).
ICO/ICNS: Pillow (`Image.save(..., format="ICO"|"ICNS")` from the 256/1024 px PNG).

The GitHub social preview image is a repository setting (Settings, Social preview) and cannot be committed: upload `assets/brand/dist/social-preview-light.png` manually.
