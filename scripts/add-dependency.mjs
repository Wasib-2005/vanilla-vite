import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitKeypressEvents } from "node:readline";
import { stdin, stdout } from "node:process";
import spawn from "cross-spawn";

const root = fileURLToPath(new URL("../", import.meta.url));
const project = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const rawPackages = process.argv.slice(2);
const hasRootFlag = rawPackages.some(
  (arg) => arg === "-w" || arg === "-W" || arg === "--workspace-root",
);
const packages = rawPackages.filter(
  (arg) => arg !== "-w" && arg !== "-W" && arg !== "--workspace-root",
);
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

if (packages.length === 0) {
  console.log(`Syncing workspace dependencies with ${packageManager} install...`);
  const child = spawn(packageManager, ["install"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VANILLA_VITE_ALLOW_INSTALL: "1" },
  });
  child.once("error", (error) => {
    console.error(`Unable to run ${packageManager}: ${error.message}`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode =
      code ??
      (signal === "SIGINT"
        ? 130
        : signal === "SIGTERM"
          ? 143
          : signal
            ? 1
            : 0);
  });
  await new Promise((resolve) => child.once("close", resolve));
  process.exit(process.exitCode ?? 0);
}

const targets = [
  { label: `Project root (${project.name})`, workspace: null },
  ...(project.workspaces ?? []).map((workspace) => ({
    label: workspace,
    workspace,
  })),
];

const rootIndex = targets.findIndex((target) => target.workspace === null);
const clientIndex = targets.findIndex(
  (target) =>
    target.workspace &&
    (target.workspace === "client" ||
      target.workspace.endsWith("-client") ||
      target.workspace.includes("client")),
);
const defaultIndex = hasRootFlag
  ? (rootIndex >= 0 ? rootIndex : 0)
  : clientIndex >= 0
    ? clientIndex
    : targets.length > 1
      ? 1
      : 0;
let selectedIndex = defaultIndex;

let selectedTarget = null;
if (!stdin.isTTY) {
  selectedTarget = targets[defaultIndex];
} else {
  emitKeypressEvents(stdin);

  selectedTarget = await new Promise((resolveSelection) => {
    function render() {
      const question = "Where should the package be installed?";
      const prompt = stdout.isTTY && process.env.NO_COLOR === undefined
        ? `\x1b[1;36m${question}\x1b[0m`
        : question;
      stdout.write(`\r\x1b[2K${prompt}\n`);
      targets.forEach((target, index) => {
        stdout.write(`  ${index === selectedIndex ? ">" : " "} ${target.label}\n`);
      });
      stdout.write("  Use ↑/↓ to select, Enter to confirm, or Esc to keep the default.\n");
      stdout.write(`\x1b[${targets.length + 2}A`);
    }

    function finish(target) {
      stdin.off("keypress", onKeypress);
      stdin.setRawMode?.(false);
      stdin.pause();
      stdout.write(`\x1b[${targets.length + 2}B\n`);
      resolveSelection(target);
    }

    function onKeypress(_input, key) {
      if (key?.name === "up" || key?.name === "down") {
        selectedIndex =
          (selectedIndex + (key.name === "down" ? 1 : targets.length - 1)) %
          targets.length;
        render();
      } else if (key?.name === "return") finish(targets[selectedIndex]);
      else if (key?.name === "escape") finish(targets[defaultIndex]);
      else if (key?.ctrl && key.name === "c") {
        stdin.off("keypress", onKeypress);
        stdin.setRawMode?.(false);
        stdin.pause();
        stdout.write(`\x1b[${targets.length + 2}B\n`);
        resolveSelection(null);
      }
    }

    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.on("keypress", onKeypress);
    render();
  });
}

if (!selectedTarget) {
  process.exit(130);
}

const { workspace } = selectedTarget;
const commandArgs =
  packageManager === "pnpm"
    ? workspace
      ? ["--filter", workspace, "add", ...packages]
      : ["add", "--workspace-root", ...packages]
    : workspace
      ? ["install", ...packages, "--workspace", workspace]
      : ["install", ...packages];
const child = spawn(packageManager, commandArgs, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, VANILLA_VITE_ALLOW_INSTALL: "1" },
});

child.once("error", (error) => {
  console.error(`Unable to run ${packageManager}: ${error.message}`);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode =
    code ??
    (signal === "SIGINT"
      ? 130
      : signal === "SIGTERM"
        ? 143
        : signal
          ? 1
          : 0);
});
await new Promise((resolve) => child.once("close", resolve));
process.exit(process.exitCode ?? 0);
