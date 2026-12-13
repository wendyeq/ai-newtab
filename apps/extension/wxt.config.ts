import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "wxt";

const EXTENSION_ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EXTENSION_ROOT, "../..");

interface PackageJson {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  repository?: string | { url?: string };
  dependencies?: Record<string, string>;
}

interface LicenseEntry {
  name: string;
  version: string;
  license: string;
  repository?: string;
  licenseText?: string;
  noticeText?: string;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function findPackageDir(fromDir: string, depName: string): string | null {
  let cur = fromDir;
  while (true) {
    const candidate = join(cur, "node_modules", depName);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function readMatchingFile(dir: string, pattern: RegExp): string | undefined {
  const match = readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort()[0];
  if (!match) return undefined;
  return readFileSync(join(dir, match), "utf8").trim();
}

function formatLicenseField(license: PackageJson["license"]): string {
  if (typeof license === "string") return license;
  if (license && typeof license.type === "string") return license.type;
  return "UNKNOWN";
}

function formatRepoField(repo: PackageJson["repository"]): string | undefined {
  const raw = typeof repo === "string" ? repo : repo?.url;
  return raw?.replace(/^git\+/, "").replace(/\.git$/, "");
}

function buildThirdPartyLicenses(extensionRoot: string): string {
  const pkg = readJson<PackageJson>(join(extensionRoot, "package.json"));
  const entries = new Map<string, LicenseEntry>();

  const collect = (pkgDir: string, recursive: boolean) => {
    const realDir = realpathSync(pkgDir);
    const pjPath = join(realDir, "package.json");
    if (!existsSync(pjPath)) return;
    const pj = readJson<PackageJson>(pjPath);
    if (!pj.name || !pj.version) return;
    const key = `${pj.name}@${pj.version}`;
    if (entries.has(key)) return;

    entries.set(key, {
      name: pj.name,
      version: pj.version,
      license: formatLicenseField(pj.license),
      repository: formatRepoField(pj.repository),
      licenseText: readMatchingFile(realDir, /^licen[cs]e(\.|$)/i),
      noticeText: readMatchingFile(realDir, /^notice(\.|$)/i),
    });

    if (!recursive) return;
    for (const dep of Object.keys(pj.dependencies ?? {})) {
      const nextDir = findPackageDir(realDir, dep);
      if (nextDir) collect(nextDir, true);
    }
  };

  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith("workspace:")) continue;
    const depDir = findPackageDir(extensionRoot, dep);
    if (depDir) collect(depDir, true);
  }

  // WXT bundles lightweight runtime helpers (e.g. wxt/browser) into the extension.
  const wxtDir = findPackageDir(extensionRoot, "wxt");
  if (wxtDir) collect(wxtDir, false);

  const header = [
    "THIRD-PARTY OPEN SOURCE LICENSES",
    "",
    "This extension bundles or includes runtime code from the following open-source",
    "packages. The extension's own MIT license (including upstream copyright notice)",
    "is included in the LICENSE file alongside this document.",
  ].join("\n");

  const sections = [...entries.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, entry]) => {
      const lines = [
        "========================================================================",
        `${entry.name}@${entry.version}`,
        `License: ${entry.license}`,
      ];
      if (entry.repository) lines.push(`Repository: ${entry.repository}`);
      lines.push("------------------------------------------------------------------------");
      lines.push(
        entry.licenseText ??
          `Licensed under ${entry.license} (no standalone LICENSE file shipped in package).`,
      );
      if (entry.noticeText) {
        lines.push("", "NOTICE:", entry.noticeText);
      }
      return lines.join("\n");
    });

  return `${header}\n\n${sections.join("\n\n")}\n`;
}

// See https://wxt.dev/api/config.html
export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  hooks: {
    "build:publicAssets"(_wxt, files) {
      files.push({
        absoluteSrc: resolve(REPO_ROOT, "LICENSE"),
        relativeDest: "LICENSE",
      });
      files.push({
        contents: buildThirdPartyLicenses(EXTENSION_ROOT),
        relativeDest: "THIRD_PARTY_LICENSES.txt",
      });
    },
  },
  manifest: {
    name: "AI Homepage",
    description: "A new-tab page an agent rebuilds from what you've actually been browsing.",
    permissions: [
      "history", //       getHistory tool
      "tabs", //          getPageHtml: open pages and watch them load
      "scripting", //     getPageHtml: inject the scraper into loaded pages
      "webRequest", //    getPageHtml: the address each scraped page was served from (observe only)
      "storage", //       API key, settings, the built homepage
      "alarms", //        heartbeat: scheduled rebuilds while the browser is open
      "notifications", // keep a failed rebuild on screen until the user deals with it
      "bookmarks", //   daily tidy: read the tree, apply approved moves
    ],
    // Needed to scrape arbitrary pages and to call the configured API origin.
    host_permissions: ["<all_urls>"],
    // target=_blank from the generated page must escape the sandbox. Chrome
    // forbids allow-same-origin here; the default policy omits the escape token.
    content_security_policy: {
      sandbox:
        "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; script-src 'self' 'unsafe-inline' 'unsafe-eval'; child-src 'self';",
    },
  },
});
