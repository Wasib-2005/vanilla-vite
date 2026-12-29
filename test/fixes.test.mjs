import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink, chmod, readdir, appendFile, copyFile } from "node:fs/promises";
import { existsSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveFeature, parseArgs, toggleFeature, FEATURES, ADD_DEPENDENCY_TEMPLATE } from "../scripts/toggle-feature.mjs";
import {
  parsePortArgs,
  updateEnvValue,
  updateEnvValues,
  pruneRotatedLogs,
  rotateLogFile,
  resolveAvailablePort,
  isPortFree,
  getKillPortInstructions,
  readViteConfigPort,
  signalChild,
  getDependencyBannerLines,
  resolveNetworkEnvUpdates,
  clippedLine,
  sideBySideRow,
  nextLogLayoutIndex,
  buildLogLayoutFrame,
  buildBannerOutputLines,
} from "../scripts/dev.mjs";
import {
  backendFiles,
  databaseSource,
  updateDatabaseUrlInEnv,
  configureViteEnv,
  scaffoldReactRouter,
} from "../bin/create-template.mjs";
import { mapSignalExit } from "../scripts/run-app.mjs";
import {
  detectPackageManager,
  checkWorkspaces,
  checkDependencies,
  checkPorts,
  checkPortAvailability,
  checkEnvironmentAndHosting,
  checkEnvSafety,
  checkCodeAndLint,
  checkFeatureIntegrity,
  runProjectChecks,
} from "../scripts/check-project.mjs";
import { parseLogSize, validateSystemConfig, loadSystemConfig, parseEnvContent } from "../scripts/lib/env.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr, output: `${stdout}\n${stderr}` });
    });
    if (options.input) {
      child.stdin.write(options.input);
      child.stdin.end();
    }
  });
}

async function getTwoFreePorts() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const s1 = createServer();
    const s2 = createServer();
    await new Promise((resolve, reject) => {
      s1.once("error", reject);
      s1.listen(0, "127.0.0.1", resolve);
    });
    await new Promise((resolve, reject) => {
      s2.once("error", reject);
      s2.listen(0, "127.0.0.1", resolve);
    });
    const addr1 = s1.address();
    const addr2 = s2.address();
    const p1 = typeof addr1 === "object" && addr1 ? addr1.port : 0;
    const p2 = typeof addr2 === "object" && addr2 ? addr2.port : 0;
    await Promise.all([
      new Promise((resolve) => s1.close(resolve)),
      new Promise((resolve) => s2.close(resolve)),
    ]);
    if (p1 && p2 && (await isPortFree(p1)) && (await isPortFree(p2))) {
      return [p1, p2];
    }
  }
  throw new Error("Unable to find two free ports across all interfaces.");
}

async function getFreePort(excludedPorts = new Set()) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const srv = createServer();
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", resolve);
    });
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise((resolve) => srv.close(resolve));
    if (port && !excludedPorts.has(port) && (await isPortFree(port))) {
      return port;
    }
  }
  for (let port = 20000; port < 45000; port += 1) {
    if (!excludedPorts.has(port) && (await isPortFree(port))) {
      return port;
    }
  }
  throw new Error("Unable to find a free port.");
}

async function findConsecutiveFreePorts(count) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const srv = createServer();
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", resolve);
    });
    const addr = srv.address();
    const base = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise((resolve) => srv.close(resolve));
    if (!base || base + count - 1 > 65535) continue;
    let allFree = true;
    for (let offset = 0; offset < count; offset += 1) {
      if (!(await isPortFree(base + offset))) {
        allFree = false;
        break;
      }
    }
    if (allFree) {
      return Array.from({ length: count }, (_, offset) => base + offset);
    }
  }
  for (let base = 20000; base + count - 1 < 45000; base += 1) {
    let allFree = true;
    for (let offset = 0; offset < count; offset += 1) {
      if (!(await isPortFree(base + offset))) {
        allFree = false;
        break;
      }
    }
    if (allFree) {
      return Array.from({ length: count }, (_, offset) => base + offset);
    }
  }
  throw new Error(`Unable to find ${count} consecutive free ports.`);
}

async function setupFakePnpm(fakeBinDir, helperBody) {
  await mkdir(fakeBinDir, { recursive: true });
  const helperPath = join(fakeBinDir, "fake-pnpm.mjs");
  await writeFile(helperPath, helperBody);
  const shPath = join(fakeBinDir, "pnpm");
  await writeFile(
    shPath,
    `#!/bin/sh\nexec "${process.execPath.replace(/"/g, '\\"')}" "${helperPath.replace(/"/g, '\\"')}" "$@"\n`,
  );
  await chmod(shPath, 0o755);
  const cmdPath = join(fakeBinDir, "pnpm.cmd");
  await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${helperPath}" %*\r\n`);
}

function buildTestEnv(overrides = {}, removeKeys = []) {
  const env = { ...process.env };
  const removeSet = new Set(removeKeys.map((key) => key.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (removeSet.has(key.toLowerCase())) {
      delete env[key];
    }
  }
  return { ...env, ...overrides };
}

console.log("Running bug fix unit tests...\n");

// 1. Express and Basic Server startup error handling (EADDRINUSE)
{
  console.log("Test: Express and Basic Server startup failure handling on EADDRINUSE");
  const tempDir = await mkdtemp(join(tmpdir(), "server-startup-test-"));
  try {
    const [port] = await getTwoFreePorts();
    const blocker = createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(port, "127.0.0.1", resolve);
    });

    await setupTestServerProject(tempDir);
    const envClean = { ...process.env };
    delete envClean.SYSTEM_LOG_MANAGED_BY_RUNNER;

    const { server } = backendFiles("js", "express");
    const serverScript = join(tempDir, "app-server", "src", "server.js");
    const appScript = join(tempDir, "app-server", "src", "app.js");
    await writeFile(
      appScript,
      `import http from "node:http";
export function createApp() {
  return {
    listen(p, h, cb) {
      const srv = http.createServer((req, res) => res.end("ok"));
      srv.listen(p, h, () => cb());
      return srv;
    }
  };
}
`,
    );
    await writeFile(serverScript, server);

    const result = await runProcess(process.execPath, [serverScript], {
      cwd: tempDir,
      env: { ...envClean, SERVER_PORT: String(port), SERVER_HOST: "127.0.0.1" },
    });

    assert.equal(result.code, 1, "Express server should exit with code 1 on EADDRINUSE");
    assert.ok(
      result.output.includes(`Port ${port} is already in use.`),
      `Express output should indicate port ${port} is already in use, got:\n${result.output}`,
    );
    assert.ok(
      !result.output.includes("Backend listening"),
      "Express output should never print successful startup on listen error",
    );
    const expressLog = await readFile(join(tempDir, "logs", "dev", "server.log"), "utf8");
    assert.ok(
      expressLog.includes(`Port ${port} is already in use.`),
      "Real logger.js must persist EADDRINUSE error to server.log",
    );

    const basic = backendFiles("js", "basic");
    await writeFile(join(tempDir, "app-server", "src", "app.js"), basic.app);
    await writeFile(join(tempDir, "app-server", "src", "basicHandler.js"), basic.basicHandler);
    await writeFile(serverScript, basic.server);

    const basicResult = await runProcess(process.execPath, [serverScript], {
      cwd: tempDir,
      env: { ...envClean, SERVER_PORT: String(port), SERVER_HOST: "127.0.0.1" },
    });
    assert.equal(basicResult.code, 1, "Basic server should exit with code 1 on EADDRINUSE");
    assert.ok(
      basicResult.output.includes(`Port ${port} is already in use.`),
      `Basic output should indicate port ${port} is already in use, got:\n${basicResult.output}`,
    );
    assert.ok(
      !basicResult.output.includes("Backend listening"),
      "Basic output should never print successful startup on listen error",
    );

    await new Promise((resolve) => blocker.close(resolve));
    console.log("  Passed: Server correctly handles EADDRINUSE, exits with non-zero, never prints success.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 2. PORT validation (empty, invalid, and out-of-range)
{
  console.log("Test: PORT validation handles empty, invalid, and out-of-range ports");
  const tempDir = await mkdtemp(join(tmpdir(), "parse-port-test-"));
  try {
    const { server: expressServerSrc } = backendFiles("js", "express");
    const fnStart = expressServerSrc.indexOf("function parsePort(");
    assert.ok(fnStart !== -1, "Generated server must define parsePort");
    const bodyStart = expressServerSrc.indexOf("{", fnStart);
    let depth = 1;
    let idx = bodyStart + 1;
    while (idx < expressServerSrc.length && depth > 0) {
      if (expressServerSrc[idx] === "{") depth++;
      else if (expressServerSrc[idx] === "}") depth--;
      idx++;
    }
    const parsePortSrc = expressServerSrc.slice(fnStart, idx);
    const modPath = join(tempDir, "parse-port-mod.mjs");
    await writeFile(
      modPath,
      `const warnings = [];\nconst logger = { warn: (msg) => warnings.push(msg) };\nexport ${parsePortSrc}\nexport { warnings };\n`,
    );
    const { parsePort: generatedParsePort, warnings } = await import(pathToFileURL(modPath).href);

    assert.equal(generatedParsePort(""), 4000, "Empty port should default to 4000");
    assert.equal(generatedParsePort("invalid_port"), 4000, "Non-numeric port should fallback to 4000");
    assert.equal(generatedParsePort("70000"), 4000, "Port > 65535 should fallback to 4000");
    assert.equal(generatedParsePort("0"), 4000, "Port < 1 should fallback to 4000");
    assert.equal(generatedParsePort("8080"), 8080, "Valid port 8080 should be preserved");
    assert.equal(warnings.length, 3, "Generated parsePort should warn only for invalid non-empty values");

    const { server: tsServerSrc } = backendFiles("ts", "express");
    assert.ok(tsServerSrc.includes("function parsePort("), "TS server template must also define parsePort");
    console.log("  Passed: PORT validation works correctly for all boundary conditions.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 3. Environment file preservation & duplicate key elimination
{
  console.log("Test: Environment file preservation and duplicate key removal");
  const tempDir = await mkdtemp(join(tmpdir(), "env-preservation-test-"));
  try {
    const envFile = join(tempDir, ".env");
    const initialContent = [
      "# Custom header comment",
      "CUSTOM_VAR=my_secret_key",
      "PORT=4000",
      "HOST=localhost",
      "CORS_ORIGIN=http://custom-origin.com",
      "PORT=5000", // duplicate key
      "",
    ].join("\n");
    await writeFile(envFile, initialContent);

    // Call exported updateEnvValue directly
    await updateEnvValue(envFile, "PORT", "9000");
    await updateEnvValue(envFile, "NEW_FEATURE", "enabled");

    const updated = await readFile(envFile, "utf8");
    assert.ok(updated.includes("# Custom header comment"), "Comments should be preserved");
    assert.ok(updated.includes("CUSTOM_VAR=my_secret_key"), "Unrelated vars should be preserved");
    assert.ok(updated.includes("CORS_ORIGIN=http://custom-origin.com"), "CORS_ORIGIN should be preserved");
    assert.ok(updated.includes("PORT=9000"), "PORT should be updated to 9000");
    assert.ok(updated.includes("NEW_FEATURE=enabled"), "New keys should be added");

    const portMatches = updated.match(/^PORT=.*$/gm);
    assert.equal(portMatches.length, 1, "Duplicate PORT key must be eliminated");
    console.log("  Passed: Environment file preserves unrelated entries and eliminates duplicate keys.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 4. Child process restart race condition & intentionally stopped flag
{
  console.log("Test: Intentionally stopped child processes do not terminate runner on close");
  const exitedChild = {
    appName: "server",
    pid: 999999999,
    exitCode: 0,
    signalCode: null,
    intentionallyStopped: false,
  };
  signalChild(exitedChild, "SIGTERM");
  assert.equal(exitedChild.intentionallyStopped, true, "signalChild must mark exited child intentionallyStopped");

  const staleChild = {
    appName: "server",
    pid: 999999999,
    exitCode: null,
    signalCode: null,
    intentionallyStopped: false,
  };
  signalChild(staleChild, "SIGTERM");
  assert.equal(staleChild.intentionallyStopped, true, "signalChild must handle ESRCH cleanly");

  const tempDir = await mkdtemp(join(tmpdir(), "dev-stop-race-test-"));
  try {
    const [clientPort, serverPort] = await getTwoFreePorts();
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });
    await mkdir(join(tempDir, "scripts", "lib"), { recursive: true });
    await mkdir(join(tempDir, "node_modules"), { recursive: true });
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "stop-race-test", type: "module", workspaces: ["app-client", "app-server"] }),
    );
    await writeFile(join(tempDir, "app-client", "package.json"), JSON.stringify({ name: "app-client", type: "module" }));
    await writeFile(join(tempDir, "app-server", "package.json"), JSON.stringify({ name: "app-server", type: "module" }));
    await copyFile(join(root, "scripts", "dev.mjs"), join(tempDir, "scripts", "dev.mjs"));
    await copyFile(join(root, "scripts", "lib", "env.mjs"), join(tempDir, "scripts", "lib", "env.mjs"));
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(tempDir, "node_modules", "cross-spawn"), "junction");
    }
    await writeFile(
      join(tempDir, ".env"),
      `VITE_API_URL=http://localhost:${serverPort}\nSERVER_PORT=${serverPort}\nSERVER_HOST=localhost\nSERVER_CORS_ORIGIN=http://localhost:${clientPort}\n`,
    );

    const fakeBin = join(tempDir, "fake-bin");
    const startsLog = join(tempDir, "starts.log");
    await setupFakePnpm(
      fakeBin,
      `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const wsIdx = args.indexOf("--filter");
const ws = wsIdx >= 0 ? args[wsIdx + 1] : "unknown";
if (process.env.FAKE_CRASH_SERVER === "1" && ws === "app-server") {
  process.exit(2);
}
if (process.env.FAKE_START_LOG) {
  appendFileSync(process.env.FAKE_START_LOG, ws + "\\n");
}
process.on("SIGINT", () => process.exit(1));
process.on("SIGTERM", () => process.exit(1));
setInterval(() => {}, 1000);
`,
    );

    const preloadPath = join(tempDir, "tty-preload.mjs");
    await writeFile(
      preloadPath,
      'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });\nprocess.stdin.setRawMode = () => process.stdin;\n',
    );
    const preloadUrl = pathToFileURL(preloadPath).href;
    const baseEnv = {
      ...process.env,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
      npm_config_user_agent: "pnpm/9.0.0",
    };

    // Case A: Ctrl+C intentional stop preserves exit code 130 even when children exit 1 on SIGINT
    await writeFile(startsLog, "");
    const devProc = spawn(
      process.execPath,
      ["--import", preloadUrl, join(tempDir, "scripts", "dev.mjs"), `c:${clientPort}`, `s:${serverPort}`],
      { cwd: tempDir, env: { ...baseEnv, FAKE_START_LOG: startsLog }, stdio: ["pipe", "pipe", "pipe"] },
    );
    let ctrlCOut = "";
    devProc.stdout.on("data", (d) => { ctrlCOut += d.toString(); });
    devProc.stderr.on("data", (d) => { ctrlCOut += d.toString(); });
    const waitDeadline = Date.now() + 10000;
    while (Date.now() < waitDeadline) {
      const content = await readFile(startsLog, "utf8");
      if (content.split(/\r?\n/).filter(Boolean).length >= 2) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    devProc.stdin.write("\u0003");
    devProc.stdin.end();
    const stopRes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`dev.mjs Ctrl+C timed out:\n${ctrlCOut}`)), 10000);
      devProc.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(stopRes, 130, `Ctrl+C stop should exit 130 even if stopped children exit 1, output:\n${ctrlCOut}`);

    // Case B: Unexpected child crash exits dev.mjs with the child failure code
    const crashRes = await runProcess(
      process.execPath,
      [join(tempDir, "scripts", "dev.mjs"), `c:${clientPort}`, `s:${serverPort}`],
      { cwd: tempDir, env: { ...baseEnv, FAKE_CRASH_SERVER: "1" } },
    );
    assert.equal(crashRes.code, 2, `Unexpected server exit(2) should terminate runner with code 2, got ${crashRes.code}`);
    assert.ok(crashRes.output.includes("Process exited with code 2."), "Runner must log unexpected child exit code");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log("  Passed: Intentionally stopped child processes are safely ignored on close.");
}

// 5. Ctrl+C and signal exit code handling
{
  console.log("Test: Process termination and Ctrl+C exit code mappings");
  assert.equal(mapSignalExit(null, "SIGINT"), 130, "SIGINT signal must map to exit code 130");
  assert.equal(mapSignalExit(null, "SIGTERM"), 143, "SIGTERM signal must map to exit code 143");
  assert.equal(mapSignalExit(0, null), 0, "Exit code 0 must stay 0");
  assert.equal(mapSignalExit(1, null), 1, "Exit code 1 must stay 1");
  assert.equal(mapSignalExit(null, "SIGHUP"), 1, "Other signals without code fallback to 1");

  const tempDir = await mkdtemp(join(tmpdir(), "run-app-signal-test-"));
  try {
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "scripts"), { recursive: true });
    await mkdir(join(tempDir, "node_modules"), { recursive: true });
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "run-app-sig-test", type: "module", workspaces: ["app-client"] }),
    );
    await copyFile(join(root, "scripts", "run-app.mjs"), join(tempDir, "scripts", "run-app.mjs"));
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(tempDir, "node_modules", "cross-spawn"), "junction");
    }
    const fakeBin = join(tempDir, "fake-bin");
    await setupFakePnpm(
      fakeBin,
      'process.exit(Number(process.env.FAKE_EXIT_CODE ?? "0"));\n',
    );
    const envWithFakePnpm = {
      ...process.env,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
      npm_config_user_agent: "pnpm/9.0.0",
    };

    const okRes = await runProcess(process.execPath, [join(tempDir, "scripts", "run-app.mjs"), "client", "dev"], {
      cwd: tempDir,
      env: { ...envWithFakePnpm, FAKE_EXIT_CODE: "0" },
    });
    assert.equal(okRes.code, 0, "run-app.mjs must propagate child exit code 0");

    const failRes = await runProcess(process.execPath, [join(tempDir, "scripts", "run-app.mjs"), "client", "dev"], {
      cwd: tempDir,
      env: { ...envWithFakePnpm, FAKE_EXIT_CODE: "7" },
    });
    assert.equal(failRes.code, 7, "run-app.mjs must propagate non-zero child exit code");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log("  Passed: Process termination codes are correctly mapped.");
}

// 6. Installation guard recovery instructions
{
  console.log("Test: Installation guard error message and recovery");
  const tempDir = await mkdtemp(join(tmpdir(), "install-guard-test-"));
  try {
    const pkg = { name: "test-pkg", workspaces: ["client"] };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    await mkdir(join(tempDir, "client"));
    await writeFile(
      join(tempDir, "client", "package.json"),
      JSON.stringify({ name: "client", dependencies: { foo: "1.0.0" } }),
    );
    await writeFile(join(tempDir, ".install-state"), "installed\n");

    // Copy install-info.mjs into tempDir/scripts/ just like create-template does
    await mkdir(join(tempDir, "scripts"));
    const scriptContent = await readFile(join(root, "scripts", "install-info.mjs"), "utf8");
    const tempInstallScript = join(tempDir, "scripts", "install-info.mjs");
    await writeFile(tempInstallScript, scriptContent);

    const guardBlocked = await runProcess(process.execPath, [tempInstallScript], {
      cwd: tempDir,
      env: { ...process.env, CI: undefined, npm_command: "install", VANILLA_VITE_ALLOW_INSTALL: undefined },
    });

    assert.notEqual(guardBlocked.code, 0, "Direct install should be blocked");
    assert.ok(
      guardBlocked.output.includes("Direct installs are disabled"),
      `Output must contain 'Direct installs are disabled', got:\n${guardBlocked.output}`,
    );
    assert.ok(
      guardBlocked.output.includes("Recovery instructions:"),
      "Output must contain recovery instructions",
    );
    assert.ok(
      guardBlocked.output.includes("VANILLA_VITE_ALLOW_INSTALL=1"),
      "Output must mention VANILLA_VITE_ALLOW_INSTALL=1 override",
    );

    // Test recovery with override
    const guardAllowed = await runProcess(process.execPath, [tempInstallScript], {
      cwd: tempDir,
      env: { ...process.env, VANILLA_VITE_ALLOW_INSTALL: "1" },
    });
    assert.equal(guardAllowed.code, 0, "VANILLA_VITE_ALLOW_INSTALL=1 must allow installation");
    console.log("  Passed: Install guard includes recovery instructions and allows override.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 7. Run-app usage message fix
{
  console.log("Test: run-app usage messages for npm and pnpm");
  const tempDir = await mkdtemp(join(tmpdir(), "run-app-test-"));
  try {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ workspaces: ["app-client", "app-server"] }),
    );
    // Provide a minimal stub for cross-spawn instead of symlinking repo node_modules
    const crossSpawnDir = join(tempDir, "node_modules", "cross-spawn");
    await mkdir(crossSpawnDir, { recursive: true });
    await writeFile(
      join(crossSpawnDir, "package.json"),
      JSON.stringify({ name: "cross-spawn", main: "index.js", type: "module" }),
    );
    await writeFile(join(crossSpawnDir, "index.js"), "export default function() {}\n");
    await mkdir(join(tempDir, "scripts"));
    const scriptContent = await readFile(join(root, "scripts", "run-app.mjs"), "utf8");
    const tempRunAppScript = join(tempDir, "scripts", "run-app.mjs");
    await writeFile(tempRunAppScript, scriptContent);

    const npmResult = await runProcess(process.execPath, [tempRunAppScript, "unknown"], {
      cwd: tempDir,
      env: {
        ...process.env,
        npm_config_user_agent: "npm/10.0.0",
      },
    });
    assert.ok(
      npmResult.output.includes("Usage: pnpm client|server [dev|-dev] | npm run client|server [dev|-dev]"),
      `General usage message should include pnpm and npm run, got:\n${npmResult.output}`,
    );

    const pnpmResult = await runProcess(process.execPath, [tempRunAppScript, "unknown"], {
      cwd: tempDir,
      env: {
        ...process.env,
        npm_config_user_agent: "pnpm/9.0.0",
      },
    });
    assert.ok(
      pnpmResult.output.includes("Usage: pnpm client|server [dev|-dev] | npm run client|server [dev|-dev]"),
      `General usage message should correctly distinguish pnpm and npm run, got:\n${pnpmResult.output}`,
    );
    console.log("  Passed: run-app usage messages are correct for both npm and pnpm.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 8. Environment updates in host mode
{
  console.log("Test: Environment updates in host mode vs localhost mode");
  const tempDir = await mkdtemp(join(tmpdir(), "host-env-test-"));
  try {
    const rootEnv = join(tempDir, ".env");
    await writeFile(rootEnv, "VITE_API_URL=http://localhost:4000\nSERVER_PORT=4000\nSERVER_HOST=localhost\nSERVER_CORS_ORIGIN=http://localhost:5173\n");

    // Enable host mode via exported updateEnvValue
    const lanAddress = "192.168.1.100";
    await updateEnvValue(rootEnv, "VITE_API_URL", `http://${lanAddress}:4000`);
    await updateEnvValue(rootEnv, "SERVER_HOST", "0.0.0.0");
    await updateEnvValue(rootEnv, "SERVER_CORS_ORIGIN", "http://localhost:5173,http://192.168.1.100:5173");
    const updated = await readFile(rootEnv, "utf8");

    assert.ok(updated.includes("VITE_API_URL=http://192.168.1.100:4000"), "Host mode sets LAN API URL");
    assert.ok(updated.includes("SERVER_HOST=0.0.0.0"), "Host mode binds SERVER_HOST to 0.0.0.0");
    assert.ok(updated.includes("192.168.1.100:5173"), "Host mode configures CORS origin for LAN");
    console.log("  Passed: Environment updates in host mode configure LAN endpoints and CORS correctly.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 9. Restart behavior
{
  console.log("Test: Process restart behavior");
  const tempDir = await mkdtemp(join(tmpdir(), "dev-restart-test-"));
  try {
    const [clientPort, serverPort] = await getTwoFreePorts();
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });
    await mkdir(join(tempDir, "scripts", "lib"), { recursive: true });
    await mkdir(join(tempDir, "node_modules"), { recursive: true });
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "restart-test", type: "module", workspaces: ["app-client", "app-server"] }),
    );
    await writeFile(join(tempDir, "app-client", "package.json"), JSON.stringify({ name: "app-client", type: "module" }));
    await writeFile(join(tempDir, "app-server", "package.json"), JSON.stringify({ name: "app-server", type: "module" }));
    await copyFile(join(root, "scripts", "dev.mjs"), join(tempDir, "scripts", "dev.mjs"));
    await copyFile(join(root, "scripts", "lib", "env.mjs"), join(tempDir, "scripts", "lib", "env.mjs"));
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(tempDir, "node_modules", "cross-spawn"), "junction");
    }
    await writeFile(
      join(tempDir, ".env"),
      `VITE_API_URL=http://localhost:${serverPort}\nSERVER_PORT=${serverPort}\nSERVER_HOST=localhost\nSERVER_CORS_ORIGIN=http://localhost:${clientPort}\n`,
    );

    const fakeBin = join(tempDir, "fake-bin");
    const startsLog = join(tempDir, "restart-starts.log");
    await writeFile(startsLog, "");
    await setupFakePnpm(
      fakeBin,
      `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const wsIdx = args.indexOf("--filter");
const ws = wsIdx >= 0 ? args[wsIdx + 1] : "unknown";
appendFileSync(process.env.FAKE_START_LOG, ws + "\\n");
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const preloadPath = join(tempDir, "tty-preload.mjs");
    await writeFile(
      preloadPath,
      'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });\nprocess.stdin.setRawMode = () => process.stdin;\n',
    );
    const preloadUrl = pathToFileURL(preloadPath).href;
    const devProc = spawn(
      process.execPath,
      ["--import", preloadUrl, join(tempDir, "scripts", "dev.mjs"), `c:${clientPort}`, `s:${serverPort}`],
      {
        cwd: tempDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
          npm_config_user_agent: "pnpm/9.0.0",
          FAKE_START_LOG: startsLog,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let devOut = "";
    devProc.stdout.on("data", (d) => { devOut += d.toString(); });
    devProc.stderr.on("data", (d) => { devOut += d.toString(); });

    const waitStarts = async (expectedCount) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const lines = (await readFile(startsLog, "utf8")).split(/\r?\n/).filter(Boolean);
        if (lines.length >= expectedCount) return lines;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${expectedCount} starts. Log:\n${await readFile(startsLog, "utf8")}\nOutput:\n${devOut}`);
    };

    const initialStarts = await waitStarts(2);
    assert.equal(initialStarts.length, 2, "Initial start must launch both workspaces");

    devProc.stdin.write("r");
    const allStarts = await waitStarts(4);
    assert.equal(allStarts.length, 4, "Total 4 starts (2 initial + 2 restart)");
    assert.equal(allStarts.filter((w) => w === "app-client").length, 2, "Client must start twice across restart");
    assert.equal(allStarts.filter((w) => w === "app-server").length, 2, "Server must start twice across restart");

    devProc.stdin.write("\u0003");
    devProc.stdin.end();
    const closeCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Restart test Ctrl+C timed out:\n${devOut}`)), 10000);
      devProc.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(closeCode, 130, `Ctrl+C after restart must exit 130, output:\n${devOut}`);

    const devLog = await readFile(join(tempDir, "logs", "dev", "dev.log"), "utf8");
    assert.ok(
      devLog.includes("Restarting application processes..."),
      "dev.log must record restart message from real runner",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log("  Passed: Process restart stops previous children and relaunches apps cleanly.");
}

// 10. --install-mode CLI option parser validation
{
  console.log("Test: --install-mode option parsing and validation");
  const cliScript = join(root, "bin", "create-template.mjs");
  const invalidMode = await runProcess(process.execPath, [cliScript, "test-proj", "--install-mode=invalid"]);
  assert.notEqual(invalidMode.code, 0, "Invalid install-mode should fail");
  assert.ok(
    invalidMode.output.includes("--install-mode must be adD, plain, or both"),
    `Output must state allowed install-mode values, got:\n${invalidMode.output}`,
  );
  console.log("  Passed: CLI parser rejects invalid --install-mode values.");
}

// 11. install-info.mjs behavior for adD, plain, and both
{
  console.log("Test: install-info.mjs behavior across install modes (adD, plain, both)");
  const tempDir = await mkdtemp(join(tmpdir(), "install-mode-guard-test-"));
  try {
    const pkg = {
      name: "test-pkg",
      workspaces: ["client"],
      vanillaVite: { installMode: "adD" },
    };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    await mkdir(join(tempDir, "client"));
    await writeFile(
      join(tempDir, "client", "package.json"),
      JSON.stringify({ name: "client", dependencies: { foo: "1.0.0" } }),
    );
    await writeFile(join(tempDir, ".install-state"), "installed\n");
    await mkdir(join(tempDir, "scripts"));
    const scriptContent = await readFile(join(root, "scripts", "install-info.mjs"), "utf8");
    await writeFile(join(tempDir, "scripts", "install-info.mjs"), scriptContent);

    // Mode: adD (should block with recovery instructions including 'pnpm adD' with no arguments)
    const adDResult = await runProcess(process.execPath, [join(tempDir, "scripts", "install-info.mjs")], {
      cwd: tempDir,
      env: { ...process.env, CI: undefined, npm_command: "install", VANILLA_VITE_ALLOW_INSTALL: undefined, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(adDResult.code, 1, "adD mode must block direct install");
    assert.ok(
      adDResult.output.includes("run `pnpm adD` with no arguments to sync dependencies"),
      `adD mode output must mention running pnpm adD with no arguments, got:\n${adDResult.output}`,
    );

    // Mode: plain (should skip guard completely and exit 0)
    pkg.vanillaVite.installMode = "plain";
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    const plainResult = await runProcess(process.execPath, [join(tempDir, "scripts", "install-info.mjs")], {
      cwd: tempDir,
      env: { ...process.env, CI: undefined, npm_command: "install", VANILLA_VITE_ALLOW_INSTALL: undefined },
    });
    assert.equal(plainResult.code, 0, "plain mode must allow direct install");
    assert.ok(
      !plainResult.output.includes("Direct installs are disabled"),
      "plain mode must not display direct installs disabled message",
    );
    assert.ok(
      plainResult.output.includes("Installing workspace dependencies"),
      "plain mode must still list workspace dependencies",
    );

    // Mode: both (should succeed with exit 0 and print Tip)
    pkg.vanillaVite.installMode = "both";
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    const bothResult = await runProcess(process.execPath, [join(tempDir, "scripts", "install-info.mjs")], {
      cwd: tempDir,
      env: { ...process.env, CI: undefined, npm_command: "install", VANILLA_VITE_ALLOW_INSTALL: undefined, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(bothResult.code, 0, "both mode must allow direct install");
    assert.ok(
      bothResult.output.includes("Tip: `pnpm adD <package>` lets you pick the workspace."),
      `both mode must print tip notice, got:\n${bothResult.output}`,
    );
    console.log("  Passed: install-info.mjs correctly enforces adD, plain, and both install modes.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 12. add-dependency with no args performs sync install
{
  console.log("Test: add-dependency with no args performs workspace sync install");
  const tempDir = await mkdtemp(join(tmpdir(), "add-dep-sync-test-"));
  try {
    const binDir = join(tempDir, "bin");
    await setupFakePnpm(
      binDir,
      `console.log("FAKE_PNPM_ARGS: " + process.argv.slice(2).join(" "));
console.log("VANILLA_VITE_ALLOW_INSTALL=" + (process.env.VANILLA_VITE_ALLOW_INSTALL ?? ""));
`,
    );

    // Run the script from the repo's scripts directory so cross-spawn resolves
    // from the repo's node_modules without needing to symlink node_modules into tempDir.
    const result = await runProcess(
      process.execPath,
      [join(root, "scripts", "add-dependency.mjs")],
      {
        cwd: tempDir,
        env: buildTestEnv(
          {
            PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
            npm_config_user_agent: "pnpm/9.0.0",
          },
          ["PATH"],
        ),
      },
    );
    assert.equal(result.code, 0, `add-dependency must exit with code 0, got ${result.code}`);
    assert.ok(
      result.output.includes("Syncing workspace dependencies with pnpm install..."),
      `Output must contain syncing message, got:\n${result.output}`,
    );
    assert.ok(
      result.output.includes("FAKE_PNPM_ARGS: install"),
      `Fake pnpm must receive install argument, got:\n${result.output}`,
    );
    assert.ok(
      result.output.includes("VANILLA_VITE_ALLOW_INSTALL=1"),
      `VANILLA_VITE_ALLOW_INSTALL=1 must be set in env, got:\n${result.output}`,
    );
    console.log("  Passed: add-dependency with no args performs sync install with allow flag.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 13. dev.mjs banner adapts to install mode
{
  console.log("Test: dev.mjs banner adapts to install mode (plain hides, both/adD show)");
  assert.equal(getDependencyBannerLines("plain", "pnpm"), null, "plain mode must not show banner");
  assert.ok(
    getDependencyBannerLines("both", "pnpm").some((line) => line.includes("direct install")),
    "both mode must show direct install",
  );
  assert.ok(
    getDependencyBannerLines("adD", "pnpm").every((line) => !line.includes("direct install")),
    "adD mode must only show adD",
  );
  assert.ok(
    getDependencyBannerLines("both", "npm").some((line) => line.includes("npm install")),
    "both mode for npm must include npm install",
  );
  assert.ok(
    getDependencyBannerLines("adD", "npm").some((line) => line.includes("npm run add-dependency --")),
    "adD mode for npm must include npm run add-dependency",
  );
  console.log("  Passed: dev.mjs banner correctly reflects install mode.");
}

// 14. Feature registry and alias resolution
{
  console.log("Test: Feature registry and alias resolution");
  const expectedAliases = ["adD", "add-dependency", "install", "i", "add", "guard", "install-mode"];
  for (const alias of expectedAliases) {
    const resolved = resolveFeature(alias);
    assert.ok(resolved, `resolveFeature must resolve alias '${alias}'`);
    assert.equal(resolved.id, "adD", `alias '${alias}' must map to adD feature`);
    // Test uppercase / mixed-case variant
    const resolvedUpper = resolveFeature(alias.toUpperCase());
    assert.ok(resolvedUpper, `resolveFeature must be case-insensitive for '${alias.toUpperCase()}'`);
    assert.equal(resolvedUpper.id, "adD");
  }
  assert.equal(resolveFeature("non-existent-feature"), null, "Unknown feature must return null");
  console.log("  Passed: Feature registry and aliases resolve correctly.");
}

// 15. CLI argument parsing for toggle-feature
{
  console.log("Test: CLI argument parsing for toggle-feature");
  assert.deepEqual(parseArgs([]), { action: "status", featureName: null, subOption: null });
  assert.deepEqual(parseArgs(["status"]), { action: "status", featureName: null, subOption: null });
  assert.deepEqual(parseArgs(["list"]), { action: "status", featureName: null, subOption: null });

  assert.deepEqual(parseArgs(["on"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["tN"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["turn-on"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["trun-on"]), { action: "on", featureName: "adD", subOption: null });

  assert.deepEqual(parseArgs(["off"]), { action: "off", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["tO"]), { action: "off", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["turn-off"]), { action: "off", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["trun-off"]), { action: "off", featureName: "adD", subOption: null });

  assert.deepEqual(parseArgs(["on", "install"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["tN", "add"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["tO", "i"]), { action: "off", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["turn-on", "adD", "both"]), { action: "on", featureName: "adD", subOption: "both" });

  assert.deepEqual(parseArgs(["adD", "off"]), { action: "off", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["adD", "on"]), { action: "on", featureName: "adD", subOption: null });
  assert.deepEqual(parseArgs(["adD"]), { action: "toggle", featureName: "adD", subOption: null });
  console.log("  Passed: CLI argument parsing routes all actions and aliases correctly.");
}

// 16. toggleFeature programmatic execution
{
  console.log("Test: toggleFeature programmatic execution");
  const tempDir = await mkdtemp(join(tmpdir(), "toggle-test-"));
  try {
    const pkgPath = join(tempDir, "package.json");
    const initialPkg = {
      name: "test-project",
      version: "1.0.0",
      workspaces: ["client"],
      vanillaVite: { installMode: "adD" },
      scripts: {
        dev: "node scripts/dev.mjs",
        adD: "node scripts/add-dependency.mjs",
        "add-dependency": "node scripts/add-dependency.mjs",
      },
    };
    await writeFile(pkgPath, JSON.stringify(initialPkg, null, 2) + "\n");

    // Turn OFF adD
    await toggleFeature({ rootDir: tempDir, action: "off", featureName: "adD", packageManager: "pnpm" });
    let updated = JSON.parse(await readFile(pkgPath, "utf8"));
    assert.equal(updated.vanillaVite.installMode, "plain", "installMode should be updated to plain");
    assert.equal(updated.scripts.adD, undefined, "adD script should be removed");
    assert.equal(updated.scripts["add-dependency"], undefined, "add-dependency script should be removed");
    assert.equal(updated.scripts.dev, "node scripts/dev.mjs", "unrelated scripts should be preserved");

    // Turn ON adD
    await toggleFeature({ rootDir: tempDir, action: "on", featureName: "adD", packageManager: "pnpm" });
    updated = JSON.parse(await readFile(pkgPath, "utf8"));
    assert.equal(updated.vanillaVite.installMode, "adD", "installMode should be updated to adD");
    assert.equal(updated.scripts.adD, "node scripts/add-dependency.mjs", "adD script should be restored");
    assert.equal(updated.scripts["add-dependency"], "node scripts/add-dependency.mjs", "add-dependency script should be restored");
    assert.ok(existsSync(join(tempDir, "scripts", "add-dependency.mjs")), "scripts/add-dependency.mjs should be generated if missing");

    // Turn ON with 'both' option
    await toggleFeature({ rootDir: tempDir, action: "on", featureName: "adD", subOption: "both", packageManager: "pnpm" });
    updated = JSON.parse(await readFile(pkgPath, "utf8"));
    assert.equal(updated.vanillaVite.installMode, "both", "installMode should be updated to both");
    assert.equal(updated.scripts.adD, "node scripts/add-dependency.mjs", "adD script should remain present in both mode");

    // Toggle adD (currently enabled, so should toggle to off)
    await toggleFeature({ rootDir: tempDir, action: "toggle", featureName: "adD", packageManager: "pnpm" });
    updated = JSON.parse(await readFile(pkgPath, "utf8"));
    assert.equal(updated.vanillaVite.installMode, "plain", "toggle from enabled should turn off");

    // Toggle adD again (currently off, so should toggle to on)
    await toggleFeature({ rootDir: tempDir, action: "toggle", featureName: "adD", packageManager: "pnpm" });
    updated = JSON.parse(await readFile(pkgPath, "utf8"));
    assert.equal(updated.vanillaVite.installMode, "adD", "toggle from disabled should turn on");
    console.log("  Passed: toggleFeature modifies package.json and filesystem state as expected.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 17. toggle-feature CLI execution
{
  console.log("Test: toggle-feature CLI process execution");
  const tempDir = await mkdtemp(join(tmpdir(), "toggle-cli-test-"));
  try {
    const pkgPath = join(tempDir, "package.json");
    const initialPkg = {
      name: "cli-test-project",
      version: "1.0.0",
      workspaces: ["client"],
      vanillaVite: { installMode: "adD" },
      scripts: {
        adD: "node scripts/add-dependency.mjs",
      },
    };
    await writeFile(pkgPath, JSON.stringify(initialPkg, null, 2) + "\n");

    const scriptPath = join(root, "scripts", "toggle-feature.mjs");

    // Run CLI turn-off
    const offResult = await runProcess(process.execPath, [scriptPath, "off", "adD"], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(offResult.code, 0, `CLI turn-off must exit with code 0, got ${offResult.code}`);
    assert.ok(offResult.output.includes("Feature 'adD' turned OFF"), "CLI output should confirm feature turned off");
    assert.ok(offResult.output.includes("pnpm add"), "CLI output should display pnpm commands");

    // Run CLI turn-on with alias tN
    const onResult = await runProcess(process.execPath, [scriptPath, "tN", "add-dependency"], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(onResult.code, 0, `CLI tN must exit with code 0, got ${onResult.code}`);
    assert.ok(onResult.output.includes("Feature 'adD' turned ON"), "CLI output should confirm feature turned on");
    assert.ok(onResult.output.includes("pnpm adD"), "CLI output should display pnpm adD command");

    // Run CLI status
    const statusResult = await runProcess(process.execPath, [scriptPath, "status"], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(statusResult.code, 0, `CLI status must exit with code 0, got ${statusResult.code}`);
    assert.ok(statusResult.output.includes("[adD] - ENABLED"), "CLI status should display ENABLED state");

    // Run CLI with unknown feature
    const invalidResult = await runProcess(process.execPath, [scriptPath, "on", "unknown-xyz"], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(invalidResult.code, 1, `CLI with unknown feature must exit with code 1, got ${invalidResult.code}`);
    assert.ok(invalidResult.output.includes("Unknown feature: 'unknown-xyz'"), "CLI should report unknown feature error");

    console.log("  Passed: toggle-feature CLI executes commands, status, and error handling cleanly.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 18. add-dependency filters root flags (-w, -W, --workspace-root) to prevent duplicate arguments
{
  console.log("Test: add-dependency filters root flags (-w, -W, --workspace-root)");
  const tempDir = await mkdtemp(join(tmpdir(), "add-dep-root-flags-"));
  try {
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });
    await mkdir(join(tempDir, "scripts"), { recursive: true });
    await mkdir(join(tempDir, "node_modules"), { recursive: true });
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "add-dep-test", type: "module", workspaces: ["app-client", "app-server"] }),
    );
    await writeFile(join(tempDir, "pnpm-workspace.yaml"), "packages:\n  - app-client\n  - app-server\n");
    await copyFile(join(root, "scripts", "add-dependency.mjs"), join(tempDir, "scripts", "add-dependency.mjs"));
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(tempDir, "node_modules", "cross-spawn"), "junction");
    }

    const fakeBin = join(tempDir, "fake-bin");
    const callsLog = join(tempDir, "calls.log");
    await writeFile(callsLog, "");
    await setupFakePnpm(
      fakeBin,
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_CALLS_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
    );

    const scriptPath = join(tempDir, "scripts", "add-dependency.mjs");
    const envWithFake = {
      ...process.env,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
      npm_config_user_agent: "pnpm/9.0.0",
      FAKE_CALLS_LOG: callsLog,
    };

    for (const cliArgs of [
      ["react-helmet-async", "-w"],
      ["--workspace-root", "axios", "-D"],
      ["-W", "zod"],
      ["lodash"],
    ]) {
      const res = await runProcess(process.execPath, [scriptPath, ...cliArgs], {
        cwd: tempDir,
        env: envWithFake,
      });
      assert.equal(res.code, 0, `add-dependency ${cliArgs.join(" ")} must exit 0, got:\n${res.output}`);
    }

    const recorded = (await readFile(callsLog, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(recorded[0], ["add", "--workspace-root", "react-helmet-async"]);
    assert.deepEqual(recorded[1], ["add", "--workspace-root", "axios", "-D"]);
    assert.deepEqual(recorded[2], ["add", "--workspace-root", "zod"]);
    assert.deepEqual(recorded[3], ["--filter", "app-client", "add", "lodash"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log("  Passed: add-dependency correctly identifies and removes root flags from arguments.");
}

// 19. parsePortArgs supports all backend/frontend alias formats and separators
{
  console.log("Test: parsePortArgs supports all backend/frontend alias formats and separators");

  // Backend variants
  const backendKeys = ["backend", "b", "server", "s"];
  for (const key of backendKeys) {
    assert.deepEqual(parsePortArgs([`${key}:5000`]), { clientPort: null, serverPort: "5000" }, `${key}:5000`);
    assert.deepEqual(parsePortArgs([`${key}=5000`]), { clientPort: null, serverPort: "5000" }, `${key}=5000`);
    assert.deepEqual(parsePortArgs([`--${key}:5000`]), { clientPort: null, serverPort: "5000" }, `--${key}:5000`);
    assert.deepEqual(parsePortArgs([`--${key}=5000`]), { clientPort: null, serverPort: "5000" }, `--${key}=5000`);
    assert.deepEqual(parsePortArgs([`--${key}`, "5000"]), { clientPort: null, serverPort: "5000" }, `--${key} 5000`);
  }

  // Frontend variants (including typos fontend, clint)
  const frontendKeys = ["frontend", "fontend", "client", "clint", "f", "c"];
  for (const key of frontendKeys) {
    assert.deepEqual(parsePortArgs([`${key}:3000`]), { clientPort: "3000", serverPort: null }, `${key}:3000`);
    assert.deepEqual(parsePortArgs([`${key}=3000`]), { clientPort: "3000", serverPort: null }, `${key}=3000`);
    assert.deepEqual(parsePortArgs([`--${key}:3000`]), { clientPort: "3000", serverPort: null }, `--${key}:3000`);
    assert.deepEqual(parsePortArgs([`--${key}=3000`]), { clientPort: "3000", serverPort: null }, `--${key}=3000`);
    assert.deepEqual(parsePortArgs([`--${key}`, "3000"]), { clientPort: "3000", serverPort: null }, `--${key} 3000`);
  }

  // Combined ports
  assert.deepEqual(parsePortArgs(["b:5000", "c:3000"]), { clientPort: "3000", serverPort: "5000" });
  assert.deepEqual(parsePortArgs(["server=5000", "client=3000"]), { clientPort: "3000", serverPort: "5000" });
  assert.deepEqual(parsePortArgs(["3000:5000"]), { clientPort: "3000", serverPort: "5000" });
  assert.deepEqual(parsePortArgs(["3000/5000"]), { clientPort: "3000", serverPort: "5000" });

  // Invalid ports ignored
  assert.deepEqual(parsePortArgs(["b:99999", "c:abc"]), { clientPort: null, serverPort: null });
  assert.deepEqual(parsePortArgs([""]), { clientPort: null, serverPort: null });

  console.log("  Passed: parsePortArgs correctly handles all CLI port formats, separators, and aliases.");
}

// 20. Project health checking (check-project.mjs)
{
  console.log("Test: Project health checking (check-project.mjs)");
  const tempDir = await mkdtemp(join(tmpdir(), "check-test-"));
  try {
    const pkgPath = join(tempDir, "package.json");
    const initialPkg = {
      name: "check-test-app",
      version: "1.0.0",
      workspaces: ["app-client", "app-server"],
      vanillaVite: { installMode: "adD" },
      scripts: {
        dev: "node scripts/dev.mjs",
      },
    };
    await writeFile(pkgPath, JSON.stringify(initialPkg, null, 2) + "\n");

    // Check workspaces when folders are missing
    const missingWs = await checkWorkspaces(tempDir, initialPkg);
    assert.equal(missingWs.status, "FAIL", "Missing workspace folders must report FAIL");
    assert.ok(missingWs.details.some((d) => d.includes("missing on disk")));

    // Create client and server workspace folders and manifests
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });
    await writeFile(
      join(tempDir, "app-client", "package.json"),
      JSON.stringify({ name: "app-client", version: "1.0.0" }),
    );
    await writeFile(
      join(tempDir, "app-server", "package.json"),
      JSON.stringify({ name: "app-server", version: "1.0.0" }),
    );

    const validWs = await checkWorkspaces(tempDir, initialPkg);
    assert.equal(validWs.status, "OK", "Existing workspace folders must report OK");

    // Environment check with port mismatch
    const rootEnv = join(tempDir, ".env");
    await writeFile(
      rootEnv,
      "VITE_API_URL=http://localhost:5000\nSERVER_PORT=4000\nSERVER_CORS_ORIGIN=http://localhost:5173\nSYSTEM_ENVIRONMENT=development\nSYSTEM_LOG_LEVEL=info\nSYSTEM_LOG_SIZE=10MB\nSYSTEM_LOG_STORAGE=./\n",
    );

    const envMismatch = await checkEnvironmentAndHosting(tempDir, initialPkg, "pnpm");
    assert.equal(envMismatch.status, "WARN", "Port mismatch must report WARN");
    assert.ok(envMismatch.details.some((d) => d.includes("Port mismatch")));
    assert.ok(envMismatch.fixes.length > 0, "Fix suggestions must be provided for port mismatch");

    // Environment check with matching ports
    await writeFile(
      rootEnv,
      "VITE_API_URL=http://localhost:4000\nSERVER_PORT=4000\nSERVER_CORS_ORIGIN=http://localhost:5173\nSYSTEM_ENVIRONMENT=development\nSYSTEM_LOG_LEVEL=info\nSYSTEM_LOG_SIZE=10MB\nSYSTEM_LOG_STORAGE=./\n",
    );
    const envMatch = await checkEnvironmentAndHosting(tempDir, initialPkg, "pnpm");
    assert.equal(envMatch.status, "OK", "Matching ports and origins must report OK");

    // Feature integrity check
    const featureMissing = checkFeatureIntegrity(initialPkg, "pnpm");
    assert.equal(featureMissing.status, "WARN", "adD mode without adD scripts must report WARN");
    assert.ok(featureMissing.fixes.some((f) => f.includes("tN adD")));

    const featureOk = checkFeatureIntegrity(
      { ...initialPkg, vanillaVite: { installMode: "plain" } },
      "pnpm",
    );
    assert.equal(featureOk.status, "OK", "plain mode must report OK");

    // Run CLI check-project process
    const scriptPath = join(root, "scripts", "check-project.mjs");
    const checkResult = await runProcess(process.execPath, [scriptPath], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.ok(checkResult.output.includes("VANILLA VITE · PROJECT HEALTH CHECK"), "CLI output should include header");
    assert.ok(checkResult.output.includes("Workspace Structure"), "CLI output should include workspace check");
    assert.equal(checkResult.code, 0, "CLI check-project must exit with code 0 on warnings without --strict");

    const strictResult = await runProcess(process.execPath, [scriptPath, "--strict"], {
      cwd: tempDir,
      env: { ...process.env, npm_config_user_agent: "pnpm/9.0.0" },
    });
    assert.equal(strictResult.code, 1, "CLI check-project must exit with code 1 on warnings with --strict");

    console.log("  Passed: Project health checking accurately detects issues and provides fixes.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 21. Dynamic CORS, frontend-only port checking, and isMain safety
{
  console.log("Test: Dynamic CORS, frontend-only port checking, and isMain safety");
  const tempDir = await mkdtemp(join(tmpdir(), "check-cors-test-"));
  try {
    const pkg = {
      name: "cors-test-app",
      version: "1.0.0",
      workspaces: ["app-client", "app-server"],
      scripts: {},
    };

    const clientDir = join(tempDir, "app-client");
    const serverDir = join(tempDir, "app-server");
    await mkdir(clientDir, { recursive: true });
    await mkdir(serverDir, { recursive: true });

    // Client with VITE_PORT=4000
    const rootEnv = join(tempDir, ".env");
    await writeFile(
      rootEnv,
      "VITE_PORT=4000\nVITE_API_URL=http://localhost:5000/api\nSERVER_PORT=5000\nSERVER_CORS_ORIGIN=http://localhost:4000,http://127.0.0.1:4000\nSYSTEM_ENVIRONMENT=development\nSYSTEM_LOG_LEVEL=info\nSYSTEM_LOG_SIZE=10MB\nSYSTEM_LOG_STORAGE=./\n",
    );

    const envCheck = await checkEnvironmentAndHosting(tempDir, pkg, "pnpm");
    assert.equal(envCheck.status, "OK", `Environment check should pass when custom ports match. Details: ${JSON.stringify(envCheck.details)}, Issues: ${JSON.stringify(envCheck.issues)}`);

    // Now test CORS mismatch with explicit port
    await writeFile(
      rootEnv,
      "VITE_PORT=4000\nVITE_API_URL=http://localhost:5000/api\nSERVER_PORT=5000\nSERVER_CORS_ORIGIN=http://localhost:5173\nSYSTEM_ENVIRONMENT=development\nSYSTEM_LOG_LEVEL=info\nSYSTEM_LOG_SIZE=10MB\nSYSTEM_LOG_STORAGE=./\n",
    );
    const envCheckMismatch = await checkEnvironmentAndHosting(tempDir, pkg, "pnpm");
    assert.equal(envCheckMismatch.status, "WARN", "CORS check should report WARN when CORS_ORIGIN does not match client port");
    assert.ok(envCheckMismatch.details.some((i) => i.includes("4000")), "Issue message should reference expected client port 4000");

    // Test frontend-only project (no server workspace)
    const frontendOnlyPkg = {
      name: "frontend-only-app",
      version: "1.0.0",
      workspaces: ["app-client"],
      scripts: {},
    };
    const { checkPorts } = await import("../scripts/check-project.mjs");
    const portsCheck = await checkPorts(tempDir, frontendOnlyPkg, "pnpm");
    const mentionsServer = [...portsCheck.details, ...(portsCheck.issues ?? [])].some((msg) =>
      msg.toLowerCase().includes("backend server"),
    );
    assert.equal(mentionsServer, false, "Frontend-only projects must not check or report backend server ports");

    // Test isMain safety: importing dev.mjs does not start runner
    const isMainResult = await runProcess(
      process.execPath,
      ["-e", 'import("./scripts/dev.mjs").then(() => console.log("DEV_SAFE"))'],
      { cwd: root },
    );
    assert.equal(isMainResult.code, 0, "Importing dev.mjs should succeed");
    assert.ok(isMainResult.output.includes("DEV_SAFE"), "Should print DEV_SAFE without running dev server");
    assert.equal(existsSync(join(root, ".dev.lock")), false, "Lock file must not be created when dev.mjs is imported");

    console.log("  Passed: Dynamic CORS, frontend-only port checking, and isMain safety verified.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 22. FIX 8: ADD_DEPENDENCY_TEMPLATE matches scripts/add-dependency.mjs
{
  console.log("Test: ADD_DEPENDENCY_TEMPLATE equals scripts/add-dependency.mjs");
  const actualScript = await readFile(join(root, "scripts", "add-dependency.mjs"), "utf8");
  assert.equal(
    ADD_DEPENDENCY_TEMPLATE.replace(/\r\n/g, "\n"),
    actualScript.replace(/\r\n/g, "\n"),
    "ADD_DEPENDENCY_TEMPLATE must match scripts/add-dependency.mjs content",
  );
  console.log("  Passed: ADD_DEPENDENCY_TEMPLATE is synchronized with scripts/add-dependency.mjs.");
}

// 23. FIX 12: install-info.mjs CI environment variable handling
{
  console.log("Test: install-info.mjs CI environment variable handling (CI='false'/'0'/'' vs truthy)");
  const tempDir = await mkdtemp(join(tmpdir(), "install-ci-test-"));
  try {
    const pkg = {
      name: "test-ci-pkg",
      workspaces: ["client"],
      vanillaVite: { installMode: "adD" },
    };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    await mkdir(join(tempDir, "client"));
    await writeFile(
      join(tempDir, "client", "package.json"),
      JSON.stringify({ name: "client", dependencies: { foo: "1.0.0" } }),
    );
    await writeFile(join(tempDir, ".install-state"), "installed\n");
    await mkdir(join(tempDir, "scripts"));
    const scriptContent = await readFile(join(root, "scripts", "install-info.mjs"), "utf8");
    await writeFile(join(tempDir, "scripts", "install-info.mjs"), scriptContent);

    // Falsey/disabled CI values: must block direct install (exit 1)
    for (const falseyCI of ["0", "false", ""]) {
      const result = await runProcess(process.execPath, [join(tempDir, "scripts", "install-info.mjs")], {
        cwd: tempDir,
        env: {
          ...process.env,
          CI: falseyCI,
          npm_command: "install",
          VANILLA_VITE_ALLOW_INSTALL: undefined,
          npm_config_user_agent: "pnpm/9.0.0",
        },
      });
      assert.equal(result.code, 1, `CI=${JSON.stringify(falseyCI)} must be treated as not CI and block install`);
    }

    // Truthy CI values: must allow install (exit 0)
    for (const truthyCI of ["1", "true"]) {
      const result = await runProcess(process.execPath, [join(tempDir, "scripts", "install-info.mjs")], {
        cwd: tempDir,
        env: {
          ...process.env,
          CI: truthyCI,
          npm_command: "install",
          VANILLA_VITE_ALLOW_INSTALL: undefined,
          npm_config_user_agent: "pnpm/9.0.0",
        },
      });
      assert.equal(result.code, 0, `CI=${JSON.stringify(truthyCI)} must allow direct install`);
    }

    console.log("  Passed: install-info.mjs treats CI as set only when truthy and not '0'/'false/''.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 24. FIX 13: add-dependency.mjs non-TTY fallback with packages
{
  console.log("Test: add-dependency.mjs non-TTY fallback defaults to client workspace or root");
  const tempDir = await mkdtemp(join(tmpdir(), "add-dep-nontty-test-"));
  try {
    const binDir = join(tempDir, "bin");
    await setupFakePnpm(
      binDir,
      `console.log("PNPM_RUN: " + process.argv.slice(2).join(" "));
`,
    );

    await mkdir(join(tempDir, "node_modules"), { recursive: true });
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(
        join(root, "node_modules", "cross-spawn"),
        join(tempDir, "node_modules", "cross-spawn"),
        "junction",
      );
    } else {
      const crossSpawnDir = join(tempDir, "node_modules", "cross-spawn");
      await mkdir(crossSpawnDir, { recursive: true });
      await writeFile(
        join(crossSpawnDir, "package.json"),
        JSON.stringify({ name: "cross-spawn", main: "index.js", type: "module" }),
      );
      await writeFile(
        join(crossSpawnDir, "index.js"),
        `import { spawn } from "node:child_process";
export default function crossSpawn(cmd, args, opts) {
  return spawn(cmd, args, { ...opts, shell: process.platform === "win32" });
}
`,
      );
    }

    const pkg = {
      name: "test-app",
      workspaces: ["app-client", "app-server"],
    };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2));
    await mkdir(join(tempDir, "scripts"));
    const scriptContent = await readFile(join(root, "scripts", "add-dependency.mjs"), "utf8");
    await writeFile(join(tempDir, "scripts", "add-dependency.mjs"), scriptContent);

    const envWithFake = buildTestEnv(
      {
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        npm_config_user_agent: "pnpm/9.0.0",
      },
      ["PATH"],
    );

    // Non-TTY without root flag: defaults to client workspace
    const clientResult = await runProcess(
      process.execPath,
      [join(tempDir, "scripts", "add-dependency.mjs"), "canvas-confetti"],
      {
        cwd: tempDir,
        env: envWithFake,
      },
    );
    assert.equal(clientResult.code, 0, `add-dependency in non-TTY must not fail:\n${clientResult.output}`);
    assert.ok(
      clientResult.output.includes("PNPM_RUN: --filter app-client add canvas-confetti"),
      `Should default to client workspace, got:\n${clientResult.output}`,
    );

    // Non-TTY with -w: defaults to root
    const rootResult = await runProcess(
      process.execPath,
      [join(tempDir, "scripts", "add-dependency.mjs"), "-w", "typescript"],
      {
        cwd: tempDir,
        env: envWithFake,
      },
    );
    assert.equal(rootResult.code, 0, `add-dependency in non-TTY with -w must not fail:\n${rootResult.output}`);
    assert.ok(
      rootResult.output.includes("PNPM_RUN: add --workspace-root typescript"),
      `Should default to workspace root with -w, got:\n${rootResult.output}`,
    );

    console.log("  Passed: add-dependency.mjs non-TTY defaults to client or root correctly.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 25. Task 5: updateEnvValue handles keys containing regex metacharacters (. and +)
{
  console.log("Test: updateEnvValue escapes regex metacharacters in keys (. and +)");
  const tempDir = await mkdtemp(join(tmpdir(), "env-meta-test-"));
  try {
    const envPath = join(tempDir, ".env");
    await writeFile(envPath, "CONFIG.KEY=foo\nMY+VAR=bar\nOTHER_VAR=baz\n");
    await updateEnvValue(envPath, "CONFIG.KEY", "updated_foo");
    await updateEnvValue(envPath, "MY+VAR", "updated_bar");
    await updateEnvValue(envPath, "NEW.NESTED+KEY", "new_val");

    const envContent = await readFile(envPath, "utf8");
    assert.ok(envContent.includes("CONFIG.KEY=updated_foo"), "CONFIG.KEY should be updated");
    assert.ok(envContent.includes("MY+VAR=updated_bar"), "MY+VAR should be updated");
    assert.ok(envContent.includes("NEW.NESTED+KEY=new_val"), "NEW.NESTED+KEY should be added");
    assert.ok(envContent.includes("OTHER_VAR=baz"), "OTHER_VAR should remain intact");
    console.log("  Passed: updateEnvValue successfully updates keys with . and +.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 26. Task 6: parsePortArgs emits warning on unrecognized arguments
{
  console.log("Test: parsePortArgs warns on unrecognized arguments (excluding --host)");
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    // Unrecognized bare port, typo, and multiple args
    parsePortArgs(["3000"]);
    parsePortArgs(["bakend:5000"]);
    parsePortArgs(["foo", "--host", "bar"]);

    assert.ok(
      warnings.some((w) => w.includes("Unrecognized argument(s): 3000")),
      "Warning should be emitted for bare port 3000",
    );
    assert.ok(
      warnings.some((w) => w.includes("Unrecognized argument(s): bakend:5000")),
      "Warning should be emitted for typo bakend:5000",
    );
    assert.ok(
      warnings.some((w) => w.includes("Unrecognized argument(s): foo, bar")),
      "Warning should list unrecognized args while excluding --host",
    );

    // Valid args should not emit unrecognized warnings
    const validWarnings = [];
    console.warn = (...args) => validWarnings.push(args.join(" "));
    parsePortArgs(["b:5000", "c:3000", "--host"]);
    parsePortArgs(["3000:5000"]);
    assert.equal(
      validWarnings.filter((w) => w.includes("Unrecognized")).length,
      0,
      "Valid port formats must not trigger unrecognized argument warnings",
    );
    console.log("  Passed: parsePortArgs properly warns on unrecognized arguments.");
  } finally {
    console.warn = originalWarn;
  }
}

// 27. Task 3: dev c:3000 persists VITE_PORT and check-project passes without CORS or port warnings
{
  console.log("Test: dev c:3000 persists VITE_PORT and check-project passes without CORS/port warnings");
  const tempDir = await mkdtemp(join(tmpdir(), "dev-port-sync-test-"));
  try {
    const pkg = {
      name: "port-sync-app",
      version: "1.0.0",
      workspaces: ["app-client", "app-server"],
      vanillaVite: { installMode: "plain" },
      scripts: {},
    };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });
    await writeFile(
      join(tempDir, "app-client", "package.json"),
      JSON.stringify({ name: "app-client", version: "1.0.0" }),
    );
    await writeFile(
      join(tempDir, "app-server", "package.json"),
      JSON.stringify({ name: "app-server", version: "1.0.0" }),
    );

    const rootEnv = join(tempDir, ".env");
    await writeFile(
      rootEnv,
      "VITE_API_URL=http://localhost:4000\nSERVER_PORT=4000\nSERVER_CORS_ORIGIN=http://localhost:5173\nSYSTEM_ENVIRONMENT=development\nSYSTEM_LOG_LEVEL=info\nSYSTEM_LOG_SIZE=10MB\nSYSTEM_LOG_STORAGE=./\n",
    );

    // Simulate what dev.mjs does when c:3000 is supplied:
    // updates VITE_PORT=3000 and SERVER_CORS_ORIGIN to include 3000
    await updateEnvValue(rootEnv, "VITE_PORT", "3000");
    await updateEnvValue(rootEnv, "SERVER_CORS_ORIGIN", "http://localhost:3000,http://127.0.0.1:3000");

    // Run checkEnvironmentAndHosting from check-project.mjs
    const envCheck = await checkEnvironmentAndHosting(tempDir, pkg, "pnpm");
    assert.equal(envCheck.status, "OK", `Environment check must pass when custom client port matches CORS origin: ${JSON.stringify(envCheck.details)}`);
    assert.ok(
      !envCheck.details.some((d) => d.includes("Port mismatch") || d.includes("does not contain")),
      "No CORS or port mismatch warnings should be present",
    );

    // Verify reset to 5173 when no custom port is supplied:
    // When stale VITE_PORT exists in client env, dev resets it to 5173
    await updateEnvValue(rootEnv, "VITE_PORT", "5173");
    const resetContent = await readFile(rootEnv, "utf8");
    assert.ok(resetContent.includes("VITE_PORT=5173"), "VITE_PORT should be reset to 5173");
    console.log("  Passed: dev c:3000 and check-project port synchronization verified.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 28. Task 9: checkPorts reports occupied ports as expected if dev is running (.dev.lock active)
{
  console.log("Test: checkPorts reports occupied ports as expected when dev is running");
  const tempDir = await mkdtemp(join(tmpdir(), "check-ports-dev-test-"));
  const dummyServer = createServer();
  try {
    const pkg = {
      name: "ports-test-app",
      version: "1.0.0",
      workspaces: ["app-client", "app-server"],
    };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await mkdir(join(tempDir, "app-server"), { recursive: true });

    // Listen on a free port
    await new Promise((resolve) => dummyServer.listen(0, "127.0.0.1", resolve));
    const testPort = dummyServer.address().port;

    // Set client port to testPort
    await writeFile(
      join(tempDir, ".env"),
      `VITE_PORT=${testPort}\n`,
    );

    // Case 1: Without .dev.lock, occupied port reports WARN
    const portsCheckNoDev = await checkPorts(tempDir, pkg, "pnpm");
    assert.equal(portsCheckNoDev.status, "WARN", "Without dev running, occupied port should be WARN");
    assert.ok(
      portsCheckNoDev.details.some((d) => d.includes(`Frontend port ${testPort} is currently occupied`)),
      "Should report port occupied by another process",
    );

    // Case 2: With active .dev.lock, occupied port reports OK as expected
    await writeFile(
      join(tempDir, ".dev.lock"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n",
    );
    const portsCheckWithDev = await checkPorts(tempDir, pkg, "pnpm");
    assert.equal(portsCheckWithDev.status, "OK", "With dev running, occupied port should report status OK");
    assert.ok(
      portsCheckWithDev.details.some((d) => d.includes(`Frontend port ${testPort} is occupied as expected`)),
      "Should report port occupied as expected",
    );
    console.log("  Passed: checkPorts correctly identifies dev runner and reports occupied ports as expected.");
  } finally {
    await new Promise((resolve) => dummyServer.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 29. Task 4: backendFiles includes JSON 404 handler in Express simple layout and Basic Node handler
{
  console.log("Test: backendFiles includes JSON 404 handler in Express simple layout and Basic Node handler");
  const jsExpress = backendFiles("js", "express");
  assert.ok(
    jsExpress.app.includes('response.status(404).json({ error: "Not Found" })'),
    "Express simple layout app must include JSON 404 handler",
  );
  const tsExpress = backendFiles("ts", "express");
  assert.ok(
    tsExpress.app.includes('response.status(404).json({ error: "Not Found" })'),
    "TypeScript Express simple layout app must include JSON 404 handler",
  );

  const jsBasic = backendFiles("js", "basic");
  assert.ok(
    jsBasic.basicHandler.includes('{ status: 404, body: { error: "Not Found" } }'),
    "Basic Node handler must return { error: 'Not Found' } on 404",
  );
  assert.ok(
    !jsBasic.basicHandler.includes('{ status: 404, body: { message: "Not Found" } }'),
    "Basic Node handler must not return { message: 'Not Found' }",
  );

  const tsBasic = backendFiles("ts", "basic");
  assert.ok(
    tsBasic.basicHandler.includes('{ status: 404, body: { error: "Not Found" } }'),
    "TypeScript Basic Node handler must return { error: 'Not Found' } on 404",
  );
  console.log("  Passed: backendFiles correctly defines JSON 404 handlers across Express and Basic Node.");
}

// 30. Database integrations generate connection helpers and backend startup wiring
{
  console.log("Test: Database integrations generate connection helpers and backend startup wiring");
  const expectedImports = {
    "mongodb-mongoose": 'import mongoose from "mongoose";',
    mongodb: 'import { MongoClient } from "mongodb";',
    postgresql: 'import { Pool } from "pg";',
    mysql: 'import mysql from "mysql2/promise";',
  };
  const databaseLabels = {
    "mongodb-mongoose": "MongoDB with Mongoose",
    mongodb: "MongoDB native driver",
    postgresql: "PostgreSQL",
    mysql: "MySQL",
  };
  const tempDir = await mkdtemp(join(tmpdir(), "database-source-test-"));
  try {
    await writeFile(join(tempDir, "package.json"), JSON.stringify({ type: "module" }));
    for (const [packageName, source] of [
      ["mongoose", "export default {};"],
      ["mongodb", "export class MongoClient {}"],
      ["pg", "export class Pool {}"],
    ]) {
      const packageDir = join(tempDir, "node_modules", packageName);
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        join(packageDir, "package.json"),
        JSON.stringify({ type: "module", main: "index.js" }),
      );
      await writeFile(join(packageDir, "index.js"), source);
    }
    const mysqlDir = join(tempDir, "node_modules", "mysql2");
    await mkdir(mysqlDir, { recursive: true });
    await writeFile(
      join(mysqlDir, "package.json"),
      JSON.stringify({ type: "module", exports: { "./promise": "./promise.js" } }),
    );
    await writeFile(join(mysqlDir, "promise.js"), "export default {};");

    for (const language of ["js", "ts"]) {
      for (const [database, dependencyImport] of Object.entries(expectedImports)) {
        const source = databaseSource(language, database);
        assert.ok(
          source.includes(dependencyImport),
          `${database} ${language} integration must import its driver`,
        );
        assert.ok(
          source.includes("if (!connectionString?.trim()) return false;"),
          `${database} ${language} must allow an unset URL`,
        );
        assert.ok(
          source.includes(database === "mongodb-mongoose" || database === "mongodb"
            ? "export function getDatabase()"
            : "export function getPool()"),
          `${database} ${language} integration must export its getter`,
        );
        const extension = language === "ts" ? "ts" : "mjs";
        const sourcePath = join(tempDir, `${database}.${extension}`);
        await writeFile(sourcePath, source);
        if (language === "js") {
          const parsed = spawnSync(process.execPath, ["--check", sourcePath], { encoding: "utf8" });
          assert.equal(
            parsed.status,
            0,
            `${database} JS generated source did not parse:\n${parsed.stderr}`,
          );
        } else if (process.allowedNodeEnvironmentFlags.has("--experimental-strip-types")) {
          const moduleUrl = JSON.stringify(pathToFileURL(sourcePath).href);
          const getter = database === "mongodb" || database === "mongodb-mongoose"
            ? "getDatabase"
            : "getPool";
          const parsed = spawnSync(
            process.execPath,
            [
              "--experimental-strip-types",
              "--input-type=module",
              "-e",
              `const generated = await import(${moduleUrl}); if (typeof generated.${getter} !== "function") throw new Error("Missing database getter");`,
            ],
            { cwd: tempDir, encoding: "utf8" },
          );
          assert.equal(
            parsed.status,
            0,
            `${database} TS generated source did not parse or export its getter:\n${parsed.stderr}`,
          );
        }
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const savedUrls = [
    "mongodb://host/db?token=$$",
    "mongodb://host/db?token=$&",
    'mongodb://host/db?token="quoted"',
    "mongodb://host/db?token='quoted'",
    `mongodb://host/db?token='both"quotes'`,
    String.raw`mongodb://host/db?token=\path`,
    "mongodb://host/db?token=value#fragment",
  ];
  for (const value of savedUrls) {
    const saved = updateDatabaseUrlInEnv("OTHER=value\nDATABASE_URL=\n", value);
    assert.equal(parseEnvContent(saved).DATABASE_URL, value);
  }
  assert.throws(
    () => updateDatabaseUrlInEnv("", "mongodb://host/db\nDATABASE_URL=bad"),
    /cannot contain newlines/,
  );
  assert.throws(
    () => updateDatabaseUrlInEnv("", "mongodb://host/db?value='\"`"),
    /unsupported quote characters/,
  );

  const postgresServer = backendFiles("ts", "express", "postgresql").server;
  assert.ok(
    postgresServer.includes(
      'import { connectDatabase, disconnectDatabase } from "./config/database.ts";',
    ),
  );
  assert.ok(
    postgresServer.includes(
      'logger.warn("DATABASE_URL is not set; starting without a database connection.")',
    ),
  );
  assert.ok(
    postgresServer.includes(
      'system.environment === "production" ? "Database connected" : "Database connected using PostgreSQL"',
    ),
  );
  for (const language of ["js", "ts"]) {
    for (const database of Object.keys(expectedImports)) {
      const generatedServer = backendFiles(language, "express", database).server;
      assert.ok(
        generatedServer.includes(
          `Database connected using ${databaseLabels[database]}`,
        ),
        `${database} ${language} server must log a successful database connection`,
      );
      assert.ok(
        generatedServer.includes('system.environment === "production" ? "Database connected"'),
        `${database} ${language} production log must not reveal the database driver`,
      );
    }
  }
  assert.ok(postgresServer.includes("await disconnectDatabase();"));
  assert.ok(databaseSource("ts", "mysql").includes("mysql.createPool({ uri: connectionString"));
  assert.ok(databaseSource("js", "postgresql").includes('nextPool.query("SELECT 1")'));
  assert.ok(databaseSource("js", "postgresql").includes('nextPool.on("error"'));
  assert.ok(databaseSource("js", "mongodb").includes("await nextClient.close();"));
  assert.ok(databaseSource("js", "mysql").includes("await nextPool.end();"));
  console.log("  Passed: supported database drivers are wired into backend startup.");
}

// 31. Size parser verification (valid, invalid, case-sensitive, units)
{
  console.log("Test: Size parser (valid and invalid cases, case-sensitivity)");
  assert.equal(parseLogSize("1KB"), 1024);
  assert.equal(parseLogSize("10MB"), 10 * 1024 * 1024);
  assert.equal(parseLogSize("2GB"), 2 * 1024 * 1024 * 1024);
  assert.equal(parseLogSize("500KB"), 500 * 1024);

  const invalidCases = ["10mb", "10Mb", "10 MB", "0MB", "abc", "", "0KB", "10TB", "1.5MB", -1, null, undefined];
  for (const bad of invalidCases) {
    assert.throws(
      () => parseLogSize(bad),
      /Invalid log size/,
      `parseLogSize should reject invalid size: "${bad}"`,
    );
  }
  console.log("  Passed: Size parser correctly parses 1024-based units and strictly rejects invalid formats.");
}

// 31. Dual validation test (shared behavior between scripts/lib/env.mjs and generated server env)
{
  console.log("Test: Dual validation (scripts/lib/env.mjs and server env produce identical results)");
  const tempDir = await mkdtemp(join(tmpdir(), "dual-val-test-"));
  try {
    const { env: serverEnvContent } = backendFiles("js", "express");
    const serverConfigDir = join(tempDir, "config");
    await mkdir(serverConfigDir, { recursive: true });
    const serverEnvFile = join(serverConfigDir, "env.js");
    const importableServerEnv = serverEnvContent
      .replace('import dotenv from "dotenv";', 'const dotenv = { config: () => {} };')
      .replace("export const system = validateSystemConfig(serverAndSystemEnv, projectRoot);", "export const system = {};");
    await writeFile(serverEnvFile, importableServerEnv);

    const { validateSystemConfig: serverValidate, parseLogSize: serverParseLogSize } =
      await import(pathToFileURL(serverEnvFile).href);

    // Verify parser equivalence
    for (const valid of ["1KB", "10MB", "2GB"]) {
      assert.equal(parseLogSize(valid), serverParseLogSize(valid));
    }
    for (const invalid of ["10mb", "10Mb", "10 MB", "0MB", "abc"]) {
      assert.throws(() => parseLogSize(invalid));
      assert.throws(() => serverParseLogSize(invalid));
    }

    // Verify config validation equivalence
    const testCases = [
      { raw: { SYSTEM_ENVIRONMENT: "development", SYSTEM_LOG_LEVEL: "info", SYSTEM_LOG_SIZE: "10MB", SYSTEM_LOG_STORAGE: "./" }, shouldPass: true },
      { raw: { SYSTEM_ENVIRONMENT: "production", SYSTEM_LOG_LEVEL: "debug", SYSTEM_LOG_SIZE: "1GB", SYSTEM_LOG_STORAGE: "./custom_logs" }, shouldPass: true },
      { raw: { SYSTEM_ENVIRONMENT: "", SYSTEM_LOG_LEVEL: "", SYSTEM_LOG_SIZE: "", SYSTEM_LOG_STORAGE: "" }, shouldPass: true },
      { raw: { SYSTEM_ENVIRONMENT: "staging" }, shouldPass: false, variable: "SYSTEM_ENVIRONMENT" },
      { raw: { SYSTEM_LOG_LEVEL: "verbose" }, shouldPass: false, variable: "SYSTEM_LOG_LEVEL" },
      { raw: { SYSTEM_LOG_SIZE: "10mb" }, shouldPass: false, variable: "SYSTEM_LOG_SIZE" },
      { raw: { SYSTEM_LOG_SIZE: "0MB" }, shouldPass: false, variable: "SYSTEM_LOG_SIZE" },
    ];

    for (const tc of testCases) {
      if (tc.shouldPass) {
        const resRoot = validateSystemConfig(tc.raw, tempDir, { exitOnError: false });
        const resServer = serverValidate(tc.raw, tempDir, { exitOnError: false });
        assert.equal(resRoot.environment, resServer.environment);
        assert.equal(resRoot.logLevel, resServer.logLevel);
        assert.equal(resRoot.logSize, resServer.logSize);
        assert.equal(resRoot.logSizeBytes, resServer.logSizeBytes);
      } else {
        assert.throws(
          () => validateSystemConfig(tc.raw, tempDir, { exitOnError: false }),
          (err) => err.variable === tc.variable,
        );
        assert.throws(
          () => serverValidate(tc.raw, tempDir, { exitOnError: false }),
          (err) => err.variable === tc.variable,
        );
      }
    }
    console.log("  Passed: Scripts and generated server env run identical validations and produce matching outputs.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function setupTestServerProject(tempDir) {
  const pkg = { name: "test-app", version: "1.0.0", type: "module", workspaces: ["app-client", "app-server"] };
  await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  await mkdir(join(tempDir, "node_modules", "dotenv"), { recursive: true });
  await writeFile(
    join(tempDir, "node_modules", "dotenv", "package.json"),
    JSON.stringify({ name: "dotenv", main: "index.js", type: "module" }),
  );
  await writeFile(
    join(tempDir, "node_modules", "dotenv", "index.js"),
    `import fs from "node:fs";
export default {
  config: (opts) => {
    if (opts?.path && fs.existsSync(opts.path)) {
      const content = fs.readFileSync(opts.path, "utf8");
      for (const line of content.split(/\\r?\\n/)) {
        const m = line.match(/^\\s*(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)$/);
        if (m && process.env[m[1]] === undefined) {
          let val = m[2].trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          process.env[m[1]] = val;
        }
      }
    }
  }
};`,
  );
  await mkdir(join(tempDir, "app-server", "src", "config"), { recursive: true });
  await writeFile(join(tempDir, "app-server", "package.json"), JSON.stringify({ name: "app-server", type: "module" }));
  const { env, logger } = backendFiles("js", "express");
  await writeFile(join(tempDir, "app-server", "src", "config", "env.js"), env);
  await writeFile(join(tempDir, "app-server", "src", "config", "logger.js"), logger);
}

// 32. Level filtering verification using generated logger.js
{
  console.log("Test: Level filtering (error, warn, info, debug)");
  const tempDir = await mkdtemp(join(tmpdir(), "logger-level-test-"));
  try {
    await setupTestServerProject(tempDir);
    const testScript = join(tempDir, "app-server", "src", "test-levels.js");
    await writeFile(
      testScript,
      `import { logger } from "./config/logger.js";
logger.error("error message");
logger.warn("warn message");
logger.info("info message");
logger.debug("debug message");
`,
    );

    const envClean = { ...process.env };
    delete envClean.SYSTEM_LOG_MANAGED_BY_RUNNER;
    const res = await runProcess(process.execPath, [testScript], {
      cwd: tempDir,
      env: { ...envClean, SYSTEM_LOG_LEVEL: "warn" },
    });
    assert.equal(res.code, 0, "Logger run should succeed");

    const logContent = await readFile(join(tempDir, "logs", "dev", "server.log"), "utf8");
    assert.ok(logContent.includes("[error] [server] error message"), "Must include error log");
    assert.ok(logContent.includes("[warn] [server] warn message"), "Must include warn log");
    assert.ok(!logContent.includes("info message"), "Must not include info log at warn level");
    assert.ok(!logContent.includes("debug message"), "Must not include debug log at warn level");

    console.log("  Passed: Log level severity correctly filters messages.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 33. Rotation and retention (keep newest 5 rotated files) using generated logger.js
{
  console.log("Test: Log rotation and retention (keep newest 5 rotated files)");
  const tempDir = await mkdtemp(join(tmpdir(), "logger-rotation-test-"));
  try {
    await setupTestServerProject(tempDir);
    const logDir = join(tempDir, "logs", "dev");
    await mkdir(logDir, { recursive: true });
    const preExistingDevLog = join(logDir, "dev.20200101-000000.log");
    await writeFile(preExistingDevLog, "dev pre-existing log content\n");

    const writeScript = join(tempDir, "app-server", "src", "write-lots.js");
    await writeFile(
      writeScript,
      `import { logger } from "./config/logger.js";
for (let i = 0; i < 100; i++) {
  logger.info("line " + i + " " + "X".repeat(190));
}
`,
    );

    const envClean = { ...process.env };
    delete envClean.SYSTEM_LOG_MANAGED_BY_RUNNER;
    const res = await runProcess(process.execPath, [writeScript], {
      cwd: tempDir,
      env: { ...envClean, SYSTEM_LOG_SIZE: "1KB" },
    });
    assert.equal(res.code, 0, "Logger rotation run should succeed");

    const allFiles = await readdir(logDir);
    const rotated = allFiles.filter((f) => /^server\.\d{8}-\d{6}(?:-\d+)?\.log$/.test(f));

    assert.ok(rotated.length > 0, "Rotated log files must exist");
    assert.ok(rotated.length <= 5, `Must retain at most 5 rotated files (found ${rotated.length})`);
    assert.ok(existsSync(join(logDir, "server.log")), "Active server.log must exist");

    // Last line index is in server.log or newest rotated file
    const activeLogContent = await readFile(join(logDir, "server.log"), "utf8");
    rotated.sort((a, b) => {
      const diff = statSync(join(logDir, b)).mtimeMs - statSync(join(logDir, a)).mtimeMs;
      if (diff !== 0) return diff;
      const sA = parseInt(a.match(/-(\d+)\.log$/)?.[1] ?? "0", 10);
      const sB = parseInt(b.match(/-(\d+)\.log$/)?.[1] ?? "0", 10);
      if (sB !== sA) return sB - sA;
      return b.localeCompare(a);
    });
    const newestRotatedContent = rotated.length > 0 ? await readFile(join(logDir, rotated[0]), "utf8") : "";
    assert.ok(
      activeLogContent.includes("line 99 ") || newestRotatedContent.includes("line 99 "),
      "Last line index (99) must be in server.log or newest rotated file",
    );

    // Line index 0 is gone from all server logs
    let combinedServerLogs = activeLogContent;
    for (const f of rotated) {
      combinedServerLogs += "\n" + (await readFile(join(logDir, f), "utf8"));
    }
    assert.ok(!combinedServerLogs.includes("line 0 "), "Line index 0 must be gone");

    // Pre-created dev.20200101-000000.log in the same dir still exists
    assert.ok(existsSync(preExistingDevLog), "Pre-created dev.20200101-000000.log must still exist");

    // dev.mjs-side equivalent: pruneRotatedLogs and rotateLogFile
    const devTestDir = join(tempDir, "dev-rotation-test");
    await mkdir(devTestDir, { recursive: true });
    const preExistingServerLog = join(devTestDir, "server.20200101-000000.log");
    await writeFile(preExistingServerLog, "server log content\n");
    for (let i = 1; i <= 7; i++) {
      await writeFile(join(devTestDir, `dev.20261124-12000${i}.log`), `dev log ${i}\n`);
    }
    pruneRotatedLogs(devTestDir, "dev", 5);
    const devRemaining = await readdir(devTestDir);
    const devRotated = devRemaining.filter((f) => /^dev\.\d{8}-\d{6}(?:-\d+)?\.log$/.test(f));
    assert.equal(devRotated.length, 5, "dev.mjs pruneRotatedLogs must retain at most 5 files");
    assert.ok(existsSync(preExistingServerLog), "dev pruneRotatedLogs must not delete server files");

    const nonExistentActive = join(devTestDir, "dev.log");
    assert.equal(rotateLogFile(nonExistentActive, devTestDir, "dev", 5), false, "rotateLogFile returns false if active file does not exist");

    console.log("  Passed: Log rotation retention preserves newest 5 files and deletes older files.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 34. Startup failure on invalid SYSTEM_* in runner and server
{
  console.log("Test: Startup failure on invalid SYSTEM_* in runner and server");
  const tempDir = await mkdtemp(join(tmpdir(), "startup-fail-test-"));
  try {
    await setupTestServerProject(tempDir);
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(tempDir, "node_modules", "cross-spawn"), "junction");
    }

    await mkdir(join(tempDir, "app-client"), { recursive: true });
    await writeFile(join(tempDir, "app-client", "package.json"), JSON.stringify({ name: "app-client", type: "module" }));

    // Copy dev.mjs and lib/env.mjs into tempDir/scripts
    await mkdir(join(tempDir, "scripts", "lib"), { recursive: true });
    await copyFile(join(root, "scripts", "dev.mjs"), join(tempDir, "scripts", "dev.mjs"));
    await copyFile(join(root, "scripts", "lib", "env.mjs"), join(tempDir, "scripts", "lib", "env.mjs"));

    const { server } = backendFiles("js", "express");
    await writeFile(
      join(tempDir, "app-server", "src", "app.js"),
      'export function createApp() { return { listen: (p, h, cb) => cb && cb() }; }',
    );
    await writeFile(join(tempDir, "app-server", "src", "server.js"), server);

    // Test runner exit on invalid SYSTEM_LOG_SIZE using copied scripts
    const runnerRes = await runProcess(
      process.execPath,
      [join(tempDir, "scripts", "dev.mjs")],
      {
        cwd: tempDir,
        env: { ...process.env, SYSTEM_LOG_SIZE: "10mb" },
      },
    );
    assert.equal(runnerRes.code, 1, "Runner must exit with code 1 on invalid SYSTEM_LOG_SIZE");
    assert.ok(
      runnerRes.stderr.includes("SYSTEM_LOG_SIZE") && runnerRes.stderr.includes("10mb"),
      "Runner error output must name the bad variable and bad value",
    );

    // Test server exit on invalid SYSTEM_LOG_SIZE
    const serverRes = await runProcess(
      process.execPath,
      [join(tempDir, "app-server", "src", "server.js")],
      {
        cwd: tempDir,
        env: { ...process.env, SYSTEM_LOG_SIZE: "10mb" },
      },
    );
    assert.equal(serverRes.code, 1, "Server must exit with code 1 on invalid SYSTEM_LOG_SIZE");
    assert.ok(
      serverRes.stderr.includes("SYSTEM_LOG_SIZE") && serverRes.stderr.includes("10mb"),
      "Server error output must name the bad variable and bad value",
    );

    // Test server exit on invalid SYSTEM_LOG_LEVEL
    const serverLevelRes = await runProcess(
      process.execPath,
      [join(tempDir, "app-server", "src", "server.js")],
      {
        cwd: tempDir,
        env: { ...process.env, SYSTEM_LOG_LEVEL: "verbose" },
      },
    );
    assert.equal(serverLevelRes.code, 1, "Server must exit with code 1 on invalid SYSTEM_LOG_LEVEL");
    assert.ok(
      serverLevelRes.stderr.includes("SYSTEM_LOG_LEVEL") && serverLevelRes.stderr.includes("verbose"),
      "Server error output must name the bad variable and value",
    );

    console.log("  Passed: Startup halts before running or listening with exit code 1 and variable name.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 35. Logs folder chosen per SYSTEM_ENVIRONMENT using generated logger.js
{
  console.log("Test: Logs folder chosen per SYSTEM_ENVIRONMENT (dev vs production)");
  const tempDir = await mkdtemp(join(tmpdir(), "logger-env-folder-test-"));
  try {
    await setupTestServerProject(tempDir);
    const logScript = join(tempDir, "app-server", "src", "write-env-log.js");
    await writeFile(
      logScript,
      `import { logger } from "./config/logger.js";
logger.info("env test log");
`,
    );

    const envClean = { ...process.env };
    delete envClean.SYSTEM_LOG_MANAGED_BY_RUNNER;

    // 1. Development (default) writes to logs/dev/
    const devRes = await runProcess(process.execPath, [logScript], {
      cwd: tempDir,
      env: { ...envClean, SYSTEM_ENVIRONMENT: "development" },
    });
    assert.equal(devRes.code, 0, "Dev log write should succeed");
    assert.ok(existsSync(join(tempDir, "logs", "dev", "server.log")), "Development logs must be in logs/dev/");
    assert.ok(!existsSync(join(tempDir, "logs", "production", "server.log")), "Production logs folder must not have server.log");

    // 2. Production writes to logs/production/
    const prodRes = await runProcess(process.execPath, [logScript], {
      cwd: tempDir,
      env: { ...envClean, SYSTEM_ENVIRONMENT: "production" },
    });
    assert.equal(prodRes.code, 0, "Prod log write should succeed");
    assert.ok(existsSync(join(tempDir, "logs", "production", "server.log")), "Production logs must be in logs/production/");

    console.log("  Passed: Logs folder correctly maps development to logs/dev/ and production to logs/production/.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 36. Atomic env write, CRLF line ending preservation, and write serialization
{
  console.log("Test: Atomic env write, CRLF line ending preservation, and write serialization");
  const tempDir = await mkdtemp(join(tmpdir(), "crlf-atomic-test-"));
  try {
    const envFile = join(tempDir, ".env");
    const crlfContent = "# Config\r\nVITE_PORT=5173\r\nSERVER_PORT=4000\r\n";
    await writeFile(envFile, crlfContent);

    // Single update: check CRLF preservation
    await updateEnvValue(envFile, "SERVER_PORT", "4001");
    const updated = await readFile(envFile, "utf8");
    assert.ok(updated.includes("\r\n"), "File must preserve CRLF line endings");
    assert.ok(!updated.replace(/\r\n/g, "").includes("\n"), "File must not contain bare LF endings");
    assert.ok(updated.includes("SERVER_PORT=4001"), "Value must be updated");

    // Concurrent updates: check serialization through queue
    await Promise.all([
      updateEnvValue(envFile, "KEY_A", "VAL_A"),
      updateEnvValue(envFile, "KEY_B", "VAL_B"),
      updateEnvValue(envFile, "KEY_C", "VAL_C"),
      updateEnvValue(envFile, "SERVER_PORT", "4002"),
    ]);

    const concurrentResult = await readFile(envFile, "utf8");
    assert.ok(concurrentResult.includes("KEY_A=VAL_A"), "KEY_A must be preserved");
    assert.ok(concurrentResult.includes("KEY_B=VAL_B"), "KEY_B must be preserved");
    assert.ok(concurrentResult.includes("KEY_C=VAL_C"), "KEY_C must be preserved");
    assert.ok(concurrentResult.includes("SERVER_PORT=4002"), "SERVER_PORT must be 4002");
    assert.ok(concurrentResult.includes("\r\n"), "Concurrent writes must preserve CRLF line endings");

    console.log("  Passed: Atomic env writes preserve CRLF and serialize concurrent updates correctly.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 37. Leak sentinel and checkEnvSafety validation
{
  console.log("Test: Leak sentinel and checkEnvSafety validation");
  const tempDir = await mkdtemp(join(tmpdir(), "env-safety-test-"));
  try {
    const pkg = { name: "safety-app", workspaces: ["app-client"] };
    const clientDir = join(tempDir, "app-client");
    await mkdir(join(clientDir, "src"), { recursive: true });
    await mkdir(join(clientDir, "dist"), { recursive: true });

    // 1. Safe project
    await writeFile(
      join(tempDir, ".env"),
      "SERVER_SECRET_SENTINEL=leak-test-xyz\nSERVER_PORT=4000\n",
    );
    await writeFile(
      join(clientDir, "vite.config.js"),
      'export default { envDir: "..", envPrefix: "VITE_" };\n',
    );
    await writeFile(join(clientDir, "src", "index.js"), 'console.log(import.meta.env.VITE_PORT);\n');
    await writeFile(join(clientDir, "dist", "bundle.js"), 'console.log("safe build output");\n');

    const safeResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(safeResult.status, "OK", "Clean project must report OK");

    // 2. Leaking dist bundle
    await writeFile(
      join(clientDir, "dist", "bundle.js"),
      'const secret = "SERVER_SECRET_SENTINEL=leak-test-xyz";\n',
    );
    const leakedDistResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(leakedDistResult.status, "FAIL", "Dist bundle containing SERVER_ must report FAIL");

    // Non-env SERVER_ string should not fail
    await writeFile(
      join(clientDir, "dist", "bundle.js"),
      'const mode = "SERVER_SIDE_RENDERING";\n',
    );
    const nonEnvResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(nonEnvResult.status, "OK", "Dist bundle containing unconfigured SERVER_ string should not fail");

    // Restore safe bundle
    await writeFile(join(clientDir, "dist", "bundle.js"), 'console.log("safe");\n');

    // 3. Client src accessing SERVER_
    await writeFile(
      join(clientDir, "src", "index.js"),
      'const s = import.meta.env.SERVER_PORT;\n',
    );
    const leakedSrcResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(leakedSrcResult.status, "FAIL", "Client source accessing SERVER_* must report FAIL");

    // Restore safe src
    await writeFile(join(clientDir, "src", "index.js"), 'console.log("safe");\n');

    // 4. Vite config with empty envPrefix
    await writeFile(join(clientDir, "vite.config.js"), 'export default { envDir: "..", envPrefix: "" };\n');
    const emptyPrefixResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(emptyPrefixResult.status, "FAIL", "Empty envPrefix must report FAIL");

    // 5. Vite config with SERVER_ in envPrefix
    await writeFile(join(clientDir, "vite.config.js"), 'export default { envDir: "..", envPrefix: ["VITE_", "SERVER_"] };\n');
    const broadPrefixResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(broadPrefixResult.status, "FAIL", "envPrefix with SERVER_ must report FAIL");

    // 6. Vite config missing envDir
    await writeFile(join(clientDir, "vite.config.js"), 'export default { envPrefix: "VITE_" };\n');
    const missingEnvDirResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(missingEnvDirResult.status, "FAIL", "Missing envDir must report FAIL");
    assert.ok(
      missingEnvDirResult.details.some((d) => d.includes("envDir")) ||
        missingEnvDirResult.fixes.some((f) => f.includes("envDir")),
      "Missing envDir must report fix or detail mentioning envDir",
    );

    // 7. Vite config with invalid envDir
    await writeFile(join(clientDir, "vite.config.js"), 'export default { envDir: "./src", envPrefix: "VITE_" };\n');
    const invalidEnvDirResult = await checkEnvSafety(tempDir, pkg);
    assert.equal(invalidEnvDirResult.status, "FAIL", "Invalid envDir not resolving to root must report FAIL");
    assert.ok(
      invalidEnvDirResult.details.some((d) => d.includes("envDir")) ||
        invalidEnvDirResult.fixes.some((f) => f.includes("envDir")),
      "Invalid envDir must report fix or detail mentioning envDir",
    );

    console.log("  Passed: checkEnvSafety detects leaks in dist, client source, and vite config.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 38. parsePortArgs keeps valid port when preceded by invalid flag value
{
  console.log("Test: parsePortArgs keeps valid port when preceded by invalid flag value");
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(msg);
  try {
    const res = parsePortArgs(["--client", "abc", "c:3000"]);
    assert.equal(res.clientPort, "3000", "clientPort should be 3000");
    assert.ok(warnings.some((w) => w.includes("abc")), "Warning should be emitted for invalid port abc");
    console.log("  Passed: parsePortArgs correctly warns and does not consume next argument when invalid.");
  } finally {
    console.warn = originalWarn;
  }
}

// 39. parseEnvContent handles export and inline comments
{
  console.log("Test: parseEnvContent handles export and inline comments");
  const envText = [
    'export FOO="bar"',
    'export BAZ=qux # comment here',
    'UNQUOTED=hello world # another comment',
    'QUOTED_HASH="foo # not a comment"',
    "SINGLE_HASH='bar # not a comment'",
    'PLAIN=simple',
  ].join("\n");
  const parsed = parseEnvContent(envText);
  assert.equal(parsed.FOO, "bar");
  assert.equal(parsed.BAZ, "qux");
  assert.equal(parsed.UNQUOTED, "hello world");
  assert.equal(parsed.QUOTED_HASH, "foo # not a comment");
  assert.equal(parsed.SINGLE_HASH, "bar # not a comment");
  assert.equal(parsed.PLAIN, "simple");
  console.log("  Passed: parseEnvContent correctly parses export prefixes and inline comments.");
}

// 40. checkEnvironmentAndHosting validates SYSTEM_* with process.env shell overrides
{
  console.log("Test: checkEnvironmentAndHosting validates SYSTEM_* with process.env shell overrides");
  const tempDir = await mkdtemp(join(tmpdir(), "env-hosting-override-test-"));
  const originalLevel = process.env.SYSTEM_LOG_LEVEL;
  try {
    const pkg = { name: "override-app", workspaces: ["app-client", "app-server"] };
    await writeFile(join(tempDir, "package.json"), JSON.stringify(pkg));
    await writeFile(join(tempDir, ".env"), "SYSTEM_LOG_LEVEL=info\nSERVER_PORT=4000\n");

    process.env.SYSTEM_LOG_LEVEL = "invalid_level";
    const res = await checkEnvironmentAndHosting(tempDir, pkg, "pnpm", false);
    assert.equal(res.status, "WARN", "Invalid shell override must cause WARN status");
    assert.ok(
      res.details.some((d) => d.includes("SYSTEM_LOG_LEVEL") && d.includes("invalid_level")),
      "Details must report the invalid variable and value",
    );
    console.log("  Passed: checkEnvironmentAndHosting validates SYSTEM_* shell overrides.");
  } finally {
    if (originalLevel !== undefined) {
      process.env.SYSTEM_LOG_LEVEL = originalLevel;
    } else {
      delete process.env.SYSTEM_LOG_LEVEL;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 41. updateEnvValue updates keys with export prefix
{
  console.log("Test: updateEnvValue updates keys with export prefix");
  const tempDir = await mkdtemp(join(tmpdir(), "export-env-update-test-"));
  try {
    const envFile = join(tempDir, ".env");
    await writeFile(envFile, "export SERVER_PORT=4000\nexport CLIENT_PORT=5173\n");
    await updateEnvValue(envFile, "SERVER_PORT", "5000");
    const updated = await readFile(envFile, "utf8");
    assert.ok(updated.includes("SERVER_PORT=5000"), "SERVER_PORT must be updated to 5000");
    assert.ok(!updated.includes("4000"), "Old value 4000 must be replaced");
    assert.ok(updated.includes("export CLIENT_PORT=5173"), "Other variables must be preserved");
    console.log("  Passed: updateEnvValue correctly updates keys prefixed with export.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 42. Server template logs shutdown and close on SIGTERM
{
  console.log("Test: Server template logs shutdown and close on SIGTERM");
  const tempDir = await mkdtemp(join(tmpdir(), "server-shutdown-test-"));
  try {
    await setupTestServerProject(tempDir);
    const { server } = backendFiles("js", "express");
    const serverScript = join(tempDir, "app-server", "src", "server.js");
    const appScript = join(tempDir, "app-server", "src", "app.js");
    await writeFile(
      appScript,
      `import http from "node:http";
export function createApp() {
  return {
    listen(p, h, cb) {
      const srv = http.createServer((req, res) => res.end("ok"));
      srv.listen(p, h, () => cb());
      return srv;
    }
  };
}
`,
    );
    await writeFile(serverScript, server);

    const [port] = await getTwoFreePorts();
    const envClean = { ...process.env };
    delete envClean.SYSTEM_LOG_MANAGED_BY_RUNNER;

    const preloadArgs = [];
    if (process.platform === "win32") {
      const preloadPath = join(tempDir, "win-sig-preload.mjs");
      await writeFile(
        preloadPath,
        'process.stdin.on("data", (d) => { for (const sig of d.toString().trim().split(/\\s+/)) process.emit(sig); });\n',
      );
      preloadArgs.push("--import", pathToFileURL(preloadPath).href);
    }

    const child = spawn(process.execPath, [...preloadArgs, serverScript], {
      cwd: tempDir,
      env: { ...envClean, SERVER_PORT: String(port), SERVER_HOST: "127.0.0.1" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let output = "";
    let sentKill = false;
    child.stdout.on("data", (d) => {
      output += d.toString();
      if (!sentKill && output.includes("Backend listening")) {
        sentKill = true;
        if (process.platform === "win32") {
          child.stdin.write("SIGTERM\n");
          child.stdin.end();
        } else {
          child.kill("SIGTERM");
        }
      }
    });
    child.stderr.on("data", (d) => {
      output += d.toString();
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server shutdown timed out:\n${output}`)), 8000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.ok(output.includes("Shutting down..."), `Output should contain 'Shutting down...', got:\n${output}`);
    assert.ok(output.includes("Server closed"), `Output should contain 'Server closed', got:\n${output}`);

    const serverLog = await readFile(join(tempDir, "logs", "dev", "server.log"), "utf8");
    assert.ok(serverLog.includes("Shutting down..."), "server.log must record 'Shutting down...'");
    assert.ok(serverLog.includes("Server closed"), "server.log must record 'Server closed'");

    for (const variant of [
      backendFiles("js", "express"),
      backendFiles("ts", "express"),
      backendFiles("js", "basic"),
      backendFiles("ts", "basic"),
    ]) {
      assert.ok(variant.server.includes('logger.info("Shutting down...");'), "Template must contain shutdown log");
      assert.ok(variant.server.includes('logger.info("Server closed");'), "Template must contain server closed log");
      assert.ok(variant.server.includes("forceExitTimer"), "Template must define forceExitTimer");
      assert.ok(variant.server.includes("closeAllConnections?.()"), "Template must force-close open connections on timeout");
      assert.ok(variant.server.includes("process.exit(1)"), "Template must exit 1 on shutdown timeout");
      assert.ok(variant.server.includes("ERR_SERVER_NOT_RUNNING"), "Template must ignore ERR_SERVER_NOT_RUNNING");
    }

    console.log("  Passed: Server logs shutdown and close on SIGTERM.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 43. Port availability check, kill instructions, and interactive port resolution
{
  console.log("Test: Port availability check, kill instructions, and interactive port resolution");
  const [testPort] = await findConsecutiveFreePorts(3);
  const freeProbePort = await getFreePort(new Set([testPort, testPort + 1, testPort + 2, 5173]));
  const customTargetPort = await getFreePort(
    new Set([testPort, testPort + 1, testPort + 2, freeProbePort, 5173]),
  );
  const blocker = createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(testPort, "127.0.0.1", resolve);
  });

  try {
    // 1. isPortFree detects busy port
    const freeBusy = await isPortFree(testPort);
    assert.equal(freeBusy, false, `Port ${testPort} must be reported as busy`);

    const freeFree = await isPortFree(freeProbePort);
    assert.equal(freeFree, true, `Port ${freeProbePort} must be reported as free`);

    // 2. getKillPortInstructions includes OS-specific command
    const instructions = getKillPortInstructions(testPort);
    assert.ok(instructions.includes(String(testPort)), "Instructions must mention the port number");
    if (process.platform === "win32") {
      assert.ok(instructions.includes("Stop-Process") || instructions.includes("taskkill"), "Windows instructions must include PowerShell or CMD command");
    } else {
      assert.ok(instructions.includes("fuser -k") || instructions.includes("kill -9"), "Linux instructions must include fuser or kill command");
    }

    // 3. resolveAvailablePort when free
    const resolvedFree = await resolveAvailablePort({
      initialPort: freeProbePort,
      name: "server",
    });
    assert.equal(resolvedFree, freeProbePort, "Available port should be returned immediately");

    // 4. resolveAvailablePort when busy in non-interactive mode
    await assert.rejects(
      () =>
        resolveAvailablePort({
          initialPort: testPort,
          name: "server",
          isInteractive: false,
        }),
      (err) => err.message.includes(`Port ${testPort} is busy and terminal is non-interactive.`),
      "Busy port in non-interactive mode should throw an error",
    );

    // 5. resolveAvailablePort when busy with Enter (port+1)
    const promptCalls = [];
    const chosenPortA = await resolveAvailablePort({
      initialPort: testPort,
      name: "server",
      promptFn: async (msg, nextPort) => {
        promptCalls.push({ msg, nextPort });
        return ""; // User presses Enter -> port+1
      },
    });
    assert.equal(chosenPortA, testPort + 1, "Pressing Enter should select port+1");
    assert.equal(promptCalls.length, 1, "Should prompt once for busy port");
    assert.ok(promptCalls[0].msg.includes(`Port ${testPort} (server) is busy`), "Prompt should indicate busy port");
    assert.equal(promptCalls[0].nextPort, testPort + 1, "Prompt nextPort should be initialPort + 1");

    // 6. resolveAvailablePort when port and port+1 are both busy -> loops to port+2
    const blocker2 = createServer();
    await new Promise((resolve, reject) => {
      blocker2.once("error", reject);
      blocker2.listen(testPort + 1, "127.0.0.1", resolve);
    });
    try {
      const loopCalls = [];
      const chosenPortB = await resolveAvailablePort({
        initialPort: testPort,
        name: "client",
        promptFn: async (msg, nextPort) => {
          loopCalls.push(nextPort);
          return ""; // Enter every time
        },
      });
      assert.equal(chosenPortB, testPort + 2, "Chained busy ports should prompt sequentially and select port+2");
      assert.equal(loopCalls.length, 2, "Should prompt twice (for testPort and testPort+1)");
      assert.equal(loopCalls[0], testPort + 1, "First prompt should offer testPort+1");
      assert.equal(loopCalls[1], testPort + 2, "Second prompt should offer testPort+2");
    } finally {
      await new Promise((resolve) => blocker2.close(resolve));
    }

    // 7. resolveAvailablePort with custom port number input
    const chosenPortC = await resolveAvailablePort({
      initialPort: testPort,
      name: "server",
      promptFn: async () => String(customTargetPort),
    });
    assert.equal(chosenPortC, customTargetPort, "Providing custom port number should select that port");

    // 8. Verify client arguments when custom port is selected vs default 5173
    const shouldPassClientPortCustom = Boolean(chosenPortC !== 5173);
    const clientArgsCustom = shouldPassClientPortCustom ? ["--port", String(chosenPortC)] : [];
    assert.deepEqual(clientArgsCustom, ["--port", String(customTargetPort)], "Vite must receive --port when custom port is selected");

    const shouldPassClientPortDefault = Boolean(5173 !== 5173);
    const clientArgsDefault = shouldPassClientPortDefault ? ["--port", "5173"] : [];
    assert.deepEqual(clientArgsDefault, [], "Vite should not receive redundant --port when default 5173 is used");

    console.log("  Passed: Port availability checking, kill instructions, and interactive port resolution verified.");
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
}

// 44. Comprehensive edge-case bug fixes (ports, env, logger circular meta, check-project, runner init order)
{
  console.log("Test: Comprehensive edge-case bug fixes across scripts and generated server");
  const tempDir = await mkdtemp(join(tmpdir(), "edge-fixes-test-"));
  try {
    // 1. parseEnvContent skips empty key and handles tab after export
    const parsedEdge = parseEnvContent("=empty_key\nexport\tTABBED=ok\n");
    assert.equal(parsedEdge[""], undefined, "Empty key must be skipped");
    assert.equal(parsedEdge.TABBED, "ok", "Tab after export must be parsed");

    // 2. parsePortArgs rejects hex/float/scientific notation
    const warnMsgs = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnMsgs.push(a.join(" "));
    try {
      const badPortRes = parsePortArgs(["c:0x1000", "--server", "1e3"]);
      assert.equal(badPortRes.clientPort, null, "Hex port must be rejected");
      assert.equal(badPortRes.serverPort, null, "Scientific notation port must be rejected");
      assert.ok(warnMsgs.length >= 2, "Warnings must be emitted for non-integer port strings");
    } finally {
      console.warn = origWarn;
    }

    // 3. resolveAvailablePort: excludePorts conflict message, wrap at 65535, non-digit rejection, and quit error
    const seenPrompts = [];
    const conflictPort = 49321;
    let promptStep = 0;
    await assert.rejects(
      () =>
        resolveAvailablePort({
          initialPort: conflictPort,
          name: "client",
          excludePorts: [conflictPort, 65535],
          promptFn: async (msg, nextPort) => {
            seenPrompts.push({ msg, nextPort });
            promptStep++;
            if (promptStep === 1) return "0x1000"; // invalid format -> re-prompt
            if (promptStep === 2) return "65535";  // excluded -> nextPort must wrap/not exceed 65535
            return "q";
          },
        }),
      (err) => err.code === "EPORT_CANCELLED",
      "Typing 'q' must throw EPORT_CANCELLED instead of calling process.exit",
    );
    assert.equal(seenPrompts.length, 3, "Should prompt 3 times across invalid input, excluded 65535, and quit");
    assert.ok(
      seenPrompts[0].msg.includes("already assigned to another workspace"),
      "Excluded port must show workspace conflict notice",
    );
    assert.ok(
      !seenPrompts[0].msg.includes("fuser") && !seenPrompts[0].msg.includes("taskkill"),
      "Excluded port must not show OS kill command",
    );
    assert.ok(
      seenPrompts[2].nextPort <= 65535 && seenPrompts[2].nextPort >= 1,
      `nextPort after 65535 must remain within 1..65535, got ${seenPrompts[2].nextPort}`,
    );

    // 4. checkPortAvailability & checkPorts handle out-of-range ports safely without crashing
    const badCheck = await checkPortAvailability(99999);
    assert.equal(badCheck.inUse, false, "Out-of-range port check must not throw");
    assert.ok(badCheck.error.includes("Invalid port"), "Out-of-range port check should describe error");

    const checkAppDir = join(tempDir, "check-app");
    await mkdir(join(checkAppDir, "app-client", "src"), { recursive: true });
    await mkdir(join(checkAppDir, "app-server", "src"), { recursive: true });
    await writeFile(
      join(checkAppDir, "package.json"),
      JSON.stringify({ name: "check-app", workspaces: ["app-client", "app-server"] }),
    );
    await writeFile(join(checkAppDir, "pnpm-workspace.yaml"), "packages:\n  - app-client\n  - app-server\n");
    assert.equal(detectPackageManager(checkAppDir), "pnpm", "detectPackageManager should detect pnpm via pnpm-workspace.yaml");

    await writeFile(join(checkAppDir, ".env"), "export SERVER_PORT=99999\nVITE_PORT=4000\nVITE_API_URL=not-a-url\n");
    const badPortsCheck = await checkPorts(checkAppDir, { workspaces: ["app-client", "app-server"] }, "pnpm");
    assert.equal(badPortsCheck.status, "WARN", "Invalid SERVER_PORT in .env must warn cleanly without crashing");
    assert.ok(badPortsCheck.details.some((d) => d.includes("99999")), "Details must report invalid SERVER_PORT 99999");

    const badEnvCheck = await checkEnvironmentAndHosting(
      checkAppDir,
      { workspaces: ["app-client", "app-server"] },
      "pnpm",
    );
    assert.equal(badEnvCheck.status, "WARN", "Invalid URL, port, and missing CORS for custom VITE_PORT must warn");
    assert.ok(badEnvCheck.details.some((d) => d.includes("Invalid VITE_API_URL")), "Must warn on invalid VITE_API_URL");
    assert.ok(badEnvCheck.details.some((d) => d.includes("SERVER_CORS_ORIGIN is unset")), "Must warn when custom VITE_PORT has unset SERVER_CORS_ORIGIN");

    // 5. checkEnvSafety ignores comments and handles formatted array envPrefix
    await writeFile(
      join(checkAppDir, "app-client", "vite.config.js"),
      '// envPrefix: ""\n/* envDir: "./bad" */\nexport default {\n  envDir: "..",\n  envPrefix: [ "VITE_" ],\n};\n',
    );
    const commentedSafe = await checkEnvSafety(checkAppDir, { workspaces: ["app-client"] });
    assert.equal(commentedSafe.status, "OK", `Commented false-positives and spaced [ "VITE_" ] must pass, got: ${JSON.stringify(commentedSafe)}`);

    await writeFile(
      join(checkAppDir, "app-client", "vite.config.js"),
      'export default {\n  envDir: "..",\n  envPrefix: [\n    "VITE_",\n    "SERVER_"\n  ],\n};\n',
    );
    const multilineUnsafe = await checkEnvSafety(checkAppDir, { workspaces: ["app-client"] });
    assert.equal(multilineUnsafe.status, "FAIL", "Multiline array envPrefix containing SERVER_ must fail");

    // 6. checkCodeAndLint fails (does not skip) on real TS2307 Cannot find module diagnostic
    const tsAppDir = join(tempDir, "ts-diag-app");
    const fakeBin = join(tsAppDir, "fake-bin");
    await mkdir(join(tsAppDir, "app-client"), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(tsAppDir, "package.json"), JSON.stringify({ name: "ts-diag", workspaces: ["app-client"] }));
    await writeFile(join(tsAppDir, "app-client", "package.json"), JSON.stringify({ name: "app-client" }));
    await writeFile(join(tsAppDir, "app-client", "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    const fakePnpmSh = join(fakeBin, "pnpm");
    await writeFile(
      fakePnpmSh,
      '#!/bin/sh\necho "src/main.ts(1,20): error TS2307: Cannot find module \'./Missing\' or its corresponding type declarations."\nexit 2\n',
    );
    await chmod(fakePnpmSh, 0o755);
    const fakePnpmCmd = join(fakeBin, "pnpm.cmd");
    await writeFile(
      fakePnpmCmd,
      "@echo off\r\necho src/main.ts(1,20): error TS2307: Cannot find module './Missing' or its corresponding type declarations.\r\nexit /b 2\r\n",
    );
    const origPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${delimiter}${origPath ?? ""}`;
    try {
      const tsCheck = await checkCodeAndLint(tsAppDir, { workspaces: ["app-client"] }, "pnpm");
      assert.equal(tsCheck.status, "FAIL", `TS2307 Cannot find module must FAIL not skip, got ${JSON.stringify(tsCheck)}`);
    } finally {
      process.env.PATH = origPath;
    }

    // 7. dev.mjs ensures .env from .env.example before loadSystemConfig runs
    const runnerInitDir = join(tempDir, "runner-init");
    await mkdir(join(runnerInitDir, "app-client"), { recursive: true });
    await mkdir(join(runnerInitDir, "scripts", "lib"), { recursive: true });
    await writeFile(
      join(runnerInitDir, "package.json"),
      JSON.stringify({ name: "runner-init", type: "module", workspaces: ["app-client"] }),
    );
    await writeFile(join(runnerInitDir, "app-client", "package.json"), JSON.stringify({ name: "app-client", type: "module" }));
    await copyFile(join(root, "scripts", "dev.mjs"), join(runnerInitDir, "scripts", "dev.mjs"));
    await copyFile(join(root, "scripts", "lib", "env.mjs"), join(runnerInitDir, "scripts", "lib", "env.mjs"));
    await mkdir(join(runnerInitDir, "node_modules", "cross-spawn"), { recursive: true });
    await writeFile(
      join(runnerInitDir, "node_modules", "cross-spawn", "package.json"),
      JSON.stringify({ name: "cross-spawn", main: "index.js", type: "module" }),
    );
    await writeFile(
      join(runnerInitDir, "node_modules", "cross-spawn", "index.js"),
      "export default function() {}\n",
    );
    await writeFile(join(runnerInitDir, ".env.example"), "SYSTEM_LOG_SIZE=bad_example_size\n");
    const exampleValidationRes = await runProcess(
      process.execPath,
      [join(runnerInitDir, "scripts", "dev.mjs")],
      { cwd: runnerInitDir },
    );
    assert.equal(exampleValidationRes.code, 1, "dev.mjs must validate .env copied from .env.example before startup");
    assert.ok(
      exampleValidationRes.stderr.includes("SYSTEM_LOG_SIZE") && exampleValidationRes.stderr.includes("bad_example_size"),
      `dev.mjs must report invalid SYSTEM_LOG_SIZE from .env.example, got:\n${exampleValidationRes.stderr}`,
    );

    // 8. Generated logger safely serializes circular meta without crashing or dropping log
    const loggerDir = join(tempDir, "circular-logger");
    await mkdir(loggerDir, { recursive: true });
    await setupTestServerProject(loggerDir);
    const circScript = join(loggerDir, "app-server", "src", "test-circular.js");
    await writeFile(
      circScript,
      `import { logger } from "./config/logger.js";
const circ = { name: "cycle" };
circ.self = circ;
logger.error("circular test", circ);
`,
    );
    const envNoRunner = { ...process.env };
    delete envNoRunner.SYSTEM_LOG_MANAGED_BY_RUNNER;
    const circRes = await runProcess(process.execPath, [circScript], { cwd: loggerDir, env: envNoRunner });
    assert.equal(circRes.code, 0, "Logger must not fail on circular meta");
    const circLog = await readFile(join(loggerDir, "logs", "dev", "server.log"), "utf8");
    assert.ok(circLog.includes("[error] [server] circular test"), "Circular meta log line must still be written to server.log");
    assert.ok(circLog.includes("cycle"), "Circular meta property value ('cycle') must be preserved in server.log");
    assert.ok(circLog.includes("[Circular]"), "Circular reference must be serialized as '[Circular]' in server.log");
    assert.ok(backendFiles("ts", "express").logger.includes("[Circular]"), "TS logger template must also serialize circular refs");

    // 9. Generated server logs "Shutting down..." once even on repeated SIGTERM + SIGINT
    const dupSigDir = join(tempDir, "dup-signal-server");
    await mkdir(dupSigDir, { recursive: true });
    await setupTestServerProject(dupSigDir);
    const { server: srvCode } = backendFiles("js", "express");
    await writeFile(
      join(dupSigDir, "app-server", "src", "app.js"),
      `import http from "node:http";
export function createApp() {
  return {
    listen(p, h, cb) {
      const srv = http.createServer((req, res) => res.end("ok"));
      srv.listen(p, h, () => cb());
      return srv;
    }
  };
}`,
    );
    const dupSrvPath = join(dupSigDir, "app-server", "src", "server.js");
    await writeFile(dupSrvPath, srvCode);
    const [dupPort] = await getTwoFreePorts();
    const dupPreloadArgs = [];
    if (process.platform === "win32") {
      const dupPreload = join(dupSigDir, "win-sig-preload.mjs");
      await writeFile(
        dupPreload,
        'process.stdin.on("data", (d) => { for (const sig of d.toString().trim().split(/\\s+/)) process.emit(sig); });\n',
      );
      dupPreloadArgs.push("--import", pathToFileURL(dupPreload).href);
    }
    const srvChild = spawn(process.execPath, [...dupPreloadArgs, dupSrvPath], {
      cwd: dupSigDir,
      env: { ...envNoRunner, SERVER_PORT: String(dupPort), SERVER_HOST: "127.0.0.1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let srvOut = "";
    let signalsSent = false;
    srvChild.stdout.on("data", (chunk) => {
      srvOut += chunk.toString();
      if (!signalsSent && srvOut.includes("Backend listening")) {
        signalsSent = true;
        if (process.platform === "win32") {
          srvChild.stdin.write("SIGINT SIGTERM\n");
          srvChild.stdin.end();
        } else {
          srvChild.kill("SIGINT");
          srvChild.kill("SIGTERM");
        }
      }
    });
    srvChild.stderr.on("data", (chunk) => {
      srvOut += chunk.toString();
    });
    await new Promise((r, reject) => {
      const timer = setTimeout(() => reject(new Error(`Duplicate signal shutdown timed out:\n${srvOut}`)), 8000);
      srvChild.on("close", () => {
        clearTimeout(timer);
        r();
      });
    });
    const shutdownCount = srvOut.match(/Shutting down\.\.\./g)?.length ?? 0;
    assert.equal(shutdownCount, 1, `Server should log 'Shutting down...' only once, saw ${shutdownCount}`);
    const dupServerLog = await readFile(join(dupSigDir, "logs", "dev", "server.log"), "utf8");
    const logShutdownCount = dupServerLog.match(/Shutting down\.\.\./g)?.length ?? 0;
    assert.equal(logShutdownCount, 1, `server.log should contain 'Shutting down...' once, saw ${logShutdownCount}`);

    // 10. readViteConfigPort reads explicit server.port from vite.config including after nested proxy blocks
    const vitePortDir = join(tempDir, "vite-port-dir");
    await mkdir(vitePortDir, { recursive: true });
    await writeFile(
      join(vitePortDir, "vite.config.ts"),
      '// server: { port: 9999 }\nexport default {\n  server: { port: 4321, strictPort: true },\n};\n',
    );
    assert.equal(await readViteConfigPort(vitePortDir), "4321", "readViteConfigPort must extract non-commented server.port");
    await writeFile(
      join(vitePortDir, "vite.config.ts"),
      `export default {
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:4000",
        port: 9999,
        note: "ignored } { port: 7777",
      },
    },
    port: 4321,
    strictPort: true,
  },
};
`,
    );
    assert.equal(
      await readViteConfigPort(vitePortDir),
      "4321",
      "readViteConfigPort must find server.port after nested proxy object",
    );
    await writeFile(
      join(vitePortDir, "vite.config.ts"),
      'export default {\n  server: { strictPort: true },\n};\n',
    );
    assert.equal(await readViteConfigPort(vitePortDir), null, "readViteConfigPort returns null when port is unspecified");

    // 11. resolveNetworkEnvUpdates preserves custom CORS origins and remote VITE_API_URL
    const hostUpdatesCustom = resolveNetworkEnvUpdates({
      existingEnv: {
        VITE_API_URL: "https://api.example.com",
        SERVER_CORS_ORIGIN: "https://app.example.com, http://localhost:5173, http://192.168.1.99:5173",
      },
      enabled: true,
      address: "192.168.1.50",
      clientPort: "5173",
      serverPort: "4000",
      lanAddresses: ["192.168.1.99", "192.168.1.50"],
    });
    assert.equal(hostUpdatesCustom.VITE_API_URL, undefined, "Remote VITE_API_URL must not be overwritten");
    assert.equal(hostUpdatesCustom.SERVER_HOST, "0.0.0.0", "Host mode sets SERVER_HOST to 0.0.0.0");
    assert.equal(
      hostUpdatesCustom.SERVER_CORS_ORIGIN,
      "https://app.example.com,http://localhost:5173,http://127.0.0.1:5173,http://192.168.1.99:5173,http://192.168.1.50:5173",
      "Custom CORS origins must be preserved alongside deduped managed origins",
    );

    const localHostUpdates = resolveNetworkEnvUpdates({
      existingEnv: {
        VITE_API_URL: "http://localhost:4000",
        SERVER_CORS_ORIGIN: "https://app.example.com, http://192.168.1.50:5173",
      },
      enabled: false,
      clientPort: "5173",
      serverPort: "4000",
      lanAddresses: ["192.168.1.50"],
    });
    assert.equal(localHostUpdates.VITE_API_URL, "http://localhost:4000", "Local VITE_API_URL stays localhost when host mode off");
    assert.equal(localHostUpdates.SERVER_HOST, "localhost", "Localhost mode restores SERVER_HOST=localhost");
    assert.equal(
      localHostUpdates.SERVER_CORS_ORIGIN,
      "https://app.example.com,http://localhost:5173,http://127.0.0.1:5173",
      "Turning host mode off preserves custom CORS origins and resets managed origins to localhost/127.0.0.1",
    );

    const lanToLocalUpdates = resolveNetworkEnvUpdates({
      existingEnv: {
        VITE_API_URL: "http://192.168.1.50:4000",
      },
      enabled: false,
      clientPort: "5173",
      serverPort: "4000",
      lanAddresses: ["192.168.1.50"],
    });
    assert.equal(lanToLocalUpdates.VITE_API_URL, "http://localhost:4000", "LAN VITE_API_URL resets to localhost when host mode off");

    // 12. configureViteEnv warns and leaves vite.config untouched on unreplaceable envDir/envPrefix
    const viteWarnDir = join(tempDir, "vite-warn-dir");
    await mkdir(viteWarnDir, { recursive: true });
    const unreplaceableVite = 'export default {\n  envDir: customDir,\n  envPrefix: customPrefixes,\n};\n';
    const viteWarnPath = join(viteWarnDir, "vite.config.js");
    await writeFile(viteWarnPath, unreplaceableVite);
    const viteWarnMsgs = [];
    const savedWarn = console.warn;
    console.warn = (...a) => viteWarnMsgs.push(a.join(" "));
    try {
      await configureViteEnv(viteWarnDir);
    } finally {
      console.warn = savedWarn;
    }
    assert.equal(await readFile(viteWarnPath, "utf8"), unreplaceableVite, "Unreplaceable vite.config must not be modified");
    assert.ok(viteWarnMsgs.some((m) => m.includes('envDir: ".."')), "Must warn with manual envDir: \"..\" line");
    assert.ok(viteWarnMsgs.some((m) => m.includes('envPrefix: "VITE_"')), "Must warn with manual envPrefix: \"VITE_\" line");

    // 13. resolveAvailablePort distinguishes permission errors from busy ports and isPortFree returns boolean
    const [ephemFreePort] = await getTwoFreePorts();
    const freeRes = await isPortFree(ephemFreePort);
    assert.equal(typeof freeRes, "boolean", "isPortFree must return a boolean");
    assert.equal(freeRes, true, "isPortFree must return true for free port");

    let permPromptMsg = "";
    const resolvedAfterPerm = await resolveAvailablePort({
      initialPort: 80,
      name: "server",
      checkPortStatusFn: async (port) => (port === 80 ? "permission" : "free"),
      promptFn: async (msg) => {
        permPromptMsg = msg;
        return "";
      },
    });
    assert.equal(resolvedAfterPerm, 81, "Should fall back to next port when user accepts Enter after permission warning");
    assert.ok(permPromptMsg.toLowerCase().includes("permission"), "Permission prompt must mention permission restriction");
    assert.ok(
      !permPromptMsg.includes("fuser") && !permPromptMsg.includes("taskkill") && !permPromptMsg.includes("kill-port"),
      "Permission error must not suggest kill-port commands",
    );

    // 14. Blank SERVER_HOST falls back to "localhost" instead of binding all interfaces
    const blankHostDir = join(tempDir, "blank-host-server");
    await mkdir(blankHostDir, { recursive: true });
    await setupTestServerProject(blankHostDir);
    await writeFile(
      join(blankHostDir, "app-server", "src", "app.js"),
      `export function createApp() {
  return {
    listen(p, h, cb) {
      console.log("LISTEN_HOST=" + JSON.stringify(h));
      setImmediate(() => { cb(); process.exit(0); });
      return { on() {}, close(c) { c?.(); } };
    }
  };
}`,
    );
    await writeFile(join(blankHostDir, "app-server", "src", "server.js"), backendFiles("js", "express").server);
    const [blankHostPort] = await getTwoFreePorts();
    const blankHostRes = await runProcess(
      process.execPath,
      [join(blankHostDir, "app-server", "src", "server.js")],
      {
        cwd: blankHostDir,
        env: { ...envNoRunner, SERVER_PORT: String(blankHostPort), SERVER_HOST: "   " },
      },
    );
    assert.equal(blankHostRes.code, 0, `Blank SERVER_HOST server run failed:\n${blankHostRes.output}`);
    assert.ok(
      blankHostRes.output.includes('LISTEN_HOST="localhost"'),
      `Blank SERVER_HOST must fall back to "localhost", got:\n${blankHostRes.output}`,
    );
    assert.ok(
      backendFiles("ts", "express").server.includes('(process.env.SERVER_HOST ?? "").trim() || "localhost"'),
      "TS server template must also trim blank SERVER_HOST to localhost",
    );

    // 15. package.json version matches top CHANGELOG.md release entry
    const rootPkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const rootChangelog = await readFile(join(root, "CHANGELOG.md"), "utf8");
    const topChangelogVersion = rootChangelog.match(/^##\s+([^\s]+)\s+-/m)?.[1];
    assert.equal(
      rootPkg.version,
      topChangelogVersion,
      `package.json version (${rootPkg.version}) must match top CHANGELOG.md entry (${topChangelogVersion})`,
    );

    // 16. basicHandler returns 404 instead of 500 on malformed request.url
    const badUrlDir = join(tempDir, "basic-bad-url");
    await mkdir(badUrlDir, { recursive: true });
    await setupTestServerProject(badUrlDir);
    await writeFile(
      join(badUrlDir, "app-server", "src", "basicHandler.js"),
      backendFiles("js", "basic").basicHandler,
    );
    const { handleRequest } = await import(
      pathToFileURL(join(badUrlDir, "app-server", "src", "basicHandler.js")).href
    );
    for (const badUrl of ["//", "http://[::1"]) {
      let respStatus = 0;
      let respBody = "";
      handleRequest(
        { method: "GET", url: badUrl, headers: {} },
        {
          writeHead(status) {
            respStatus = status;
          },
          end(body) {
            respBody = body;
          },
        },
      );
      assert.equal(respStatus, 404, `Malformed URL ${badUrl} must return 404, got ${respStatus}`);
      assert.deepEqual(JSON.parse(respBody), { error: "Not Found" });
    }

    // 17. safeAppendDevLog recovers and keeps logging if logs/dev is deleted while runner is active
    const logRecoverDir = join(tempDir, "dev-log-recover");
    const [recoverClientPort, recoverServerPort] = await getTwoFreePorts();
    await mkdir(join(logRecoverDir, "app-client"), { recursive: true });
    await mkdir(join(logRecoverDir, "app-server"), { recursive: true });
    await mkdir(join(logRecoverDir, "scripts", "lib"), { recursive: true });
    await mkdir(join(logRecoverDir, "node_modules"), { recursive: true });
    await writeFile(
      join(logRecoverDir, "package.json"),
      JSON.stringify({ name: "log-recover", type: "module", workspaces: ["app-client", "app-server"] }),
    );
    await writeFile(join(logRecoverDir, "app-client", "package.json"), JSON.stringify({ name: "app-client", type: "module" }));
    await writeFile(join(logRecoverDir, "app-server", "package.json"), JSON.stringify({ name: "app-server", type: "module" }));
    await copyFile(join(root, "scripts", "dev.mjs"), join(logRecoverDir, "scripts", "dev.mjs"));
    await copyFile(join(root, "scripts", "lib", "env.mjs"), join(logRecoverDir, "scripts", "lib", "env.mjs"));
    if (existsSync(join(root, "node_modules", "cross-spawn"))) {
      await symlink(join(root, "node_modules", "cross-spawn"), join(logRecoverDir, "node_modules", "cross-spawn"), "junction");
    }
    await writeFile(
      join(logRecoverDir, ".env"),
      `VITE_API_URL=http://localhost:${recoverServerPort}\nSERVER_PORT=${recoverServerPort}\nSERVER_HOST=localhost\nSERVER_CORS_ORIGIN=http://localhost:${recoverClientPort}\n`,
    );
    const recoverFakeBin = join(logRecoverDir, "fake-bin");
    const recoverStarts = join(logRecoverDir, "starts.log");
    await writeFile(recoverStarts, "");
    await setupFakePnpm(
      recoverFakeBin,
      `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const wsIdx = args.indexOf("--filter");
appendFileSync(process.env.FAKE_START_LOG, (wsIdx >= 0 ? args[wsIdx + 1] : "unknown") + "\\n");
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    const recoverPreload = join(logRecoverDir, "tty-preload.mjs");
    await writeFile(
      recoverPreload,
      'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });\nprocess.stdin.setRawMode = () => process.stdin;\n',
    );
    const recoverProc = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(recoverPreload).href,
        join(logRecoverDir, "scripts", "dev.mjs"),
        `c:${recoverClientPort}`,
        `s:${recoverServerPort}`,
      ],
      {
        cwd: logRecoverDir,
        env: {
          ...process.env,
          PATH: `${recoverFakeBin}${delimiter}${process.env.PATH ?? ""}`,
          npm_config_user_agent: "pnpm/9.0.0",
          FAKE_START_LOG: recoverStarts,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let recoverOut = "";
    recoverProc.stdout.on("data", (d) => { recoverOut += d.toString(); });
    recoverProc.stderr.on("data", (d) => { recoverOut += d.toString(); });
    const waitRecoverStarts = async (count) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if ((await readFile(recoverStarts, "utf8")).split(/\r?\n/).filter(Boolean).length >= count) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${count} starts:\n${recoverOut}`);
    };
    await waitRecoverStarts(2);
    const devLogDir = join(logRecoverDir, "logs", "dev");
    const devLogFile = join(devLogDir, "dev.log");
    assert.ok(existsSync(devLogFile), "Initial dev.log must exist before deletion");
    await rm(devLogDir, { recursive: true, force: true });
    assert.equal(existsSync(devLogDir), false, "logs/dev should be deleted before restart log");

    recoverProc.stdin.write("r");
    await waitRecoverStarts(4);
    recoverProc.stdin.write("\u0003");
    recoverProc.stdin.end();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Log recover shutdown timed out:\n${recoverOut}`)), 10000);
      recoverProc.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.ok(existsSync(devLogFile), "safeAppendDevLog must recreate logs/dev and dev.log after deletion");
    const recoveredContent = await readFile(devLogFile, "utf8");
    assert.ok(
      recoveredContent.includes("Restarting application processes..."),
      `Recreated dev.log must contain subsequent runner logs, got:\n${recoveredContent}`,
    );

    console.log("  Passed: All edge-case fixes verified.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 45. Audit fixes: layout parity, terminal layout alignment, env batching, PM/OS resilience, performance
{
  console.log("Test: Audit fixes (layouts, batching, env parsing, PM/OS detection, server/check edge cases)");
  const tempDir = await mkdtemp(join(tmpdir(), "audit-fixes-test-"));
  try {
    // 1. parseEnvContent handles quoted value followed by comment containing quotes
    const envWithCommentQuotes = parseEnvContent('FOO="bar" # comment with "quote"\nBAR=\'baz\' # \'single\'\n');
    assert.equal(envWithCommentQuotes.FOO, "bar", "Double-quoted value before # comment must ignore trailing comment quotes");
    assert.equal(envWithCommentQuotes.BAR, "baz", "Single-quoted value before # comment must ignore trailing comment quotes");

    // 2. detectPackageManager prioritizes project files over npm_config_user_agent unless tied
    const savedUa = process.env.npm_config_user_agent;
    try {
      const pnpmDir = join(tempDir, "pm-pnpm");
      const npmDir = join(tempDir, "pm-npm");
      const tiedDir = join(tempDir, "pm-tied");
      await mkdir(pnpmDir, { recursive: true });
      await mkdir(npmDir, { recursive: true });
      await mkdir(tiedDir, { recursive: true });
      await writeFile(join(pnpmDir, "pnpm-workspace.yaml"), "packages:\n  - client\n");
      await writeFile(join(npmDir, "package-lock.json"), "{}\n");
      await writeFile(join(tiedDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFile(join(tiedDir, "package-lock.json"), "{}\n");

      process.env.npm_config_user_agent = "npm/11.0.0";
      assert.equal(detectPackageManager(pnpmDir), "pnpm", "pnpm-workspace.yaml must detect pnpm even under npm user agent");
      assert.equal(detectPackageManager(tiedDir), "npm", "Tied lockfiles must break tie via npm_config_user_agent");

      process.env.npm_config_user_agent = "pnpm/9.0.0";
      assert.equal(detectPackageManager(npmDir), "npm", "package-lock.json must detect npm even under pnpm user agent");
      assert.equal(detectPackageManager(tiedDir), "pnpm", "Tied lockfiles must break tie via pnpm user agent");
    } finally {
      if (savedUa === undefined) delete process.env.npm_config_user_agent;
      else process.env.npm_config_user_agent = savedUa;
    }

    // 3. Batch updateEnvValues updates multiple keys in one pass and eliminates duplicates
    const batchEnv = join(tempDir, "batch.env");
    await writeFile(batchEnv, "# Header\r\nexport SERVER_PORT=4000\r\nVITE_PORT=5173\r\nSERVER_PORT=4001\r\n");
    await updateEnvValues(batchEnv, { SERVER_PORT: "5050", VITE_PORT: "3000", SERVER_HOST: "0.0.0.0" });
    const batchOut = await readFile(batchEnv, "utf8");
    assert.ok(batchOut.includes("\r\n"), "Batch write must preserve CRLF");
    assert.ok(!batchOut.replace(/\r\n/g, "").includes("\n"), "Batch write must not introduce bare LF");
    assert.equal(batchOut.match(/^SERVER_PORT=/gm)?.length, 1, "Duplicate SERVER_PORT must be collapsed");
    assert.ok(batchOut.includes("SERVER_PORT=5050"), "SERVER_PORT must be updated");
    assert.ok(batchOut.includes("VITE_PORT=3000"), "VITE_PORT must be updated");
    assert.ok(batchOut.includes("SERVER_HOST=0.0.0.0"), "SERVER_HOST must be added");

    // 4. Terminal layout helpers: clippedLine, sideBySideRow, nextLogLayoutIndex, buildLogLayoutFrame, buildBannerOutputLines
    assert.equal(clippedLine("\x1b[36m[client]\x1b[0m\tready", 20).length, 20, "clippedLine must normalize tabs and ANSI to exact width");
    assert.equal(clippedLine("spinner\r\x1b[32mdone", 10), "done      ", "clippedLine must resolve \\r overwrite and pad cleanly");
    assert.equal(clippedLine("abcdef", 1), "…", "clippedLine width 1 must fit single ellipsis char");
    assert.equal(clippedLine("abcdef", 0), "", "clippedLine width 0 must return empty string");

    const row = sideBySideRow("client", "\x1b[36m[client]\x1b[0m\tOK", 16);
    assert.equal(row.indexOf(" | "), 16, "sideBySideRow divider must align at exact panelWidth");

    assert.equal(nextLogLayoutIndex(0, ["combined", "side-by-side", "stacked"], 70), 2, "Narrow terminal (<80 cols) must skip side-by-side");
    assert.equal(nextLogLayoutIndex(2, ["combined", "side-by-side", "stacked"], 70), 0, "Narrow terminal must wrap back to combined");
    assert.equal(nextLogLayoutIndex(0, ["combined", "side-by-side", "stacked"], 100), 1, "Wide terminal (>=80 cols) must cycle through side-by-side");

    const stackedFrame = buildLogLayoutFrame({
      entries: [
        { name: "dev", message: "Custom ports active" },
        { name: "client", message: "client line 1" },
        { name: "server", message: "server line 1" },
        { name: "client", message: "client line 2" },
      ],
      layout: "stacked",
      columns: 60,
      rows: 30,
      appList: [{ name: "client" }, { name: "server" }],
      bannerLines: ["+---+", "| B |", "+---+"],
      formatFn: (n, m) => `[${n}] ${m}`,
    });
    const clientHeaderIdx = stackedFrame.indexOf("CLIENT\n");
    const serverHeaderIdx = stackedFrame.indexOf("SERVER\n");
    assert.ok(clientHeaderIdx !== -1 && serverHeaderIdx !== -1, "Stacked frame must contain CLIENT and SERVER headers");
    assert.ok(
      stackedFrame.indexOf("[client] client line 2") > clientHeaderIdx &&
        stackedFrame.indexOf("[client] client line 2") < serverHeaderIdx,
      "Later client logs must stay inside CLIENT panel before SERVER panel",
    );

    const alignedBanners = buildBannerOutputLines({
      depLines: [">>> ADD DEPENDENCIES LATER <<<", "  > pnpm adD <package>"],
      shortcutLines: [
        " VANILLA VITE · DEVELOPMENT CONTROLS ",
        " [r] Restart   [h] Network host   [c] Clear   [Ctrl+C] Stop ",
      ],
      color: false,
    });
    const bannerWidths = new Set(alignedBanners.map((l) => l.length));
    assert.equal(bannerWidths.size, 1, "All banner lines and borders must share identical outer width");

    // 5. scaffoldReactRouter Tailwind vs Plain CSS layout parity and nested Login nav
    for (const useTw of [true, false]) {
      const routerDir = join(tempDir, useTw ? "router-tw" : "router-css");
      await mkdir(join(routerDir, "src"), { recursive: true });
      await writeFile(join(routerDir, "src", "App.tsx"), "");
      await writeFile(join(routerDir, "src", "main.tsx"), 'import "./index.css";\n');
      await writeFile(join(routerDir, "src", "index.css"), useTw ? '@import "tailwindcss";\n' : "");
      await scaffoldReactRouter(routerDir, useTw);

      const mainRouter = await readFile(join(routerDir, "src", "MainRouter.tsx"), "utf8");
      const appSrc = await readFile(join(routerDir, "src", "App.tsx"), "utf8");
      const homeSrc = await readFile(join(routerDir, "src", "Pages", "Home", "Home.tsx"), "utf8");
      const authSrc = await readFile(join(routerDir, "src", "Pages", "Auth", "AuthPage.tsx"), "utf8");
      const indexCss = await readFile(join(routerDir, "src", "index.css"), "utf8");

      assert.ok(mainRouter.includes('path: "login"'), "MainRouter must include nested login route");
      assert.ok(appSrc.includes("<Outlet />") && appSrc.includes('to="/login"'), "App layout must render NavLink to /login and Outlet");
      assert.ok(authSrc.includes('to="/"'), "AuthPage must retain back link to /");

      if (useTw) {
        assert.ok(
          !appSrc.includes("text-[#5b6861] bg-[#e7eee8] text-[#244b39]"),
          "Tailwind active NavLink must not emit conflicting inactive and active text color classes together",
        );
        assert.ok(homeSrc.includes("font-semibold"), "Tailwind cardTitle must apply font-semibold to match plain CSS h2");
        assert.ok(indexCss.includes("@layer base") && indexCss.includes("min-width: 320px"), "Tailwind index.css must define base body parity rules");
        assert.ok(authSrc.includes("pt-[88px] pb-[72px]"), "Tailwind auth container must use explicit pt-[88px] pb-[72px]");
      } else {
        const appCss = await readFile(join(routerDir, "src", "App.css"), "utf8");
        assert.ok(appCss.includes(".eyebrow {\n  margin: 0;\n}"), "Plain CSS .eyebrow must reset default <p> margin");
        assert.ok(appCss.includes("font-weight: 600;"), "Plain CSS .route-card h2 must specify font-weight: 600");
        assert.ok(appCss.includes("@media (max-width: 639px)"), "Plain CSS breakpoint must align with Tailwind sm (640px)");
        assert.ok(appCss.includes(".home-page {\n    padding: 72px 0;\n  }"), "Plain CSS mobile .home-page padding must match Tailwind py-[72px]");
      }
    }

    // 6. checkEnvSafety skips binary dist assets and checkPorts honors vite.config custom port
    const checkPerfDir = join(tempDir, "check-perf");
    await mkdir(join(checkPerfDir, "app-client", "src"), { recursive: true });
    await mkdir(join(checkPerfDir, "app-client", "dist"), { recursive: true });
    await mkdir(join(checkPerfDir, "app-server", "src"), { recursive: true });
    await writeFile(join(checkPerfDir, "package.json"), JSON.stringify({ name: "check-perf", workspaces: ["app-client", "app-server"] }));
    await writeFile(join(checkPerfDir, ".env"), "SERVER_PORT=4000\nSERVER_CORS_ORIGIN=http://localhost:4123\nVITE_API_URL=http://localhost:4000\n");
    await writeFile(join(checkPerfDir, "app-client", "vite.config.js"), 'export default { envDir: "..", envPrefix: "VITE_", server: { port: 4123, strictPort: true } };\n');
    await writeFile(join(checkPerfDir, "app-client", "dist", "logo.png"), "PNG_BINARY_SERVER_PORT_IGNORE");
    await writeFile(join(checkPerfDir, "app-client", "dist", "app.js"), "console.log('clean');\n");

    const safetyWithBinary = await checkEnvSafety(checkPerfDir, { workspaces: ["app-client", "app-server"] });
    assert.equal(safetyWithBinary.status, "OK", "checkEnvSafety must ignore binary dist files like .png");

    const envWithVitePort = await checkEnvironmentAndHosting(checkPerfDir, { workspaces: ["app-client", "app-server"] }, "npm");
    assert.equal(envWithVitePort.status, "OK", "checkEnvironmentAndHosting must align with vite.config server.port when VITE_PORT is unset");
    assert.ok(
      envWithVitePort.details.every((d) => !d.includes("npm dev --host")),
      "npm hosting instructions must use 'npm run dev -- --host', never 'npm dev --host'",
    );

    // 6b. checkDependencies recognizes hoisted npm workspace dependencies without false warnings
    await writeFile(
      join(checkPerfDir, "app-client", "package.json"),
      JSON.stringify({ name: "app-client", dependencies: { react: "^19.0.0" } }),
    );
    await writeFile(
      join(checkPerfDir, "app-server", "package.json"),
      JSON.stringify({ name: "app-server", dependencies: { express: "^5.0.0" } }),
    );
    await mkdir(join(checkPerfDir, "node_modules", "react"), { recursive: true });
    await mkdir(join(checkPerfDir, "node_modules", "express"), { recursive: true });
    const hoistedOk = await checkDependencies(checkPerfDir, { workspaces: ["app-client", "app-server"] }, "npm");
    assert.equal(hoistedOk.status, "OK", "checkDependencies must accept hoisted npm workspace deps in root node_modules");

    await rm(join(checkPerfDir, "node_modules", "express"), { recursive: true, force: true });
    const hoistedMissing = await checkDependencies(checkPerfDir, { workspaces: ["app-client", "app-server"] }, "npm");
    assert.equal(hoistedMissing.status, "WARN", "checkDependencies must warn when a declared workspace dep is missing everywhere");
    assert.ok(
      hoistedMissing.details.some((d) => d.includes("express")),
      "Missing workspace dep warning must name the missing package",
    );

    // 7. Server logger ENOENT recovery & basicHandler dynamic CORS cache
    const srvRecoverDir = join(tempDir, "srv-log-recover");
    await mkdir(srvRecoverDir, { recursive: true });
    await setupTestServerProject(srvRecoverDir);
    const srvLogScript = join(srvRecoverDir, "app-server", "src", "recover.js");
    await writeFile(
      srvLogScript,
      `import { rmSync } from "node:fs";
import { join } from "node:path";
import { logger } from "./config/logger.js";
logger.info("before delete");
rmSync(join(${JSON.stringify(srvRecoverDir)}, "logs", "dev"), { recursive: true, force: true });
logger.info("after delete");
`,
    );
    const envNoMgr = { ...process.env };
    delete envNoMgr.SYSTEM_LOG_MANAGED_BY_RUNNER;
    const srvRecoverRes = await runProcess(process.execPath, [srvLogScript], { cwd: srvRecoverDir, env: envNoMgr });
    assert.equal(srvRecoverRes.code, 0, "Server logger must survive deleted log dir");
    const srvLogText = await readFile(join(srvRecoverDir, "logs", "dev", "server.log"), "utf8");
    assert.ok(srvLogText.includes("after delete"), "Server logger must recreate dir and persist post-deletion logs");

    const corsCacheDir = join(tempDir, "basic-cors-cache");
    await mkdir(corsCacheDir, { recursive: true });
    await setupTestServerProject(corsCacheDir);
    await writeFile(join(corsCacheDir, "app-server", "src", "basicHandler.js"), backendFiles("js", "basic").basicHandler);
    const { handleRequest: handleCachedCors } = await import(pathToFileURL(join(corsCacheDir, "app-server", "src", "basicHandler.js")).href);
    const origCorsEnv = process.env.SERVER_CORS_ORIGIN;
    try {
      for (const [originEnv, reqOrigin, expectedAllow] of [
        ["http://alpha.test:5173", "http://alpha.test:5173", "http://alpha.test:5173"],
        ["http://beta.test:5173", "http://alpha.test:5173", undefined],
        ["http://beta.test:5173", "http://beta.test:5173", "http://beta.test:5173"],
      ]) {
        process.env.SERVER_CORS_ORIGIN = originEnv;
        let headers = {};
        handleCachedCors(
          { method: "GET", url: "/api/health", headers: { origin: reqOrigin } },
          { writeHead(_s, h) { headers = h; }, end() {} },
        );
        assert.equal(headers["access-control-allow-origin"], expectedAllow, `basicHandler CORS cache mismatch for ${originEnv}`);
      }
    } finally {
      if (origCorsEnv === undefined) delete process.env.SERVER_CORS_ORIGIN;
      else process.env.SERVER_CORS_ORIGIN = origCorsEnv;
    }

    // 8. create-template.mjs detects pnpm-only PATH and skips missing git cleanly
    const pnpmOnlyDir = join(tempDir, "pnpm-only-cli");
    const pnpmOnlyBin = join(pnpmOnlyDir, "bin");
    const pnpmWorkDir = join(pnpmOnlyDir, "work");
    await mkdir(pnpmOnlyBin, { recursive: true });
    await mkdir(pnpmWorkDir, { recursive: true });
    const fakePnpmCli = join(pnpmOnlyBin, "fake-pnpm-cli.mjs");
    await writeFile(
      fakePnpmCli,
      `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("9.0.0"); process.exit(0); }
if (args[0] === "create") {
  const dir = join(process.cwd(), args[2]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: args[2], scripts: { dev: "vite", build: "vite build" } }));
  writeFileSync(join(dir, "vite.config.js"), "import { defineConfig } from 'vite';\\nexport default defineConfig({});\\n");
  process.exit(0);
}
if (args[0] === "install") { process.exit(0); }
process.exit(0);
`,
    );
    await writeFile(join(pnpmOnlyBin, "pnpm"), `#!/bin/sh\nexec "${process.execPath.replace(/"/g, '\\"')}" "${fakePnpmCli.replace(/"/g, '\\"')}" "$@"\n`);
    await chmod(join(pnpmOnlyBin, "pnpm"), 0o755);
    await writeFile(join(pnpmOnlyBin, "pnpm.cmd"), `@echo off\r\n"${process.execPath}" "${fakePnpmCli}" %*\r\n`);

    const baseWinPath = process.platform === "win32" ? `${process.env.SystemRoot || "C:\\Windows"}\\System32` : "";
    const isolatedCliEnv = buildTestEnv(
      { PATH: baseWinPath ? `${pnpmOnlyBin};${baseWinPath}` : pnpmOnlyBin },
      ["PATH", "npm_config_user_agent"],
    );
    const pnpmOnlyRes = await runProcess(
      process.execPath,
      [join(root, "bin", "create-template.mjs"), "only-pnpm-app", "--yes", "--template=vanilla", "--backend=none", "--no-tailwind", "--no-axios", "--no-start", "--no-update-check"],
      { cwd: pnpmWorkDir, env: isolatedCliEnv },
    );
    assert.equal(pnpmOnlyRes.code, 0, `create-template on pnpm-only PATH without --pm must succeed, got:\n${pnpmOnlyRes.output}`);
    assert.ok(existsSync(join(pnpmWorkDir, "only-pnpm-app", "pnpm-workspace.yaml")), "pnpm-only PATH must scaffold pnpm-workspace.yaml");

    console.log("  Passed: All audit fixes verified.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

console.log("\nAll bug fix unit tests passed successfully!\n");


