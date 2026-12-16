# Trademark Policy

This policy governs the use of the "Muskeg Hub" name, logos and branding.

The Muskeg Hub source code is licensed under the Apache License 2.0 (see [LICENSE](LICENSE)). That license covers the code. It grants no trademark rights: under Section 6 of the license, nothing in it permits use of the licensor's trade names, trademarks, service marks or product names, except for describing the origin of the work. This policy explains how the marks below may be used.

## Trademarks

The following are trademarks of PoCo Technologies Canada Ltd. ("PoCo Technologies"), Coquitlam, British Columbia, Canada (https://pocotech.ca):

- **Muskeg Hub** (word mark)
- The Muskeg Hub logos, mark and icons: the SVG sources in [`apps/electron/resources/brand/`](apps/electron/resources/brand/) and every icon derived from them

"Craft" and "Craft Agents" are trademarks of their respective owner. Muskeg Hub claims no rights in them and is not affiliated with or endorsed by them.

## What You Can Do

### Use the Code Freely

You are free to use, modify and distribute the code under the Apache License 2.0, create derivative works, and use the software for any purpose, including commercial use. Keep the copyright notices and the [NOTICE](NOTICE) file as the license requires.

### Make Factual Statements

You may make accurate statements about your relationship to the project:

- "Based on Muskeg Hub"
- "Built from the Muskeg Hub source code"
- "Compatible with Muskeg Hub"
- "Fork of Muskeg Hub"

### Refer to the Project

You may use the name "Muskeg Hub" to refer to the project itself: in articles, reviews, documentation, issue reports, and links to this repository. Use the name as written (two words, title case) and don't alter the logo.

### Contribute to the Project

Contributors to the official Muskeg Hub repository may use the marks when discussing their contributions.

## What You Cannot Do

### Use Muskeg Hub Branding for Forks and Redistributions

If you distribute a modified version, or a build under your own name, you **must**:

- Choose a different name that does not include "Muskeg Hub" or a confusingly similar name
- Remove or replace all Muskeg Hub logos and icons
- Use your own bundle identifier instead of `ca.pocotech.muskeg-hub`
- Use your own deep link scheme instead of `muskeghub://`

Unmodified builds from this repository may keep the name. A build with changes to behavior, branding or packaging is a modified version.

### Imply Official Endorsement

You may not:

- Use "Muskeg Hub" as the name of your product or company
- Use the Muskeg Hub logo as your application icon
- Suggest that your fork or build is the official version
- Imply that PoCo Technologies or the Muskeg Hub maintainers endorse your product

### Create Confusion

You may not use the marks in any way that:

- Suggests your product is created by or affiliated with PoCo Technologies
- Could cause confusion between your product and Muskeg Hub
- Disparages PoCo Technologies or the Muskeg Hub project

## Branding Locations

If you distribute a modified version, the following places carry Muskeg Hub branding and need to change:

| Location | Contains |
|----------|----------|
| [`apps/electron/resources/brand/`](apps/electron/resources/brand/) | Logo, mark and wordmark SVG sources |
| `apps/electron/resources/` (`icon.svg`, `icon.png`, `icon.icns`, `icon.ico`, `icon.icon`, DMG backgrounds) | Application icons and installer art generated from the brand SVGs by [`generate-icons.sh`](apps/electron/resources/generate-icons.sh) |
| `docs/images/` | README header and screenshots |
| [`packages/shared/src/branding.ts`](packages/shared/src/branding.ts) | `PRODUCT_NAME`, `APP_ID` and `DEEPLINK_SCHEME` |
| [`apps/electron/electron-builder.yml`](apps/electron/electron-builder.yml) | `appId` (`ca.pocotech.muskeg-hub`), `productName`, copyright |
| Linux executable and desktop entry | `muskeg-hub`, `muskeg-hub.desktop` |
| CLI | `muskeg-cli` |

Internal names such as the `@craft-agent/*` package scopes, the `~/.craft-agent` data folder and `CRAFT_*` environment variables are compatibility names, not Muskeg Hub marks. See [Names kept from upstream](README.md#names-kept-from-upstream).

## Examples

### Acceptable

- "MyAgent, based on Muskeg Hub"
- "This project is a fork of Muskeg Hub"
- "Compatible with Muskeg Hub"
- A blog post titled "Setting up Muskeg Hub on a home server"

### Not Acceptable

- "Muskeg Hub Pro"
- "Muskeg Hub for Linux", as the name of someone else's build
- "Better Muskeg Hub"
- Using the Muskeg Hub logo for your fork

## Questions

If you have questions about this policy or would like to request permission for a specific use, contact [compliance@pocotech.ca](mailto:compliance@pocotech.ca).

## Changes

This policy may be updated from time to time. The current version is always available in this repository.
