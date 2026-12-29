# Changelog

## 1.2.81 - 2026-12-29

- Added environment-aware database connection logs: development identifies the selected database driver, while production logs only that the database connected.

## 1.2.8 - 2026-12-29

- Added optional MongoDB, PostgreSQL, and MySQL backend integrations with connection-string testing and retry/edit/skip setup.
- Hardened database setup so interruptions or setup errors preserve the generated project, and safely save supported connection strings without exposing credentials.
- Added generated database getters and verified connection cleanup for failed startup checks.

## 1.2.7 - 2026-12-01

- Guarded `hostEnabled` and `cliPorts` parsing in `scripts/dev.mjs` with `isMain` so importing helpers in tests does not parse the caller's CLI flags.
- Replaced hardcoded and random test port selection in `test/fixes.test.mjs`, `test/smoke.mjs`, and `test/version-manager.test.mjs` with cross-interface ephemeral free-port probing (`isPortFree`, `findConsecutiveFreePorts`, `getFreePort`, and port `0` bindings) for Windows CI reliability.

## 1.2.6 - 2026-12-01

- Guarded `signalChild` in `scripts/dev.mjs` to check `typeof child.kill === "function"` and fall back to `process.kill(child.pid, signal)` on Windows or custom child objects.
- Updated `checkRootExecution` in `scripts/version-manager.mjs` to rely on `typeof process.getuid === "function"` without a platform exclusion so mocked root checks work consistently on Windows.
- Hardened Windows test compatibility in `test/fixes.test.mjs` and `test/version-manager.test.mjs` with case-insensitive `buildTestEnv` overrides, Node-backed `setupFakePnpm` stubs, and Windows junction/shell fallbacks.

## 1.2.5 - 2026-11-24

- Consolidated client and server environment files into a single root `.env` and committed `.env.example` template; eliminated redundant client `.env.local` and server `.env` files.
- Renamed backend environment variables from `PORT`, `HOST`, and `CORS_ORIGIN` to `SERVER_PORT`, `SERVER_HOST`, and `SERVER_CORS_ORIGIN` across runner, checker, server templates, and smoke tests.
- Added common logging environment configuration (`SYSTEM_ENVIRONMENT`, `SYSTEM_LOG_LEVEL`, `SYSTEM_LOG_SIZE`, `SYSTEM_LOG_STORAGE`) with strict validation before runner child spawning or server startup.
- Introduced `scripts/lib/env.mjs` for root environment parsing, system configuration validation, and log size computation.
- Generated self-contained server environment modules (`src/config/env.{js,ts}`) loading the root `.env` via dotenv with identical validation to the runner.
- Added structured logging modules (`src/config/logger.{js,ts}`) with severity filtering and log rotation.
- Replaced `.dev.log` with `<SYSTEM_LOG_STORAGE>/logs/<dev|production>/dev.log` using a session start separator header and non-destructive terminal buffer clear.
- Added size-based log file rotation keeping the newest 5 rotated logs and deleting older ones.
- Filtered log rotation retention by process prefix (`dev` vs `server`), ensuring the dev runner and backend server never delete each other's rotated logs.
- Sorted rotated logs newest-first by file modification time (`mtimeMs`) with numeric suffix tiebreak before pruning older rotated files.
- Added rotation guard to only rotate when log size is greater than 0 and the active log file exists, avoiding empty rotations and spurious ENOENT errors.
- Implemented environment safety check (`checkEnvSafety`) in `scripts/check-project.mjs` enforcing strict `envPrefix: "VITE_"` and guarding against leakage of `SERVER_` and `SYSTEM_` variables into client code and build artifacts.
- Enhanced `checkEnvSafety` to verify that client Vite configuration includes `envDir` resolving to the project root.
- Updated `configureViteEnv` to print explicit manual configuration guidance for `envDir: ".."` and `envPrefix: "VITE_"` when the Vite config structure is unrecognized.
- Validated `SYSTEM_*` configuration in `checkEnvironmentAndHosting` using merged process environment to catch shell overrides.
- Supported updating environment variables with `export ` prefix in `updateEnvValue`.
- Hardened `updateEnvValue` with atomic writing (.tmp + rename), CRLF line ending preservation, and per-path write queue serialization.
- Logged "Shutting down..." on SIGINT/SIGTERM and "Server closed" in the server close callback in backend server templates.
- Server CORS origins default to `http://localhost:5173,http://127.0.0.1:5173` when `SERVER_CORS_ORIGIN` is unset.
- Normalized CLI binary line endings to LF to prevent shebang execution failures on Unix environments.
- Added clear one-line error output without stack traces in `scripts/install-info.mjs` when a workspace `package.json` is missing.
- Restored React Router login route nested within App layout routes.
- Removed legacy fallback reads (`PORT`, `HOST`, `CORS_ORIGIN`, server directory `.env`) ensuring single root `.env` contract.
- Serialized Error instances as `error.stack ?? error.message` in 500 error handlers and server logger.
- Hardened log rotation with numeric suffixes (`dev.YYYYMMDD-HHMMSS-N.log`) when matching rotated files exist.
- Enhanced `parseEnvContent` to strip `export ` prefixes, handle inline comments on unquoted values, and preserve hash symbols in quoted values.
- Refined `checkEnvSafety` dist scan using `path.relative` to check only configured `SERVER_*`/`SYSTEM_*` keys from root `.env`.
- Removed `VITE_PORT` from `.env.example`.
- Added automatic port availability checking at development runner startup for client (5173) and backend server (4000) ports.
- Prompted users interactively when a port is busy with options to enter a custom port, run on port+1 (or subsequent free ports), retry the current port, or quit.
- Displayed platform-specific commands to free up blocked ports (Linux `fuser -k` / `kill -9` or Windows PowerShell `Stop-Process` / CMD `taskkill`).
- Added root `start` script executing `scripts/dev.mjs` matching `dev` across generated project configurations.
- Configured `dev.mjs` to detect an explicit `server.port` in the client Vite config so projects (and tests) configuring a custom Vite port check and synchronize against that port instead of failing when 5173 is occupied.
- Ensured `dev.mjs` creates missing `.env` from `.env.example` before loading and validating `SYSTEM_*` configuration.
- Fixed `dev.mjs` port resolution edge cases (wrapping next port within 1-65535, distinguishing workspace port conflicts from OS busy ports, strict decimal port validation, clean quit cancellation error, and stdin EOF/SIGINT abort handling).
- Fixed `dev.mjs` warning log level tagging, redundant `VITE_PORT`/`SERVER_PORT` writes, `SERVER_CORS_ORIGIN` shell isolation for server children, and layout preservation on `[c]` screen clear.
- Hardened `check-project.mjs` against out-of-range `.env` ports, TypeScript `Cannot find module` diagnostics misclassified as missing tools, Vite config comments/array whitespace, and added server workspace TypeScript checking.
- Hardened generated server logger and shutdown handlers against circular metadata objects, duplicate `SIGINT`/`SIGTERM` shutdown calls, idle keep-alive socket hangs, and empty CORS origin items.
- Updated workspace script package-manager detection to recognize `pnpm-workspace.yaml`/`pnpm-lock.yaml` when invoked directly with Node.
- Fixed layout parity between Tailwind and plain CSS React Router templates (`Home` / `Login` active nav contrast, route card heading weight and code sizing, `.eyebrow` spacing, base typography, header wrapping, auth spacing, and mobile breakpoints).
- Fixed `dev.mjs` terminal layout rendering (`stacked` live updates bounded to terminal rows, skipping `side-by-side` below 80 columns, tab/CR/OSC/CSI line clipping, equal-width stacked banners, and terminal `resize` handling) and reduced I/O overhead with periodic log buffer compaction, cached IPv6 detection, and batched `.env` updates.
- Parallelized `check-project.mjs` phases and lint/typecheck commands, added support for hoisted `npm` workspace dependencies, scoped `tsc` execution per workspace, and corrected `npm run dev` guidance.
- Hardened cross-OS and single-package-manager support across CLI scaffolding, workspace scripts, and `version-manager.mjs` (`npm`-only/`pnpm`-only PATH and workspace fallback detection, macOS `lsof` kill hints, Windows process-tree signal cleanup, guarded `setRawMode`, Express `headersSent` guards, interactive `npm login` / `pnpm login` fallback during `vpublish`, and non-TTY `create-vite` handling).

## 1.2.4 - 2026-11-20

- Implemented robust `isMain` detection using realpathSync and resolve fallback across dev runner, feature toggle, version manager, health check, and template CLI scripts.
- Isolated version manager tests using temporary fixture directories via `VPUBLISH_ROOT`, completely avoiding modification of real repository files.
- Synchronized client port between `dev.mjs` and `check-project.mjs` by persisting `VITE_PORT` to the root `.env` on custom ports and resetting it to 5173 when no custom port is given.
- Added JSON 404 handler (`{ error: "Not Found" }`) to Express simple layout and unified Basic Node handler to return `{ error: "Not Found" }` across all layouts.
- Escaped regex metacharacters in key parameter for `updateEnvValue` in `scripts/dev.mjs`.
- Added warning for unrecognized arguments in `parsePortArgs` while properly ignoring `--host`.
- Hardened development lock `.dev.lock` against PID reuse using JSON metadata (`pid` and `createdAt`), stale process verification, and clear lock path messaging.
- Made smoke test Vite port patch resilient to config shapes by inserting `port: N` before `strictPort` and verifying valid syntax.
- Collapsed redundant script ternaries in `createBackend` within `bin/create-template.mjs`.
- Awaited child process close and preserved exit code in non-sync branch of `scripts/add-dependency.mjs` and `ADD_DEPENDENCY_TEMPLATE`.
- Updated `pnpm check` to report occupied ports as expected when `pnpm dev` is active.
- Clarified that `--js` and `--ts` flags apply only to the backend in smoke tests.
- Fixed changelog CRLF header duplication and preserved original line endings during version updates.
- Fixed health check script to exit 0 on warnings unless --strict is specified.
- Enhanced health check diagnostics for composite TypeScript builds (tsc -b) and skipped tool warnings.
- Replaced duplicate inline test logic with exported scripts and template generators.
- Improved port availability check across all network interfaces and exact CORS origin port validation.
- Enhanced dev runner client port regex with ANSI stripping and IPv6 address support.
- Synchronized add-dependency script template and added non-TTY workspace fallback.
- Added warning when router or icon flags are passed to non-React templates.
- Enforced strict boolean validation for CI environment variable in install guard.
- Added unit tests step to release workflow prior to smoke tests.

## 1.2.3 - 2026-11-19

- Added project health check command (`pnpm check` / `npm run check`) and diagnostic script (`scripts/check-project.mjs`) to verify workspaces, dependencies, port availability, environment/CORS alignment, network hosting, and code syntax/types with step-by-step fix suggestions and `--fix` support.
- Added dynamic custom port configuration for `pnpm dev` and `npm run dev` supporting backend aliases (`backend:5000`, `b:5000`, `server=5000`, `s=5000`), frontend aliases (`frontend:3000`, `client:3000`, `c:3000`, `f=3000`), and port pairs (`3000:5000`) with automatic environment synchronization for `VITE_API_URL` and `CORS_ORIGIN`.
- Added feature toggle commands (`turn-on`, `trun-on`, `tN` and `turn-off`, `trun-off`, `tO`) to switch features like `adD` / install guard on and off dynamically.
- Added modular feature manager `scripts/toggle-feature.mjs` with alias resolution (`adD`, `add-dependency`, `install`, `i`, `add`, `guard`, `install-mode`) and status reporting.
- Handled workspace root flags (`-w`, `-W`, `--workspace-root`) in `add-dependency` script to prevent duplicate argument errors.
- Fixed CLI update relaunch to target the exact new version instead of `@latest`, preventing pnpm and npm dlx/exec cache reuse of stale versions.
- Added a pre-publish changelog check in `pnpm vpublish` to verify an entry exists for the target version or prompt for changelog items.
- Extended `vpublish` to support passing changelog items non-interactively via `--changelog="<entry>"`.
- Raised pre-publish smoke validation timeout in version manager to 20 minutes with `VPUBLISH_TEST_TIMEOUT_MS` override.
- Replaced root node_modules symlinking in test suite with isolated fake binaries and minimal stubs.
- Fixed ReferenceError for file extensions in Express smoke tests.

## 1.2.2 - 2026-11-19

- Added `--install-mode=adD|plain|both` option and interactive prompt to choose dependency installation behavior.
- Added dependency synchronization when running `adD` with no package arguments.
- Fixed Express 5 server listen callback to prevent printing success message on startup errors.
- Fixed `--dry-run` in version manager to never write package files.
- Added full rollback on publish failure to restore original package files.
- Switched version manager command execution to cross-spawn for Windows compatibility and interactive 2FA/OTP publishing.
- Updated release workflow to derive dist-tag using version-manager and skip duplicate versions on npm.
- Added unit tests step to CI workflow.
- Mapped signal exit codes to 130 for SIGINT and 143 for SIGTERM in runner and dependency scripts.
- Guarded dev runner process signaling to avoid sending signals to terminated child processes.
- Excluded internal version-manager script from published package files.

## 1.2.1 - 2026-11-12

- Made the npm install-guard smoke check account for npm versions that skip the root preinstall lifecycle on direct package installs.
- Updated CI to install dependencies from the pnpm lockfile.
- Verified all 36 scaffold smoke-test scenarios pass on Linux and Windows.

## 1.2.0 - 2026-11-11

- Added non-interactive scaffold options and optional Git initialization.
- Added the npm/pnpm scaffold smoke-test matrix and GitHub Actions CI.
- Added graceful backend shutdown and JSON error handling.
- Preserved child-process colors in the combined development runner.
- Made the `h` shortcut update LAN API and CORS environment settings for both workspaces.
- Added a frontend backend-health control when a backend is scaffolded.
- Preserved completed projects when cancelling the Git prompt and restored ignored env files from examples.
- Loaded backend `.env` files with dotenv and corrected TypeScript basic-server commands.
- Restricted Vite to port 5173 and added explicit Axios and icon-library selections.
- Shared basic Node routing/CORS logic across layouts and added JSON Express module routes and 404s.
- Defaulted dependency installation to the client and aligned pnpm build approvals with CI.
- Added highlighted dependency and shortcut banners to `npm run dev` / `pnpm dev`.
- Added `g` to cycle combined, side-by-side, and stacked log layouts; moved the dependency reminder out of scaffolding output.
- Replaced framed log panels with headings and simple dividers.
- Retained full development logs for the runner session across layout changes and app restarts.
- Recorded each development session in a root `.dev.log`, cleared at startup and used to redraw alternate log layouts.
- Cleaned up incomplete scaffolds on interruption and kept Vite config-shape mismatches non-fatal.
- Added bounded log replay, missing-env-template fallback, and consistent specific-origin CORS variation.
- Kept backend status controls development-only and documented strict-port and `--yes` update-check behavior.
- Expanded smoke checks for generated feature installs, CORS variation, and both pnpm build-approval keys.
- Changed the `c` development shortcut to clear the terminal and the current `.dev.log` contents.
- Added stricter CLI option validation, safe scaffold cancellation, install retry guidance, and Git-worktree detection.
- Added backend host binding and environment resets for reliable local and network hosting; protected active development logs with a runner lock.
- Expanded smoke coverage for frontend templates, fresh installs, CLI argument errors, and React lint scripts.
- Added bounded CI runs and release checks, smoke validation, pnpm version alignment, and npm provenance publishing.
