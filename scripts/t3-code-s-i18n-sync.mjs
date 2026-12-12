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

const baseRef = getArg("--base", "v0.1.15");
const prevSRef = getArg("--prev-s", "t3s/src/0.1.15-s.2");
const skipGenerate = args.includes("--skip-generate");

const S_ZH_OVERRIDES = new Map([
  ["T3 Code S does not collect or upload usage data.", "T3 Code S 不收集或上传使用数据。"],
  [
    "T3 Code S does not collect or upload usage data. {telemetryOff}",
    "T3 Code S 不收集或上传使用数据。{telemetryOff}",
  ],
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
        curLocale[key] = stringToAstMatchingEn(S_ZH_OVERRIDES.get(canon), enVal);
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
