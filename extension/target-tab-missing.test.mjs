import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    HOST_ACCESS_REQUIRED_STATUS,
    TARGET_TAB_MISSING_STATUS,
    TARGET_TAB_UNAVAILABLE_STATUS,
    inspectTabHostAccess,
    isHostAccessError,
    isMissingTabError,
    isTabGone
} from './host-access.js';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
const enLocale = JSON.parse(fs.readFileSync(path.join(extensionDir, 'locales', 'en.json'), 'utf8'));
const deLocale = JSON.parse(fs.readFileSync(path.join(extensionDir, 'locales', 'de.json'), 'utf8'));

describe('vanished video tab classification', () => {
    it('keeps the two new statuses distinct from a missing host permission', () => {
        expect(TARGET_TAB_MISSING_STATUS).toBe('target_tab_missing');
        expect(TARGET_TAB_UNAVAILABLE_STATUS).toBe('target_tab_unavailable');
        expect(TARGET_TAB_MISSING_STATUS).not.toBe(HOST_ACCESS_REQUIRED_STATUS);
        expect(TARGET_TAB_UNAVAILABLE_STATUS).not.toBe(HOST_ACCESS_REQUIRED_STATUS);
    });

    it('recognizes missing-tab errors from Chromium and Firefox only', () => {
        expect(isMissingTabError(new Error('No tab with id: 42.'))).toBe(true);
        expect(isMissingTabError(new Error('Invalid tab ID: 42'))).toBe(true);
        // The raw executeScript text that used to leak into the popup must not
        // be mistaken for a vanished tab: it is also the wording of a real
        // host-permission failure.
        expect(isMissingTabError(new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'))).toBe(false);
        expect(isMissingTabError(new Error('Script injection timed out after 5000ms'))).toBe(false);
        expect(isMissingTabError(null)).toBe(false);
    });

    it('recognizes the restricted-page wording Chromium uses for internal URLs', async () => {
        const restricted = new Error('Cannot access a chrome:// URL');
        expect(isHostAccessError(restricted)).toBe(true);
        expect(isMissingTabError(restricted)).toBe(false);
        // A tab on a browser-internal page exists but has no origin pattern, so
        // this wording lands in the "pick another tab" branch, not in the
        // permission-prompt branch.
        await expect(inspectTabHostAccess({
            tabs: { get: async tabId => ({ id: tabId, url: 'chrome://version/' }) }
        }, 9)).resolves.toMatchObject({ host: null, originPattern: null, granted: null });
    });

    it('treats a tabs.get rejection as "gone" only when it names the missing tab', async () => {
        const gone = { tabs: { get: async () => { throw new Error('No tab with id: 7.'); } } };
        const present = { tabs: { get: async tabId => ({ id: tabId }) } };
        const flaky = { tabs: { get: async () => { throw new Error('Tabs cannot be edited right now'); } } };
        await expect(isTabGone(gone, 7)).resolves.toBe(true);
        await expect(isTabGone(present, 7)).resolves.toBe(false);
        await expect(isTabGone(flaky, 7)).resolves.toBe(false);
    });

    it('maps the new errors to their own responses instead of a raw message', () => {
        expect(backgroundSource).toContain('function createTargetTabMissingError(tabId, cause)');
        expect(backgroundSource).toContain('function createTargetTabUnavailableError(access, cause)');
        expect(backgroundSource).toMatch(/error\.code = TARGET_TAB_MISSING_STATUS;/);
        expect(backgroundSource).toMatch(/error\.code = TARGET_TAB_UNAVAILABLE_STATUS;/);
        const failureStart = backgroundSource.indexOf('function injectionFailureResponse(error)');
        const failureEnd = backgroundSource.indexOf('function isMediaTargetNavigationError', failureStart);
        const failureSource = backgroundSource.slice(failureStart, failureEnd);
        expect(failureSource).toContain('error?.code === TARGET_TAB_MISSING_STATUS');
        expect(failureSource).toContain('error?.code === TARGET_TAB_UNAVAILABLE_STATUS');
        expect(failureSource).toContain('status: error.code');
    });

    it('classifies a vanished tab before falling back to the raw executeScript error', () => {
        const catchStart = backgroundSource.indexOf('if (!access && (isMissingTabError(error) || await isTabGone(chrome, tabId)))');
        const hostBranch = backgroundSource.indexOf('if (access?.originPattern && accessIsMissing)', catchStart);
        const unavailableBranch = backgroundSource.indexOf('if (access && !access.originPattern && accessIsMissing)', hostBranch);
        const rawThrow = backgroundSource.indexOf('throw error;', unavailableBranch);
        expect(catchStart).toBeGreaterThan(0);
        expect(hostBranch).toBeGreaterThan(catchStart);
        expect(unavailableBranch).toBeGreaterThan(hostBranch);
        expect(rawThrow).toBeGreaterThan(unavailableBranch);
        // A real web-page permission gap must stay a host-access prompt.
        expect(backgroundSource).toContain('throw createHostAccessRequiredError(access, requestAdded, error);');
    });

    it('drops only a vanished tab selection, keeping every explainable failure selected', () => {
        const activationStart = backgroundSource.indexOf('async function activateTargetTab');
        const activationEnd = backgroundSource.indexOf('async function reactivateCurrentTarget', activationStart);
        const activationSource = backgroundSource.slice(activationStart, activationEnd);
        const missingGuard = activationSource.indexOf('if (error?.code === TARGET_TAB_MISSING_STATUS) {');
        expect(missingGuard).toBeGreaterThan(0);
        const guarded = activationSource.slice(missingGuard, missingGuard + 400);
        expect(guarded).toContain('await clearUserSelection(selectedTabId);');
        // The chrome:// e2e contract keeps the selection for an inaccessible
        // but still existing tab: only the missing-tab case may clear it.
        expect(activationSource).not.toMatch(/TARGET_TAB_UNAVAILABLE_STATUS[\s\S]{0,120}clearUserSelection/);
    });

    it('gives the popup localized wording for both failures', () => {
        expect(popupSource).toContain('response?.status === TARGET_TAB_MISSING_STATUS');
        expect(popupSource).toContain('response?.status === TARGET_TAB_UNAVAILABLE_STATUS');
        expect(popupSource).toContain("getMessage('ERR_TARGET_TAB_MISSING')");
        expect(popupSource).toContain("getMessage('ERR_TARGET_TAB_UNAVAILABLE')");
        // A ghost selection must not survive the refresh that follows.
        expect(popupSource).toMatch(/TARGET_TAB_MISSING_STATUS\) \{[\s\S]{0,400}refreshTargetAccessState\(\);/);
        // The raw browser text is never used as the missing-tab message.
        expect(popupSource).not.toMatch(/TARGET_TAB_MISSING_STATUS\) \{[\s\S]{0,200}response\?\.message/);
        expect(typeof enLocale.ERR_TARGET_TAB_MISSING).toBe('string');
        expect(typeof enLocale.ERR_TARGET_TAB_UNAVAILABLE).toBe('string');
        expect(deLocale.ERR_TARGET_TAB_MISSING).toMatch(/geschlossen/i);
    });

    it('hides non-web tabs and never assigns a value that is not an option', () => {
        expect(popupSource).toContain("if (!tab.url || !/^(?:https?|file):/i.test(tab.url)) return false;");
        expect(popupSource).not.toContain("tab.url.startsWith('chrome://')");
        expect(popupSource).toContain("Array.from(elements.targetTab.options).some(opt => opt.value === String(currentTargetTabId))");
    });
});
