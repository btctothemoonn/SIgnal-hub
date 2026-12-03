import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./app-shell.tsx", import.meta.url), "utf8");

// Modular dashboard shell: sticky top bar with a pill navigation rail on desktop.
assert.doesNotMatch(source, /<aside/);
assert.match(source, /data-workspace-topbar\s+className="sticky top-0 z-40/);
assert.match(source, /aria-label="Primary navigation"\s+data-workspace-rail/);
assert.match(source, /data-workspace-rail\s+className="hidden [^"]*rounded-full[^"]*lg:flex/);
assert.match(source, /bg-brand text-brand-contrast/);
assert.match(source, /aria-current=\{active \? "page" : undefined\}/);
assert.match(source, /<form action="\/api\/logout" method="post"/);
assert.match(source, /type="submit"/);

assert.match(source, /data-mobile-command-shell/);
assert.match(source, /data-workspace-shell/);
assert.match(source, /data-workspace-rail/);
assert.match(source, /data-workspace-topbar/);
assert.match(source, /from "lucide-react"/);
assert.doesNotMatch(source, /function ShellGlyph/);
assert.match(source, /fixed bottom-0/);
assert.match(source, /lg:hidden/);
assert.match(source, /pb-\[calc\(4\.25rem\+env\(safe-area-inset-bottom\)\)\]/);
assert.match(source, /min-h-16 w-full max-w-\[1780px\] items-center justify-between/);
assert.match(source, /hidden truncate text-xs text-muted sm:block lg:hidden/);
assert.match(source, /\{subtitle \? \(/);
assert.match(source, /router\.prefetch\("\/settings"\)/);
assert.doesNotMatch(source, /抖音|企业微信|\/douyin|\/wecom/);
assert.match(source, /label: "AI\+币圈情报站"/);
assert.match(source, /mobileLabel: "AI情报"/);
assert.match(source, /href: "\/intel"/);
assert.match(source, /"intel"/);
assert.match(source, /label: "异动"/);
assert.match(source, /href: "\/alerts"/);
assert.match(source, /"alerts"/);
assert.match(
  source,
  /item\.key === "intel"[\s\S]*event\.preventDefault\(\)[\s\S]*window\.location\.assign\(item\.href\)/,
);
assert.match(source, /grid-cols-5/);
// Four primary destinations plus a 更多 sheet holding the rest (intel, stocks, review, settings).
assert.match(source, /overflowMobileNavItems\(shellNavItems\)/);
assert.match(source, /aria-label="更多"\s+aria-expanded=\{moreOpen\}\s+aria-controls="mobile-more-sheet"/);
assert.match(source, /id="mobile-more-sheet"\s+aria-label="更多页面"/);
assert.match(source, /event\.key === "Escape"\) setMoreOpen\(false\)/);
assert.match(source, /href: "\/news"/);
assert.match(source, /label: "新闻交易"/);
assert.match(source, /mobileShellNavItems\.map/);
assert.match(source, /item\.mobileLabel \?\? item\.label/);
assert.doesNotMatch(source, /requestIdleCallback/);
assert.doesNotMatch(source, /warmFrequentRoutes/);
assert.match(source, /const \[pendingNav, setPendingNav\] = useState/);
assert.match(source, /pendingNav\?\.origin === activeNav \? pendingNav\.target : activeNav/);
assert.match(source, /setPendingNav\(\{ origin: activeNav, target \}\)/);
assert.match(source, /window\.clearTimeout\(pendingNavTimerRef\.current\)/);
assert.match(source, /window\.setTimeout\(\(\) => \{/);
assert.match(source, /setPendingNav\(null\)/);
assert.match(source, /NAV_PENDING_TIMEOUT_MS/);
assert.doesNotMatch(source, /setOptimisticActiveNav\(activeNav\)/);

console.log("ok - app shell mobile command layout");
