# HDRI sources

Both maps are derived from [Poly Haven](https://polyhaven.com) HDRIs, released under
[CC0](https://creativecommons.org/publicdomain/zero/1.0/).

| File | Source | Used for |
| --- | --- | --- |
| `city-night.hdr` | [Shanghai Bund](https://polyhaven.com/a/shanghai_bund) | Fortress sectors |
| `milky-way.hdr` | [Rogland Clear Night](https://polyhaven.com/a/rogland_clear_night), sky mirrored below the horizon | Open space |

`scripts/assets/build-hdri.mjs` reduces the 1k originals to 512x256 and normalises mean luminance to 1.
