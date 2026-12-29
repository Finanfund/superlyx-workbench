# Building the public source edition

## Standalone demonstration (no dependency install)

Use Node.js 22 or newer; run `node examples/demo-server.mjs` from the root. Open the loopback URL printed to the terminal. The sample transport supplies fixed input and refuses remote or destructive operations. A selection is a local browser draft and is intentionally not published.

## Workbench (full local service)

From `workbench/`, run:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run check
```

The lockfile pins the dependency graph; the packages are not vendored. For the real service (as opposed to the offline fixture), use a clean directory for `WORKBENCH_RUNTIME_ROOT`, a separate `WORKBENCH_LYX_USER_ROOT`, and set `WORKBENCH_LYX_EXE` to the absolute path of **your own matching SuperLyX build**. Set `SUPERLYX_MODE=1` and `WORKBENCH_PORT=0` for a loopback ephemeral port. Then run `npm start`. Service state is written only to the chosen runtime; use the native dashboard launcher/session entry flow for authenticated local access. Ctrl+C stops the standalone service. No credentials are included. Live Git synchronization requires an account with Git access, an explicitly imported project, and user-supplied authorization; it was **not** tested against a real account for this release. The managed-browser bridge and remote-cluster server are not shipped.

## Native editor (Windows x64)

Install Visual Studio 2022 with Desktop development with C++, the Windows SDK and CMake; install Python and a matching Qt 6.8.3 MSVC x64 kit. The upstream Windows dependency layout is described in [LyX Windows build notes](../lyx/INSTALL.Win32) and [CMake instructions](../lyx/INSTALL.cmake). Use matching development libraries (including the LyX Windows dependencies) from your own trusted sources. The root below is the folder containing the Qt `bin/` and `lib/` subfolders; the other root is the folder containing the Windows dependency bundle. These must not point to a personal profile.

```powershell
.\scripts\Build-Editor.ps1 -QtRoot 'D:\sdk\qt-msvc64' -DependencyRoot 'D:\sdk\lyx-win-deps' -Parallel 2
```

To generate only the CMake project, pass `-ConfigureOnly`. To keep the source directory pristine, provide `-BuildDirectory` and `-InstallDirectory` outside the checkout. The script builds the `LyX` and `tex2lyx` Release targets; it does not silently copy an existing user installation. Building the editor is significantly slower than running the standalone demo. Keep the console logs outside published artifacts.

Runtime assembly and TeX/PDF export are separate from compiling an editor executable. A runnable installation also needs the matching Qt plugins and DLLs, LyX resources, an appropriate TeX installation and, for full math rendering, compatible fonts. Use your own licensed runtime, follow LyX's install documentation, and keep SDKs and licenses separate. This release intentionally does not provide a single-machine bootstrap installer, a commercial Qt runtime, language-model profiles, font binaries, optional external tool jars, or bundled upstream manuals. Do not copy any entire pre-existing runtime/profile directory as a shortcut. For a private installation that activates the integrated Windows launcher, its own `bin/superlyx-install.json` contains only the marker `{"schemaVersion":1}`; the adjacent installation needs the configured Resources and matching tools. Node used by the native launcher belongs under an individually provisioned `runtime/node.exe` with the original Node license. The Workbench source lives in the sibling `workbench/` directory. With no marker, the executable follows the normal LyX path; use explicit separate user/library directories when testing.

## Independent native PDF reader

Install Qt 6.8.3 x64 with **Widgets, Pdf and PrintSupport**, qpdf 12.4.2 development files, MSVC 2022 and CMake 3.21+. From the source root:

```powershell
cmake -S pdf-reader -B build/reader -G "Visual Studio 17 2022" -A x64 "-DCMAKE_PREFIX_PATH=D:/sdk/qt-msvc64;D:/sdk/qpdf" -DBUILD_TESTING=ON
cmake --build build/reader --config Release --parallel 2
ctest --test-dir build/reader -C Release --output-on-failure
```

On Windows, your Qt and qpdf DLL directories need to be on PATH for tests/running; Qt also needs its platform plugins. With those supplied, open `examples/decay-note/decay-study.pdf` in `build/reader/Release/SuperLyXPdfReader.exe`. A distributor of a combined binary must separately review the Qt/PDFium, qpdf, C++ runtime and other dependency terms; this repository ships no SDK or compiled application.

See [release scope and licenses](THIRD_PARTY.md) and [what was tested](VERIFICATION.md).
