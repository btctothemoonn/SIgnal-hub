import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

const globals = await readFile("src/app/globals.css", "utf8");
const appShell = await readFile("src/components/app-shell.tsx", "utf8");
const appLayout = await readFile("src/app/layout.tsx", "utf8");
const settingsPage = await readFile("src/app/settings/page.tsx", "utf8");
const themeToggle = await readFile("src/components/theme-toggle.tsx", "utf8");
const stocksPerformanceChart = await readFile(
  "src/components/stocks-performance-chart.tsx",
  "utf8",
);
const stocksHynixPremiumCurve = await readFile(
  "src/components/stocks-hynix-premium-curve.tsx",
  "utf8",
);
const unifiedNewsPanel = await readFile(
  "src/components/unified-news-panel.tsx",
  "utf8",
);

await test("global theme keeps the modular dashboard dark & light palette", () => {
  assert.match(globals, /:root\s*\{[\s\S]*--background:\s*#f2f3ef;/);
  assert.match(globals, /:root\s*\{[\s\S]*--foreground:\s*#15171b;/);
  assert.match(globals, /:root\s*\{[\s\S]*--panel:\s*#ffffff;/);
  assert.match(globals, /:root\s*\{[\s\S]*--accent:\s*#4d7c0f;/);
  assert.match(globals, /:root\s*\{[\s\S]*--accent-contrast:\s*#ffffff;/);
  assert.match(globals, /:root\s*\{[\s\S]*--brand:\s*#c6f432;/);
  assert.match(globals, /:root\s*\{[\s\S]*--success:\s*#15803d;/);
  assert.match(globals, /:root\s*\{[\s\S]*--workspace-surface:\s*#ffffff;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--background:\s*#14161a;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--foreground:\s*#eef0f3;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--accent:\s*#c6f432;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--accent-contrast:\s*#111317;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--success:\s*#4ade80;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--workspace-surface:\s*#1d2026;/);
  assert.match(globals, /html\.dark\s*\{[\s\S]*--workspace-surface-raised:\s*#252931;/);
  assert.match(globals, /--app-font-sans:\s*var\(--font-manrope\)/);
  assert.match(globals, /--app-font-serif:/);
  assert.match(globals, /--font-serif:\s*var\(--app-font-serif\);/);
  assert.match(globals, /--color-accent-contrast:\s*var\(--accent-contrast\);/);
  assert.match(globals, /--color-brand:\s*var\(--brand\);/);
  assert.match(globals, /--color-brand-contrast:\s*var\(--brand-contrast\);/);
  assert.match(globals, /@theme\s*\{[\s\S]*--radius-lg:\s*1rem;/);
  assert.doesNotMatch(globals, /radial-gradient/);
  assert.doesNotMatch(globals, /#4f46e5|#818cf8|#0d0e12|rgba\(129,\s*140,\s*248/);
  assert.doesNotMatch(globals, /28px 28px/);
});

await test("command workspace tokens define modular dashboard product surfaces", () => {
  assert.match(globals, /--workspace-canvas:/);
  assert.match(globals, /--workspace-rail:/);
  assert.match(globals, /--workspace-surface:/);
  assert.match(globals, /--workspace-surface-raised:/);
  assert.match(globals, /--workspace-toolbar:/);
  assert.match(globals, /--workspace-line-strong:/);
  assert.match(globals, /--workspace-radius:\s*18px;/);
  assert.match(globals, /--workspace-gutter:/);
  assert.match(
    globals,
    /html\.dark\s*\{[\s\S]*--workspace-canvas:\s*#14161a;/,
  );
  assert.match(globals, /--color-workspace-canvas:/);
  assert.match(appLayout, /localFont\(\{[\s\S]*manrope-latin-variable\.woff2[\s\S]*variable: "--font-manrope"/);
  assert.match(appLayout, /\$\{manrope\.variable\}/);
});

await test("app shell exposes pill navigation and toolbar surfaces", () => {
  assert.match(appShell, /bg-workspace-toolbar/);
  assert.match(appShell, /data-workspace-rail/);
  assert.match(appShell, /rounded-full border border-workspace-line-strong bg-workspace-surface-raised\/60 p-1/);
  assert.match(appShell, /bg-brand text-brand-contrast/);
  assert.match(appShell, /text-muted hover:bg-workspace-surface hover:text-foreground/);
  assert.match(appShell, /SignalWordmark/);
  assert.match(appShell, /aria-label="Signal Hub"/);
  assert.doesNotMatch(appShell, /font-black|rgba\(0,232,135/);
  assert.doesNotMatch(appShell, /bg-indigo-500|bg-violet-500/);
  assert.match(
    appShell,
    /className="flex shrink-0 items-center gap-2"/,
  );
  assert.doesNotMatch(appShell, /-mx-3 flex min-w-0 items-center gap-2 overflow-x-auto/);
  assert.doesNotMatch(appShell, /font-serif/);
  assert.doesNotMatch(appShell, /bg-info text-sm font-bold text-white/);
});

await test("interactive selections use accent while status stays semantic", () => {
  assert.match(appShell, /hover:border-accent\/40 hover:bg-accent-soft hover:text-accent/);
  assert.match(themeToggle, /hover:border-accent\/40 hover:bg-accent-soft hover:text-accent/);
  assert.match(settingsPage, /border-accent\/45 bg-accent-soft text-foreground shadow-sm/);
  assert.match(settingsPage, /bg-accent px-4 py-2 text-sm font-semibold text-accent-contrast/);
  assert.match(unifiedNewsPanel, /border-l-accent\/50/);
  assert.doesNotMatch(appShell, /active:border-success|hover:border-success|border-success\/45 bg-success-soft text-foreground/);
  assert.doesNotMatch(themeToggle, /hover:border-success|hover:bg-success-soft|hover:text-success/);
  assert.doesNotMatch(unifiedNewsPanel, /bg-success text-background|bg-success-soft text-foreground|border-l-success|focus:ring-success/);
});

await test("app shell gives pill navigation immediate optimistic feedback", () => {
  assert.match(appShell, /"use client";/);
  assert.match(appShell, /const \[pendingNav, setPendingNav\] = useState/);
  assert.match(
    appShell,
    /pendingNav\?\.origin === activeNav \? pendingNav\.target : activeNav/,
  );
  assert.match(appShell, /setPendingNav\(\{ origin: activeNav, target \}\)/);
  assert.match(appShell, /window\.clearTimeout\(pendingNavTimerRef\.current\)/);
  assert.match(appShell, /window\.setTimeout\(\(\) => \{/);
  assert.match(appShell, /setPendingNav\(null\)/);
  assert.match(appShell, /onPointerDown=\{\(\) => \{/);
  assert.match(appShell, /onActivate\(item\.key\);/);
  assert.match(appShell, /onWarm\?\.\(item\);/);
  assert.match(appShell, /active:scale-\[0\.98\]/);
  assert.match(appShell, /duration-75/);
});

await test("app shell keeps undecided market navigation hidden", () => {
  assert.doesNotMatch(appShell, /label:\s*"市场"/);
  assert.doesNotMatch(appShell, /key:\s*"markets"/);
  assert.doesNotMatch(appShell, /\/#markets/);
});

await test("theme defaults to dark workspace mode until user opts out", () => {
  assert.match(appLayout, /t===null/);
  assert.match(appLayout, /signal-hub:theme:cromojo-dark-dashboard:v1/);
  assert.doesNotMatch(appLayout, /signal-hub:theme:cromojo-dashboard:v1/);
  assert.match(themeToggle, /THEME_STORAGE_KEY = "signal-hub:theme:cromojo-dark-dashboard:v1"/);
  assert.match(themeToggle, /typeof window === "undefined"\) return "dark";/);
  assert.match(themeToggle, /stored === "system"/);
  assert.match(themeToggle, /getServerThemeSnapshot\(\): Theme \{\s*return "dark";/);
});

await test("page headings avoid mockup-like terminal typography", async () => {
  const alphaResearch = await readFile(
    "src/components/alpha-research-page.tsx",
    "utf8",
  );
  const holdingPanel = await readFile("src/components/holding-panel.tsx", "utf8");
  assert.doesNotMatch(alphaResearch, /font-mono text-2xl font-black/);
  assert.doesNotMatch(holdingPanel, /font-mono text-lg font-black/);
  assert.doesNotMatch(settingsPage, /font-mono text-2xl font-black/);
});

await test("settings page uses the full-site redesigned surface width", () => {
  assert.match(settingsPage, /<AppShell/);
  assert.match(settingsPage, /activeNav="settings"/);
  assert.match(settingsPage, /max-w-\[1180px\]/);
  assert.doesNotMatch(settingsPage, /font-serif/);
  assert.match(
    settingsPage,
    /overflow-x-auto[^\n]*\[scrollbar-width:none\][^\n]*\[&::\-webkit-scrollbar\]:hidden/,
  );
  assert.match(
    settingsPage,
    /rounded-lg border border-line\/70 bg-panel-strong/,
  );
  assert.doesNotMatch(settingsPage, /rounded-2xl|rounded-3xl/);
});

await test("stocks performance chart uses the light product surface", () => {
  assert.match(stocksPerformanceChart, /data-stocks-performance-chart/);
  assert.match(stocksPerformanceChart, /bg-panel-strong/);
  assert.match(stocksPerformanceChart, /fill="var\(--workspace-surface\)"/);
  assert.match(stocksPerformanceChart, /stroke="var\(--line\)"/);
  assert.doesNotMatch(stocksPerformanceChart, /bg-\[#10141f\]|fill="#10141f"|text-slate-300|border-white\/10/);
});

await test("hynix premium chart uses the dark product chart theme", () => {
  assert.match(stocksHynixPremiumCurve, /data-testid="stocks-hynix-premium-curve"/);
  assert.match(stocksHynixPremiumCurve, /CHART_SURFACE = "#1d2026"/);
  assert.match(stocksHynixPremiumCurve, /CHART_TEXT = "#8b929e"/);
  assert.match(stocksHynixPremiumCurve, /CHART_ACCENT = "#c6f432"/);
  assert.match(stocksHynixPremiumCurve, /PREMIUM_UP_COLOR = "#4ade80"/);
  assert.match(stocksHynixPremiumCurve, /PREMIUM_DOWN_COLOR = "#f87171"/);
  assert.match(stocksHynixPremiumCurve, /labelBackgroundColor: CHART_ACCENT/);
  assert.match(stocksHynixPremiumCurve, /rounded-lg border border-line\/60 bg-panel-strong/);
  assert.doesNotMatch(stocksHynixPremiumCurve, /CHART_SURFACE = "#ffffff"|CHART_SURFACE = "#17211f"|CHART_TEXT = "#647370"|CHART_ACCENT = "#2dd4bf"|rgba\(45, 212, 191|rounded-\[6px\] border border-line\/60 bg-background\/35/);
});
