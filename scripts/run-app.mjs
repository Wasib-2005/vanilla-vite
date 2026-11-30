import spawn from "cross-spawn";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function mapSignalExit(code, signal) {
  return (
    code ??
    (signal === "SIGINT"
      ? 130
      : signal === "SIGTERM"
        ? 143
        : signal
          ? 1
          : 0)
  );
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
  const [app, ...args] = process.argv.slice(2);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { workspaces } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const workspace = (workspaces ?? []).find((name) => name.endsWith(`-${app}`));

  if (!workspace || !["client", "server"].includes(app)) {
    console.error("Usage: pnpm client|server [dev|-dev] | npm run client|server [dev|-dev]");
    process.exit(1);
  }

  const hasPnpmFiles =
    existsSync(join(root, "pnpm-workspace.yaml")) || existsSync(join(root, "pnpm-lock.yaml"));
  const hasNpmLock = existsSync(join(root, "package-lock.json"));
  const packageManager =
    hasPnpmFiles && !hasNpmLock
      ? "pnpm"
      : hasNpmLock && !hasPnpmFiles
        ? "npm"
        : process.env.npm_config_user_agent
          ? process.env.npm_config_user_agent.startsWith("pnpm/")
            ? "pnpm"
            : "npm"
          : hasPnpmFiles
            ? "pnpm"
            : "npm";
  let commandArgs;
  if (args.length === 0 || (args.length === 1 && ["dev", "-dev"].includes(args[0]))) {
    const script = args.length === 1 ? "dev" : "start";
    commandArgs =
      packageManager === "pnpm"
        ? ["--filter", workspace, "run", script]
        : ["run", script, "--workspace", workspace];
  } else {
    console.error(
      packageManager === "pnpm"
        ? `Usage: pnpm ${app} [dev|-dev]`
        : `Usage: npm run ${app} [dev|-dev]`,
    );
    process.exit(1);
  }

  const child = spawn(packageManager, commandArgs, { cwd: root, stdio: "inherit" });
  child.once("error", (error) => {
    console.error(`Unable to run ${packageManager}: ${error.message}`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = mapSignalExit(code, signal);
  });
}
