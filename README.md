# KNOTZAXXON

**Assault on the Iron Fortress** — a 3D isometric rail shooter built on Three.js, from Hacktivate Nation Studios. The browser build is a public playtest, inspired by the arcade classic Zaxxon.

You fly a strike fighter down the trenches of an orbital fortress. The camera sits at a
raked isometric angle, which means you cannot tell how high you are by looking at the
ship — you read it off the shadow on the deck and the altimeter on the right. Walls have
gaps. Some of those gaps are at your altitude and some are not.

The ships, enemies, pickups and selected fortress scenery use Blender-authored models.
The six original selections are joined by 21 approved production submissions. Models and
shared scenery templates load during boot; editable sources and devlog images live in
`assets-source/`. Seeded fortress assembly, remaining scenery, textures and audio are
generated in code.

[![KNOTZAXXON: the same instant as CLASSIC 45 under the CRT overlay, and as the CHASE camera](media/hero.jpg)](https://knotenvy.github.io/KnotzAxxon/)

**[Play it free in your browser](https://knotenvy.github.io/KnotzAxxon/)** — keyboard, gamepad or touch.

## Trailer

[![The opening of the trailer: the classic camera with the CRT overlay dives into the chase camera](media/dive.gif)](media/KnotzAxxon-Trailer-720p.mp4)

**[Watch the 87-second trailer](media/KnotzAxxon-Trailer-720p.mp4)** (720p). Every frame is real gameplay,
filmed from the game itself, and the score is played on the game's own synthesizer. How it
was made, and how to rebuild it, is in [`trailer/README.md`](trailer/README.md).

## Screenshots

**One fortress, three cameras.** The same instant through each camera rig from the
**SYSTEMS** menu.

| `CLASSIC 45` (CRT overlay optional) | `MODERN 20` | `CHASE` |
| --- | --- | --- |
| <img src="media/rig-classic.jpg" alt="Classic 45 camera" width="320"> | <img src="media/rig-modern.jpg" alt="Modern 20 camera" width="320"> | <img src="media/rig-chase.jpg" alt="Chase camera" width="320"> |

**Read your shadow.** The shadow, the drop-line and the altimeter say which gap in a wall is yours.

| Match the gap | Electric barrier | Debris gate |
| --- | --- | --- |
| <img src="media/shadow.jpg" alt="Threading a gap in a fortress wall" width="320"> | <img src="media/barrier.jpg" alt="An electric barrier across the lane" width="320"> | <img src="media/debris.jpg" alt="A debris gate in open space" width="320"> |

| Reactor gate | Iron Sentinel, core exposed | Iron Sentinel, fire curtain |
| --- | --- | --- |
| <img src="media/reactor-gate.jpg" alt="A reactor coolant gate" width="320"> | <img src="media/sentinel-core.jpg" alt="The Iron Sentinel with its reactor open" width="320"> | <img src="media/sentinel-curtain.jpg" alt="The Iron Sentinel's fire curtain" width="320"> |

---

## Running it

```bash
npm ci
```

```bash
npm run dev
```

Then open <http://localhost:5173>. To make a production build:

```bash
npm run build
```

The output in `dist/` is fully static — drop it on any web host. `npm run preview`
serves it locally. WebGL 2 is required.

---

## Controls

| Action | Keyboard | Gamepad |
| --- | --- | --- |
| Lateral thrust | `←` `→` / `A` `D` | Left stick / D-pad |
| Altitude | `↑` `↓` / `W` `S` | Left stick / D-pad |
| Fire | `Space` / `J` / LMB | `A` / `RT` / `RB` |
| Afterburner | `Shift` / `K` | `LT` / `LB` / `X` |
| Barrel roll | `L` / RMB | `B` / `Y` |
| Pause | `Esc` / `P` | `Start` |
| Perf readout | `F` | — |

Touch controls appear automatically on coarse-pointer devices.

---

## How it plays

- **Altitude is the whole game.** The blob shadow, the drop-line and the ground reticle
  under your ship tell you where you actually are. The altimeter paints the safe band of
  the next barrier in amber; if your marker is outside that band you are about to hit
  something.
- **Terrain hurts but does not instantly kill.** A strike costs a hull point, kills your
  chain and dumps your speed. Three mistakes end the run.
- **Shields stop bullets, not walls.** They are anti-projectile only.
- **Fuel cells are targets.** Shoot them to top off the tank. Running dry starts eating
  the hull.
- **Chain kills** within three seconds to build the multiplier up to x8.
- **Radar towers** are worth a fortune, and destroying one blinds enemy fire prediction
  for twenty seconds — they stop leading their shots.
- **The roll** grants brief invulnerability and vents weapon heat.
- **Guns fire level and forward.** Match the target lane and altitude. Only Flight Assist enables aim steering.
- **Visible combat.** Off-screen target hits consume the shot without damage, score or explosion feedback. A single target-height echo sits beside the altimeter; it turns green at matching altitude. The cyan alignment bracket still confirms a firing lane. Enemy overlays have been removed.
- **Screen-relative steering.** Left/right input, directional rolls, radar and stereo panning agree in all three camera views.
- **Hit confirmation.** A brief pale cross confirms damage, gold accents mark weak points and kills, and a grey diamond means boss armor blocked the shot. The boss bar names the current target. Damage chirps differ from armor ricochets; important pilot warnings briefly lower weapon noise.
- **Chain feedback.** The first kill starts the counter; every third kill raises the multiplier to a maximum of x8. The larger countdown turns red near expiry, with milestone and chain-loss messages.

The opening speed eases from 36 to 40 world units per second (previously 48), with fuel burn adjusted to preserve cost per distance. The first sector introduces fuel, a lone gun, a forgiving wall, radar and fighters in sequence. Gun batteries, fighter waves, reactor gates and the final fortress each have distinct encounter weights. The HUD route strip tracks all eight sectors; brief sector titles reveal in steps, with reduced-motion support.

Eight sectors, ending at the Iron Sentinel — a three-phase robot that drops into the
arena, tracks you with its head and holds station ahead of you while the fight moves down
the corridor. Shoot off its shoulder cannons, punish the chest reactor while it is open,
and from phase two land six hits on its charging missile launcher to blow the missile in
the rack (the Zaxxon robot duel). While the launcher charges, the robot leans in, the
lock bracket moves onto the rack, the reactor dims and the warning line counts `RACK n/6`.
Its fire curtain has an audible gap: the sweep drops out as it pans past the opening.
Beat it and you can continue into a harder loop with your score banked.

- **Style scoring.** Threading a wall gap close to its edge, diving low under an arch and
  grazing enemy fire all pay bonuses that keep your chain alive.
- **Sector grades.** Each sector is graded S/A/B/C on targets destroyed and hull hits.
  A damage-free sector earns a clean bonus only if you fought it (35% of targets or more,
  full bonus from 80%). Your best grade per sector is kept in browser storage and shown
  next to the run's grades on the results screen. 50,000 and 150,000 points earn extra hull.
- **Daily sortie.** One seeded fortress per UTC day, the same for every pilot.
- **Fortress codes.** The results screen prints a six-character code for the fortress you
  flew. Open the game with `?seed=CODE` to fly that exact fortress again, or share it.
- **Ground targets have a life.** Destroyed emplacements leave burning wrecks and scorch
  marks, turret domes pop off, radar dishes topple, fuel tanks go up in a fire column.
  Parked fighters sit on hardstands; some crews scramble and climb as you approach.

Every sector has its own look: an airfield with parked fighters and landing pads, flak
batteries firing tracers into the sky, reactor cooling stacks venting steam, a dense
citadel of antennae and bunkers, and a red-alarm gauntlet. Leaving the fortress you fly
off a lit deck edge into space; coming back you clear its battlemented perimeter wall,
and the very first wall of the campaign is that perimeter too. Electric barriers span the
lane between pylons in later fortress sectors. Space sectors have tumbling asteroid fields
and debris gates, drifts of rock and hull plating packed across the lane with one clear
band, read on the altimeter like a slot wall. Gun towers rise on pylons from the derelict
dreadnought beneath the lane, and fighter wings launch from the hangar bays of the carrier
running alongside.

The score has a hand-written hook for sectors 1, 4 and 7 and for the boss (the other
songs improvise a seeded motif). Each environment has an ambient bed: deck wind, open-space
air, reactor hum and steam, and an arena sub drone that climbs with the boss's phase.

---

## Architecture

```
src/
  core/       Engine, frame loop, input, settings, math + RNG + pooling
  render/     Procedural textures, materials, sky, post-processing, geometry helpers
  world/      Seeded level planner and the fortress geometry streamer
  entities/   Player, projectiles, enemies, pickups, boss
  fx/         GPU particle system and the effects director
  audio/      WebAudio synthesis and the adaptive score
  game/       Game state machine, collision rules, camera rig
  ui/         HUD, screens and menus
```

A few things worth calling out:

**Procedural assets.** `render/Textures.js` forges armour, deck, grating and rock as height
fields, then derives matching albedo, tangent-space normal and packed
occlusion/roughness/metalness maps from each one, so paint chips to bare metal exactly where
an edge stands proud. `render/SurfaceShading.js` patches three's standard material so every
lit surface, imported models included, also gets projected micro-detail and broad wear.
`audio/Audio.js` synthesises every
sound effect as a one-shot node graph and drives the music from a lookahead scheduler
with layers that fade in with combat intensity. The mix runs through a glue compressor,
a brick-wall compressor and a unity-gain soft clipper; heavy impacts duck the music and
carve its low end, and gameplay cues open a short pocket in its 1-3 kHz band.

**The sky is baked once.** `render/Sky.js` renders its gradient, nebula and starfield into
a cubemap when a sector loads and uses it as `scene.background`. A second bake adds a graded
CC0 photographic HDRI (`public/hdri/`, credits in its README) and goes through PMREM to
become `scene.environment`, so metals reflect real light sources while the visible sky keeps
its art direction. If an HDRI fails to load, lighting falls back to the procedural sky.

**Geometry streams in merged slices.** The level is planned as pure data (`world/Level.js`),
seeded so a run is reproducible. `world/Fortress.js` slices it into chunks and stamps each
chunk's hundreds of boxes and prop templates straight into pooled per-material vertex
arrays, with per-block variation and baked ambient occlusion carried in vertex colours.
A visible fortress is a few dozen draw calls rather than several hundred. The chunk under
the ship builds first. A second build in the same frame only happens while that frame's
measured build time is inside a 6 ms slice. Barrier approach faces and, in open space,
the faces the ship sees get a baked tint lift, so they read without extra lights.

**The fortress animates without draw calls.** Every emissive strip in a chunk shares one
material whose vertex shader reads a per-vertex animation code: strobing beacons, runway
chase lights, breathing conduits and failing tubes (`LIGHT_ANIM` in `render/Materials.js`).
Radar dishes, fans and orbiting wreckage rotate in the vertex shader about per-vertex
pivots (`Materials.addSpin`). Neither adds a draw call or any per-frame CPU work.

**The world below the lane.** The classic rig looks down at 35 degrees, so half its frame
is whatever lies below the deck edges. `render/Underlay.js` draws one world-anchored plane
far below: the fortress's lit lower city, or a nebula field in open space. In space a faint
flight grid at the altitude floor carries the ship's shadow so the depth cue never goes away.

**Shader programs are compiled before play.** `Game.prewarm` stages one chunk of every
sector, every enemy, the boss, each pickup and each instanced effect, and compiles them
against the composer's render target (rendering to a target selects different
tone-mapping variants than the canvas). The explosion light pool stays in the scene at zero
intensity: toggling light visibility changes the light count, and every new count
recompiles every lit material, which used to cost multi-second stalls on the first blasts.

**Particles are integrated on the GPU.** `fx/Particles.js` stores spawn state (origin,
velocity, drag, gravity, birth time) in attributes and solves the trajectory in the vertex
shader. The CPU touches a particle only when it is spawned, and only the dirty slice of the
buffer is re-uploaded.

**Post-processing is four stages** (`render/PostFX.js`, `render/post/`):

1. *Screen space*, half resolution: ambient occlusion, contact shadows traced toward the key
   light, one bounce of colour and roughness-aware reflections, denoised and upsampled by depth.
2. *Temporal*: jittered anti-aliasing with depth reprojection and neighbourhood clipping, then
   shutter-length motion blur from camera and object velocity.
3. *Bloom*: a progressive down/up chain with a soft knee.
4. *Composite*: auto exposure, ACES tone mapping, aberration, vignette, grain, damage and
   boost feedback, and FXAA on tiers without temporal anti-aliasing.

Opaque surfaces store their reflectivity as a negative scene alpha and blended effects leave
it positive. That one channel tells reflections what is polished and tells the temporal pass
what must not be smeared, without a G-buffer. The scene target is **not** multisampled:
resolving it and then reading it back is driver-dependent.

**Emissive is authored around the bloom threshold.** The gate sits at 1.02 linear
luminance. Anything below it is a *lit* strip that does not bloom (deck centreline 0.5,
trench conduits 0.62); anything above it is a real glow source, and only small things are
allowed up there (window lights 1.25, gap markers 1.45, engine disc 1.55). Screen area
matters more than brightness for anything near the camera — the ship's exhaust is a
tapered ribbon rather than a pile of additive sprites for exactly that reason.

**Adaptive resolution.** The engine tracks a frame-time EMA and scales the backbuffer
between 55% and 100%, rate-limited so the image never pumps. Quality presets are
auto-detected on first run from core count, device memory and pointer type.

**Rendering measurements.** Counts vary with camera, scene and quality. See
[`docs/release-validation.json`](docs/release-validation.json) for the current capture and
campaign results. Scene snapshots and scripted CPU timing are not sustained hardware FPS
measurements. Idle hit shells do not draw, and scenery details share chunk material batches.

**Tooling.** Development capture scripts in `scripts/qa/` drive the development build through headless
Edge with the locked Playwright dependency (set `KZ_PLAYWRIGHT_PATH` to a `playwright-core` install and
`KZ_TEST_URL` to the dev server):
`showcase-capture.cjs` renders a fixed list of seeded scenes with render counts and luma;
`motion-capture.cjs` tiles six-frame sequences into contact sheets;
`audio-render.cjs` renders the score and effects offline through the real mix bus to a WAV
plus a labelled spectrogram; `campaign-smoke.cjs` flies the whole campaign with an
invulnerable autopilot into loop 2 and reports grades, errors and frame timing.

Release QA runs with `npm run build:pages` followed by `npm run test:release`. Install its browser once with `npx playwright install chromium`. Generated screenshots, audio and intermediate reports belong in ignored `artifacts/` and can be deleted after review. Use the concise current validation JSON in `docs/` for release status. Historical text reports remain under `docs/reviews/` and `docs/testing/`; tracked captures are recoverable from Git history, and QA scripts regenerate new captures.

Press **F** in game for the live readout: frame time, draw calls, triangles, resolution
scale and entity count.

---

## Settings

Reachable from the title screen under **SYSTEMS**, persisted to `localStorage`:
graphics preset, camera rig (`CLASSIC 45` for the true isometric diagonal, `MODERN 20`,
or `CHASE`), volumes, screen shake scale, CRT overlay, altitude guide, inverted climb
axis, flight assist, and a performance readout.

---

## Notes

The previous Phaser 3 prototype is preserved untouched in [`legacy/`](legacy/); nothing in
the current build references it.

Production Blender upgrades: [prioritized queue and protocol](docs/asset-production/README.md),
with [machine-readable status](docs/asset-production/status.json) and a
[curated asset devlog](docs/asset-production/DEVLOG.md). The approved upgrades load by default.

The approved production asset release enables 21 new gameplay/scenery submissions by default. `?productionModels=0` is retained only as a procedural QA fallback. Editable sources and curated devlog evidence are under `assets-source/production/`; release progress is recorded in `docs/asset-production/status.json`.

The authored environment kit adds sector-specific architecture, landmarks, gate and fence housings,
space platforms, bulkheads and the Sentinel arena through the existing shared chunk batches.
`?environmentKit=0` keeps the original procedural architecture for comparison. Editable kit and
composition scenes are in [assets-source/environment/](assets-source/environment/README.md);
the [environment contracts and measured costs](docs/environment-scenes/ENVIRONMENT-KIT.md)
record the preserved gameplay envelopes, seeded parity and performance limits.

## Development references

[Current build status](handoff.json) · [Playtest guide](docs/PLAYTEST.md) · [Release guide](docs/RELEASE.md)

---

**Hacktivate Nation Studios** · [Games & devlogs](https://hacktivatenation.itch.io/) · [YouTube](https://www.youtube.com/@hacktivatenation) · [Build updates on X](https://x.com/Hacktivate16708)
