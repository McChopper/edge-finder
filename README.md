# Edge Finder for gSender

A [gSender](https://github.com/Sienci-Labs/gsender) plugin for finding edges, corners, centers and surfaces with a 3D touch probe. Tap the place on the picture, enter the size, press Start.

**For classic GRBL 1.1 only.** With any other controller type, such as grblHAL, Start stays locked.

![Choosing the place to probe on a rendered workpiece](docs/images/choose.jpg)

## What it can probe

| Place | Sets | Start position |
|---|---|---|
| Edge | X0 or Y0 | Beside the edge, at probing depth |
| Edge and Z | X0 or Y0, and Z0 | Above the workpiece, near the edge |
| Outside corner | X0, Y0, Z0 | Above the workpiece, 10 mm inside both edges |
| Inside corner | X0, Y0 | In the corner, at probing depth |
| Block center | X0, Y0, optionally Z0 | Above the center |
| Boss | X0, Y0, optionally Z0 | Above the center |
| Pocket, bore | X0, Y0 | Inside, at probing depth |
| Surface | Z0, from one point or the average of five | Above the surface |
| Skew of an edge | Nothing, it only measures the angle | Beside the edge, at probing depth |

The plugin shows the exact start position for your values. Under **More settings**, *Calibrate probe* measures the effective diameter of your probe tip with a ring gauge or a gauge block.

![Outside corner with the animated probing sequence](docs/images/outside-corner.jpg)

Zero points can go into the active coordinate system or directly into G54 to G59. At the end the plugin lists which axes were set, and where.

![Finished bore with the zero points that were set](docs/images/bore-done.jpg)

## Requirements

- gSender Edge 1.7.0 or newer
- Classic GRBL 1.1
- A 3D touch probe that triggers in X, Y and Z, connected to the probe input

Touch plates are not supported.

## Install

1. Download `edge-finder-<version>.zip` from [Releases](https://github.com/McChopper/edge-finder/releases). Do not unzip it.
2. In gSender, open **Tools → Plugins** and install the ZIP.
3. Review and allow the permissions.

You then find it under **Tools → Edge Finder** and as a button on the Carve page.

| Permission | Used for |
|---|---|
| `machine:read` | Showing the machine and probe status |
| `machine:query` | Sending the probing G-code line by line and reading the answers |
| `machine:write` | Stop (feed hold and soft reset) and status updates |
| `clipboard-write` | Copying the G-code or the log |

Your settings are stored inside gSender. The plugin does not contact any server.

## Before the first run

> [!WARNING]
> This plugin moves your machine. Start sends the G-code immediately, without asking again. You use it at your own risk.

1. Touch the probe by hand and check that **Probe** changes from *Free* to *Triggered*.
2. Check that **Probe diameter** matches your probe tip.
3. Do the first run in the air, well above the table. Trigger the probe by hand and check that the machine reacts.
4. Keep the emergency stop within reach.

## How it protects the probe

- The next line is sent only after GRBL has confirmed the previous one.
- Any error, alarm, missed contact or lost connection ends the run at once.
- Moving down beside the workpiece stops on contact.
- Start is locked while the probe is triggered or the machine is not idle.
- After an abort it says what happened, which zero points were already changed, and which way to move clear.

It cannot protect against everything:

- Sideways moves above the workpiece are not guarded. Clamps must be lower than **Safe Z**, which is 5 mm above the surface by default.
- In a bore or pocket, the probe can touch the opposite wall while retracting if it starts almost at the wall, or if the hole is much smaller than entered.
- If you start an outside corner beside the block instead of above it, the zero point can be wrong by up to about 1 mm without an error.

## Questions

**How far off center may I start on a block or boss?** About 4 mm with the default values. The limit is the smaller of *Side clearance* and twice the *Tolerance*. It does not affect the accuracy.

**Why does my block or bore fail with a size error?** The measured size differs from the entered one by more than the tolerance. Check the size, and look for chips or a clamp in the way.

**Is Z still right after I change from the probe to a cutter?** No. The cutter has a different length, so set Z0 again with the cutter.

**It says the GRBL report setting is wrong.** Set *GRBL report ($13)* under **More settings** to the unit your machine reports.

## Status

Tested with an automated GRBL simulator and on the author's machine. Reports from other machines are welcome in [Issues](https://github.com/McChopper/edge-finder/issues). Please add your controller, the place you probed and the text under *Technical details*.

## Development

Needs Node.js 22.12, 24 or 26 and newer.

```bash
npm install
npm test           # unit tests and simulated probing runs
npm run package    # tests, build and dist/edge-finder-<version>.zip
```

G-code generation, the probing sequences and the sender are plain TypeScript without DOM or SDK, in `src/gcode/`, `src/probe/` and `src/run/`. Every probing sequence runs against a virtual GRBL and a virtual workpiece in the tests.

## License

[MIT](LICENSE). The package contains React, also under the MIT license.

Edge Finder is an independent community plugin and is not affiliated with Sienci Labs.
