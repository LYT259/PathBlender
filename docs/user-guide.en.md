# PathBlender User Guide (for alliance strategy groups)

**Before a match: put every alliance partner's auto on one field, replay
them together, and catch robot-to-robot conflicts while there is still time
to change the plan.**

A pre-match coordination tool for alliance strategy and programming
groups. **All files are parsed on your machine — nothing is uploaded
anywhere.** PathBlender is a viewer: it shows you the problem; the fix
happens in the tool that owns the path. An in-app **quick guide** ships
with the app (Help menu → Quick guide, or the link on the welcome screen)
and reads offline.

## Try it without files

From the welcome screen, choose **Try your first path check**. It opens
three original synthetic routes (A, B and C) on a practice field. These are
teaching data, not a real team's autonomous programs or official field geometry.

1. Choose **Play the routes** to see the robots move on a shared clock.
2. Choose **Show the conflict**. The playhead jumps to A and B's overlap;
   the field and checks panel show the actual collision calculation.
3. Choose **Start B two seconds later**. The session timing changes and
   the checks recalculate. The original route samples are unchanged.
4. Choose **Replay the changed plan**. In the unmodified exercise all
   three robots remain visible and the check finds no collisions or
   out-of-bounds paths. This result describes these teaching data; it is
   not a guarantee about a real robot run.

You can **Hide the guide** and explore freely, **Restart this exercise**, or
**End practice** to return to the welcome screen. Undo/redo and session save/open
use the same workflow as your own paths (saving requires the desktop app).
The existing **Try an example** entry opens the separate route-library example.

If the exercise helped, [Star PathBlender on GitHub](https://github.com/LYT259/pathblender).
For a problem, [open an issue](https://github.com/LYT259/pathblender/issues) —
you do not have to share your private route files.

Prefer watching first? An 83-second demo covers import, shared-clock
replay, locating a check result, comparing routes, and mirroring:
[demo video (MP4)](screenshots/demo-video.en.mp4),
[captions (WebVTT)](screenshots/demo-video.en.vtt).

## Your first alliance path check

Seven steps from zero to a finished check. No files yet? Every step can be
practised first on the built-in **Try an example** session.

### 1. Collect each team's files

| Team's tool | File(s) | How |
|---|---|---|
| Choreo | `.traj` | Generate the trajectory in Choreo, then export it |
| PathPlanner | `.auto` + every `.path` it references | Take the files from the project folder; **import them together** — one batch, or one team folder for **Import folder**. An `.auto` without its `.path` files is rejected |
| PathPlanner or Choreo | `settings.json` (or `.chor`) | Import it too: it gives that team's `.path` / `.auto` routes real bumper dimensions and timing. Without it their timing is a default estimate |
| 103 Collaborative fork | `.ghostauto` | Export a ghost from the fork — it carries the robot size and team name |
| Any custom auto code | `.wpilog` | Copy the robot log (the roboRIO's onboard `logs` folder, or wherever your logger writes). `.hoot` logs: import directly in the desktop app (Beta) — the first import asks for consent and downloads CTRE's official converter **over the internet**, then keeps it so later imports work offline; conversion runs locally and logs are never uploaded. Do that first import before the event. On the web, convert to `.wpilog` with Phoenix Tuner first |

**What you should have**: one folder per team with at least one route file in
it, and each `.auto` together with the `.path` files it references so they can
be selected together.
**If not**: a lone `.path` still imports — the trajectory is generated with a
default robot and the card is badged **Default-estimate timing** (see FAQ).

### 2. Import every team's routes

On the welcome screen press **Import path files** — multi-select and mixed
formats in one go, and every file becomes its own robot — or **Import
folder** for a team's whole deploy directory: one top-level folder becomes
one team whose routes all land in its library (bystander files are skipped),
and **Choose each team's alliance** then asks which side each team starts on.
Mark a team Red if its files were exported from the red wall; you can change
this later on its robot card.

`.wpilog` logs open a short picker first, because a log records everything
and PathBlender must not guess which part is the route:

1. **Robot pose in the log** — pose entries the log can decode (WPILib
   struct/protobuf poses, pose arrays, odometry-style `double[]` entries
   with a pose-like name) are listed with a small path preview; entries
   whose names suggest a target/desired pose are marked so you don't pick
   your trajectory by mistake. No pose entries at all? Map any three
   numeric log fields to x/y/heading yourself.
2. **Autonomous interval** — logs with an enable/auto-mode signal
   (AdvantageKit `DriverStation`, the 2026 DS logger's `DS:enabled` /
   `DS:autonomous`, NetworkTables DriverStation) list the detected
   intervals; pick the run you mean. Without a signal, type the start and
   end times.
3. **Units & frame** — WPILib pose entries are metres/radians in the
   blue-origin field frame already; custom mappings ask for units, and a
   one-time red→blue flip exists for loggers that wrote red-origin
   coordinates.

The imported route is the recording: t = 0 is the chosen interval's start,
waits and pauses keep their real durations, and spans with no pose data
(dropouts, pose resets) hold the last known position — the robot visibly
stops there and any check inside that span is flagged in the route's
notes. Multiple logs align on their own interval starts, so two teams'
recordings replay side by side with the planned routes. A logged robot
takes part in the collision checks like any other robot, with a default
bumper size until you apply the team's robot profile — until then the checks
panel warns that some dimensions are estimates.

**What you should see**: one robot per team in the robot list on the left
(named from the team number in its file or folder name), the field in the
middle, the timeline at the bottom. A broken file reports why it failed
without blocking the rest.

### 3. Check the basics

Four things to verify before analysing on top of them:

- **Season & field**: the selector at the top shows this season
  (2022–2026 are built in);
- **Bumper sizes**: click a robot and check the **Robot** tab on the
  right; `.ghostauto` and `settings.json` imports carry real sizes, the
  rest default to the season's rule size;
- **Red/blue alliance**: each team's side is set on its robot card
  (**Team alliance**) or in the folder-import dialog. The Blue/Red switch in
  the toolbar only moves the whole session view; the verdicts stay the same;
- **Where time comes from**: every PathPlanner and logged robot carries a
  timing badge. **Logged run** is a `.wpilog` recording. **Real-config
  timing** and **Partial-config timing** are routes generated from the team's
  imported profile; partial means some dynamics still use defaults, and the
  Robot tab lists which. **Default-estimate timing** means no profile was
  applied — import the team's `settings.json` to replace it. `.traj` and
  `.ghostauto` carry no badge: their exported samples are replayed as is.
  Everything except a logged run is a plan, so treat borderline calls as
  advisory.

### 4. Replay everything together

Press **Play**. Every robot runs on one shared clock (t = 0 is the start
of the autonomous period): pause, scrub the timeline to any moment, run
at 0.25×–1×, or step half a second at a time.

**What you should see**: all the robots moving on the field at once, one
band per robot on the timeline showing its own true start and end.

### 5. Locate the check results

A conflict shows up in the checks panel as an entry — **which two robots,
at what time, where** ("3.84–5.32 s · closest 0.2 in @ (7.5, 2.0)") — and on
the field in the 2D view as a **red ring** at that spot, with the two robots'
bumpers coloured red. Their robot cards are marked **collision**. The
timeline itself carries no conflict markers.

**Where to click**: any entry in the checks panel (**Pause at this moment**)
or Playback → **Jump to First Issue** pauses playback and jumps the clock to
that moment. Robots leaving the field are listed under **Field bounds** at
the exact times it happens.

Two more things the panel tells you:

- **Hidden robots are not checked.** Hiding a robot (its eye button, or Edit
  → Hide Selected Team) removes it from the collision, bounds and obstacle
  checks; the summary then reads "Checked 2 visible · 1 hidden excluded".
  Fewer than two visible routes means no pair check at all.
- **Start-slip tolerance.** The slider (0–1 s, off by default) also lists
  conflicts that would appear if one robot's start slipped by that much.
  Those entries carry a "±0.5 s slip" badge; they are warnings about
  execution, not overlaps on the planned timeline.

The panel also flags **field obstacles** — hubs, towers and other interior
structures a bumper drives into, with how deep it went. Overlaps under
3 in (the same forgiveness as field bounds) stay silent. Obstacle sets cover
the bundled 2022–2026 seasons (2025 in both welded and AndyMark builds);
custom field images carry no obstacles.
**What you should see**: the clock jumps and the two robots meet/overlap
inside the red ring.

### 6. Compare plans

When a conflict appears, compare the alternatives in PathBlender first,
then decide who changes what. Both edits live in **Arrange timeline** — open
it from the Edit menu, the **Arrange timeline** button on a robot's card or
under the timeline, or with E:

- **Switch routes**: the library on the left lists the selected team's
  imported routes. Remove the current route, then click or drag in another;
  the checks follow live while you drag, and undo switches back;
- **Shift start times**: select the team's route clip and change its
  **Start** value, or drag the clip; playback follows the new plan
  immediately;
- **Spatial transforms**: see "Alliance switch vs. mirror" below — they
  act on different things; don't mix them up.

Every adjustment here is an analysis view: **your imported files are never
rewritten**. Start times, route swaps and mirrors only exist in the session,
so the team still has to make the change in its own tool or robot code.

### 7. Fix in the source tool, re-check, share

Once "who changes what" is decided: the team that owns the path edits it
in Choreo / PathPlanner and re-exports. Import the new file into the open
session — it lands as a new robot, so hide or remove the old one (Edit →
Hide Selected Team / Remove from session) — then re-check and repeat until
the checks are clean.

Then hand the result to the alliance (desktop): **File → Save session**
(`.pb`), **Export GIF…** for a short replay, or **Export Solution
Package…** for a ZIP with the full session, one `.pb` per team, a replay
video, an overview image and every original file exactly as imported.
Anyone can reopen a `.pb` with **File → Open saved session**, on the web
too. Check conditions (tolerance, field construction) travel with the
session. A `.pb` does not contain the original files: export the package
before you close, or hand the originals over separately.

## Compare a planned route with a logged run (Beta)

When a team brings a `.wpilog` of a real run, line it up against the plan
it was meant to follow. In the panel on the right, open the **Compare** tab
("Compare planned path vs. logged run"):

1. **Pick the pair.** The **Plan** list holds the planned routes; the **Log**
   list holds `.wpilog` routes already in the session. Imported the log for
   comparison only? **Load .wpilog…** runs the same log picker but keeps the
   route out of the session: it never becomes a robot, never joins the
   collision checks and is not saved. **Clear temp logs** removes it.
2. **Align the clocks.** The log's t=0 is its autonomous interval start; the
   plan's t=0 is its own. Set **Manual log time offset** in seconds
   (`tPlan = tLog + offset`, ±0.1 s buttons) or switch on **Auto-align
   time**, which searches ±5 s around the manual offset for the best
   position match. Auto-align fits shapes and cannot tell a repeated route
   segment apart, so confirm the applied offset against the real start.
3. **Read the cards.** **Duration breakdown** splits the plan into path
   time, declared waits and the log-minus-plan delta, and names the
   unknown-duration named commands and serial-approximated groups that make
   the preview incomplete. **Error curve** and the **Position error**,
   **Heading error** and **Velocity difference** cards give mean, RMS and
   peak deviation (P95 too for position and heading). **Start & end pose
   difference** compares where each route begins and stops, whatever the
   offset. **Valid coverage & excluded gaps** shows how much of the plan the
   log actually covers; gaps and jumps are left out of the statistics, never
   interpolated.
4. **Jump.** **Jump @ t** or **Peak @ t** moves the playhead to that moment.

What the panel does not do: it measures deviation, not collisions — the
logged robot's collisions with other robots stay in the **Checks** tab.
**No comparable time window** means the two routes do not overlap in time
under the current offset: adjust the offset, enable auto-align, and confirm
both really belong to the same robot and auto. A missing log heading
disables the heading card instead of inventing one. The plan's own timing
badge is repeated at the top: with **Default robot config** or **Partial
robot config**, the preview duration is not something the robot was ever
expected to match. The comparison is computed on the fly — it is not saved
with the session and cannot be exported. It is available on the web and in
the desktop app.

## Finding your way around

![Annotated workspace](screenshots/workspace-annotated.en.png)

(1) Robot list (each robot, its current route, visibility) · (2) Field
(2D/3D playback; conflicts ring in red in the 2D view) · (3) Panel on the
right — **Checks** (who and when; click to jump), **Robot** (dimensions,
timing badge, warnings) and **Compare** (plan vs. log) · (4) Timeline (one
shared clock; scrub to any moment; **Arrange timeline** sits under it).

## Alliance switch vs. left/right mirror

Two different spatial transforms that look similar but act on different
things:

| | Session red/blue switch | Per-robot left/right mirror |
|---|---|---|
| **Entry point** | The red/blue toggle in the toolbar (same in the View menu) | The **Mirror left/right** button on the robot's row (or M with it selected, or the Edit menu) |
| **Acts on** | **The whole session**: every robot moves to the chosen half together | **One robot**: that robot and its route library flip about the field centreline |
| **When to use it** | Watch the same blend from the half those robots actually start on | A partner exported routes written for the other alliance's side |

![Mirror before/after](screenshots/mirror-before-after.en.png)

The built-in example is the quickest way to feel it (Help → Getting started
walks you through a five-task checklist): mirroring 8814 clears its conflict
with 11019 on the spot, and one more click restores it — the mirror only
flips that one robot's analysis view across the centreline.

Three shared boundaries worth stating up front when demoing:

- Both are **derived views**: the original files are untouched, and
  collision checking runs on exactly the coordinates you see;
- Neither **reverses time**: playback still runs forward on the shared
  clock — this is a spatial flip, not playing an auto backwards;
- What changes is the analysis view, **not the real robot's program** —
  real changes still happen in the source tool.

## Route library

**Import folder** ingests a team's whole deploy directory: bystander
files are skipped, every route lands in that team's library, and a
`settings.json` or `.chor` in that folder is applied to all of them when it
is the only profile there. In **Arrange timeline** the library lists the
team's routes; click or drag one into the team's lane to switch its active
auto (undo restores the previous one) — the fastest way to compare "their
plan A vs plan B" against the rest of the alliance.

## 3D view & fields

- The **2D / 3D** toggle in the header appears for every built-in season —
  **FRC 2022–2026** all ship an official 3D model (welded and AndyMark
  constructions where they differ; 2025 has both). Imported custom
  fields are 2D-only.
- The 3D view has free orbit, one-click **Fit** to frame the content,
  and a default-view button to snap the camera home.
- The 2D view offers a **schematic** and a **rendered** artwork style
  per season, with the official AprilTag layout overlaid.
- Seasons: 2022–2026 built in. Any other season or a practice field goes
  through custom field import (image + calibration + an AprilTag layout
  JSON).

## Other things you'll use

- **Session file & exports**: open a `.pb` session on the web and in the
  desktop app (sessions saved before the rename as `.ghpb.json` still
  open); save it from the desktop app to hand the exact field to the next
  strategy meeting. The desktop app also exports a GIF replay of the current
  2D view, or a solution package with the session, one `.pb` per team, a
  replay and the original files. Everything also lives in the File menu;
- **Keyboard shortcuts**: press `?` anywhere (Help menu → Keyboard
  shortcuts);
- **Appearance & languages**: light/dark/follow-system in Preferences
  (⌘, on desktop); the UI ships in 43 languages — English (United States),
  English (United Kingdom), 简体中文, 繁體中文（香港）, 繁體中文（澳門）,
  繁體中文（台灣）, Français, Español, Deutsch,
  Italiano, Português (Brasil), Nederlands, Polski, Čeština, Türkçe,
  Ελληνικά, עברית, العربية, हिन्दी, 日本語, 한국어 among them — the full
  list is in the language menu, where every row carries a short text mark
  on the right (简 / 繁 / EN / あ / 한 …) instead of a flag, and the app
  follows your system language until you pick one;
- **Updates** (desktop): menu **PathBlender → Check for Updates…**;
  Preferences → Updates switches between the stable and beta channels.

## Sharing files with a nearby computer (Bluetooth)

In the desktop app (a Beta feature), **File → Share nearby (Bluetooth)**
exchanges path files
directly with a nearby computer over Bluetooth — no Wi-Fi, hotspot, or
internet is involved at any point. The other computer opens the same dialog
and chooses **Receive files**; the sender picks the files and the device.
Both screens then show the same 6-digit code: compare them and confirm on
each side only if they match exactly — that comparison is what detects an
invisible man-in-the-middle. Every incoming file is then offered by name and
size for a separate Accept or Reject; accepted files are SHA-256-verified
and go through the same import flow as manual imports. Single files are
limited to 2 MB — Bluetooth is too slow for large files, so use a USB drive
for those. Nearby share exists only in the macOS and Windows desktop apps;
the web app has no such entry. If you plan to use it at a
competition, check the current season's rules on Bluetooth and wireless
devices yourself first — PathBlender does not claim this feature is
competition-legal in any season.

## Installing the desktop app

**Pick the build first.** On the Releases page, **Latest** is the stable
build and entries marked **Pre-release** are Betas. Robot log import
(`.wpilog`, `.hoot`), plan-vs-log comparison and nearby share are not in
v0.1.9 — use a Beta for those. The web app already runs the Beta code.

Downloads for every platform are on the
[GitHub Releases](https://github.com/LYT259/pathblender/releases) page:
the macOS Universal DMG (one download for Apple Silicon and Intel,
macOS 13+), the Windows x86_64 installers `*_x64-setup.exe` and
`*_x64-offline-setup.exe` (which to pick: see **Windows installers**
below), and Linux x86_64
DEB / AppImage / RPM packages. On
Linux, after downloading the package — the examples use version 0.1.9;
file names follow the version on the Releases page:

```bash
# DEB (Debian/Ubuntu example)
sudo apt install ./PathBlender_0.1.9_amd64.deb

# AppImage (runs without installation)
chmod +x PathBlender_0.1.9_amd64.AppImage && ./PathBlender_0.1.9_amd64.AppImage

# RPM (Fedora example — package-manager commands vary by distribution)
sudo dnf install ./PathBlender-0.1.9-1.x86_64.rpm
```

In-app updates use the AppImage; DEB/RPM installs update by installing
the new package over the old one.

### Windows installers

The Windows build needs the Microsoft Edge WebView2 Runtime. Windows 11
ships it, and most Windows 10 machines already have it, but a small
number do not. Two installers cover this, and both install the same app:

- `PathBlender_<version>_x64-setup.exe` — the online installer. Small.
  If the machine has no WebView2, it downloads the Runtime from
  Microsoft during setup, so the machine has to be online.
- `PathBlender_<version>_x64-offline-setup.exe` — the offline installer.
  It carries the WebView2 installer inside, so it needs no internet and
  works on a machine without WebView2 — at the cost of being much larger
  than the online installer.

Which one to take:

- WebView2 already installed: either installer works and nothing gets
  downloaded — take the smaller online one.
- WebView2 missing, machine online: either works; the online installer
  fetches WebView2 from Microsoft during setup.
- WebView2 missing, machine offline (an event PC, for example): the
  offline installer only — the online installer stops when it cannot
  download WebView2.

File names, sizes and availability differ from release to release, so
go by the release page rather than a rule of thumb. Before you download
— especially before going offline — open the release you picked and
check its **Assets** list for the exact file name, the size shown next
to it, and whether the offline installer is there at all (the release
notes give the offline installer’s size too). The offline installer
ships in Beta releases only — v0.1.9, the Latest release, has the online
installer only. If the release you want has no offline installer and the
target machine lacks WebView2, run the online installer while that
machine is online, or pick a release that lists the offline installer.

### Homebrew (macOS)

On macOS you can also install with [Homebrew](https://brew.sh)
(Homebrew 7 or newer):

```bash
brew tap LYT259/tap
brew trust LYT259/tap   # one-time: trust this third-party tap
brew install --cask LYT259/tap/pathblender
```

The cask installs the same universal build as the Releases DMG. You can
always download the DMG directly from
[GitHub Releases](https://github.com/LYT259/pathblender/releases) instead.

### First-launch security prompts

- **macOS Gatekeeper** (the app is not Apple-developer-signed): the first
  open is blocked. Go to System Settings → Privacy & Security → scroll
  down → **Open Anyway** (on older macOS versions, right-click the app →
  **Open** → **Open** may also appear). macOS asks for your password once;
  the detour takes about 30 seconds and happens once per Mac.
- **Windows SmartScreen** (unsigned installer): "Windows protected your
  PC" → **More info** → **Run anyway**.

## Web app vs desktop app

| | Web (runs the Beta code) | Desktop (macOS / Windows / Linux) |
|---|---|---|
| Import / playback / collision checking | ✓ | ✓ |
| Start-slip tolerance; hidden robots left out | ✓ | ✓ |
| Folder import / route library | ✓ | ✓ |
| `.wpilog` log import | ✓ | ✓ |
| Plan vs. log comparison | ✓ | ✓ |
| `.hoot` log import | — | ✓ (first converter download needs internet) |
| Session files (`.pb`) | open only | save and open |
| GIF replay / solution package export | — | ✓ |
| Share nearby (Bluetooth) | — | ✓ (macOS and Windows) |
| In-app updates | — | ✓ |

## FAQ

**Q: A robot card says "Default-estimate timing" or "Partial-config
timing"?**
`.path` and `.auto` files store waypoints and commands only; PathBlender
generates the trajectory locally. **Default-estimate timing** means a
default robot was used — import the project's `settings.json` (or `.chor`)
on that robot's card. **Partial-config timing** means a profile was applied
but some dynamics still use defaults; the Robot tab lists which. Even
**Real-config timing** is a plan, not a measurement, and `.traj` /
`.ghostauto` timings simply come from the export. Treat near-miss collision
verdicts as advisory and double-check timing-critical calls with both teams.

**Q: An `.auto` import fails with "unrecognized format"?**
An `.auto` is a routine (path references + waits/commands) and cannot be
read without the `.path` files it references. Import them **together** — in
the same batch, or in the same team folder for **Import folder**. The
message does not name the missing file.

**Q: The auto period is 15 s but the timeline is longer/shorter?**
The 2026 season runs a 20 s autonomous; earlier seasons 15 s. Timeline
length = the longest trajectory including imported start delays. Each
robot's band shows its own true start and end.

**Q: Is my data safe?**
Yes: no backend, no accounts, no telemetry. Web builds make no network
requests at all; the desktop app only contacts GitHub Releases when you
ask it to check for updates. Parsing happens in local memory; session
data leaves the app only when you save or export it yourself.

**Q: A file fails to import?**
[Open an issue](https://github.com/LYT259/pathblender/issues) following
[the feedback template](community/feedback-template.md) — format drift
reports (tool + version + the error text) are exactly what we need. You
are never required to post your path files.
