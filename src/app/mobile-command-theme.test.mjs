import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
const lightTheme = source.match(/:root\s*\{([^}]+)\}/)[1];

function themeRgb(token) {
  const value = lightTheme.match(new RegExp(`--${token}:\\s*#([0-9a-f]{6});`, "i"))[1];
  return value.match(/../g).map(channel => Number.parseInt(channel, 16));
}

function luminance(rgb) {
  const [red, green, blue] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

const accent = themeRgb("accent");
const [, ...tintValues] = lightTheme.match(/--accent-soft:\s*rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
const tint = tintValues.map(Number);
for (const token of ["workspace-canvas", "workspace-surface", "workspace-surface-raised"]) {
  const background = themeRgb(token);
  const tinted = background.map((channel, index) => channel * (1 - tint[3]) + tint[index] * tint[3]);
  for (const [name, color] of [[token, background], [`accent-soft over ${token}`, tinted]]) {
    const [lighter, darker] = [luminance(accent), luminance(color)].sort((a, b) => b - a);
    const contrast = (lighter + 0.05) / (darker + 0.05);
    assert.ok(contrast >= 4.5, `Light accent on ${name} has a contrast ratio of ${contrast.toFixed(2)}:1`);
  }
}

assert.match(source, /--background:\s*#f2f3ef;/);
assert.match(source, /--panel:\s*#ffffff;/);
assert.match(source, /--success:\s*#15803d;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--background:\s*#14161a;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--panel:\s*#1d2026;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--accent:\s*#c6f432;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--success:\s*#4ade80;/);
assert.match(source, /--workspace-canvas:/);
assert.match(source, /--workspace-rail:/);
assert.match(source, /--brand:\s*#c6f432;/);
assert.doesNotMatch(source, /radial-gradient/);
assert.doesNotMatch(source, /#f7f0e6|#111817|#131c1a/);

console.log("ok - mobile command theme tokens");
