# Ultrathink logo

The Ultrathink mark is a bold letter U holding a single round node. The U is
one stroked path on a 64 by 64 grid. The node is a solid circle. The mark
carries no text, no gradient and no shadow, so it stays legible from a 16 px
favicon to a 512 px app icon.

This directory holds the master assets. Raster exports are generated from
these files. Hand edits to exports are not allowed. Edit the SVG master,
then export again.

## Variant map

| File | Use | Background in file | Mark colours |
|---|---|---|---|
| `ultrathink-logo.svg` | Light surfaces, print on white, docs in light mode | Light tile in the file | Indigo U, amber node |
| `ultrathink-logo-dark.svg` | Dark surfaces, app icons, GitHub App upload | Dark tile in the file | Pale U, amber node |
| `ultrathink-logo-mono.svg` | Single colour work, inline UI, engraving, favicons in a themed shell | Transparent, no tile | `currentColor` for the U and the node |

Both colour variants carry their own tile. Either one can sit on a light or
dark page because the tile sets the contrast surface. Pick by the surface
around the tile. Use the dark variant on dark surfaces. Use the light
variant on light surfaces. Use mono only where one colour is the rule of
the surface, such as a toolbar that themes icons through CSS colour.

## Colour tokens

Brand token set version 1.0.0. These values are the only colours in the
colour variants.

| Token | Hex | Contrast against its tile |
|---|---|---|
| `color.brand.tile-light` | `#F2F4FA` | n/a, this is the light surface |
| `color.brand.u-light` | `#3730A3` | 9.03 to 1 |
| `color.brand.node-light` | `#B45309` | 4.56 to 1 |
| `color.brand.tile-dark` | `#11172B` | n/a, this is the dark surface |
| `color.brand.u-dark` | `#EEF2FF` | 15.89 to 1 |
| `color.brand.node-dark` | `#F5A524` | 8.71 to 1 |

Target is WCAG 2.2 AA. Non-text contrast under SC 1.4.11 asks for 3 to 1.
Every mark colour in the table also clears 4.5 to 1, the normal text bar
under SC 1.4.3. Mono has no fixed colour. The surface that sets
`currentColor` owns the contrast check for that placement.

Each SVG carries a `title` element that names the mark Ultrathink, with
`role="img"`. Keep both in any copy of the file.

## Sizes

The masters are square SVG files with a 64 unit viewBox. SVG has no fixed
pixel size. Export PNG files at these sizes when a surface asks for a
raster image.

| Export size | Use |
|---|---|
| 512 by 512 px | GitHub App settings upload, app icon masters |
| 256 by 256 px | Store or catalog listings, large avatars |
| 128 by 128 px | Docs headers, medium avatars |
| 64 by 64 px | Inline UI at high density |
| 32 by 32 px | Small UI, favicon source |
| 16 by 16 px | Favicon floor. Use the dark tile variant or mono |

GitHub App settings take a raster image upload. Supply the 512 by 512 px
PNG export of `ultrathink-logo-dark.svg`. GitHub scales the image down for
its own display sizes. No API exists for this upload. An organization
owner does it in the App settings UI. See the upload steps below.

## Clearspace and minimum size

- Clearspace is one quarter of the tile width on every side. At 512 px,
  that is 128 px of empty space around the tile.
- No type, rules, other marks or page edges go inside the clearspace.
- Minimum digital size is 16 px wide. Below 24 px, use the dark tile
  variant or mono at full contrast. The light tile edge is too faint at
  that scale on a white page.
- Minimum print size is 6 mm wide.
- Never crop the tile. The rounded corners are part of the asset.

## Do and do not

Do:

- Use the variant that matches the surface around the tile.
- Keep the full clearspace at every size.
- Scale the file as a whole. Width and height scale together.
- Put mono in a single UI colour that clears 3 to 1 against its surface.

Do not:

- Recolour the U or the node outside the tokens in this file.
- Add a gradient, shadow, outline, glow or texture.
- Rotate, stretch, condense or mirror the mark.
- Move or resize the node, or add a second node.
- Set type inside the tile, or lock type to the mark in a new arrangement
  without a brand review.
- Place the light variant on a photo or a busy pattern. Use the dark
  variant there, on its own tile.
- Pair the mark with a model or vendor logo in a way that reads as one
  combined mark. This mark stands for Ultrathink only.

## Fallback when an asset fails to load

Surfaces that show the logo need a fallback. A broken-image placeholder is
a defect, not a fallback.

1. First fallback is an initials tile. Draw a square tile with the same
   corner radius ratio as the master (14 units on a 64 unit grid). Fill it
   with `color.brand.tile-dark`. Set the letters UT in
   `color.brand.u-dark`, centred, in a plain sans-serif at about 40
   percent of tile width.
2. If the surface cannot draw the tile, show the plain text name
   Ultrathink in the surface text style.
3. Never fall back to another product mark, a vendor mark or a generic
   stock icon.

## Owner upload steps for the GitHub App

Only an organization owner can do this. No script or API call can do it.
Until the owner reports the upload done, the logo status for the App is
not live.

1. Export `ultrathink-logo-dark.svg` to PNG at 512 by 512 px. Keep the
   dark tile in the export. Do not add a margin. The tile fills the frame.
2. Sign in to GitHub as an owner of the organization that owns the App.
3. Open `https://github.com/organizations/swcstudiospace/settings/apps`.
4. Open the Ultrathink app, then open its Edit or General settings.
5. Find the logo or image upload control in the app settings form.
6. Choose the 512 by 512 px PNG from step 1, then save the settings.
7. Open the App profile page and an installed repository pull request.
   Confirm the new mark shows at large and small sizes, with no cropping
   and no placeholder icon.
8. Record the date and the uploaded file name in the issue that tracks
   the branding work, so the App metadata status can move from blocked
   to live on owner evidence.

The full App registration flow lives in
[`docs/github-app-install.md`](../docs/github-app-install.md). This file
covers the logo only.

## Construction notes for future edits

- Grid: 64 by 64 units, square.
- Tile: full frame rounded rect, corner radius 14 units. Mono has no tile.
- U: one path, stroke width 9 units, round line caps, arms at x 17 and
  x 47, bowl radius 15 units centred at x 32.
- Node: circle radius 5.5 units, centred at x 32, y 24. The gap between
  the node and each arm is part of the design. Keep at least 4 units so
  the node stays separate from the U at 16 px.
- Keep SVG files static. No scripts, no external references, no embedded
  fonts, no linked images.
- Token changes that move a colour need a fresh contrast check of every
  pair in the colour table before the change ships.
