#!/usr/bin/env node
// Regenerate GT catalogs across web/mobile/desktop and carry over brand-renamed upstream
// translations plus S-specific Chinese translations from a previous S reference.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const baseRef = getArg("--base", "v0.1.18");
const prevSRef = getArg("--prev-s", "t3s/src/0.1.15-s.3");
const skipGenerate = args.includes("--skip-generate");

const S_ZH_OVERRIDES = new Map([
  ["T3 Code S does not collect or upload usage data.", "T3 Code S 不收集或上传使用数据。"],
  [
    "T3 Code S does not collect or upload usage data. {telemetryOff}",
    "T3 Code S 不收集或上传使用数据。{telemetryOff}",
  ],
  ["Could not refresh CLI history", "无法刷新 CLI 历史记录"],
  ["This thread uses an unsupported provider.", "此会话使用了暂不支持的提供商。"],
  ["There is no bound CLI session yet.", "尚未绑定原生 CLI 会话。"],
  ["An external CLI is still working on this session.", "外部 CLI 正在处理此会话，请稍后再试。"],
  ["CLI history refreshed", "CLI 历史记录已刷新"],
  [
    "Check the CLI project and workspace folder. The current project was kept.",
    "请检查 CLI 所属项目与工作目录，已保留当前项目归属。",
  ],
  ["CLI history refresh", "CLI 历史记录刷新"],
  ["Refreshing CLI history…", "正在刷新 CLI 历史记录…"],
  ["Refresh CLI history", "刷新 CLI 历史记录"],
  ["Remote file preview cancelled", "已取消远程文件预览"],
  ['Source host: {"i":1,"v":"v"}', ["来源主机：", { i: 1, v: "v" }]],
  ['File: {"i":1,"v":"v"}', ["文件：", { i: 1, v: "v" }]],
  ['Size: {"i":1,"v":"v"}', ["大小：", { i: 1, v: "v" }]],
  ["Continue preview", "继续预览"],
  ["Preview remote file?", "确认预览远程文件？"],
  ["Download remote file?", "确认下载远程文件？"],
  ["Continue download", "继续下载"],
  ["Source host: {host}", "来源主机：{host}"],
  ["File: {fileName}", "文件：{fileName}"],
  ["Size: {size}", "大小：{size}"],
  [
    'Added to {"i":1,"v":"v"}. Open a new terminal to use {"t":"code","i":2,"c":"t3s"}.',
    ["已添加到 ", { i: 1, v: "v" }, "。打开新终端即可使用 ", { t: "code", i: 2, c: "t3s" }, "。"],
  ],
  [
    'Use {"t":"code","i":1,"c":"t3s"} from any terminal. Adds one line to {"i":2,"v":"v"}.',
    [
      "在任意终端中使用 ",
      { t: "code", i: 1, c: "t3s" },
      "。将在 ",
      { i: 2, v: "v" },
      " 中添加一行配置。",
    ],
  ],
  ["Antigravity storage migration failed", "Antigravity 会话存储迁移失败"],
  [
    "Conflict on {count} same-UUID sessions with different content. Existing files were kept unchanged.",
    "检测到 {count} 个同 UUID 但内容不同的会话冲突，原有文件保持未改动。",
  ],
  ["Migration paused due to UUID conflict", "因同 UUID 会话冲突已暂停迁移"],
  [
    "Ready to migrate {copyCount} sessions ({skipCount} identical already in shared directory).",
    "可迁移 {copyCount} 个会话（另有 {skipCount} 个内容一致的会话已存在于共享目录）。",
  ],
  ["Migration check passed", "迁移冲突检查通过"],
  [
    "Migrated {copyCount} sessions to official agy CLI storage ({skipCount} identical reused).",
    "已迁移 {copyCount} 个会话至官方 agy CLI 共享目录（复用 {skipCount} 个一致会话）。",
  ],
  ["Migrated to official AGY CLI directory", "已迁移至官方 AGY CLI 目录"],
  [
    "Roll back the last storage migration for this Antigravity instance? Sessions modified later in official agy CLI will be preserved in the shared directory.",
    "确定回滚此 Antigravity 实例最近一次存储迁移吗？迁移后在官方 agy CLI 中新增或修改过的会话将保留在共享目录中。",
  ],
  ["Could not roll back Antigravity storage migration", "无法回滚 Antigravity 会话存储迁移"],
  [
    "Restored {mode} mode (removed {removedCount} unmodified migrated copies, preserved {preservedCount} CLI-updated sessions).",
    "已恢复为 {mode} 模式（清理 {removedCount} 个未改动的迁移副本，保留 {preservedCount} 个已在 CLI 更新的会话）。",
  ],
  ["Rolled back Antigravity storage migration", "已回滚 Antigravity 会话存储迁移"],
  ["Migrate isolated sessions", "迁移独立目录会话"],
  [
    "Back up and copy existing T3 isolated Antigravity sessions into ~/.gemini/antigravity-cli without altering UUIDs or official CLI settings.",
    "先完整备份再将现有 T3 独立 Antigravity 会话迁移至 ~/.gemini/antigravity-cli，不改变原生 UUID 且不覆盖官方 CLI 配置。",
  ],
  ["Check conflicts", "检查冲突"],
  ["Migrating…", "正在迁移…"],
  ["Migrate to shared", "迁移至共享目录"],
  ["Migration rollback", "回滚存储迁移"],
  [
    "If you previously migrated from isolated storage, restore isolated mode while keeping any sessions modified afterward in official agy CLI.",
    "若此前已从独立目录迁移，可恢复为独立模式，并保留迁移后在官方 agy CLI 中修改过的会话。",
  ],
  ["Rolling back…", "正在回滚…"],
  ["Roll back migration", "回滚迁移"],
  ["Session storage", "会话存储模式"],
  [
    "Shared mode uses ~/.gemini/antigravity-cli so T3 Code S and official agy CLI share the same sessions.",
    "共享模式使用 ~/.gemini/antigravity-cli，使 T3 Code S 与官方 agy CLI 共用同一套原生会话并双向续聊。",
  ],
  ["Isolated T3 directory", "T3 独立目录"],
  ["Official AGY CLI directory (recommended)", "官方 AGY CLI 共享目录（推荐）"],
  ["Custom directory", "自定义目录"],
  ["Custom data directory", "自定义数据目录"],
  [
    "Path to a custom .gemini or antigravity-cli data directory.",
    "指定自定义的 .gemini 或 antigravity-cli 数据目录路径。",
  ],
  ["Remote file confirmation threshold", "小于指定 MB 的远程文件免确认"],
  ["Remote file confirmation threshold in MB", "远程文件免确认大小阈值（MB）"],
  ["Reset remote file confirmation threshold to default", "将远程文件免确认阈值恢复为默认值"],
  [
    "Skip confirmation for remote files smaller than this size. Set to 0 to always confirm. Local files are not affected.",
    "小于该大小的跨主机远程文件直接预览或下载，设为 0 则每次都确认；本机文件不受影响。",
  ],
  [
    "remote file large preview download copy threshold mb confirm ask before",
    "远程文件 大文件 预览 下载 复制 阈值 MB 免确认 询问 确认",
  ],
  [
    "Regular delete only removes this thread from T3 Code S and keeps CLI sessions. Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI. Project files and independent forks are kept.",
    "普通删除仅从 T3 Code S 移除会话并保留 CLI 原生记录；彻底删除将同时删除此会话、旁路对话及各已绑定 CLI 中的原生会话。项目文件与独立分叉会保留。",
  ],
  [
    "Regular delete only removes this thread from T3 Code S and keeps CLI sessions. Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI (including shared official Antigravity CLI sessions). Project files and independent forks are kept.",
    "普通删除仅从 T3 Code S 移除会话并保留 CLI 原生记录；彻底删除将同时删除此会话、旁路对话及各已绑定 CLI 中的原生会话（含官方 Antigravity CLI 共享会话）。项目文件与独立分叉会保留。",
  ],
  [
    "Shared official Antigravity CLI session will also be deleted",
    "将同时删除官方 Antigravity CLI 共享的原生会话",
  ],
  [
    "This thread shares native session files with official agy CLI ({storePath}). Permanently deleting it removes the conversation from official agy CLI as well.",
    "此会话与官方 agy CLI 共用原生会话目录（{storePath}）。彻底删除后，官方 agy CLI 中的对应历史记录也会一并删除。",
  ],
  ["Bound native CLI sessions ({count})", "已绑定的原生 CLI 会话（{count}）"],
]);

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const LOCALES = ["de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];

function gitJson(ref, relativePath) {
  return JSON.parse(
    NodeChildProcess.execFileSync("git", ["show", `${ref}:${relativePath}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

function canonicalize(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (Array.isArray(part) && part.length === 1 && typeof part[0] === "string") {
          return `{${part[0]}}`;
        }
        return JSON.stringify(part);
      })
      .join("");
  }
  if (value && typeof value === "object") {
    if (typeof value.c === "string" || Array.isArray(value.c)) return canonicalize(value.c);
    return JSON.stringify(value);
  }
  return String(value);
}

function brandTransformAst(value) {
  if (typeof value === "string") {
    return value
      .replace(/T3 Code(?! S)/g, "T3 Code S")
      .replace(/t3code(-dev|-preview)?:\/\//g, "t3codes$1://")
      .replace(/com\.t3tools\.t3code/g, "top.xinytech.t3codes");
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (Array.isArray(item) && item.length === 1 && typeof item[0] === "string") return item;
      return brandTransformAst(item);
    });
  }
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = key === "i" || key === "v" || key === "t" ? entry : brandTransformAst(entry);
    }
    return output;
  }
  return value;
}

function stringToAstMatchingEn(translated, englishAst) {
  if (typeof englishAst === "string") return translated;
  if (
    englishAst &&
    typeof englishAst === "object" &&
    !Array.isArray(englishAst) &&
    "c" in englishAst
  ) {
    return { ...englishAst, c: stringToAstMatchingEn(translated, englishAst.c) };
  }
  if (Array.isArray(englishAst)) {
    const vars = new Set();
    for (const item of englishAst) {
      if (Array.isArray(item) && item.length === 1 && typeof item[0] === "string") {
        vars.add(item[0]);
      }
    }
    const parts = [];
    const pattern = /\{([a-zA-Z0-9_]+)\}/g;
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(translated)) !== null) {
      if (!vars.has(match[1])) continue;
      if (match.index > lastIndex) parts.push(translated.slice(lastIndex, match.index));
      parts.push([match[1]]);
      lastIndex = pattern.lastIndex;
    }
    if (lastIndex < translated.length) parts.push(translated.slice(lastIndex));
    return parts.length === 1 && typeof parts[0] === "string" ? parts[0] : parts;
  }
  return translated;
}

if (!skipGenerate) {
  for (const app of APPS) {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate"],
      { cwd: NodePath.join(root, app), encoding: "utf8" },
    );
    if (result.status !== 0) {
      process.stderr.write(`${app}: gt generate failed\n${result.stdout}${result.stderr}`);
      process.exit(result.status ?? 1);
    }
  }
}

let untranslatedCount = 0;
for (const app of APPS) {
  const dir = `${app}/src/i18n/translations`;
  const baseEn = gitJson(baseRef, `${dir}/en.json`);
  const prevSEn = gitJson(prevSRef, `${dir}/en.json`);
  const curEn = JSON.parse(NodeFS.readFileSync(NodePath.join(root, dir, "en.json"), "utf8"));

  const brandEnToBaseKey = new Map();
  for (const [oldKey, oldEnVal] of Object.entries(baseEn)) {
    const transformed = canonicalize(brandTransformAst(oldEnVal));
    if (!brandEnToBaseKey.has(transformed)) brandEnToBaseKey.set(transformed, oldKey);
  }

  const newKeys = Object.keys(curEn).filter((key) => !(key in baseEn));

  for (const locale of LOCALES) {
    const baseLocale = gitJson(baseRef, `${dir}/${locale}.json`);
    const prevSLocale = gitJson(prevSRef, `${dir}/${locale}.json`);
    const prevCanonical = new Map();
    for (const [sKey, sEnVal] of Object.entries(prevSEn)) {
      const sLocVal = prevSLocale[sKey];
      if (sLocVal !== undefined && JSON.stringify(sLocVal) !== JSON.stringify(sEnVal)) {
        prevCanonical.set(canonicalize(sEnVal), canonicalize(sLocVal));
      }
    }

    const localePath = NodePath.join(root, dir, `${locale}.json`);
    const curLocale = JSON.parse(NodeFS.readFileSync(localePath, "utf8"));

    for (const key of newKeys) {
      const enVal = curEn[key];
      const canon = canonicalize(enVal);
      const oldKey = brandEnToBaseKey.get(canon);
      if (locale === "zh" && S_ZH_OVERRIDES.has(canon)) {
        const override = S_ZH_OVERRIDES.get(canon);
        if (typeof override === "string") {
          curLocale[key] = stringToAstMatchingEn(override, enVal);
        } else if (
          enVal &&
          typeof enVal === "object" &&
          !Array.isArray(enVal) &&
          "c" in enVal &&
          Array.isArray(override)
        ) {
          curLocale[key] = { ...enVal, c: override };
        } else {
          curLocale[key] = override;
        }
        continue;
      }
      if (oldKey && baseLocale[oldKey] !== undefined) {
        curLocale[key] = brandTransformAst(baseLocale[oldKey]);
        continue;
      }
      if (prevCanonical.has(canon)) {
        curLocale[key] = stringToAstMatchingEn(prevCanonical.get(canon), enVal);
      }
    }
    NodeFS.writeFileSync(localePath, JSON.stringify(curLocale, null, 2) + "\n");
  }

  const curZh = JSON.parse(NodeFS.readFileSync(NodePath.join(root, dir, "zh.json"), "utf8"));
  const remaining = newKeys.filter(
    (key) => JSON.stringify(curZh[key]) === JSON.stringify(curEn[key]),
  );
  untranslatedCount += remaining.length;
  console.log(`${app}: newKeys=${newKeys.length}, untranslatedZh=${remaining.length}`);
  for (const key of remaining) {
    console.log(`  [${key}] ${canonicalize(curEn[key])}`);
  }
}

if (untranslatedCount > 0) {
  process.exitCode = 1;
}
