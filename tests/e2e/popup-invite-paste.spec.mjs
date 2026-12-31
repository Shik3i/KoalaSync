import { expect, openPopup, test } from './helpers/extension-fixture.mjs';

const INVITE = 'Join: https://sync.my-server.example/join#j2:r=SILENT-EAGLE-90&p=30PXPD'
    + '&k=R5Ti1nxp0crfAFHf3gVncw&u=wss%3A%2F%2Frelay.example.test';

async function openJoinView(context, extensionId) {
    const page = await openPopup(context, extensionId, { openEditor: false });
    await page.evaluate(() => new Promise(resolve => {
        const version = chrome.runtime.getManifest().version;
        chrome.storage.sync.set({ onboardingComplete: true, lastReadChangelogVersion: version }, () => {
            const overlay = document.getElementById('onboarding-overlay');
            if (overlay) overlay.style.display = 'none';
            const changelogOverlay = document.getElementById('changelog-overlay');
            if (changelogOverlay) changelogOverlay.classList.remove('open');
            resolve();
        });
    }));
    return page;
}

async function pasteWithKeyboard(page, text) {
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await page.keyboard.press('ControlOrMeta+V');
}

// The relay in these tests is unreachable and the background clears the room again
// after the failed connect, so record the join as it is stored instead of polling.
async function watchJoins(page) {
    await page.evaluate(() => {
        window.__joins = [];
        chrome.storage.onChanged.addListener(changes => {
            if (changes.roomId?.newValue) window.__joins.push(changes.roomId.newValue);
        });
    });
}

async function expectJoined(page) {
    await expect.poll(() => page.evaluate(() => window.__joins), { timeout: 30000 }).toContain('SILENT-EAGLE-90');
}

async function expectInviteApplied(page) {
    await expect(page.locator('#roomId')).toHaveValue('SILENT-EAGLE-90');
    await expect(page.locator('#password')).toHaveValue('30PXPD');
    await expect(page.locator('#serverUrl')).toHaveValue('wss://relay.example.test');
    await expect(page.locator('#serverCustom')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => chrome.storage.local.get(['serverUrl', 'useCustomServer'])))
        .toEqual({ serverUrl: 'wss://relay.example.test', useCustomServer: true });
}

test('pasting an invite link with nothing focused joins the room directly', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.evaluate(() => document.activeElement?.blur());

    await pasteWithKeyboard(page, INVITE);
    await expectJoined(page);
    await expect(page.locator('#roomId')).toHaveValue('SILENT-EAGLE-90');
});

test('pasting an invite link from any domain into the room field fills the join form', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.locator('#section-join summary').click();
    await expect(page.locator('#roomId')).toBeVisible();
    await page.locator('#roomId').click();
    await expect(page.locator('#roomId')).toBeFocused();

    await pasteWithKeyboard(page, INVITE);
    await expectInviteApplied(page);
    await expectJoined(page);
});

test('plain text and other fields keep the default paste behavior', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.locator('#section-join summary').click();
    await expect(page.locator('#roomId')).toBeVisible();

    await page.locator('#roomId').click();
    await expect(page.locator('#roomId')).toBeFocused();
    await pasteWithKeyboard(page, 'SILENT-EAGLE-90');
    await expect(page.locator('#roomId')).toHaveValue('SILENT-EAGLE-90');
    await expect(page.locator('#password')).toHaveValue('');

    await page.locator('#serverCustom').click();
    await page.locator('#serverUrl').fill('');
    await page.locator('#serverUrl').click();
    await expect(page.locator('#serverUrl')).toBeFocused();
    await pasteWithKeyboard(page, INVITE);
    await expect(page.locator('#serverUrl')).toHaveValue(INVITE);
    await expect(page.locator('#password')).toHaveValue('');
});

test('pasting an invite link on another popup tab joins the room too', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.click('.tab-btn[data-tab="tab-settings"]');
    await page.evaluate(() => document.activeElement?.blur());

    await pasteWithKeyboard(page, INVITE);
    await expectJoined(page);
});

test('pasting something that is not an invite link shows an error toast', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.evaluate(() => document.activeElement?.blur());

    await pasteWithKeyboard(page, 'https://example.com/some/page');
    await expect(page.locator('#toast-container .toast-error')).toBeVisible();
    expect(await page.evaluate(() => chrome.storage.local.get('roomId'))).toEqual({});
});

test('an invite pasted after a failed room creation keeps its chat key', async ({ context, extensionId }) => {
    const page = await openJoinView(context, extensionId);
    await watchJoins(page);
    await page.locator('#section-join summary').click();
    await page.locator('#serverCustom').click();
    await page.locator('#serverUrl').fill('');
    await page.locator('#createRoomBtn').click();
    await expect(page.locator('#roomError')).toBeVisible();

    await page.evaluate(() => document.activeElement?.blur());
    await pasteWithKeyboard(page, INVITE);

    await expectJoined(page);
    await expect(page.locator('#password')).toHaveValue('30PXPD');
});
