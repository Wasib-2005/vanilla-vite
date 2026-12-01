import spawn from "cross-spawn";
import { copyFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  realpathSync,
  renameSync,
  readdirSync,
  statSync,
  mkdirSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createNetServer } from "node:net";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { detectPackageManager, loadSystemConfig, parseEnvContent, readViteConfigPort } from "./lib/env.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const lockFile = join(root, ".dev.lock");
const maxLogLines = 2000;
const logBuffer = [];
let systemConfig;
let logDir;
let logFile;
let currentLogBytes = 0;
let devLogWarningEmitted = false;
let renderTimer = null;
const project = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const installMode = project.vanillaVite?.installMode ?? "adD";
const children = [];
let lockDescriptor;

function compactLogBuffer() {
  if (logBuffer.length >= maxLogLines * 2) {
    logBuffer.splice(0, logBuffer.length - maxLogLines);
  }
}

function forceKillChildren() {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 1000,
        });
      } catch (error) {
        console.error(`Unable to force-stop process tree ${child.pid}: ${error.message}`);
      }
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") {
          console.error(`Unable to kill process ${child.pid}: ${error.message}`);
        }
      }
    }
  }
}

function safeAppendDevLog(logLine) {
  try {
    if (!logFile) return;
    const lineBytes = Buffer.byteLength(logLine);
    const maxLimit = systemConfig?.logSizeBytes ?? 10 * 1024 * 1024;
    if (currentLogBytes + lineBytes > maxLimit) {
      rotateDevLog(maxLimit);
    }
    try {
      appendFileSync(logFile, logLine);
    } catch (err) {
      if (err?.code === "ENOENT" && logDir) {
        mkdirSync(logDir, { recursive: true });
        currentLogBytes = 0;
        appendFileSync(logFile, logLine);
      } else {
        throw err;
      }
    }
    currentLogBytes += lineBytes;
  } catch (err) {
    if (!devLogWarningEmitted) {
      console.error(`Warning: Failed to write to dev log: ${err.message}`);
      devLogWarningEmitted = true;
    }
  }
}

export function pruneRotatedLogs(targetDir, prefix = "dev", keepCount = 5) {
  if (!existsSync(targetDir)) return [];
  const pattern = new RegExp(`^${prefix}\\.\\d{8}-\\d{6}(?:-\\d+)?\\.log$`);
  const files = readdirSync(targetDir).filter((f) => pattern.test(f));
  const stats = new Map();
  for (const f of files) {
    try {
      stats.set(f, statSync(join(targetDir, f)).mtimeMs);
    } catch {
      stats.set(f, 0);
    }
  }
  files.sort((a, b) => {
    const diff = (stats.get(b) ?? 0) - (stats.get(a) ?? 0);
    if (diff !== 0) return diff;
    const suffixA = parseInt(a.match(/-(\d+)\.log$/)?.[1] ?? "0", 10);
    const suffixB = parseInt(b.match(/-(\d+)\.log$/)?.[1] ?? "0", 10);
    if (suffixB !== suffixA) return suffixB - suffixA;
    return b.localeCompare(a);
  });
  for (let i = keepCount; i < files.length; i++) {
    try {
      unlinkSync(join(targetDir, files[i]));
    } catch {}
  }
  return files;
}

export function rotateLogFile(activeFile, dir, prefix = "dev", keepCount = 5) {
  if (!existsSync(activeFile)) return false;
  const pad = (n) => String(n).padStart(2, "0");
  const d = new Date();
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let rotatedName = `${prefix}.${ts}.log`;
  let rotatedPath = join(dir, rotatedName);
  let counter = 1;
  while (existsSync(rotatedPath)) {
    rotatedName = `${prefix}.${ts}-${counter}.log`;
    rotatedPath = join(dir, rotatedName);
    counter++;
  }
  renameSync(activeFile, rotatedPath);
  pruneRotatedLogs(dir, prefix, keepCount);
  return true;
}

export function rotateDevLog(maxLimit) {
  if (currentLogBytes <= 0 || !existsSync(logFile)) {
    currentLogBytes = 0;
    return;
  }
  try {
    rotateLogFile(logFile, logDir, "dev", 5);
    currentLogBytes = 0;
  } catch (err) {
    if (!devLogWarningEmitted) {
      console.error(`Warning: Failed to rotate dev log: ${err.message}`);
      devLogWarningEmitted = true;
    }
  }
}

export function checkHostBindStatus(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", (err) => {
      try {
        server.close();
      } catch {}
      if (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL") {
        resolve("free");
      } else if (err.code === "EACCES" || err.code === "EPERM") {
        resolve("permission");
      } else {
        resolve("busy");
      }
    });
    server.once("listening", () => {
      server.close(() => resolve("free"));
    });
    try {
      server.listen(port, host);
    } catch (err) {
      resolve(err?.code === "EACCES" || err?.code === "EPERM" ? "permission" : "busy");
    }
  });
}

export async function checkPortAvailable(port, host = "127.0.0.1") {
  return (await checkHostBindStatus(port, host)) === "free";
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

async function inspectPortStatus(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "busy";
  }
  const hosts = ["127.0.0.1", "0.0.0.0"];
  if (hasIPv6Support()) {
    hosts.push("::");
  }
  for (const host of hosts) {
    const status = await checkHostBindStatus(port, host);
    if (status !== "free") return status;
  }
  return "free";
}

export async function isPortFree(port) {
  return (await inspectPortStatus(port)) === "free";
}

export function getKillPortInstructions(port) {
  if (process.platform === "win32") {
    return [
      `To free up port ${port} on Windows:`,
      `  PowerShell: Stop-Process -Id (Get-NetTCPConnection -LocalPort ${port}).OwningProcess -Force`,
      `  CMD:        for /f "tokens=5" %a in ('netstat -aon ^| findstr :${port}') do taskkill /F /PID %a`,
      `  (or: npx kill-port ${port})`,
    ].join("\n");
  }
  if (process.platform === "darwin") {
    return [
      `To free up port ${port} on macOS:`,
      `  lsof -ti :${port} | xargs kill -9`,
      `  (or: npx kill-port ${port})`,
    ].join("\n");
  }
  return [
    `To free up port ${port} on Linux:`,
    `  fuser -k ${port}/tcp`,
    `  (or: kill -9 $(lsof -t -i:${port}) or npx kill-port ${port})`,
  ].join("\n");
}

function findNextCandidatePort(fromPort, excludePorts) {
  for (let p = fromPort + 1; p <= 65535; p++) {
    if (!excludePorts.includes(p)) return p;
  }
  for (let p = 1024; p < fromPort; p++) {
    if (!excludePorts.includes(p)) return p;
  }
  return null;
}

export async function resolveAvailablePort({
  initialPort,
  name = "port",
  excludePorts = [],
  stdinStream = stdin,
  stdoutStream = stdout,
  isInteractive = Boolean(stdinStream.isTTY),
  promptFn = null,
  checkPortStatusFn = inspectPortStatus,
} = {}) {
  let candidate = Number(initialPort);

  while (true) {
    const isExcluded = excludePorts.includes(candidate);
    const status = isExcluded ? "excluded" : await checkPortStatusFn(candidate);
    if (status === "free") {
      return candidate;
    }

    const nextPort = findNextCandidatePort(candidate, excludePorts);
    const killInstructions = status === "busy" ? getKillPortInstructions(candidate) : "";

    if (!isInteractive && !promptFn) {
      if (isExcluded) {
        const conflictMsg = `Warning: Port ${candidate} (${name}) conflicts with another workspace port selected for this session.`;
        console.warn(conflictMsg);
        throw new Error(`Port ${candidate} conflicts with another workspace port and terminal is non-interactive.`);
      }
      if (status === "permission") {
        const permMsg = `Warning: Port ${candidate} (${name}) cannot bind (permission).`;
        console.warn(permMsg);
        throw new Error(`Port ${candidate} cannot bind (permission) and terminal is non-interactive.`);
      }
      const busyMsg = `Warning: Port ${candidate} (${name}) is busy (occupied by another process).`;
      console.warn(busyMsg);
      console.warn(killInstructions);
      throw new Error(`Port ${candidate} is busy and terminal is non-interactive.`);
    }

    const enterHint = nextPort !== null ? `, press Enter for ${nextPort}` : "";
    const defaultBracket = nextPort !== null ? ` [${nextPort}]` : "";
    const promptText = isExcluded
      ? `Port ${candidate} (${name}) is already assigned to another workspace in this session.\n\nDo you wish to run on a new port? Enter a port number${enterHint}, or 'q' to quit${defaultBracket}: `
      : status === "permission"
        ? `Port ${candidate} (${name}) cannot bind (permission). Choose an unprivileged port (>= 1024) or check system permissions.\n\nDo you wish to run on a new port? Enter a port number${enterHint}, type 'r' to retry port ${candidate}, or 'q' to quit${defaultBracket}: `
        : `Port ${candidate} (${name}) is busy.\n${killInstructions}\n\nDo you wish to run on a new port? Enter a port number${enterHint}, type 'r' to retry port ${candidate}, or 'q' to quit${defaultBracket}: `;

    let answer;
    if (promptFn) {
      answer = await promptFn(promptText, nextPort, candidate);
    } else {
      const rl = createInterface({ input: stdinStream, output: stdoutStream });
      const ac = new AbortController();
      let signalExitCode = 0;
      const onSigint = () => {
        signalExitCode = 130;
        ac.abort();
      };
      const onClose = () => {
        ac.abort();
      };
      rl.once("SIGINT", onSigint);
      rl.once("close", onClose);
      try {
        answer = await rl.question(promptText, { signal: ac.signal });
      } catch (err) {
        if (err?.name === "AbortError" || err?.code === "ERR_USE_AFTER_CLOSE") {
          const cancelErr = new Error("Startup cancelled by user.");
          cancelErr.code = "EPORT_CANCELLED";
          cancelErr.exitCode = signalExitCode;
          throw cancelErr;
        }
        throw err;
      } finally {
        rl.off("SIGINT", onSigint);
        rl.off("close", onClose);
        rl.close();
      }
    }

    answer = (answer ?? "").trim();
    if (answer.toLowerCase() === "q" || answer.toLowerCase() === "quit" || answer.toLowerCase() === "exit") {
      const cancelErr = new Error("Startup cancelled by user.");
      cancelErr.code = "EPORT_CANCELLED";
      cancelErr.exitCode = 0;
      throw cancelErr;
    }
    if (!isExcluded && (answer.toLowerCase() === "r" || answer.toLowerCase() === "retry")) {
      continue;
    }
    if (answer === "" && nextPort !== null) {
      candidate = nextPort;
      continue;
    }
    if (/^\d+$/.test(answer)) {
      const parsed = Number(answer);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        candidate = parsed;
        continue;
      }
    }
    console.log(`Invalid port "${answer}". Port must be an integer between 1 and 65535.`);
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
  for (;;) {
    try {
      lockDescriptor = openSync(lockFile, "wx");
      writeFileSync(
        lockDescriptor,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n",
      );
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let activePid;
      let lockCreatedAt;
      try {
        const rawLock = readFileSync(lockFile, "utf8").trim();
        try {
          const parsed = JSON.parse(rawLock);
          activePid = Number(parsed.pid);
          lockCreatedAt = Number(parsed.createdAt);
        } catch {
          activePid = Number(rawLock);
        }
      } catch (readError) {
        if (readError.code === "ENOENT") continue;
        throw readError;
      }
      let runnerActive = Number.isInteger(activePid) && activePid > 0;
      if (runnerActive) {
        try {
          process.kill(activePid, 0);
          if (process.platform === "linux") {
            try {
              const cmdline = readFileSync(`/proc/${activePid}/cmdline`, "utf8");
              if (!cmdline.includes("node") && lockCreatedAt && Date.now() - lockCreatedAt > 60_000) {
                runnerActive = false;
              }
            } catch {}
          }
        } catch (processError) {
          if (processError.code === "ESRCH") runnerActive = false;
          else if (processError.code !== "EPERM") throw processError;
        }
      }
      if (runnerActive) {
        console.error(
          `A development runner is already active (PID ${activePid}). If this is a stale lock, delete ${lockFile} and restart.`,
        );
        process.exit(1);
      }
      try {
        unlinkSync(lockFile);
      } catch (unlinkError) {
        if (unlinkError.code !== "ENOENT") throw unlinkError;
      }
    }
  }
  process.on("exit", () => {
    forceKillChildren();
    try {
      closeSync(lockDescriptor);
    } catch (error) {
      if (error.code !== "EBADF") console.error(`Unable to close runner lock: ${error.message}`);
    }
    try {
      const currentRaw = readFileSync(lockFile, "utf8").trim();
      let currentPid;
      try {
        currentPid = JSON.parse(currentRaw).pid;
      } catch {
        currentPid = Number(currentRaw);
      }
      if (currentPid === process.pid) unlinkSync(lockFile);
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`Unable to remove runner lock: ${error.message}`);
    }
  });
}
const packageManager = detectPackageManager(root);
const apps = (project.workspaces ?? []).map((workspace) => ({
  name: workspace.endsWith("-client") ? "client" : "server",
  workspace,
}));
const colors = { client: 36, server: 35, dev: 90 };
let stopping = false;
let restarting = false;
let pendingChildEnvWrite = Promise.resolve();
let hostEnabled = isMain ? (process.argv.includes("--host") || process.argv.includes("-h")) : false;
const hasServer = apps.some((app) => app.name === "server");
const logLayouts = hasServer
  ? ["combined", "side-by-side", "stacked"]
  : ["combined", "stacked"];
let logLayoutIndex = 0;

export function parsePortArgs(rawArgs) {
  let clientPort = null;
  let serverPort = null;
  const unrecognized = [];

  const CLIENT_KEYS = new Set([
    "client",
    "frontend",
    "fontend",
    "front-end",
    "clint",
    "c",
    "f",
  ]);
  const SERVER_KEYS = new Set([
    "server",
    "backend",
    "back-end",
    "srv",
    "b",
    "s",
  ]);

  const isValidPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

  for (let i = 0; i < rawArgs.length; i++) {
    const rawArg = rawArgs[i]?.trim();
    if (!rawArg) continue;

    // Check for "clientPort:serverPort" or "clientPort/serverPort" e.g. "3000:5000"
    const pairMatch = rawArg.match(/^(\d+)[:/](\d+)$/);
    if (pairMatch) {
      const p1 = Number(pairMatch[1]);
      const p2 = Number(pairMatch[2]);
      if (isValidPort(p1) && isValidPort(p2)) {
        clientPort = String(p1);
        serverPort = String(p2);
      } else {
        console.warn(
          `Warning: Invalid port pair "${rawArg}". Ports must be integers between 1 and 65535.`,
        );
      }
      continue;
    }

    // Check for key:port or key=port, with optional leading "-" or "--"
    // e.g. "b:5000", "backend=5000", "--client:3000", "c=3000", "server:5000"
    const match = rawArg.match(/^(?:--?)?([a-zA-Z-]+)[:=](\S+)$/);
    if (match) {
      const key = match[1].toLowerCase();
      const val = /^\d+$/.test(match[2]) ? Number(match[2]) : NaN;
      if (CLIENT_KEYS.has(key)) {
        if (isValidPort(val)) {
          clientPort = String(val);
        } else {
          console.warn(
            `Warning: Invalid frontend port "${match[2]}". Port must be an integer between 1 and 65535.`,
          );
        }
        continue;
      } else if (SERVER_KEYS.has(key)) {
        if (isValidPort(val)) {
          serverPort = String(val);
        } else {
          console.warn(
            `Warning: Invalid backend port "${match[2]}". Port must be an integer between 1 and 65535.`,
          );
        }
        continue;
      }
    }

    // Check for space-separated flags e.g. "--backend 5000", "-b 5000", "backend 5000"
    const flagKey = rawArg.replace(/^--?/, "").toLowerCase();
    if ((CLIENT_KEYS.has(flagKey) || SERVER_KEYS.has(flagKey)) && i + 1 < rawArgs.length) {
      const nextArg = rawArgs[i + 1]?.trim();
      const val = /^\d+$/.test(nextArg ?? "") ? Number(nextArg) : NaN;
      if (CLIENT_KEYS.has(flagKey)) {
        if (isValidPort(val)) {
          clientPort = String(val);
          i++;
        } else {
          console.warn(
            `Warning: Invalid frontend port "${nextArg}". Port must be an integer between 1 and 65535.`,
          );
        }
        continue;
      } else if (SERVER_KEYS.has(flagKey)) {
        if (isValidPort(val)) {
          serverPort = String(val);
          i++;
        } else {
          console.warn(
            `Warning: Invalid backend port "${nextArg}". Port must be an integer between 1 and 65535.`,
          );
        }
        continue;
      }
    }

    if (rawArg !== "--host" && rawArg !== "-h" && rawArg !== "--") {
      unrecognized.push(rawArg);
    }
  }

  if (unrecognized.length > 0) {
    console.warn(`Warning: Unrecognized argument(s): ${unrecognized.join(", ")}`);
  }

  return { clientPort, serverPort };
}

const cliPorts = isMain
  ? parsePortArgs(process.argv.slice(2))
  : { clientPort: null, serverPort: null };
let configuredClientPort = cliPorts.clientPort ?? "5173";
let configuredServerPort = cliPorts.serverPort;
let currentServerPort = configuredServerPort ?? "4000";

function getNetworkAddress() {
  const addresses = getNetworkAddresses();
  const privateAddress = addresses.find(({ address }) => {
    const [first, second] = address.split(".").map(Number);
    return (
      first === 10 ||
      (first === 192 && second === 168) ||
      (first === 172 && second >= 16 && second <= 31)
    );
  });
  return (privateAddress ?? addresses[0])?.address;
}

function getNetworkAddresses() {
  return Object.values(networkInterfaces())
    .flatMap((interfaces) => interfaces ?? [])
    .filter((address) => address.family === "IPv4" && !address.internal);
}

const envWriteQueues = new Map();

export function updateEnvValues(path, updates) {
  const entries = Object.entries(updates ?? {}).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return Promise.resolve();
  const resolvedPath = resolve(path);
  const prevPromise = envWriteQueues.get(resolvedPath) || Promise.resolve();
  const nextPromise = prevPromise
    .catch(() => {})
    .then(() => _doUpdateEnvValues(resolvedPath, Object.fromEntries(entries)));
  envWriteQueues.set(resolvedPath, nextPromise);
  return nextPromise;
}

export function updateEnvValue(path, key, value) {
  return updateEnvValues(path, { [key]: value });
}

async function _doUpdateEnvValues(path, updates) {
  let contents;
  let fileExisted = true;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    contents = "";
    fileExisted = false;
  }
  const isCrlf = contents.includes("\r\n");
  const eol = isCrlf ? "\r\n" : "\n";
  const lines = contents.split(/\r?\n/);
  const keys = Object.keys(updates);
  const matchers = keys.map((key) => {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      key,
      value: updates[key],
      pattern: new RegExp(`^\\s*(?:export\\s+)?${escapedKey}\\s*=`),
    };
  });
  const found = new Set();
  const newLines = [];
  for (const line of lines) {
    const matched = matchers.find((m) => m.pattern.test(line));
    if (matched) {
      if (!found.has(matched.key)) {
        newLines.push(`${matched.key}=${matched.value}`);
        found.add(matched.key);
      }
    } else {
      newLines.push(line);
    }
  }
  for (const { key, value } of matchers) {
    if (!found.has(key)) {
      if (newLines.length > 0 && newLines[newLines.length - 1] === "") {
        newLines[newLines.length - 1] = `${key}=${value}`;
        newLines.push("");
      } else {
        newLines.push(`${key}=${value}`);
        newLines.push("");
      }
    }
  }
  const result = newLines.join(eol);
  const finalContent = result.endsWith(eol) ? result : `${result}${eol}`;
  if (!fileExisted || contents !== finalContent) {
    const tempPath = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await writeFile(tempPath, finalContent);
      await rename(tempPath, path);
    } catch (err) {
      try {
        await unlink(tempPath);
      } catch {}
      throw err;
    }
  }
}

async function ensureEnvFiles() {
  const rootEnvPath = join(root, ".env");
  try {
    await readFile(rootEnvPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    try {
      await copyFile(join(root, ".env.example"), rootEnvPath);
    } catch (exampleError) {
      if (exampleError.code !== "ENOENT") throw exampleError;
      await writeFile(rootEnvPath, "");
    }
  }

  const legacyFiles = [];
  const client = apps.find((app) => app.name === "client");
  if (client) {
    const clientEnv = join(root, client.workspace, ".env.local");
    try {
      await readFile(clientEnv);
      legacyFiles.push(`${client.workspace}/.env.local`);
    } catch {}
  }
  const server = apps.find((app) => app.name === "server");
  if (server) {
    const serverEnv = join(root, server.workspace, ".env");
    try {
      await readFile(serverEnv);
      legacyFiles.push(`${server.workspace}/.env`);
    } catch {}
  }
  if (legacyFiles.length > 0) {
    console.warn(
      `Warning: Legacy environment file(s) found: ${legacyFiles.join(", ")}. ` +
      `Environment configuration has moved to a single root .env file. ` +
      `These legacy files will not be read or deleted.`,
    );
  }
}

export function resolveNetworkEnvUpdates({
  existingEnv = {},
  enabled,
  address,
  clientPort,
  serverPort,
  lanAddresses = getNetworkAddresses().map(({ address: addr }) => addr),
}) {
  const managedHosts = new Set(["localhost", "127.0.0.1", ...lanAddresses]);
  const updates = {};

  const existingApiUrl = existingEnv.VITE_API_URL?.trim() ?? "";
  let shouldWriteApiUrl = existingApiUrl === "";
  if (!shouldWriteApiUrl) {
    try {
      const parsedApi = new URL(existingApiUrl);
      if (managedHosts.has(parsedApi.hostname)) {
        shouldWriteApiUrl = true;
      }
    } catch {}
  }
  if (shouldWriteApiUrl) {
    updates.VITE_API_URL = enabled
      ? `http://${address}:${serverPort}`
      : `http://localhost:${serverPort}`;
  }

  updates.SERVER_HOST = enabled ? "0.0.0.0" : "localhost";

  const managedOrigins = enabled
    ? [
        `http://localhost:${clientPort}`,
        `http://127.0.0.1:${clientPort}`,
        ...new Set(lanAddresses.map((addr) => `http://${addr}:${clientPort}`)),
      ]
    : [
        `http://localhost:${clientPort}`,
        `http://127.0.0.1:${clientPort}`,
      ];
  const existingOrigins = (existingEnv.SERVER_CORS_ORIGIN ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const customOrigins = existingOrigins.filter((origin) => {
    try {
      const parsed = new URL(origin);
      return !managedHosts.has(parsed.hostname);
    } catch {
      return true;
    }
  });
  updates.SERVER_CORS_ORIGIN = [...new Set([...customOrigins, ...managedOrigins])].join(",");

  return updates;
}

async function updateNetworkEnvironment(enabled, address, extraUpdates = {}) {
  const client = apps.find((app) => app.name === "client");
  const server = apps.find((app) => app.name === "server");
  const rootEnvPath = join(root, ".env");
  if (!client) {
    if (Object.keys(extraUpdates).length > 0) {
      await updateEnvValues(rootEnvPath, extraUpdates);
    }
    return currentServerPort;
  }

  const serverPort = configuredServerPort ?? currentServerPort ?? "4000";
  let existingEnv = {};
  try {
    existingEnv = parseEnvContent(await readFile(rootEnvPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const updates = resolveNetworkEnvUpdates({
    existingEnv,
    enabled,
    address,
    clientPort: configuredClientPort,
    serverPort,
  });

  const combinedUpdates = { ...extraUpdates };
  if (updates.VITE_API_URL !== undefined) {
    combinedUpdates.VITE_API_URL = updates.VITE_API_URL;
  }
  if (server) {
    combinedUpdates.SERVER_HOST = updates.SERVER_HOST;
    combinedUpdates.SERVER_CORS_ORIGIN = updates.SERVER_CORS_ORIGIN;
  }
  await updateEnvValues(rootEnvPath, combinedUpdates);
  currentServerPort = serverPort;
  return serverPort;
}

function log(name, message, write = console.log, level = "info") {
  displayLog(name, message, write, level);
}

function formatLog(name, message) {
  const prefix = `[${name}]`;
  return `${process.env.NO_COLOR === undefined && process.stdout.isTTY ? `\x1b[${colors[name]}m${prefix}\x1b[0m` : prefix} ${message}`;
}

export function getDependencyBannerLines(mode = installMode, pm = packageManager) {
  if (mode === "plain") return null;
  const commands =
    mode === "both"
      ? pm === "pnpm"
        ? ["  > pnpm adD <package> (choose workspace)", "  > pnpm add <package> (or direct install)"]
        : ["  > npm run adD -- <package> (choose workspace)", "  > npm install <package> (or direct install)"]
      : pm === "pnpm"
        ? ["  > pnpm adD <package>", "  > pnpm add-dependency <package>"]
        : ["  > npm run adD -- <package>", "  > npm run add-dependency -- <package>"];
  return [">>> ADD DEPENDENCIES LATER <<<", ...commands];
}

export function getShortcutBannerLines({
  serverPresent = hasServer,
  clientPort = configuredClientPort,
  serverPort = currentServerPort,
  showPorts = Boolean(
    cliPorts.clientPort ||
      cliPorts.serverPort ||
      configuredClientPort !== "5173" ||
      currentServerPort !== "4000",
  ),
} = {}) {
  const layoutHelp = serverPresent
    ? " [g] Change log layout: combined / split / stacked "
    : " [g] Toggle combined / divided client logs ";
  const lines = [
    " VANILLA VITE · DEVELOPMENT CONTROLS ",
    " [r] Restart   [h] Network host   [c] Clear   [Ctrl+C] Stop ",
    layoutHelp,
  ];
  if (showPorts) {
    lines.push(
      serverPresent
        ? ` Ports: Client ${clientPort} | Server ${serverPort} `
        : ` Port: Client ${clientPort} `,
    );
  }
  return lines;
}

export function buildBannerOutputLines({
  depLines = getDependencyBannerLines(),
  shortcutLines = getShortcutBannerLines(),
  color = Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined),
} = {}) {
  const paddedDep = depLines ? depLines.map((line) => ` ${line} `) : null;
  const allLines = [...(paddedDep ?? []), ...shortcutLines];
  const width = Math.max(...allLines.map((line) => line.length));
  const border = "+".repeat(width);
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const out = [];

  if (paddedDep) {
    out.push(paint("1;33", border));
    out.push(paint("1;33", paddedDep[0].padEnd(width)));
    for (const line of paddedDep.slice(1)) {
      out.push(paint("1;36", line.padEnd(width)));
    }
    out.push(paint("1;33", border));
  }

  out.push(paint("1;36", border));
  for (const line of shortcutLines) {
    out.push(paint("1;36", line.padEnd(width)));
  }
  out.push(paint("1;36", border));
  return out;
}

function showDependencyCommands() {
  const depLines = getDependencyBannerLines();
  if (!depLines) return;
  const color = Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined);
  const shortcutLines = getShortcutBannerLines();
  const paddedDep = depLines.map((line) => ` ${line} `);
  const width = Math.max(...paddedDep.map((l) => l.length), ...shortcutLines.map((l) => l.length));
  const border = "+".repeat(width);
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  console.log(paint("1;33", border));
  console.log(paint("1;33", paddedDep[0].padEnd(width)));
  for (const line of paddedDep.slice(1)) console.log(paint("1;36", line.padEnd(width)));
  console.log(paint("1;33", border));
}

function showShortcuts() {
  const depLines = getDependencyBannerLines();
  const shortcutLines = getShortcutBannerLines();
  const paddedDep = depLines ? depLines.map((line) => ` ${line} `) : [];
  const width = Math.max(...paddedDep.map((l) => l.length), ...shortcutLines.map((l) => l.length));
  const border = "+".repeat(width);
  const color = Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined);
  const paint = (text) => (color ? `\x1b[1;36m${text}\x1b[0m` : text);
  console.log(paint(border));
  for (const line of shortcutLines) console.log(paint(line.padEnd(width)));
  console.log(paint(border));
}

export function clippedLine(value, width) {
  if (width <= 0) return "";
  const crParts = String(value).split("\r");
  const activePart =
    crParts.length > 1 && crParts[crParts.length - 1] === ""
      ? crParts[crParts.length - 2]
      : crParts[crParts.length - 1];
  const plain = (activePart ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x1f\x7f]/g, "");
  const content =
    plain.length > width
      ? width === 1
        ? "…"
        : `${plain.slice(0, width - 1)}…`
      : plain;
  return `${content}${" ".repeat(Math.max(0, width - content.length))}`;
}

function panelLines(name, width, lines) {
  return [
    name.toUpperCase(),
    "-".repeat(width),
    ...lines.map((line) => clippedLine(line, width)),
  ];
}

export function sideBySideRow(name, formatted, panelWidth) {
  const line = clippedLine(formatted, panelWidth);
  const empty = " ".repeat(panelWidth);
  const left = name === "client" ? line : empty;
  const right = name === "server" ? line : empty;
  return `${left} | ${right}\n`;
}

export function nextLogLayoutIndex(currentIndex, layouts = logLayouts, columns = 80) {
  const safeColumns = Math.max(40, columns ?? 80);
  let next = currentIndex;
  for (let step = 0; step < layouts.length; step += 1) {
    next = (next + 1) % layouts.length;
    if (!(layouts[next] === "side-by-side" && safeColumns < 80)) {
      return next;
    }
  }
  return 0;
}

export function buildLogLayoutFrame({
  entries,
  layout,
  columns = 80,
  rows = undefined,
  appList = apps,
  bannerLines = buildBannerOutputLines(),
  formatFn = formatLog,
} = {}) {
  const safeColumns = Math.max(40, columns ?? 80);
  const out = ["\x1b[2J\x1b[H"];
  for (const line of bannerLines) {
    out.push(`${line}\n`);
  }

  if (layout === "combined") {
    for (const entry of entries) {
      out.push(`${formatFn(entry.name, entry.message)}\n`);
    }
    return out.join("");
  }

  const effectiveLayout = layout === "side-by-side" && safeColumns < 80 ? "stacked" : layout;
  const maxBodyRows = typeof rows === "number" && rows > 0
    ? Math.max(4, rows - bannerLines.length - 3)
    : entries.length;

  if (effectiveLayout === "side-by-side") {
    const panelWidth = Math.floor((safeColumns - 3) / 2);
    out.push(`${"CLIENT".padEnd(panelWidth)} | ${"SERVER".padEnd(panelWidth)}\n`);
    out.push(`${"-".repeat(panelWidth)} | ${"-".repeat(panelWidth)}\n`);
    const visible = entries.slice(-maxBodyRows);
    for (const entry of visible) {
      const formatted = formatFn(entry.name, entry.message);
      out.push(
        entry.name === "dev"
          ? `${clippedLine(formatted, safeColumns).trimEnd()}\n`
          : sideBySideRow(entry.name, formatted, panelWidth),
      );
    }
    return out.join("");
  }

  const runnerLogs = entries.filter((entry) => entry.name === "dev");
  const visibleRunner = typeof rows === "number" && rows > 0 ? runnerLogs.slice(-4) : runnerLogs;
  for (const entry of visibleRunner) {
    out.push(`${clippedLine(formatFn("dev", entry.message), safeColumns).trimEnd()}\n`);
  }

  const panelCount = Math.max(1, appList.length);
  const remainingRows = typeof rows === "number" && rows > 0
    ? Math.max(
        panelCount * 3,
        rows - bannerLines.length - visibleRunner.length - panelCount * 2 - Math.max(0, panelCount - 1) - 1,
      )
    : null;
  const perPanelMax = remainingRows !== null
    ? Math.max(3, Math.floor(remainingRows / panelCount))
    : null;

  const clientLogs = entries
    .filter((entry) => entry.name === "client")
    .map((entry) => formatFn(entry.name, entry.message));
  const serverLogs = entries
    .filter((entry) => entry.name === "server")
    .map((entry) => formatFn(entry.name, entry.message));

  const panelWidth = safeColumns;
  for (const [index, { name }] of appList.entries()) {
    const rawLines = name === "client" ? clientLogs : serverLogs;
    const boundedLines = perPanelMax !== null ? rawLines.slice(-perPanelMax) : rawLines;
    const lines = panelLines(name, panelWidth, boundedLines);
    if (index > 0) out.push(`${"-".repeat(panelWidth)}\n`);
    out.push(`${lines.join("\n")}\n`);
  }
  return out.join("");
}

function renderLogLayout() {
  if (!process.stdout.isTTY) return;
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  const frame = buildLogLayoutFrame({
    entries: logBuffer.slice(-maxLogLines),
    layout: logLayouts[logLayoutIndex],
    columns: process.stdout.columns ?? 80,
    rows: process.stdout.rows,
  });
  process.stdout.write(frame);
}

function scheduleRenderLogLayout() {
  if (!process.stdout.isTTY || stopping) return;
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderLogLayout();
  }, 60);
  renderTimer.unref?.();
}

const LOG_LEVEL_SEVERITY = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

function displayRunnerLog(message, level = "info") {
  displayLog("dev", message, console.log, level);
}

function appendLogInLayout(name, formatted) {
  const layout = logLayouts[logLayoutIndex];
  const columns = Math.max(40, process.stdout.columns ?? 80);
  if (layout === "side-by-side" && columns >= 80) {
    if (name !== "client" && name !== "server") {
      process.stdout.write(`${clippedLine(formatted, columns).trimEnd()}\n`);
      return;
    }
    const panelWidth = Math.floor((columns - 3) / 2);
    process.stdout.write(sideBySideRow(name, formatted, panelWidth));
    return;
  }

  scheduleRenderLogLayout();
}

function displayLog(name, message, write = console.log, level = "info") {
  const effectiveLevel =
    write === console.error ? "error" :
    write === console.warn ? "warn" :
    level;
  const cleanMessage = message
    .replace(/\x1Bc/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[JKHf]/g, "");

  if (name === "dev") {
    const configLevel = systemConfig?.logLevel ?? "info";
    const currentSeverity = LOG_LEVEL_SEVERITY[configLevel] ?? LOG_LEVEL_SEVERITY.info;
    const msgSeverity = LOG_LEVEL_SEVERITY[effectiveLevel] ?? LOG_LEVEL_SEVERITY.info;
    if (msgSeverity > currentSeverity) return;
  }

  logBuffer.push({ name, message: cleanMessage });
  compactLogBuffer();

  const formatted = formatLog(name, cleanMessage);
  const plain = cleanMessage.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const timestamp = new Date().toISOString();
  const fileLine = `${timestamp} [${effectiveLevel}] [${name}] ${plain}\n`;
  safeAppendDevLog(fileLine);

  if (
    write === console.log &&
    process.stdout.isTTY &&
    logLayouts[logLayoutIndex] !== "combined"
  ) {
    appendLogInLayout(name, formatted);
  } else {
    write(formatted);
  }
}

function displayAppLog(name, message) {
  displayLog(name, message, console.log, "info");
}

function cycleLogLayout() {
  logLayoutIndex = nextLogLayoutIndex(logLayoutIndex, logLayouts, process.stdout.columns ?? 80);
  renderLogLayout();
}

function start({ name, workspace }) {
  const shouldPassClientPort = Boolean(
    cliPorts.clientPort || (configuredClientPort && configuredClientPort !== "5173"),
  );
  const clientArgs = [
    ...(shouldPassClientPort ? ["--port", configuredClientPort] : []),
    ...(name === "client" && hostEnabled ? ["--host"] : []),
  ];
  const args =
    packageManager === "pnpm"
      ? ["--filter", workspace, "run", "dev", ...(name === "client" ? clientArgs : [])]
      : [
          "run",
          "dev",
          "--workspace",
          workspace,
          ...(name === "client" && clientArgs.length > 0 ? ["--", ...clientArgs] : []),
        ];
  const childEnv = {
    ...process.env,
    FORCE_COLOR: "1",
    SYSTEM_LOG_MANAGED_BY_RUNNER: "1",
  };
  if (name === "server") {
    delete childEnv.PORT;
    delete childEnv.HOST;
    delete childEnv.SERVER_HOST;
    delete childEnv.SERVER_CORS_ORIGIN;
    if (currentServerPort) {
      childEnv.SERVER_PORT = String(currentServerPort);
    }
  }
  const child = spawn(packageManager, args, {
    cwd: root,
    detached: process.platform !== "win32",
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.appName = name;
  child.intentionallyStopped = false;
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    let pending = "";
    const displayChildLine = (line) => {
      if (!line) return;
      if (name === "client") {
        const cleanLine = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
        const portMatch = cleanLine.match(/(?:Local|Network):\s+https?:\/\/(?:\[[^\]]+\]|[^\s:/]+):(\d+)/i);
        if (portMatch) {
          const detected = portMatch[1];
          if (configuredClientPort !== detected) {
            configuredClientPort = detected;
            const clientApp = apps.find((app) => app.name === "client");
            if (clientApp) {
              const rootEnvPath = join(root, ".env");
              pendingChildEnvWrite = updateEnvValue(rootEnvPath, "VITE_PORT", configuredClientPort).catch(() => {});
            }
          }
        }
      }
      const expectedPnpmStop =
        packageManager === "pnpm" &&
        (stopping || restarting) &&
        (line.includes("ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL") ||
          line.includes("ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL") ||
          line.includes('"pnpm recursive run" failed'));
      if (!expectedPnpmStop) displayAppLog(name, line);
    };
    stream.on("data", (chunk) => {
      const lines = `${pending}${chunk}`.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) displayChildLine(line);
    });
    stream.once("end", () => displayChildLine(pending));
  }
  child.once("error", (error) => {
    if (child.intentionallyStopped) return;
    log(name, `Unable to start: ${error.message}`, console.error);
    process.exitCode = 1;
    void stop();
  });
  child.once("close", (code, signal) => {
    if (child.intentionallyStopped) return;
    if (!stopping && !restarting) {
      if (code !== 0) {
        const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
        log(name, `Process exited with ${reason}.`, console.error);
      }
      process.exitCode = code ?? 1;
      void stop();
    }
  });
}

export function signalChild(child, signal) {
  child.intentionallyStopped = true;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signal);
    } else if (typeof child.kill === "function") {
      child.kill(signal);
    } else if (child.pid) {
      process.kill(child.pid, signal);
    }
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function waitForClose(child, timeout) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      child.off("close", onClose);
      resolve();
    }, timeout);
    child.once("close", onClose);
  });
}

async function stopChildren() {
  const running = [...children];
  for (const child of running) {
    child.intentionallyStopped = true;
  }
  if (process.platform === "win32") {
    for (const child of running) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 1000,
        });
      } catch (error) {
        log("dev", `Unable to force-stop process tree ${child.pid}: ${error.message}`, console.error);
      }
    }
    await Promise.all(running.map((child) => waitForClose(child, 750)));
    for (const child of running) {
      const index = children.indexOf(child);
      if (index !== -1) children.splice(index, 1);
    }
    return;
  }
  for (const child of running) signalChild(child, "SIGINT");
  await Promise.all(running.map((child) => waitForClose(child, 3000)));
  for (const child of running) signalChild(child, "SIGTERM");
  await Promise.all(running.map((child) => waitForClose(child, 1000)));
  for (const child of running) signalChild(child, "SIGKILL");
  await Promise.all(running.map((child) => waitForClose(child, 1000)));
  for (const child of running) {
    const index = children.indexOf(child);
    if (index !== -1) children.splice(index, 1);
  }
}

let resizeListener = null;

async function stop() {
  if (stopping) return;
  stopping = true;
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  if (resizeListener) {
    process.stdout.off("resize", resizeListener);
    resizeListener = null;
  }
  if (process.exitCode === undefined) {
    process.exitCode = 0;
  }
  if (process.stdin.isTTY) process.stdin.setRawMode?.(false);
  process.stdin.pause();
  await stopChildren();
  await pendingChildEnvWrite;
}

async function restart() {
  if (restarting || stopping) return;
  restarting = true;
  try {
    displayRunnerLog("Restarting application processes...");
    await stopChildren();
    if (stopping) return;
    for (const app of apps) start(app);
  } finally {
    restarting = false;
  }
}

async function toggleHost() {
  if (restarting || stopping) return;
  if (!apps.some((app) => app.name === "client")) {
    log("dev", "No frontend workspace is available to host.");
    return;
  }
  const nextHostEnabled = !hostEnabled;
  const address = nextHostEnabled ? getNetworkAddress() : undefined;
  if (nextHostEnabled && !address) {
    log("dev", "Unable to find a network IPv4 address; hosting mode was not changed.", console.error);
    return;
  }
  restarting = true;
  try {
    let serverPort;
    try {
      serverPort = await updateNetworkEnvironment(nextHostEnabled, address);
    } catch (error) {
      log("dev", `Unable to update network environment: ${error.message}`, console.error);
      return;
    }
    hostEnabled = nextHostEnabled;
    await stopChildren();
    if (stopping) return;
    for (const app of apps) start(app);
    log(
      "dev",
      hostEnabled
        ? hasServer
          ? `Frontend is available at http://${address}:${configuredClientPort}; backend API is http://${address}:${serverPort}.`
          : `Frontend is available at http://${address}:${configuredClientPort}.`
        : hasServer
          ? "Frontend and backend are using localhost."
          : "Frontend is using localhost.",
    );
  } finally {
    restarting = false;
  }
}

export { readViteConfigPort };

if (isMain) {
  let environmentSetupFailed = false;
  try {
    await ensureEnvFiles();
  } catch (error) {
    console.error(`Unable to initialize workspace environment files: ${error.message}`);
    process.exit(1);
  }

  systemConfig = loadSystemConfig(root);
  const envFolder = systemConfig.environment === "production" ? "production" : "dev";
  logDir = join(systemConfig.logStorage, "logs", envFolder);
  logFile = join(logDir, "dev.log");
  try {
    mkdirSync(logDir, { recursive: true });
    const stat = statSync(logFile, { throwIfNoEntry: false });
    currentLogBytes = stat ? stat.size : 0;
  } catch {
    currentLogBytes = 0;
  }
  safeAppendDevLog(`--- session start ${new Date().toISOString()} ---\n`);

  const rootEnvPath = join(root, ".env");
  let parsedRootEnv = {};
  try {
    parsedRootEnv = parseEnvContent(await readFile(rootEnvPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const client = apps.find((app) => app.name === "client");
  if (client) {
    const viteConfigPort = await readViteConfigPort(join(root, client.workspace));
    const defaultClientPort = viteConfigPort ?? "5173";
    configuredClientPort = cliPorts.clientPort || defaultClientPort;
  }

  const server = apps.find((app) => app.name === "server");
  if (server) {
    if (cliPorts.serverPort) {
      currentServerPort = cliPorts.serverPort;
    } else {
      const portCandidate = parsedRootEnv.SERVER_PORT?.trim();
      if (portCandidate) {
        const parsed = Number(portCandidate);
        if (/^\d+$/.test(portCandidate) && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
          currentServerPort = String(parsed);
        } else {
          log(
            "dev",
            `Warning: Invalid SERVER_PORT "${portCandidate}" in .env; using fallback 4000.`,
            console.log,
            "warn",
          );
        }
      }
    }
  }

  // Check and resolve available ports
  const excludePorts = [];
  if (server) {
    try {
      const resolvedServerPort = await resolveAvailablePort({
        initialPort: Number(currentServerPort),
        name: "server",
        excludePorts,
      });
      currentServerPort = String(resolvedServerPort);
      configuredServerPort = currentServerPort;
      excludePorts.push(resolvedServerPort);
    } catch (err) {
      if (err?.code === "EPORT_CANCELLED") {
        process.exit(err.exitCode ?? 0);
      }
      log("dev", err.message, console.error);
      process.exit(1);
    }
  }

  if (client) {
    try {
      const resolvedClientPort = await resolveAvailablePort({
        initialPort: Number(configuredClientPort),
        name: "client",
        excludePorts,
      });
      configuredClientPort = String(resolvedClientPort);
    } catch (err) {
      if (err?.code === "EPORT_CANCELLED") {
        process.exit(err.exitCode ?? 0);
      }
      log("dev", err.message, console.error);
      process.exit(1);
    }
  }

  const startupEnvUpdates = {};
  if (
    client &&
    (cliPorts.clientPort ||
      configuredClientPort !== "5173" ||
      parsedRootEnv.VITE_PORT !== undefined)
  ) {
    startupEnvUpdates.VITE_PORT = configuredClientPort;
  }
  if (server) {
    startupEnvUpdates.SERVER_PORT = currentServerPort;
  }

  const startupAddress = hostEnabled ? getNetworkAddress() : undefined;
  if (hostEnabled && !startupAddress) {
    log("dev", "Unable to find a network IPv4 address; API URL remains on localhost.", console.error);
    hostEnabled = false;
  }
  try {
    currentServerPort = await updateNetworkEnvironment(hostEnabled, startupAddress, startupEnvUpdates);
  } catch (error) {
    log("dev", `Unable to update network environment: ${error.message}`, console.error);
    environmentSetupFailed = true;
    process.exitCode = 1;
  }

  if (environmentSetupFailed) process.exit(1);
  if (cliPorts.clientPort || cliPorts.serverPort || configuredClientPort !== "5173" || currentServerPort !== "4000") {
    const parts = [];
    if (client) parts.push(`client: ${configuredClientPort}`);
    if (server) parts.push(`server: ${currentServerPort}`);
    log("dev", `Custom ports active: ${parts.join(", ")}`);
  }
  showDependencyCommands();
  showShortcuts();
  for (const app of apps) start(app);

  let signalCount = 0;
  const signalExitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      signalCount += 1;
      process.exitCode = signalExitCodes[signal];
      if (signalCount === 1 && !stopping) {
        void stop();
      } else {
        forceKillChildren();
        process.exit(signalExitCodes[signal]);
      }
    });
  }

  if (process.stdout.isTTY) {
    resizeListener = () => {
      if (logLayouts[logLayoutIndex] !== "combined") {
        scheduleRenderLogLayout();
      }
    };
    process.stdout.on("resize", resizeListener);
  }

  if (process.stdin.isTTY) {
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.on("data", (key) => {
      if (key.includes("\u0003")) {
        signalCount += 1;
        process.exitCode = 130;
        if (signalCount === 1 && !stopping) {
          void stop();
        } else {
          forceKillChildren();
          process.exit(130);
        }
      } else if (key.toString().toLowerCase() === "r") void restart();
      else if (key.toString().toLowerCase() === "h") void toggleHost();
      else if (key.toString().toLowerCase() === "g") cycleLogLayout();
      else if (key.toString().toLowerCase() === "c") {
        logBuffer.length = 0;
        renderLogLayout();
      }
    });
  }
}
