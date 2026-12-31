#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const popupHtml = fs.readFileSync(path.join(repoRoot, 'extension', 'popup.html'), 'utf8');
const audioHtml = fs.readFileSync(path.join(repoRoot, 'extension', 'audio-options.html'), 'utf8');
const audioJs = fs.readFileSync(path.join(repoRoot, 'extension', 'audio-options.js'), 'utf8');
const tutorialHtml = fs.readFileSync(path.join(repoRoot, 'website', 'tutorial.html'), 'utf8');
const joinHtml = fs.readFileSync(path.join(repoRoot, 'website', 'join.html'), 'utf8');
const sandboxJs = fs.readFileSync(path.join(repoRoot, 'website', 'tutorial-sandbox.js'), 'utf8');

function fail(message) {
  console.error(`❌ Mockup parity check failed: ${message}`);
  process.exit(1);
}

// 1. Ensure the obsolete fake Drift Tolerance control is gone from both sandboxes.
for (const [name, html] of [['website/tutorial.html', tutorialHtml], ['website/join.html', joinHtml]]) {
  if (html.includes('data-ksm-setting="threshold"') || html.includes('TUT_S_DRIFT_LABEL')) {
    fail(`${name} still contains the obsolete fake drift-threshold Settings control`);
  }
}

// 2. Ensure every real Settings <details> group in extension/popup.html is represented
//    in the top sandbox Settings tab of tutorial.html and join.html.
const settingsStart = popupHtml.indexOf('id="tab-settings"');
const settingsEnd = popupHtml.indexOf('id="tab-dev"', settingsStart);
if (settingsStart === -1 || settingsEnd === -1) {
  fail('Could not locate Settings tab in extension/popup.html');
}
const settingsSection = popupHtml.slice(settingsStart, settingsEnd);
const realGroupKeys = [...settingsSection.matchAll(/<summary[^>]*data-i18n="([A-Z0-9_]+)"/g)].map(m => m[1]);
const expectedGroups = [
  { key: 'LABEL_SETTINGS_GROUP_PROFILE', tut: 'TUT_GUIDE_GRP_PROFILE', join: 'Profile &amp; Appearance' },
  { key: 'LABEL_PRIVACY_SETTINGS', tut: 'TUT_GUIDE_GRP_PRIVACY', join: 'Privacy' },
  { key: 'CHAT_TITLE', tut: 'TUT_GUIDE_GRP_CHAT', join: 'Room Chat' },
  { key: 'LABEL_SETTINGS_GROUP_SYNC', tut: 'TUT_GUIDE_GRP_SYNC', join: 'Playback &amp; Sync' },
  { key: 'LABEL_TROUBLESHOOTING', tut: 'TUT_GUIDE_GRP_TROUBLE', join: 'Troubleshooting' }
];
for (const key of realGroupKeys) {
  if (!expectedGroups.some(g => g.key === key)) {
    fail(`New Settings accordion group "${key}" in extension/popup.html is not mapped in mockup parity check — update website/tutorial.html, website/join.html, and scripts/test-mockup-parity.mjs`);
  }
}
for (const group of expectedGroups) {
  if (!tutorialHtml.includes(`{{${group.tut}}}`)) {
    fail(`website/tutorial.html is missing Settings group placeholder {{${group.tut}}} for ${group.key}`);
  }
  if (!joinHtml.includes(group.join)) {
    fail(`website/join.html is missing Settings group "${group.join}" for ${group.key}`);
  }
}

// 3. Ensure all 5 compressor presets in extension/audio-options.html appear in the audio guide
//    and their numeric values in tutorial-sandbox.js match extension/audio-options.js.
const presetNames = [...audioHtml.matchAll(/name="preset"\s+value="([^"]+)"/g)].map(m => m[1]);
for (const preset of presetNames) {
  if (!tutorialHtml.includes(`data-kg-preset="${preset}"`)) {
    fail(`website/tutorial.html audio guide is missing preset "${preset}"`);
  }
}

const realPresetsBlock = audioJs.match(/const PRESETS = \{([\s\S]*?)\n\};/)?.[1];
const mockPresetsBlock = sandboxJs.match(/const AUDIO_PRESETS = \{([\s\S]*?)\n    \};/)?.[1];
if (!realPresetsBlock || !mockPresetsBlock) {
  fail('Could not parse PRESETS / AUDIO_PRESETS blocks');
}
for (const preset of ['recommended', 'dynamicRange', 'vocalEnhancement', 'smooth']) {
  const realMatch = realPresetsBlock.match(new RegExp(`${preset}:\\s*\\{([^}]+)\\}`));
  const mockMatch = mockPresetsBlock.match(new RegExp(`${preset}:\\s*\\{([^}]+)\\}`));
  if (!realMatch || !mockMatch) fail(`Missing preset "${preset}" values in audio-options.js or tutorial-sandbox.js`);
  const parseVals = (s) => Object.fromEntries(
    [...s.matchAll(/(\w+):\s*(-?\d+(?:\.\d+)?)/g)].map(([, k, v]) => [k, Number(v)])
  );
  const realVals = parseVals(realMatch[1]);
  const mockVals = parseVals(mockMatch[1]);
  // extension/audio-options.js stores attack/release in seconds; mockup displays ms.
  for (const key of ['threshold', 'ratio', 'knee']) {
    if (realVals[key] !== mockVals[key]) {
      fail(`Audio preset "${preset}.${key}" mismatch: extension=${realVals[key]}, mockup=${mockVals[key]}`);
    }
  }
  for (const key of ['attack', 'release']) {
    if (Math.round(realVals[key] * 1000) !== mockVals[key]) {
      fail(`Audio preset "${preset}.${key}" mismatch: extension=${Math.round(realVals[key] * 1000)}ms, mockup=${mockVals[key]}ms`);
    }
  }
}

// 4. Ensure all 9 animated FAQ guides exist on tutorial.html.
for (const id of ['chat', 'audio', 'privacy', 'host', 'theme', 'episode', 'blacklist', 'hud', 'countdown']) {
  if (!tutorialHtml.includes(`data-ksm-guide="${id}"`)) {
    fail(`website/tutorial.html is missing animated guide "${id}"`);
  }
}

// 5. Ensure Scheduled Start / Countdown exists in popup.html and matches the mockup.
if (!popupHtml.includes('id="scheduledStartCard"') || !tutorialHtml.includes('data-kg-stage="countdown"')) {
  fail('Scheduled Start / Countdown UI must exist in both extension/popup.html and website/tutorial.html');
}

console.log('✓ Extension UI and website mockups are in parity (settings groups, audio presets, 9 animated guides, scheduled start)');
