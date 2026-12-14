# Muskeg Hub brand assets

These SVG files are the sources for every Muskeg Hub logo and icon in the repository. Edit them here, then regenerate the derived files (see [Regenerating derived assets](#regenerating-derived-assets)). Don't edit the PNG, ICNS, ICO or TIFF files by hand.

Muskeg Hub is a fork of Craft Agents. These marks are original and do not reuse any Craft artwork. See [`TRADEMARK.md`](../../../../TRADEMARK.md).

## The mark

The mark shows two black spruce standing on a peat bank in front of a low sun, above a bog pool. Muskeg is the northern Canadian peatland where black spruce, cloudberry and open water meet. The two spire tops also suggest an "M".

The mark is built from a few flat shapes with no strokes and no gradients, so it still reads at 16 px.

## Files

| File | Use |
|------|-----|
| `muskeg-hub-mark.svg` | Full-colour mark on its own rounded-square tile (1024 × 1024, corner radius 228). Use it for app icons and any logo shown at 64 px or larger. |
| `muskeg-hub-mark-small.svg` | The same mark simplified for 16 to 48 px: bigger trees and sun, three branch tiers, one ripple. Use it for favicons and small icon sizes. |
| `muskeg-hub-mark-mono.svg` | Single-colour mark with no tile. It fills with `currentColor`, so it takes the surrounding text colour. Use it for monochrome, template and embossed uses. |
| `muskeg-hub-symbol.svg` | Compact single-colour symbol for UI chrome at 12 to 24 px, such as the app menu button, splash screen and onboarding. It shows the two spruce on a ground bar with no water. The viewBox is square, and the symbol fills with `currentColor`. |
| `muskeg-hub-wordmark.svg` | "Muskeg Hub" text only, as a single `currentColor` path. Use it where the UI shows the name as a graphic. |
| `muskeg-hub-logo.svg` | Mark plus the "Muskeg Hub" wordmark, for light backgrounds. |
| `muskeg-hub-logo-dark.svg` | Mark plus wordmark, for dark backgrounds. |
| `muskeg-hub-header.svg` | Wide banner for the README (`docs/images/muskeg-hub-header.png`). |
| `muskeg-hub-dmg-background.svg` | macOS DMG installer window background. |

When you inline more than one of these SVGs into the same HTML page, rename their `clipPath` ids (`mh-tile`, `mh-logo-tile`) so that they don't collide.

## Palette

| Name | Hex | Used for |
|------|-----|----------|
| Black spruce | `#173A2C` | Trees, the wordmark on light backgrounds, mono mark default |
| Cloudberry | `#F2A33A` | Sun, "Hub" on dark backgrounds |
| Peat | `#7A4B2A` | Peat bank, "Hub" on light backgrounds |
| Bog water | `#2D6A99` | Water |
| Ripple | `#8DC2E0` | Water highlights |
| Mist | `#DCE9E0` | Tile background (sky), wordmark on dark backgrounds |
| Night | `#10251D` | Dark background for the dark logo and banners |

Contrast ratios for text, checked against WCAG 2.2:

- Black spruce on white is 12.5:1, and peat on white is 7.3:1.
- Mist on night is 12.9:1, and cloudberry on night is 7.7:1.
- Don't set cloudberry text on mist or white. At 1.7:1 it is too faint.

## Wordmark and type

The wordmark is set in Lato (SIL Open Font License 1.1): "Muskeg" in Bold and "Hub" in Medium, with a word space between them. The letters are converted to outlines, so the SVG files need no font. In UI text, write the name as plain text in the app's normal font.

Writing the name:

- Write **Muskeg Hub**: two words, title case. Never write "MuskegHub", "Muskeg-Hub" or "MUSKEG HUB" in prose.
- Use **Muskeg** alone only where space is tight, such as a dock label or a narrow column.
- Machine identifiers use `muskeg-hub` (executable, desktop entry) or `muskeghub` (URL scheme).

## Usage rules

- Leave clear space around the mark of at least a quarter of its width.
- The full-colour mark always sits on its tile. Don't remove the tile or recolour the scene.
- On busy or photographic backgrounds, use the mono mark.
- Don't rotate, stretch, outline or add effects. The macOS icon gets its drop shadow in the build step.
- Minimum sizes: 16 px for `muskeg-hub-mark-small.svg`, 64 px for `muskeg-hub-mark.svg`, and 24 px high for the logos.
- Never place Craft or Craft Agents logos next to the Muskeg Hub mark in a way that suggests the two are affiliated. Icons for official Craft services, such as a Craft docs source, are a separate case. They show the Craft service, not this app.

## Regenerating derived assets

Run [`../generate-icons.sh`](../generate-icons.sh) from any directory. It renders every derived asset from these SVG files:

- `resources/icon.svg`, `icon.png`, `icon.icns`, `icon.ico`
- the `resources/icon.icon/` Liquid Glass source
- `resources/dmg-background.png`, `dmg-background@2x.png`, `dmg-background.tiff`
- the Web UI icons in `apps/webui/src/public/`
- `docs/images/muskeg-hub-header.png`

It runs on Linux or macOS and needs an SVG renderer (`rsvg-convert`, `resvg` or Python `cairosvg`), ImageMagick 7 and `python3`.

`resources/Assets.car` (the compiled macOS 26 Liquid Glass icon) can only be built on macOS 26 with Xcode 26. See the note that `generate-icons.sh` prints.
