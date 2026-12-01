# Performance benchmarks

These benchmarks run repeatable map navigation and report the frames a user would notice. They are separate from `npm test`.

## Run locally

Install the project dependencies, then start the benchmark page:

```sh
npm install
npm run serve-bench
```

The first run downloads the pinned benchmark fixtures from the public `openlayers/benchmarks` repository and verifies their size and SHA-256 digest. Later runs reuse the installed fixtures. No GitHub credentials are required.

The page lists every available case. It can run one case or the whole suite, repeat measured flights, show frame timing while the map moves, download a JSON report, and compare that report with an earlier one. Each case gets one discarded warm-up flight before its measured runs.

The report metrics are smaller-is-better:

| Metric | Meaning | Across runs |
| --- | --- | --- |
| Missed frames (%) | Share of display refreshes skipped between animation callbacks | Mean |
| Late frames (%) | Share of presented frames later than 1.5× the measured display interval | Mean |
| Stalls | Gaps longer than 100 milliseconds | Maximum |
| Worst frame | Longest presented-frame gap | Maximum |
| Long tasks | Main-thread tasks longer than 50 milliseconds, as the Long Tasks API reports them | Mean |
| Blocking time (ms) | Time those tasks ran beyond 50 milliseconds | Mean |
| Render time (ms) | Main-thread time per presented frame that the map spends rendering, from `precompose` to `postrender` | Mean |
| Render time, 95th percentile (ms) | Render time that 95% of the presented frames stay within | Mean |
| Settle time (ms) | Time until the first `rendercomplete` after the last navigation; see below | Mean |
| Peak GPU memory (MB) | Largest size of the live WebGPU buffers and textures during the flight | Maximum |
| Retained GPU memory (MB) | Size of the live WebGPU buffers and textures when the flight ends | Maximum |
| GPU allocations | Buffers and textures created during the flight | Mean |
| writeBuffer calls | `GPUQueue#writeBuffer` calls during the flight | Mean |
| writeBuffer (MB) | Bytes those calls wrote | Mean |
| Texture uploads (MB) | Bytes written with `writeTexture` and `copyExternalImageToTexture` | Mean |

The GPU metrics are reported only for cases that submit WebGPU work. `shared/gpu-counters.js` wraps the WebGPU methods to count them. Live memory is the size of buffers and textures that were created and not yet destroyed, so a resource dropped without `destroy()` stays counted. Texture sizes include every mip level and sample. The canvas context's own textures are not counted. Retained memory that grows from one run to the next points to a leak. These counts are much less noisy than the frame metrics, but style evaluation that is split up to fit the frame budget still depends on machine speed, so they can still vary a little between runs and machines.

Render time is measured the same way for the Canvas 2D and WebGPU renderers. It leaves out main-thread work between render frames, such as handling loaded tiles and worker results, and the time the GPU takes to execute the submitted work.

Settle time is only measured by cases with a `settle` phase. Other cases leave it out, and the page and the command-line comparison show `—`. It ends when the map stops changing, so it includes tile detail catching up and any animation still running. The WebGPU renderers fade labels in and out over 200 milliseconds, which counts towards it; the Canvas 2D renderer has no such fade. Keep this in mind when comparing the two.

Frame classification uses the display interval measured at the start of a flight. Pass `--display-hz` when the page is busy loading while it measures, or the interval is too long and missed frames are undercounted.

The `webgpu-vector-tiles-flat` case uses the same VersaTiles tiles and style as `webgpu-vector-tiles`, but gives the layer an array of flat style rules (as the `webgpu-versatiles` example does) instead of the style function that `ol-mapbox-style` creates. The two take different style paths in the renderer.

The map is always 800×600 CSS pixels, so results do not depend on the window size. The report also records the display interval, map size, and device pixel ratio as comparison context.

## Directory layout

- `client/` contains code loaded by the benchmark page.
- `cases/` contains benchmark case modules discovered by the page and CLI.
- `shared/` contains measurement, reporting, and synthetic-data modules.
- `scripts/` contains the benchmark runner, fixture installer, and CI tooling.
- `config/` contains development-server configuration.
- `fixtures/` contains the fixture manifest and maintainer-only tooling.

## Command line

Agents and automated jobs use the same cases and report:

```sh
npm run bench
npm run bench -- --case <name> --runs 5
npm run bench -- --out performance.json
npm run bench -- --compare baseline.json performance.json
```

Useful controls include `--frames`, `--warmup`, `--display-hz`, `--viewport`, `--device-scale-factor`, `--projection`, `--features`, and `--vertices`. The default is five measured runs after one discarded flight. Use `--display-hz` when comparing commits on a variable-refresh display; otherwise each flight measures the current interval.

The vector-tile navigation cases include both fixed-state zoom steps and a real
time-based `View` animation. JSON reports and command-line comparisons include
the aggregate flight and each phase. The real animated-zoom phase is also
published to the CI summary and timeline, so that regression is not hidden by
the pan and rotate phases.

Comparisons are meaningful only on the same machine under similar load. Do not compare local hardware results with CI, which uses a software WebGPU adapter. The CI timeline compares CI runs with other CI runs.

## Add a case

Add one module to `cases/`. It exports a stable `name` and a `setup(target, params)` function. `setup` returns an object with:

- `run()`, which resolves to the result of a repeatable flight.
- `dispose()`, which detaches the map when another case is prepared.

It may also export a display `title` and a `fixture` id. If a required fixture is absent, return `{unavailable: 'reason'}` so **Run all** and the headless runner can skip it.

Use `runFlight` for shared measurement. It deactivates the map's interactions and detaches its controls while the flight runs, so only the flight moves the view, and restores them afterwards. Define phases as functions of frame progress instead of wall-clock time. Generate synthetic geometry from a seeded source in `shared/data.js` so repeated runs receive identical input.

## Benchmark fixtures

Both `npm run serve-bench` and `npm run bench` install missing fixtures automatically. To install them without starting a benchmark, run:

```sh
npm run fetch-bench-fixtures
```

`fixtures/manifest.json` pins each public release asset by URL, byte size, and SHA-256 digest. Installation verifies both before extracting into the gitignored `data/` directory. A missing fixture makes its cases unavailable; other cases still run.

### Publish a fixture

Fixture builders and the publisher live in `fixtures/scripts/`. For the VersaTiles fixture:

```sh
node test/performance/fixtures/scripts/build-versatiles.js
node test/performance/fixtures/scripts/publish.js versatiles --tag fixtures-v1
rm -rf test/performance/data/
npm run fetch-bench-fixtures
```

Publishing requires `gh` access to `openlayers/benchmarks`. The script rejects an existing release tag or asset, uploads the archive under a new tag, and updates the local manifest. Review the archive, provenance, redistribution licenses, generated URL, size, and digest before committing that manifest.

To add another fixture:

1. Add `fixtures/scripts/build-<fixture>.js`.
2. Add its provenance and redistribution license references.
3. Build and inspect the archive.
4. Publish it under a new release tag.
5. Commit the generated manifest update.
6. Delete `data/` and prove that `npm run fetch-bench-fixtures` restores it.

Never replace an existing release asset. A fixture change always receives a new version and release tag.

## Continuous integration

Pull requests and `main` write the report metrics to the Actions job summary and upload the full report for short-term diagnosis. Pull requests compare with the public latest report. Trusted `main` runs append them to the `openlayers/benchmarks` history and GitHub Pages timeline.

Performance changes do not fail CI solely because a metric moved. Software rendering on shared runners is noisy; reviewers use the summary and timeline to investigate significant changes. A case error still fails the job.
