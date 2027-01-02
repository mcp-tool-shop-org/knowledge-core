import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return [r, g, b];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045
      ? srgb / 12.92
      : Math.pow((srgb + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`CSS selector block not found: ${selector}`);
  }
  return match[1];
}

function parseCustomProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  const regex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(block)) !== null) {
    props[match[1]] = match[2].trim();
  }
  return props;
}

describe("Starlight handbook WCAG 2.2 AA contrast", () => {
  const css = readFileSync(
    join(ROOT, "site", "src", "styles", "starlight-custom.css"),
    "utf-8",
  );

  const requiredTokens = [
    "--sl-color-bg",
    "--sl-color-bg-sidebar",
    "--sl-color-bg-nav",
    "--sl-color-black",
    "--sl-color-white",
    "--sl-color-text",
    "--sl-color-gray-1",
    "--sl-color-gray-2",
    "--sl-color-gray-3",
    "--sl-color-gray-4",
    "--sl-color-gray-5",
    "--sl-color-gray-6",
    "--sl-color-hairline",
    "--sl-color-accent-low",
    "--sl-color-accent",
    "--sl-color-accent-high",
    "--sl-color-text-accent",
  ];

  it("scopes dark cyan palette and defines all required tokens with >= 4.5:1 text contrast", () => {
    const darkBlock = extractCssBlock(css, ":root:not([data-theme='light'])");
    const tokens = parseCustomProps(darkBlock);

    for (const token of requiredTokens) {
      expect(tokens[token], `missing dark token ${token}`).toBeDefined();
    }

    const surfaces = [
      "--sl-color-bg",
      "--sl-color-bg-sidebar",
      "--sl-color-bg-nav",
    ];
    const foregrounds = [
      "--sl-color-white",
      "--sl-color-text",
      "--sl-color-gray-1",
      "--sl-color-gray-2",
      "--sl-color-gray-3",
      "--sl-color-accent",
      "--sl-color-accent-high",
      "--sl-color-text-accent",
    ];

    for (const surface of surfaces) {
      for (const fg of foregrounds) {
        const ratio = contrastRatio(tokens[fg], tokens[surface]);
        expect(
          ratio,
          `dark ${fg} (${tokens[fg]}) on ${surface} (${tokens[surface]}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    expect(
      contrastRatio(tokens["--sl-color-accent-high"], tokens["--sl-color-accent-low"]),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(tokens["--sl-color-text"], tokens["--sl-color-accent-low"]),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("defines light cyan palette with all required tokens and >= 4.5:1 text contrast", () => {
    const lightBlock = extractCssBlock(css, ":root[data-theme='light']");
    const tokens = parseCustomProps(lightBlock);

    for (const token of requiredTokens) {
      expect(tokens[token], `missing light token ${token}`).toBeDefined();
    }

    const surfaces = [
      "--sl-color-bg",
      "--sl-color-bg-sidebar",
      "--sl-color-bg-nav",
    ];
    const foregrounds = [
      "--sl-color-white",
      "--sl-color-text",
      "--sl-color-gray-1",
      "--sl-color-gray-2",
      "--sl-color-gray-3",
      "--sl-color-accent",
      "--sl-color-accent-high",
      "--sl-color-text-accent",
    ];

    for (const surface of surfaces) {
      for (const fg of foregrounds) {
        const ratio = contrastRatio(tokens[fg], tokens[surface]);
        expect(
          ratio,
          `light ${fg} (${tokens[fg]}) on ${surface} (${tokens[surface]}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    expect(
      contrastRatio(tokens["--sl-color-accent-high"], tokens["--sl-color-accent-low"]),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(tokens["--sl-color-text"], tokens["--sl-color-accent-low"]),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps Expressive Code copy button visible with >= 3:1 border contrast in dark and light themes", () => {
    const darkTokens = parseCustomProps(
      extractCssBlock(css, ":root:not([data-theme='light'])"),
    );
    const lightTokens = parseCustomProps(
      extractCssBlock(css, ":root[data-theme='light']"),
    );

    const darkBtnBlock = extractCssBlock(css, ":root .expressive-code .copy button");
    expect(darkBtnBlock).toMatch(/opacity\s*:\s*1\s*;/);
    const darkBorderMatch = darkBtnBlock.match(/border\s*:\s*1px\s+solid\s+(#[0-9a-fA-F]{6})\s*;/);
    expect(darkBorderMatch).not.toBeNull();
    const darkBorder = darkBorderMatch![1];
    expect(
      contrastRatio(darkBorder, darkTokens["--sl-color-bg"]),
      `dark copy button border ${darkBorder} on ${darkTokens["--sl-color-bg"]}`,
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrastRatio(darkBorder, darkTokens["--sl-color-gray-6"]),
      `dark copy button border ${darkBorder} on ${darkTokens["--sl-color-gray-6"]}`,
    ).toBeGreaterThanOrEqual(3);

    const lightBtnBlock = extractCssBlock(
      css,
      ":root[data-theme='light'] .expressive-code .copy button",
    );
    expect(lightBtnBlock).toMatch(/opacity\s*:\s*1\s*;/);
    const lightBorderMatch = lightBtnBlock.match(/border\s*:\s*1px\s+solid\s+(#[0-9a-fA-F]{6})\s*;/);
    expect(lightBorderMatch).not.toBeNull();
    const lightBorder = lightBorderMatch![1];
    expect(
      contrastRatio(lightBorder, lightTokens["--sl-color-bg"]),
      `light copy button border ${lightBorder} on ${lightTokens["--sl-color-bg"]}`,
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrastRatio(lightBorder, lightTokens["--sl-color-black"]),
      `light copy button border ${lightBorder} on ${lightTokens["--sl-color-black"]}`,
    ).toBeGreaterThanOrEqual(3);
  });
});

function parseSemverFloor(range: string): [number, number, number] {
  const match = range.trim().match(/^(?:\^|~|>=)?(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Expected semver range, got "${range}"`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function meetsSemverFloor(actualRange: string | undefined, minVersion: string): boolean {
  if (!actualRange) return false;
  const actual = parseSemverFloor(actualRange);
  const floor = parseSemverFloor(minVersion);
  for (let i = 0; i < 3; i++) {
    if (actual[i] > floor[i]) return true;
    if (actual[i] < floor[i]) return false;
  }
  return true;
}

describe("site package dependencies and overrides", () => {
  const pkg = JSON.parse(
    readFileSync(join(ROOT, "site", "package.json"), "utf-8"),
  ) as {
    dependencies: Record<string, string>;
    overrides: Record<string, string>;
  };

  it("enforces minimum semver floors for site-theme, astro, and starlight without breaking minor bumps", () => {
    expect(meetsSemverFloor(pkg.dependencies["@mcptoolshop/site-theme"], "2.4.1")).toBe(true);
    expect(meetsSemverFloor(pkg.dependencies["astro"], "7.3.3")).toBe(true);
    expect(meetsSemverFloor(pkg.dependencies["@astrojs/starlight"], "0.42.1")).toBe(true);

    // Verify floor helper allows higher minor/patch bumps and rejects downgrades
    expect(meetsSemverFloor("^0.43.0", "0.42.1")).toBe(true);
    expect(meetsSemverFloor("^7.4.14", "7.3.3")).toBe(true);
    expect(meetsSemverFloor("^0.42.0", "0.42.1")).toBe(false);
    expect(meetsSemverFloor("^2.3.9", "2.4.1")).toBe(false);
  });

  it("includes targeted transitive security overrides meeting minimum safe floors", () => {
    expect(meetsSemverFloor(pkg.overrides["postcss-selector-parser"], "7.2.1")).toBe(true);
    expect(meetsSemverFloor(pkg.overrides["css-what"], "8.1.0")).toBe(true);
    expect(meetsSemverFloor(pkg.overrides["domutils"], "4.1.2")).toBe(true);
    expect(meetsSemverFloor(pkg.overrides["js-yaml"], "4.3.3")).toBe(true);
    expect(meetsSemverFloor(pkg.overrides["semver"], "7.8.6")).toBe(true);
  });
});

describe("CI and Dependabot governance", () => {
  it("hardens ci.yml with main push filter, permissions {}, timeouts, npm cache, lint, typecheck, and site build", () => {
    const ci = readFileSync(
      join(ROOT, ".github", "workflows", "ci.yml"),
      "utf-8",
    );
    expect(ci).toMatch(/node-version:\s*\[20,\s*22\]/);
    expect(ci).toMatch(/push:\r?\n\s+branches:\s*\[main\]/);
    expect(ci).toMatch(/^permissions:\s*\{\}/m);
    expect(ci).toContain("timeout-minutes: 15");
    expect(ci).toContain("persist-credentials: false");
    expect(ci).toContain("cache: npm");
    expect(ci).toContain("npm run lint");
    expect(ci).toContain("npm run typecheck");
    expect(ci).toMatch(/^\s{2}audit:\r?\n\s+name: Security audit/m);
    expect(ci).toContain("npm audit --audit-level=moderate");
    expect(ci).toContain("npm --prefix site audit --audit-level=moderate");
    expect(ci).toMatch(/site:\r?\n\s+name: Build site/);
    expect(ci).toContain("cache-dependency-path: site/package-lock.json");
  });

  it("hardens pages.yml with permissions {}, timeouts, persist-credentials: false, and site npm cache", () => {
    const pages = readFileSync(
      join(ROOT, ".github", "workflows", "pages.yml"),
      "utf-8",
    );
    expect(pages).toMatch(/^permissions:\s*\{\}/m);
    expect(pages).toContain("timeout-minutes: 15");
    expect(pages).toContain("timeout-minutes: 10");
    expect(pages).toContain("persist-credentials: false");
    expect(pages).toContain("cache: npm");
    expect(pages).toContain("cache-dependency-path: site/package-lock.json");
  });

  it("configures weekly grouped Dependabot updates with limit 5 and coupled ecosystem groups", () => {
    const dependabot = readFileSync(
      join(ROOT, ".github", "dependabot.yml"),
      "utf-8",
    );
    const entries = dependabot.split(/\r?\n\s*-\s+package-ecosystem:/).slice(1);
    expect(entries).toHaveLength(3);

    const ecosystems = [
      { ecosystem: '"github-actions"', directory: '"/"' },
      { ecosystem: '"npm"', directory: '"/"' },
      { ecosystem: '"npm"', directory: '"/site"' },
    ];

    entries.forEach((entry, idx) => {
      const expected = ecosystems[idx];
      expect(entry.trimStart().startsWith(expected.ecosystem)).toBe(true);
      expect(entry).toContain(`directory: ${expected.directory}`);
      expect(entry).toContain('interval: "weekly"');
      expect(entry).toContain("open-pull-requests-limit: 5");
      expect(entry).not.toContain("open-pull-requests-limit: 0");
      expect(entry).toMatch(/groups:\r?\n\s+minor-and-patch:\r?\n\s+update-types:\r?\n\s+- "minor"\r?\n\s+- "patch"/);
    });

    // Coupled ecosystem groups covering major/minor/patch
    expect(entries[1]).toMatch(/vitest:\r?\n\s+patterns:\r?\n\s+- "vitest"\r?\n\s+- "@vitest\/\*"/);
    expect(entries[1]).toMatch(/eslint:\r?\n\s+patterns:\r?\n\s+- "eslint"\r?\n\s+- "@eslint\/\*"\r?\n\s+- "typescript-eslint"/);
    expect(entries[2]).toMatch(/astro:\r?\n\s+patterns:\r?\n\s+- "astro"\r?\n\s+- "@astrojs\/\*"/);
    expect(entries[2]).toMatch(/tailwindcss:\r?\n\s+patterns:\r?\n\s+- "tailwindcss"\r?\n\s+- "@tailwindcss\/\*"/);
  });
});
