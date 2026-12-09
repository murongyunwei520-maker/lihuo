import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const failures = [];
const skillNames = [
  "movra-backend-security",
  "movra-payment-security",
  "movra-bridge-debug",
  "movra-upstream-sync",
  "movra-release-acceptance",
  "movra-operations",
  "movra-dot-handoff",
];
const forbidden = /^(?:\.agents|\.codex|\.git|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.mcp\.json|\.claude|\.cursor|\.vscode|\.idea|\.doubao-(?:accounts|service|venv|session\.json)|SKILL\.md|AGENTS\.md|id_(?:rsa|ed25519)(?:\.pub)?)$|\.(?:pem|key|p12|pfx)$/i;

function checkSkill(directory, name) {
  const entry = join(directory, "SKILL.md");
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    failures.push(`缺少技能目录：${name}`);
    return;
  }
  const fd = openSync(entry, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let text;
  try {
    const stat = fstatSync(fd);
    const named = lstatSync(entry);
    if (!named.isFile() || stat.dev !== named.dev || stat.ino !== named.ino) {
      failures.push(`非普通技能文件：${name}`);
      return;
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const header = /^---\r?\nname: ([a-z0-9-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(text);
  if (header?.[1] !== name || !header[2].trim()) {
    failures.push(`技能 frontmatter 无效：${name}`);
  }
  if (readdirSync(directory).length !== 1) {
    failures.push(`项目专属技能应仅包含已审查的 SKILL.md：${name}`);
  }
}

function checkPackagingInput(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || forbidden.test(basename(path))) {
    failures.push(`打包路径包含开发文件、凭据文件或符号链接：${relative(root, path)}`);
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) checkPackagingInput(join(path, name));
  }
}

const paths = process.argv.slice(2);
if (paths.length) {
  for (const path of paths) checkPackagingInput(resolve(path));
} else {
  const skills = join(root, ".agents", "skills");
  if (!lstatSync(join(root, ".agents")).isDirectory() || !lstatSync(skills).isDirectory()) {
    failures.push("项目技能目录必须是普通目录");
  } else {
    for (const name of skillNames) checkSkill(join(skills, name), name);
    for (const name of readdirSync(skills)) {
      if (name.startsWith("movra-") && !skillNames.includes(name)) {
        failures.push(`项目专属技能未登记：${name}`);
      }
    }
  }
  for (const path of ["web/public", "docs/public", "docs/content"]) {
    checkPackagingInput(join(root, path));
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log("开发技能与打包边界检查通过");
}
