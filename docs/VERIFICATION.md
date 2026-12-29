# Release verification

This is a source distribution. The two demonstration films show what was actually run, not everything the source can do.

| Check | Observed result |
| --- | --- |
| Workbench dependencies | Installed from the published lockfile into a clean dependency directory, offline from cache, with lifecycle scripts and audits disabled. Node 24.18.0 was used for these checks. |
| Workbench tests | 121 tests passed, none skipped, after public-fixture substitution. Public JS syntax checks also passed. This is the public suite, **not** a claim about how many tests a separate private workspace ran. |
| Editor | CMake configured and generated an independent Windows x64 / MSVC 2022 / Qt 6.8.3 build directory from this source. A complete editor rebuild is distinct from the PDF-reader build below. See the release build status accompanying the source archive; no editor binary is distributed. |
| PDF reader | The Qt reader and its color-check executable were rebuilt from the public sources with Qt 6.8.3 and qpdf 12.4.2. CTest: 1/1 passed. |
| Browser film | 34.20 s, 1440 × 900, VP8, silent. Eight tested UI states; it previews source and a generated graph, switches local copies, expands their shared baseline and selects a draft. No page errors, external requests or production account. |
| Native Qt film | 15.75 s, 1280 × 760, VP8, silent. Genuine offscreen widget paints from the just-built ReaderWindow/PdfCanvas objects opening the public two-page PDF. The demonstration activates fit width, paper appearance, next page and two-page layout. No desktop, personal document or saved profile was recorded. |

The real web front end in the first movie is fed by a minimal offline fixture, not a live Overleaf session. The second recording uses the actual Qt/PDF rendering classes, not an HTML facsimile. Captions and pointer cues explain the steps. Neither recording has audio.

After unpacking a release archive, verify its file contents with:

```sh
python tools/release.py verify
```

To create the same source archive from an untampered tree with a compatible Python/zlib version:

```sh
python tools/release.py package ../superlyx-workbench-0.1.0-source.zip
```

Only manifest-listed files are included. Archive order, member timestamps and executable bits are fixed. The external checksum file authenticates against an independently obtained official digest; the embedded manifest by itself is not a signature. No live Overleaf writing, real credential, installer, font bundle, bundled dependency DLL, or unreviewed prebuilt application was required for these checks.
