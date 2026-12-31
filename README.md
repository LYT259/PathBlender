# PathBlender

**English** | [简体中文](README.zh-CN.md) | [繁體中文（香港）](README.zh-Hant.md) | [Español](README.es.md) | [Français](README.fr.md) | [Türkçe](README.tr.md) | [Português (Brasil)](README.pt-BR.md) | [עברית](README.he.md)

PathBlender is a free, open-source FRC autonomous path viewer. Import your
alliance partners' routes onto one field and a shared timeline to compare
start times and check for potential collisions.

[**Try it in your browser**](https://lyt259.github.io/PathBlender/) ·
[Download the desktop app](https://github.com/LYT259/pathblender/releases) ·
[**Star PathBlender**](https://github.com/LYT259/pathblender) ·
[**Follow me on GitHub**](https://github.com/LYT259)

![Practice routes: locate an overlap, delay one robot, and replay](docs/screenshots/first-check.gif)

*The demo uses synthetic practice routes, not a real match.*

If PathBlender looks useful, please [give it a Star](https://github.com/LYT259/pathblender).
You can also [follow me](https://github.com/LYT259) for updates and future projects.

## Get started

1. **Pick the app.** The [web app](https://lyt259.github.io/PathBlender/) runs
   in a browser and carries the latest Beta code. For an event without
   internet, download the desktop app beforehand: on
   [GitHub Releases](https://github.com/LYT259/pathblender/releases) **Latest**
   is the stable build and **Pre-release** builds are Betas (see
   [Download](#download)). To try it without team files, choose **Try your
   first path check** on the welcome screen.
2. **Collect each partner's files.** Ask for the route files from their robot
   project; a USB drive works offline. Put each team's files in their own
   folder: a Choreo `.traj` (generated in Choreo), a PathPlanner `.auto` with
   every `.path` it references plus `settings.json`, or a `.ghostauto`. For a
   run the robot actually drove, ask for its `.wpilog` (Beta). Import each
   folder with **Import folder**: one folder becomes one team with a route
   library, and you confirm which side each team starts on. Loose files also
   work, but every file becomes its own robot.
3. **Check the basics, then read the Checks panel.** Match the season field
   and each team's Blue/Red side, then play or scrub the timeline. Click a
   conflict to jump to that moment. Hidden robots are left out of the checks,
   and the tolerance slider (0–1 s) lists conflicts that would appear if a
   start slipped by that much.
4. **Compare alternatives, then fix them at the source.** In **Arrange
   timeline** shift a start time or swap a route; imported files are never
   modified. Agreed changes still have to be made in the team's planning tool
   or robot code and tested on the robot.
5. **Save and hand off (desktop).** Save the session, or export a solution
   package with the session, a replay and every original file. Anyone can
   reopen it with **Open saved session**, on the web too.

[Full guide and FAQ](docs/user-guide.en.md) · [简体中文指南](docs/user-guide.zh.md)

## Features and formats

- Shared playback with adjustable start times and a route library.
- Robot-overlap and field-boundary checks, with an optional start-slip tolerance.
- 2D and 3D views with FRC 2022–2026 fields; custom fields in 2D.
- Robot logs (Beta): import a `.wpilog` run and compare it with its planned route.
- Nearby share over Bluetooth (desktop app only; Beta).
- Multiple interface languages and light/dark themes.

| Files | How they are used |
| --- | --- |
| Choreo `.traj` | Replay the sampled trajectory stored in the file. |
| Collaborative PathPlanner `.ghostauto` | Import the trajectory, bumper geometry and team name. |
| PathPlanner `.path` / `.auto` | Generate trajectories locally; see timing below. An `.auto` needs every `.path` it references in the same batch or team folder. |
| PathPlanner `settings.json` or Choreo `.chor` | Robot dimensions and supported dynamics for that team's `.path` / `.auto` routes. |
| WPILib `.wpilog` (Beta) | Import the path your robot actually drove: pick the pose entry and the autonomous interval, then replay it next to planned routes. Struct and protobuf pose entries and manual field mapping are supported; a DriverStation enable/auto signal finds the interval for you, otherwise you type the start and end times. See notes below. |
| PathBlender `.pb` | Open sessions on the web and in the desktop app; save on desktop. Legacy `.ghpb.json` files also open. |

## Timing and limitations

PathBlender compares imported plans. It does not run robot code, and its
collision checks depend on the paths, timing and robot dimensions supplied.

**Where the timing comes from.** Every robot card shows a timing badge:

- **Logged run**: recorded from a `.wpilog`. The route is what the robot did,
  waits and pauses included.
- **Real-config timing**: generated from the team's imported robot profile.
  Still a plan, not a measurement.
- **Partial-config timing**: some dynamics still use PathBlender defaults; the
  Robot tab lists which.
- **Default-estimate timing**: no robot profile, so a default robot was used.
  Import the team's `settings.json` to replace it.

Choreo `.traj` and `.ghostauto` files carry no badge; their samples are replayed
as exported.

- **PathPlanner `.path` / `.auto`:** the file's own speed and acceleration
  constraints always apply, and importing `settings.json` regenerates every
  route of that team. In an `.auto`, explicit waits count; named commands
  (your team's code) run in unknown time and add nothing; parallel, race and
  deadline groups are previewed one after another, so the real routine can
  differ; unsupported command types are skipped with a warning.
- **`.wpilog` imports are recordings, not plans.** The route replays what the
  log recorded: t=0 is the chosen autonomous interval's start, waits and
  pauses keep their real durations, and spans with no pose data (dropouts,
  pose resets) hold the last known position instead of inventing motion —
  check any collision reported inside such a span yourself. The logged robot
  joins the collision checks with a default bumper size until you apply a
  robot profile. Pose entries are read in the WPILib blue-origin field frame
  in metres and radians; if your logger wrote something else, set the
  units/frame in the import dialog.
- **Check results on the robot.** Generated timing can differ from actual
  execution. A clear timeline does not guarantee a collision-free auto,
  especially when robots pass close to each other.

**CTRE `.hoot` logs (Beta, desktop app only).** The first `.hoot` import asks
for your consent and downloads CTRE's official owlet converter from CTRE's
site; conversion then runs locally, logs are never uploaded, and the
converter is kept for later use. **Do that first import while you have
internet, before the event**; afterwards `.hoot` imports work offline. On the
web, convert `.hoot` to `.wpilog` with Phoenix Tuner first. `.wpilog` import is
verified against WPILib-written logs; owlet-converted output from real CTRE
logs is not yet tested end-to-end.

## Download

Get the desktop app from [GitHub Releases](https://github.com/LYT259/pathblender/releases).
**Latest** is the stable build; **Pre-release** builds are Betas. Robot log
import, plan-vs-log comparison and nearby share are not in v0.1.9; use a Beta
for those.

| Platform | Download |
| --- | --- |
| macOS 13+ | Universal DMG for Apple Silicon and Intel |
| Windows x86_64 | `*_x64-setup.exe` (online) or `*_x64-offline-setup.exe` (offline, embeds WebView2; Beta releases) |
| Linux x86_64 | AppImage, DEB or RPM |

Desktop includes session saving, GIF replay and solution-package export.
For in-app Linux updates, use AppImage; DEB/RPM users install the newer package.
See the [user guide](docs/user-guide.en.md) for installation and update details.

The [web app](https://lyt259.github.io/PathBlender/) supports file and folder
imports, playback, checks and plan-vs-log comparison. It can open saved
sessions but cannot save or export anything.
A [backup mirror](https://pathblender-web.pages.dev) is also available.

## Privacy

Path files are parsed locally and are not uploaded. No account is required,
and there is no telemetry or analytics. The browser downloads the app and
its assets; desktop update checks contact GitHub Releases.

## Feedback and support

Report bugs or import problems through [GitHub Issues](https://github.com/LYT259/pathblender/issues).
The [feedback template](docs/community/feedback-template.md) lists useful details;
you do not need to publish private path files.

Please [**Star PathBlender**](https://github.com/LYT259/pathblender) if you find it useful,
and [**follow me on GitHub**](https://github.com/LYT259) for updates and future projects.

For contributors: [development checks](docs/development-checks.md).

*This README was drafted and revised with AI.*

## License & attribution

**Own code: Apache-2.0** — see [LICENSE](./LICENSE).
Third-party models, field artwork, example routes, and trademarks have separate
terms; the code license does not automatically cover them. Read
[NOTICE.md](./NOTICE.md), especially SDS's express permission for SDS MK5i
CAD-derived visualization assets and the separate remaining third-party scope,
before reusing assets. See the
[asset licensing guide](./docs/asset-licensing.md) for provenance and rights concerns.
PathPlanner (MIT), Choreo (BSD-3), AdvantageScope assets (BSD-3), and
WPILib (BSD-3) each remain under their own licenses and are credited in
NOTICE.

Field artwork and game names are owned by FIRST and used for
non-commercial team strategy purposes following FIRST's trademark &
copyrighted-materials policy, rechecked before each public release:

> FIRST®, FIRST® Robotics Competition, and FIRST® Tech Challenge, are registered trademarks of FIRST® (www.firstinspires.org) which is not overseeing, involved with, or responsible for this activity, product, or service.

For the FIRST copyrighted materials included in PathBlender:

> ©2025 For Inspiration and Recognition of Science and Technology (FIRST). Used by special permission. All rights reserved. FIRST is not overseeing, involved with, or responsible for this activity, product, or service.
