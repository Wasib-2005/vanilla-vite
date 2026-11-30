import { createServer } from "node:net";
import { readFile, writeFile, copyFile, stat, readdir } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, relative, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces } from "node:os";
import spawn from "cross-spawn";
import { detectPackageManager, parseEnvContent, readViteConfigPort, validateSystemConfig } from "./lib/env.mjs";

export { detectPackageManager };

const root = fileURLToPath(new URL("../", import.meta.url));
const packageManager = detectPackageManager(root);

function checkHostPort(port, host) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (err) => {
      try {
        server.close();
      } catch {}
      if (err.code === "EADDRINUSE") {
        resolve({ inUse: true, error: "Port is currently occupied" });
      } else if (err.code === "EACCES" || err.code === "EPERM") {
        resolve({ inUse: true, error: `Port cannot be bound (${err.code})` });
      } else {
        resolve({ inUse: false, error: err.message });
      }
    });
    server.once("listening", () => {
      server.close(() => resolve({ inUse: false }));
    });
    try {
      server.listen(port, host);
    } catch (err) {
      resolve({ inUse: false, error: err.message });
    }
  });
}

let cachedIPv6Support = null;

function hasIPv6Support() {
  if (cachedIPv6Support !== null) return cachedIPv6Support;
  try {
    cachedIPv6Support = Object.values(networkInterfaces())
      .flatMap((interfaces) => interfaces ?? [])
      .some((addr) => addr.family === "IPv6" || addr.family === 6);
  } catch {
    cachedIPv6Support = false;
  }
  return cachedIPv6Support;
}

export async function checkPortAvailability(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { inUse: false, error: `Invalid port ${port}` };
  }
  const hosts = ["127.0.0.1", "0.0.0.0"];
  if (hasIPv6Support()) {
    hosts.push("::");
  }
  for (const host of hosts) {
    const result = await checkHostPort(port, host);
    if (result.inUse) {
      return result;
    }
  }
  return { inUse: false };
}

function getNetworkAddresses() {
  return Object.values(networkInterfaces())
    .flatMap((interfaces) => interfaces ?? [])
    .filter((addr) => addr.family === "IPv4" && !addr.internal);
}

function runCommand(command, args, cwd = root, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, FORCE_COLOR: "0", VANILLA_VITE_ALLOW_INSTALL: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ code: 124, stdout, stderr, timedOut: true });
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr, error: err.message });
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr, timedOut: false });
    });
  });
}

export async function checkWorkspaces(projectRoot, project) {
  const issues = [];
  const fixes = [];
  const workspaces = project.workspaces ?? [];

  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    return {
      title: "Workspace Structure",
      status: "FAIL",
      details: ["No workspaces declared in root package.json."],
      fixes: ["Add client and optional server to 'workspaces' in package.json."],
    };
  }

  const details = [];
  for (const ws of workspaces) {
    const wsDir = join(projectRoot, ws);
    const wsPkgPath = join(wsDir, "package.json");

    if (!existsSync(wsDir)) {
      issues.push(`Workspace directory '${ws}' is missing on disk.`);
      fixes.push(`Restore or recreate folder '${ws}'.`);
      continue;
    }

    if (!existsSync(wsPkgPath)) {
      issues.push(`Workspace '${ws}' does not have a package.json manifest.`);
      fixes.push(`Create package.json in '${ws}'.`);
      continue;
    }

    try {
      const manifest = JSON.parse(await readFile(wsPkgPath, "utf8"));
      details.push(`Workspace '${ws}' (${manifest.name ?? ws}) verified.`);
    } catch (err) {
      issues.push(`Invalid JSON in '${ws}/package.json': ${err.message}`);
      fixes.push(`Fix syntax in ${ws}/package.json.`);
    }
  }

  if (issues.length > 0) {
    return { title: "Workspace Structure", status: "FAIL", details: issues, fixes };
  }
  return { title: "Workspace Structure", status: "OK", details, fixes: [] };
}

export async function checkDependencies(projectRoot, project, pm = packageManager) {
  const issues = [];
  const fixes = [];
  const details = [];

  const rootModules = join(projectRoot, "node_modules");
  if (!existsSync(rootModules)) {
    issues.push("Root 'node_modules' is missing.");
    fixes.push(
      `Run '${pm} install' (or '${pm === "pnpm" ? "pnpm adD" : "npm run adD"}' with no args) to install dependencies.`,
    );
  } else {
    details.push("Root node_modules present.");
    if (pm !== "pnpm") {
      for (const ws of project.workspaces ?? []) {
        const wsDir = join(projectRoot, ws);
        const wsPkgPath = join(wsDir, "package.json");
        const wsModules = join(wsDir, "node_modules");
        if (existsSync(wsModules)) continue;
        let missingDep = null;
        try {
          const wsManifest = JSON.parse(await readFile(wsPkgPath, "utf8"));
          const deps = [
            ...Object.keys(wsManifest.dependencies ?? {}),
            ...Object.keys(wsManifest.devDependencies ?? {}),
          ];
          for (const dep of deps) {
            if (!existsSync(join(rootModules, dep)) && !existsSync(join(wsModules, dep))) {
              missingDep = dep;
              break;
            }
          }
        } catch {}
        if (missingDep) {
          issues.push(`Workspace '${ws}' dependency '${missingDep}' is missing from node_modules.`);
          fixes.push(`Run '${pm} install' in the project root.`);
        }
      }
    }
  }

  const installStatePath = join(projectRoot, ".install-state");
  if (existsSync(installStatePath)) {
    try {
      const state = (await readFile(installStatePath, "utf8")).trim();
      if (state === "installing") {
        issues.push("Previous dependency install was interrupted (.install-state is 'installing').");
        fixes.push(`Run 'rm -f .install-state && ${pm} install' to recover cleanly.`);
      }
    } catch {}
  }

  if (issues.length > 0) {
    return { title: "Dependencies & Packages", status: "WARN", details: issues, fixes };
  }
  return {
    title: "Dependencies & Packages",
    status: "OK",
    details: ["Workspace dependencies are installed."],
    fixes: [],
  };
}

export async function checkPorts(projectRoot, project, pm = packageManager) {
  const details = [];
  const issues = [];
  const fixes = [];

  let devRunning = false;
  const lockFile = join(projectRoot, ".dev.lock");
  if (existsSync(lockFile)) {
    try {
      const raw = await readFile(lockFile, "utf8").catch(() => "");
      let pid;
      let createdAt;
      try {
        const parsed = JSON.parse(raw);
        pid = Number(parsed.pid);
        createdAt = Number(parsed.createdAt);
      } catch {
        pid = Number(raw.trim());
      }
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(pid, 0);
        devRunning = true;
        if (process.platform === "linux") {
          try {
            const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
            if (!cmdline.includes("node") && createdAt && Date.now() - createdAt > 60_000) {
              devRunning = false;
            }
          } catch {}
        }
      }
    } catch {}
  }

  const clientWs = (project.workspaces ?? []).find((w) => w.endsWith("-client"));
  const serverWs = (project.workspaces ?? []).find((w) => w.endsWith("-server"));

  const rootEnvPath = join(projectRoot, ".env");
  const rootExamplePath = join(projectRoot, ".env.example");
  let parsedRootEnv = {};
  if (existsSync(rootEnvPath)) {
    try {
      parsedRootEnv = parseEnvContent(await readFile(rootEnvPath, "utf8"));
    } catch {}
  } else if (existsSync(rootExamplePath)) {
    try {
      parsedRootEnv = parseEnvContent(await readFile(rootExamplePath, "utf8"));
    } catch {}
  }

  // Check client port if client workspace exists (or Vite config port / default 5173)
  let clientPort = 5173;
  let clientPortValid = true;
  if (clientWs) {
    if (parsedRootEnv.VITE_PORT !== undefined && parsedRootEnv.VITE_PORT !== "") {
      const rawClientPort = parsedRootEnv.VITE_PORT.trim();
      const parsed = Number(rawClientPort);
      if (/^\d+$/.test(rawClientPort) && Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        clientPort = parsed;
      } else {
        clientPortValid = false;
        issues.push(`Invalid VITE_PORT '${parsedRootEnv.VITE_PORT}' in .env (must be 1-65535).`);
        fixes.push("Remove VITE_PORT or set a valid integer port in .env.");
      }
    } else {
      const vitePort = await readViteConfigPort(join(projectRoot, clientWs));
      if (vitePort) clientPort = Number(vitePort);
    }
  }

  const devCmd = pm === "pnpm" ? "pnpm dev" : "npm run dev";

  if (clientPortValid) {
    const clientCheck = await checkPortAvailability(clientPort);
    if (clientCheck.inUse) {
      if (devRunning) {
        details.push(
          `Frontend port ${clientPort} is occupied as expected (${devCmd} is running).`,
        );
      } else {
        issues.push(`Frontend port ${clientPort} is currently occupied by another process.`);
        fixes.push(
          `Start on an alternative port: '${pm === "pnpm" ? `pnpm dev c:${clientPort + 1}` : `npm run dev -- c:${clientPort + 1}`}'.`,
          `Or kill the process on port ${clientPort}: 'npx kill-port ${clientPort}'.`,
        );
      }
    } else {
      details.push(`Frontend port ${clientPort} is available.`);
    }
  }

  // Check server port if server workspace exists
  if (serverWs) {
    let serverPort = 4000;
    let serverPortValid = true;
    if (parsedRootEnv.SERVER_PORT !== undefined && parsedRootEnv.SERVER_PORT !== "") {
      const rawServerPort = parsedRootEnv.SERVER_PORT.trim();
      const parsed = Number(rawServerPort);
      if (/^\d+$/.test(rawServerPort) && Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        serverPort = parsed;
      } else {
        serverPortValid = false;
        issues.push(`Invalid SERVER_PORT '${parsedRootEnv.SERVER_PORT}' in .env (must be 1-65535).`);
        fixes.push("Set SERVER_PORT=4000 (or another valid port 1-65535) in .env.");
      }
    }

    if (serverPortValid) {
      const serverCheck = await checkPortAvailability(serverPort);
      if (serverCheck.inUse) {
        if (devRunning) {
          details.push(
            `Backend server port ${serverPort} is occupied as expected (${devCmd} is running).`,
          );
        } else {
          issues.push(`Backend server port ${serverPort} is currently occupied by another process.`);
          fixes.push(
            `Start on an alternative port: '${pm === "pnpm" ? `pnpm dev b:${serverPort + 1}` : `npm run dev -- b:${serverPort + 1}`}'.`,
            `Or kill the process on port ${serverPort}: 'npx kill-port ${serverPort}'.`,
          );
        }
      } else {
        details.push(`Backend server port ${serverPort} is available.`);
      }
    }
  }

  if (issues.length > 0) {
    return { title: "Port Availability", status: "WARN", details: issues, fixes };
  }
  return { title: "Port Availability", status: "OK", details, fixes: [] };
}

export function corsAllowsPort(corsValue, expectedPort) {
  const parts = corsValue.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.includes("*")) return true;
  for (const part of parts) {
    try {
      const url = new URL(part);
      if (url.port === String(expectedPort)) {
        return true;
      }
    } catch {}
  }
  return false;
}

export async function checkEnvironmentAndHosting(
  projectRoot,
  project,
  pm = packageManager,
  autoFix = false,
) {
  const details = [];
  const issues = [];
  const fixes = [];

  const clientWs = (project.workspaces ?? []).find((w) => w.endsWith("-client"));
  const serverWs = (project.workspaces ?? []).find((w) => w.endsWith("-server"));

  if (!clientWs) {
    return {
      title: "Environment & Hosting",
      status: "FAIL",
      details: ["Client workspace not found."],
      fixes: ["Ensure client workspace folder is defined in package.json."],
    };
  }

  const devCmd = pm === "pnpm" ? "pnpm dev" : "npm run dev";
  const hostDevCmd = pm === "pnpm" ? "pnpm dev --host" : "npm run dev -- --host";

  // Root env checks
  const rootEnvPath = join(projectRoot, ".env");
  const rootExamplePath = join(projectRoot, ".env.example");

  let rootEnvContent = "";
  if (!existsSync(rootEnvPath)) {
    if (autoFix && existsSync(rootExamplePath)) {
      await copyFile(rootExamplePath, rootEnvPath);
      details.push("Auto-created root .env from .env.example.");
    } else {
      issues.push("Root environment file '.env' is missing.");
      fixes.push(
        `Create it from example: 'cp .env.example .env' or run '${devCmd}'.`,
      );
    }
  }

  const envFileToRead = existsSync(rootEnvPath)
    ? rootEnvPath
    : existsSync(rootExamplePath)
      ? rootExamplePath
      : null;

  let parsedEnv = {};
  if (envFileToRead) {
    try {
      rootEnvContent = await readFile(envFileToRead, "utf8");
      parsedEnv = parseEnvContent(rootEnvContent);
    } catch (err) {
      issues.push(`Failed to read environment file at ${envFileToRead}: ${err.message}`);
    }
  }

  // Validate SYSTEM_* variables
  try {
    validateSystemConfig({ ...parsedEnv, ...process.env }, projectRoot, { exitOnError: false });
    details.push("System environment variables (SYSTEM_*) validated successfully.");
  } catch (err) {
    issues.push(err.message);
    if (err.example) {
      fixes.push(`Set valid value in .env, e.g. '${err.example}'.`);
    }
  }

  // Server env checks
  if (serverWs) {
    let serverPort = 4000;
    if (parsedEnv.SERVER_PORT !== undefined && parsedEnv.SERVER_PORT !== "") {
      const rawServerPort = parsedEnv.SERVER_PORT.trim();
      const parsed = Number(rawServerPort);
      if (/^\d+$/.test(rawServerPort) && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        serverPort = parsed;
      } else {
        issues.push(
          `Invalid SERVER_PORT '${parsedEnv.SERVER_PORT}' in .env. Expected an integer between 1 and 65535.`,
        );
        fixes.push("Set SERVER_PORT=4000 (or another valid port 1-65535) in .env.");
      }
    }

    // Check VITE_API_URL against Server SERVER_PORT
    const apiUrl = parsedEnv.VITE_API_URL;
    if (apiUrl) {
      try {
        const parsedApiUrl = new URL(apiUrl);
        if (parsedApiUrl.port) {
          const urlPort = Number(parsedApiUrl.port);
          if (urlPort !== serverPort) {
            issues.push(
              `Port mismatch: client VITE_API_URL points to port ${urlPort}, but server SERVER_PORT is ${serverPort}.`,
            );
            fixes.push(
              `Run '${devCmd}' (auto-synchronizes ports) or update VITE_API_URL in .env.`,
            );
          } else {
            details.push(`Client VITE_API_URL correctly matches server port ${serverPort}.`);
          }
        }
      } catch {
        issues.push(`Invalid VITE_API_URL '${apiUrl}' in .env.`);
        fixes.push(`Set VITE_API_URL=http://localhost:${serverPort} in .env.`);
      }
    }

    // Check SERVER_CORS_ORIGIN
    const corsValue = (parsedEnv.SERVER_CORS_ORIGIN || "").trim();
    const explicitClientPortSet = Boolean(parsedEnv.VITE_PORT && parsedEnv.VITE_PORT.trim());
    const viteConfiguredPort = explicitClientPortSet
      ? null
      : await readViteConfigPort(join(projectRoot, clientWs));
    const expectedClientPort = explicitClientPortSet
      ? parsedEnv.VITE_PORT.trim()
      : (viteConfiguredPort ?? "5173");
    if (corsValue) {
      const hasExpectedPort = corsAllowsPort(corsValue, expectedClientPort);
      const hasWildcard = corsValue === "*" || corsValue.split(",").map((s) => s.trim()).includes("*");

      if (explicitClientPortSet || viteConfiguredPort) {
        if (!hasExpectedPort) {
          issues.push(
            `Server SERVER_CORS_ORIGIN ('${corsValue}') does not contain frontend port ${expectedClientPort}.`,
          );
          fixes.push(
            `Add http://localhost:${expectedClientPort} to SERVER_CORS_ORIGIN in .env or run '${devCmd}'.`,
          );
        } else {
          details.push("Server SERVER_CORS_ORIGIN allows frontend origin.");
        }
      } else {
        if (
          !hasExpectedPort &&
          !corsAllowsPort(corsValue, "5173") &&
          !corsAllowsPort(corsValue, "3000") &&
          !hasWildcard
        ) {
          issues.push(
            `Server SERVER_CORS_ORIGIN ('${corsValue}') does not contain a recognized frontend origin.`,
          );
          fixes.push(
            `Add http://localhost:5173 to SERVER_CORS_ORIGIN in .env or run '${devCmd}'.`,
          );
        } else {
          details.push("Server SERVER_CORS_ORIGIN allows frontend origin.");
        }
      }
    } else if ((explicitClientPortSet || viteConfiguredPort) && expectedClientPort !== "5173") {
      issues.push(
        `Server SERVER_CORS_ORIGIN is unset, so the server defaults to port 5173 instead of custom VITE_PORT ${expectedClientPort}.`,
      );
      fixes.push(
        `Set SERVER_CORS_ORIGIN=http://localhost:${expectedClientPort},http://127.0.0.1:${expectedClientPort} in .env or run '${devCmd}'.`,
      );
    }
  }

  // Network addresses check
  const netAddresses = getNetworkAddresses();
  if (netAddresses.length > 0) {
    const lan = netAddresses[0].address;
    details.push(
      `Network interface detected (${lan}). Host mode ('${hostDevCmd}' or pressing 'h') is ready.`,
    );
  } else {
    details.push("No active LAN network interface detected. Development server will be localhost only.");
  }

  if (issues.length > 0) {
    return { title: "Environment & Hosting", status: "WARN", details: issues, fixes };
  }
  return { title: "Environment & Hosting", status: "OK", details, fixes: [] };
}

export async function checkEnvSafety(projectRoot, project) {
  const details = [];
  const issues = [];
  const fixes = [];

  const clientWs = (project.workspaces ?? []).find((w) => w.endsWith("-client"));
  if (!clientWs) {
    return {
      title: "Env Safety",
      status: "OK",
      details: ["No client workspace found; skipped frontend env safety checks."],
      fixes: [],
    };
  }

  const clientDir = join(projectRoot, clientWs);

  // 1. Vite config envPrefix is exactly VITE_ (FAIL if empty, or if it contains SERVER_ or SYSTEM_)
  let viteConfigPath = null;
  const configNames = [
    "vite.config.js",
    "vite.config.ts",
    "vite.config.mjs",
    "vite.config.cjs",
  ];
  for (const name of configNames) {
    const candidate = join(clientDir, name);
    if (existsSync(candidate)) {
      viteConfigPath = candidate;
      break;
    }
  }

  if (!viteConfigPath) {
    details.push("Vite configuration file not found in client workspace (skipped prefix check).");
  } else {
    try {
      const rawConfigContent = await readFile(viteConfigPath, "utf8");
      const configContent = rawConfigContent.replace(
        /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
        (match, quoted) => quoted ?? "",
      );

      // Check envDir resolves to project root
      const envDirMatch = configContent.match(/\benvDir\s*:\s*([^,\n};]+)/);
      if (envDirMatch) {
        const rawEnvDir = envDirMatch[1].trim().replace(/^["'`]|["'`]$/g, "");
        const resolvedEnvDir = resolve(clientDir, rawEnvDir);
        if (resolvedEnvDir !== resolve(projectRoot)) {
          issues.push(
            `Vite config envDir ('${rawEnvDir}') does not resolve to the project root.`,
          );
          fixes.push(`Set 'envDir: ".."' in client ${basename(viteConfigPath)}.`);
        } else {
          details.push("Vite config envDir correctly resolves to the project root.");
        }
      } else {
        issues.push(
          "Vite config is missing 'envDir', so it will not read the root .env file.",
        );
        fixes.push(`Add 'envDir: ".."' in client ${basename(viteConfigPath)}.`);
      }

      const prefixMatch = configContent.match(/\benvPrefix\s*:\s*(\[[^\]]*\]|[^,\n}]+)/);
      if (prefixMatch) {
        const rawPrefix = prefixMatch[1].trim();
        const arrayItems = rawPrefix.startsWith("[") && rawPrefix.endsWith("]")
          ? rawPrefix.slice(1, -1).split(",").map((item) => item.trim()).filter(Boolean)
          : null;
        const isEmpty = arrayItems
          ? arrayItems.length === 0 || arrayItems.some((item) => item === '""' || item === "''" || item === "``")
          : rawPrefix === '""' || rawPrefix === "''" || rawPrefix === "``";
        const hasServerOrSystem =
          rawPrefix.includes("SERVER_") || rawPrefix.includes("SYSTEM_");
        const isSingleViteString = (s) => s === '"VITE_"' || s === "'VITE_'" || s === '`VITE_`';
        const isExactlyVite = arrayItems
          ? arrayItems.length === 1 && isSingleViteString(arrayItems[0])
          : isSingleViteString(rawPrefix);

        if (isEmpty) {
          issues.push(
            "Vite config envPrefix is empty. This exposes all environment variables to the browser.",
          );
          fixes.push("Set 'envPrefix: \"VITE_\"' in client vite.config.");
        } else if (hasServerOrSystem) {
          issues.push(
            `Vite config envPrefix ('${rawPrefix}') exposes server or system variables.`,
          );
          fixes.push("Change envPrefix to exactly '\"VITE_\"' in client vite.config.");
        } else if (!isExactlyVite) {
          issues.push(
            `Vite config envPrefix is '${rawPrefix}', but must be exactly 'VITE_'.`,
          );
          fixes.push("Change envPrefix to exactly '\"VITE_\"' in client vite.config.");
        } else {
          details.push("Vite config envPrefix is securely restricted to 'VITE_'.");
        }
      } else {
        details.push("Vite config has default envPrefix ('VITE_').");
      }
    } catch (err) {
      details.push(`Could not read Vite config: ${err.message}`);
    }
  }

  // 2. No SERVER_ / SYSTEM_ usage in client src (import.meta.env.SERVER_*)
  const srcDir = join(clientDir, "src");
  if (existsSync(srcDir)) {
    async function scanSrcFiles(dir) {
      const entries = await readdir(dir, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await scanSrcFiles(fullPath)));
        } else if (/\.(?:[jt]sx?|vue|svelte|html|css)$/.test(entry.name)) {
          files.push(fullPath);
        }
      }
      return files;
    }

    try {
      const srcFiles = await scanSrcFiles(srcDir);
      let forbiddenRefFound = false;
      const forbiddenRegex =
        /import\.meta\.env\.(?:SERVER_\w*|SYSTEM_\w*)|import\.meta\.env\[['"`](?:SERVER_\w*|SYSTEM_\w*)['"`]\]/;
      const srcContents = await Promise.all(
        srcFiles.map(async (file) => ({ file, content: await readFile(file, "utf8") })),
      );
      for (const { file, content } of srcContents) {
        const match = content.match(forbiddenRegex);
        if (match) {
          forbiddenRefFound = true;
          const relPath = relative(projectRoot, file);
          issues.push(
            `Client file '${relPath}' accesses server or system variable '${match[0]}'.`,
          );
          fixes.push(`Remove reference to server/system variable in '${relPath}'.`);
        }
      }
      if (!forbiddenRefFound) {
        details.push(
          "Client source files (src/) do not reference SERVER_* or SYSTEM_* variables.",
        );
      }
    } catch (err) {
      issues.push(`Failed to scan client source files: ${err.message}`);
    }
  }

  // 3. If client dist/ exists, fail only on SERVER_*/SYSTEM_* key names from the root .env
  const distDir = join(clientDir, "dist");
  if (existsSync(distDir)) {
    const BINARY_DIST_EXT =
      /\.(?:png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|ogg|pdf|zip|gz|br|wasm|bin)$/i;
    async function scanDistFiles(dir) {
      const entries = await readdir(dir, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await scanDistFiles(fullPath)));
        } else if (!BINARY_DIST_EXT.test(entry.name)) {
          files.push(fullPath);
        }
      }
      return files;
    }

    try {
      let serverSystemKeys = [];
      const rootEnvPath = join(projectRoot, ".env");
      const envPathToRead = existsSync(rootEnvPath)
        ? rootEnvPath
        : existsSync(join(projectRoot, ".env.example"))
          ? join(projectRoot, ".env.example")
          : null;
      if (envPathToRead) {
        try {
          const envContent = await readFile(envPathToRead, "utf8");
          const parsed = parseEnvContent(envContent);
          serverSystemKeys = Object.keys(parsed).filter(
            (k) => k.startsWith("SERVER_") || k.startsWith("SYSTEM_"),
          );
        } catch {}
      }

      let leakFound = false;
      if (serverSystemKeys.length > 0) {
        const keyPattern = new RegExp(
          serverSystemKeys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
        );
        const distFiles = await scanDistFiles(distDir);
        const distContents = await Promise.all(
          distFiles.map(async (file) => ({ file, content: await readFile(file, "utf8") })),
        );
        for (const { file, content } of distContents) {
          if (!keyPattern.test(content)) continue;
          for (const key of serverSystemKeys) {
            if (content.includes(key)) {
              leakFound = true;
              const relPath = relative(projectRoot, file);
              issues.push(
                `Client build artifact '${relPath}' contains server or system environment variable '${key}'.`,
              );
              fixes.push(`Ensure '${key}' is not exposed in client bundle '${relPath}'.`);
            }
          }
        }
      }
      if (!leakFound) {
        details.push("Client build output (dist/) is free of server environment variables.");
      }
    } catch (err) {
      issues.push(`Failed to inspect client dist folder: ${err.message}`);
    }
  } else {
    details.push("Client build output (dist/) not present (skipped build artifact check).");
  }

  if (issues.length > 0) {
    return { title: "Env Safety", status: "FAIL", details: issues, fixes };
  }
  return { title: "Env Safety", status: "OK", details, fixes: [] };
}

export async function checkCodeAndLint(projectRoot, project, pm = packageManager) {
  const details = [];
  const issues = [];
  const warnings = [];
  const fixes = [];

  const clientWs = (project.workspaces ?? []).find((w) => w.endsWith("-client"));
  const serverWs = (project.workspaces ?? []).find((w) => w.endsWith("-server"));
  let clientHasLint = false;
  if (clientWs) {
    try {
      const clientPkg = JSON.parse(
        await readFile(join(projectRoot, clientWs, "package.json"), "utf8"),
      );
      clientHasLint = Boolean(clientPkg.scripts?.lint);
    } catch {}
  }

  function checkSkipped(result, toolName) {
    if (result.timedOut) return `${toolName} timed out`;
    if (result.error) return result.error;
    if (result.code === 0) return null;
    const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
    // Do not misclassify genuine TypeScript compiler diagnostics (e.g. TS2307 Cannot find module) as missing binary
    if (/\berror\s+TS\d+:/i.test(combined)) {
      return null;
    }
    if (
      result.code === 127 ||
      /\bcommand not found\b|is not recognized as an internal or external command|ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL|could not determine executable to run/i.test(
        combined,
      )
    ) {
      return `${toolName} not found`;
    }
    return null;
  }

  async function runLintTask() {
    const rootHasLint = Boolean(project.scripts?.lint);
    if (clientWs && clientHasLint) {
      const lintResult = await runCommand(
        pm,
        pm === "pnpm"
          ? ["--filter", clientWs, "run", "lint"]
          : ["run", "lint", "--workspace", clientWs],
        projectRoot,
        30000,
      );
      const skipped = checkSkipped(lintResult, "lint");
      if (skipped) {
        return { warnings: [`skipped: ${skipped}`] };
      }
      if (lintResult.code === 0) {
        return { details: ["Code linting checks passed without errors."] };
      }
      const output = `${lintResult.stdout}\n${lintResult.stderr}`.trim();
      const firstLines = output.split("\n").filter(Boolean).slice(0, 5).join("\n  ");
      return {
        issues: [`Linting reported errors (exit code ${lintResult.code}):\n  ${firstLines}`],
        fixes: [
          `Run '${pm === "pnpm" ? `pnpm --filter ${clientWs} run lint` : `npm run lint --workspace ${clientWs}`}' to see all errors and fix the indicated code lines.`,
        ],
      };
    }
    if (rootHasLint) {
      const lintResult = await runCommand(pm, ["run", "lint"], projectRoot, 30000);
      const skipped = checkSkipped(lintResult, "lint");
      if (skipped) {
        return { warnings: [`skipped: ${skipped}`] };
      }
      if (lintResult.code === 0) {
        return { details: ["Code linting checks passed without errors."] };
      }
      const output = `${lintResult.stdout}\n${lintResult.stderr}`.trim();
      const firstLines = output.split("\n").filter(Boolean).slice(0, 5).join("\n  ");
      return {
        issues: [`Linting reported errors (exit code ${lintResult.code}):\n  ${firstLines}`],
        fixes: [`Run '${pm} run lint' to see all errors and fix the indicated code lines.`],
      };
    }
    return { details: ["No lint script configured in package.json."] };
  }

  async function runWorkspaceTypecheck(wsName, label) {
    const tsConfigPath = join(projectRoot, wsName, "tsconfig.json");
    if (!existsSync(tsConfigPath)) return null;

    let hasReferences = false;
    try {
      const tsContent = await readFile(tsConfigPath, "utf8");
      hasReferences = /"references"\s*:/.test(tsContent);
    } catch {}

    let tsCmd;
    let tsArgs;
    let tsCwd = projectRoot;

    if (hasReferences) {
      if (pm === "pnpm") {
        tsCmd = "pnpm";
        tsArgs = ["--filter", wsName, "exec", "tsc", "-b"];
      } else {
        tsCmd = "npx";
        tsArgs = ["--no-install", "tsc", "-b"];
        tsCwd = join(projectRoot, wsName);
      }
    } else {
      if (pm === "pnpm") {
        tsCmd = "pnpm";
        tsArgs = ["--filter", wsName, "exec", "tsc", "--noEmit", "-p", tsConfigPath];
      } else {
        tsCmd = "npx";
        tsArgs = ["--no-install", "tsc", "--noEmit", "--project", tsConfigPath];
        tsCwd = join(projectRoot, wsName);
      }
    }

    const tsResult = await runCommand(tsCmd, tsArgs, tsCwd, 30000);
    const skipped = checkSkipped(tsResult, `${label} tsc`);
    if (skipped) {
      return { warnings: [`skipped: ${skipped}`] };
    }
    if (tsResult.code === 0) {
      return { details: [`TypeScript type checks passed for ${label} without errors.`] };
    }
    const output = `${tsResult.stdout}\n${tsResult.stderr}`.trim();
    const firstLines = output.split("\n").filter(Boolean).slice(0, 5).join("\n  ");
    return {
      issues: [`TypeScript compiler reported type errors in ${wsName}:\n  ${firstLines}`],
      fixes: [`Review and fix the TypeScript type errors in ${wsName} shown above.`],
    };
  }

  const taskResults = await Promise.all([
    runLintTask(),
    clientWs ? runWorkspaceTypecheck(clientWs, "client") : Promise.resolve(null),
    serverWs ? runWorkspaceTypecheck(serverWs, "server") : Promise.resolve(null),
  ]);
  for (const res of taskResults) {
    if (!res) continue;
    if (res.details) details.push(...res.details);
    if (res.issues) issues.push(...res.issues);
    if (res.warnings) warnings.push(...res.warnings);
    if (res.fixes) fixes.push(...res.fixes);
  }

  if (issues.length > 0) {
    return { title: "Code Syntax & Types", status: "FAIL", details: [...issues, ...warnings], fixes };
  }
  if (warnings.length > 0) {
    return { title: "Code Syntax & Types", status: "WARN", details: [...details, ...warnings], fixes: [] };
  }
  return { title: "Code Syntax & Types", status: "OK", details, fixes: [] };
}

export function checkFeatureIntegrity(project, pm = packageManager) {
  const mode = project.vanillaVite?.installMode ?? "adD";
  const details = [];
  const issues = [];
  const fixes = [];

  details.push(`Install mode is configured as '${mode}'.`);

  if (mode === "adD" || mode === "both") {
    if (!project.scripts?.adD) {
      issues.push(`Install mode is '${mode}', but 'adD' script is missing from package.json.`);
      fixes.push(`Run '${pm === "pnpm" ? "pnpm tN adD" : "npm run tN -- adD"}' to restore adD.`);
    } else {
      details.push("adD and add-dependency scripts are active.");
    }
  }

  if (issues.length > 0) {
    return { title: "Feature & Mode Configuration", status: "WARN", details: issues, fixes };
  }
  return { title: "Feature & Mode Configuration", status: "OK", details, fixes: [] };
}

export async function runProjectChecks({
  projectRoot = process.cwd(),
  autoFix = process.argv.includes("--fix"),
  strict = process.argv.includes("--strict"),
  pm = detectPackageManager(projectRoot),
} = {}) {
  const pkgPath = join(projectRoot, "package.json");
  let project;
  try {
    project = JSON.parse(await readFile(pkgPath, "utf8"));
  } catch (err) {
    console.error(`Unable to read package.json at ${projectRoot}: ${err.message}`);
    process.exitCode = 1;
    return { passed: false, checks: [] };
  }

  const [workspacesCheck, dependenciesCheck, envHostingCheck] = await Promise.all([
    checkWorkspaces(projectRoot, project),
    checkDependencies(projectRoot, project, pm),
    checkEnvironmentAndHosting(projectRoot, project, pm, autoFix),
  ]);
  const [portsCheck, envSafetyCheck, codeLintCheck] = await Promise.all([
    checkPorts(projectRoot, project, pm),
    checkEnvSafety(projectRoot, project),
    checkCodeAndLint(projectRoot, project, pm),
  ]);
  const checks = [
    workspacesCheck,
    dependenciesCheck,
    portsCheck,
    envHostingCheck,
    envSafetyCheck,
    codeLintCheck,
    checkFeatureIntegrity(project, pm),
  ];

  let failCount = 0;
  let warnCount = 0;

  console.log("============================================================");
  console.log(" VANILLA VITE · PROJECT HEALTH CHECK");
  console.log("============================================================\n");

  for (const check of checks) {
    const statusTag = `[${check.status}]`;
    console.log(`${statusTag.padEnd(8)} ${check.title}`);

    for (const detail of check.details) {
      console.log(`         - ${detail}`);
    }

    if (check.fixes && check.fixes.length > 0) {
      console.log("         Fix suggestions:");
      for (const fix of check.fixes) {
        console.log(`           * ${fix}`);
      }
    }
    console.log("");

    if (check.status === "FAIL") failCount++;
    if (check.status === "WARN") warnCount++;
  }

  const devCmd = pm === "pnpm" ? "pnpm dev" : "npm run dev";

  console.log("============================================================");
  if (failCount > 0) {
    console.log(` Status: ISSUES DETECTED — ${failCount} failure(s), ${warnCount} warning(s).`);
    console.log(" Follow the fix suggestions above to resolve the issues.");
    console.log("============================================================\n");
    process.exitCode = 1;
    return { passed: false, checks, failCount, warnCount };
  } else if (warnCount > 0) {
    console.log(` Status: WARNINGS — All critical checks passed, with ${warnCount} warning(s).`);
    console.log(` Ready to develop: ${devCmd}`);
    console.log("============================================================\n");
    if (strict) {
      process.exitCode = 1;
    }
    return { passed: !strict, checks, failCount, warnCount };
  } else {
    console.log(" Status: HEALTHY — All checks passed successfully!");
    console.log(` Start your project: ${devCmd}`);
    console.log("============================================================\n");
    return { passed: true, checks, failCount: 0, warnCount: 0 };
  }
}

const isMain = Boolean(
  process.argv[1] &&
    (() => {
      try {
        const scriptPath = fileURLToPath(import.meta.url);
        try {
          return realpathSync(process.argv[1]) === realpathSync(scriptPath);
        } catch {
          return resolve(process.argv[1]) === resolve(scriptPath);
        }
      } catch {
        return false;
      }
    })(),
);

if (isMain) {
  runProjectChecks().catch((err) => {
    console.error(`Check failed with error: ${err.message}`);
    process.exit(1);
  });
}
