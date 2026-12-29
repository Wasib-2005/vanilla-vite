import { readFileSync, mkdirSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_ENVIRONMENTS = new Set(["development", "production"]);
export const VALID_LOG_LEVELS = new Set(["error", "warn", "info", "debug"]);
export const LOG_SIZE_REGEX = /^[1-9]\d*(KB|MB|GB)$/;

export function parseLogSize(sizeStr) {
  if (typeof sizeStr !== "string") {
    throw new Error(`Invalid log size: "${sizeStr}". Expected format like "10MB".`);
  }
  const match = sizeStr.match(LOG_SIZE_REGEX);
  if (!match) {
    throw new Error(`Invalid log size: "${sizeStr}". Expected format like "10MB".`);
  }
  const count = parseInt(sizeStr.slice(0, -2), 10);
  const unit = match[1];
  if (unit === "KB") return count * 1024;
  if (unit === "MB") return count * 1024 * 1024;
  if (unit === "GB") return count * 1024 * 1024 * 1024;
  throw new Error(`Invalid log size unit: "${unit}".`);
}

export function parseEnvContent(content) {
  const result = {};
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^export\s+/.test(trimmed)) {
      trimmed = trimmed.replace(/^export\s+/, "");
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    const firstChar = val[0];
    if (firstChar === '"' || firstChar === "'" || firstChar === "`") {
      let endIdx = -1;
      for (let i = 1; i < val.length; i += 1) {
        if (firstChar === '"' && val[i] === "\\") {
          i += 1;
          continue;
        }
        if (val[i] === firstChar) {
          endIdx = i;
          break;
        }
      }
      if (endIdx > 0) {
        val = val.slice(1, endIdx);
      }
    } else {
      const commentMatch = val.match(/\s+#/);
      if (commentMatch && commentMatch.index !== undefined) {
        val = val.slice(0, commentMatch.index).trimEnd();
      }
    }
    result[key] = val;
  }
  return result;
}

export function detectPackageManager(projectRoot) {
  const hasPnpmFiles =
    existsSync(join(projectRoot, "pnpm-workspace.yaml")) ||
    existsSync(join(projectRoot, "pnpm-lock.yaml"));
  const hasNpmLock = existsSync(join(projectRoot, "package-lock.json"));
  if (hasPnpmFiles && !hasNpmLock) return "pnpm";
  if (hasNpmLock && !hasPnpmFiles) return "npm";
  const ua = process.env.npm_config_user_agent;
  if (ua) {
    if (ua.startsWith("pnpm/")) return "pnpm";
    if (ua.startsWith("npm/")) return "npm";
  }
  if (hasPnpmFiles) return "pnpm";
  return "npm";
}

export async function readViteConfigPort(clientDir) {
  for (const name of ["vite.config.js", "vite.config.ts", "vite.config.mjs", "vite.config.cjs"]) {
    const configPath = join(clientDir, name);
    if (!existsSync(configPath)) continue;
    try {
      const raw = await readFile(configPath, "utf8");
      const cleaned = raw.replace(
        /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
        " ",
      );
      const serverMatch = cleaned.match(/\bserver\s*:\s*\{/);
      if (serverMatch && serverMatch.index !== undefined) {
        let idx = serverMatch.index + serverMatch[0].length;
        let depth = 1;
        let topLevel = "";
        while (idx < cleaned.length && depth > 0) {
          const ch = cleaned[idx];
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
          if (depth === 1 && ch !== "{" && ch !== "}") {
            topLevel += ch;
          }
          idx++;
        }
        const portMatch = topLevel.match(/\bport\s*:\s*(\d+)\b/);
        if (portMatch) {
          const parsed = Number(portMatch[1]);
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
            return String(parsed);
          }
        }
      }
    } catch {}
    break;
  }
  return null;
}

export function validateSystemConfig(rawValues, projectRoot, { exitOnError = true } = {}) {
  const fail = (variable, badValue, example, detail = "") => {
    const msg = `Invalid ${variable} "${badValue}"${detail ? `: ${detail}` : ""}. Valid example: ${example}`;
    if (exitOnError) {
      console.error(msg);
      process.exit(1);
    }
    const err = new Error(msg);
    err.variable = variable;
    err.badValue = badValue;
    err.example = example;
    throw err;
  };

  // SYSTEM_ENVIRONMENT
  const rawEnv = rawValues.SYSTEM_ENVIRONMENT !== undefined ? String(rawValues.SYSTEM_ENVIRONMENT) : "";
  const environment = rawEnv === "" ? "development" : rawEnv;
  if (!VALID_ENVIRONMENTS.has(environment)) {
    fail(
      "SYSTEM_ENVIRONMENT",
      rawEnv,
      "SYSTEM_ENVIRONMENT=development",
      "Allowed values: development, production",
    );
  }

  // SYSTEM_LOG_LEVEL
  const rawLevel = rawValues.SYSTEM_LOG_LEVEL !== undefined ? String(rawValues.SYSTEM_LOG_LEVEL) : "";
  const logLevel = rawLevel === "" ? "info" : rawLevel;
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    fail(
      "SYSTEM_LOG_LEVEL",
      rawLevel,
      "SYSTEM_LOG_LEVEL=info",
      "Allowed values: error, warn, info, debug",
    );
  }

  // SYSTEM_LOG_SIZE
  const rawSize = rawValues.SYSTEM_LOG_SIZE !== undefined ? String(rawValues.SYSTEM_LOG_SIZE) : "";
  const logSize = rawSize === "" ? "10MB" : rawSize;
  let logSizeBytes;
  if (!LOG_SIZE_REGEX.test(logSize)) {
    fail(
      "SYSTEM_LOG_SIZE",
      rawSize,
      "SYSTEM_LOG_SIZE=10MB",
      "Must match regex ^[1-9]\\d*(KB|MB|GB)$ (case-sensitive, 1024-based)",
    );
  }
  try {
    logSizeBytes = parseLogSize(logSize);
  } catch (err) {
    fail("SYSTEM_LOG_SIZE", rawSize, "SYSTEM_LOG_SIZE=10MB", err.message);
  }

  // SYSTEM_LOG_STORAGE
  const rawStorage = rawValues.SYSTEM_LOG_STORAGE !== undefined ? String(rawValues.SYSTEM_LOG_STORAGE) : "";
  const storageRel = rawStorage === "" ? "./" : rawStorage;
  const logStorage = resolve(projectRoot, storageRel);
  try {
    mkdirSync(logStorage, { recursive: true });
    const probe = join(logStorage, `.probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    writeFileSync(probe, "");
    unlinkSync(probe);
  } catch (err) {
    fail(
      "SYSTEM_LOG_STORAGE",
      rawStorage,
      "SYSTEM_LOG_STORAGE=./",
      `Directory cannot be created or written (${err.message})`,
    );
  }

  return {
    environment,
    logLevel,
    logSize,
    logSizeBytes,
    logStorage,
  };
}

export function loadSystemConfig(customRoot, options = {}) {
  const projectRoot = customRoot
    ? resolve(customRoot)
    : fileURLToPath(new URL("../../", import.meta.url));
  const envPath = join(projectRoot, ".env");
  let fileEnv = {};
  if (existsSync(envPath)) {
    try {
      fileEnv = parseEnvContent(readFileSync(envPath, "utf8"));
    } catch {
      // ignore read failure
    }
  }

  for (const [key, val] of Object.entries(fileEnv)) {
    if (key.startsWith("SYSTEM_") && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }

  const merged = { ...fileEnv, ...process.env };
  const system = validateSystemConfig(merged, projectRoot, options);

  return {
    projectRoot,
    envPath,
    ...system,
    raw: merged,
  };
}
