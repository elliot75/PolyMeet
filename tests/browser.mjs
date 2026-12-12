import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import path from 'node:path';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 960 },
  serviceWorkers: 'block',
});
const user = {
  id: 'qa-user',
  username: 'qa',
  displayName: 'QA',
  role: 'admin',
  allowServerKeys: false,
  active: true,
  createdAt: 123456,
};
const health = {
  authenticated: true,
  needsSetup: false,
  user,
  serverKeys: { openai: false, gemini: false },
};
let blockModule = '';
const titles = [];
const sources = [];
let auth = true;
let logoutAttempts = 0;
const base = 'http://127.0.0.1:39251/';
await ctx.route('**/*', async (route) => {
  const url = new URL(route.request().url());
  if (url.origin + '/' !== base) return route.abort();
  const name = url.pathname;
  if (blockModule && name.includes(blockModule))
    return blockModule === 'AdminDialog-'
      ? route.fulfill({ status: 404, body: 'Missing' })
      : route.abort();
  if (route.request().method() === 'PATCH' && name.startsWith('/api/usage/meetings/'))
    titles.push(route.request().postDataJSON().meetingTitle);
  if (name === '/api/minutes/stream') sources.push(route.request().postDataJSON().text);
  if (name === '/api/health' || name === '/api/auth/me')
    return route.fulfill({ json: auth ? health : { authenticated: false, needsSetup: false } });
  if (name === '/api/auth/logout') {
    assert.equal(route.request().headers()['x-polymeet-account'], user.id);
    logoutAttempts++;
    if (logoutAttempts === 1) return route.abort();
    if (logoutAttempts === 2) return route.fulfill({ status: 500 });
    auth = false;
    return route.fulfill({ json: { ok: true } });
  }
  if (name === '/api/minutes/stream')
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"Demo draft"}\n\nevent: done\ndata: {"finalText":"Corrected"}\n\n',
    });
  if (name.startsWith('/api/'))
    return route.fulfill({
      json: { currency: { currencyCode: '', exchangeRate: 0 }, summary: null },
    });
  if (name === '/' || name.startsWith('/assets/'))
    return route.fulfill({ path: path.join('dist', name === '/' ? 'index.html' : name) });
  return route.abort();
});
ctx.setDefaultTimeout(10000);
const errors = [];
ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.name)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const page = await ctx.newPage();
const btn = (p, name) => p.getByRole('button', { name, exact: true });
try {
  await page.goto(base);
  await page.evaluate(() =>
    localStorage.setItem(
      'polymeet-meetings',
      JSON.stringify([
        { id: 'old', createdAt: 1, title: 'Legacy', mode: '一般會議' },
        { id: 'invalid', createdAt: 2, title: 'Invalid', notes: '', mode: 'unknown' },
      ]),
    ),
  );
  await btn(page, '資料備份').click();
  await page.getByRole('checkbox', { name: /我有權/ }).check();
  await btn(page, '匯入舊版資料').click();
  await page.getByText(/已匯入 1 場舊版會議/).waitFor();
  await page.getByText(/已略過 1 場格式不符的會議/).waitFor();
  assert.equal(
    await page.evaluate(() => JSON.parse(localStorage.getItem('polymeet-meetings')).length),
    2,
  );
  const download = page.waitForEvent('download');
  await btn(page, '下載備份').click();
  const archive = await download;
  await page.locator('input[accept=".polymeet"]').setInputFiles(await archive.path());
  await btn(page, '匯入會議').click();
  await page.getByText(/已匯入 1 場會議/).waitFor();
  await page.reload();
  await page.locator('.notes-textarea').waitFor();
  assert.equal(await page.locator('.notes-textarea').inputValue(), '');
  await page.locator('.title-input').fill('legacy A');
  await page.locator('.meeting-list').getByText('Legacy', { exact: true }).click();
  await page.locator('.title-input').fill('legacy B');
  await page.locator('button.new').click();
  await page.locator('.title-input').fill('QA');
  await page.locator('.notes-textarea').fill('demo');
  await wait(360);
  assert.ok(titles.includes('legacy A') && titles.includes('legacy B'));
  await page.getByRole('tab', { name: /AI/ }).click();
  await btn(page, '生成 AI 紀錄').click();
  await btn(page, '編輯').waitFor();
  await wait(200);
  await btn(page, '編輯').click();
  await page.locator('textarea.minutes-editor').fill('C');
  await page.locator('textarea.minutes-editor').fill('');
  await wait(450);
  assert.equal(await page.locator('.minutes-editor').count(), 1);
  await btn(page, '還原內容').click();
  assert.equal(await page.locator('.minutes-editor').inputValue(), 'Corrected');
  await page.locator('.minutes-editor').fill('');
  await page.reload();
  await page.locator('.title-input').waitFor();
  await page.getByRole('tab', { name: /AI/ }).click();
  await page.locator('.version-label select').waitFor();
  await page.locator('.markdown').getByText('Corrected').waitFor();
  await page.getByRole('tab', { name: /會議筆記/ }).click();
  const second = await ctx.newPage();
  await second.goto(base);
  await second.locator('.title-input').waitFor();
  const ai = (p) => p.getByRole('tab', { name: /AI/ }).click();
  const notes = (p) => p.getByRole('tab', { name: /會議筆記/ }).click();
  await ai(page);
  await ai(second);
  await btn(page, '編輯').click();
  await btn(second, '編輯').click();
  await page.locator('.minutes-editor').fill('saved by A');
  await wait(450);
  await second.locator('.minutes-editor').fill('edited by B');
  await second.getByText(/這份紀錄已在其他分頁變更/).waitFor();
  await btn(second, '儲存為版本').click();
  await second
    .locator('.version-label option:not([disabled])')
    .nth(1)
    .waitFor({ state: 'attached' });
  await page.reload();
  await ai(page);
  await page.locator('.markdown').getByText('edited by B').waitFor();
  await page.locator('.version-label select').selectOption({ index: 2 });
  await page.locator('.markdown').getByText('saved by A').waitFor();
  await notes(page);
  await notes(second);
  await page.locator('.notes-textarea').fill('revision');
  await wait(500);
  await second.locator('.title-input').fill('QA-2');
  await wait(500);
  await page.reload();
  await page.locator('.title-input').waitFor();
  assert.equal(await page.locator('.notes-textarea').inputValue(), 'revision');
  assert.equal(await page.locator('.title-input').inputValue(), 'QA-2');
  assert.equal(await second.locator('.notes-textarea').inputValue(), 'revision');
  await ai(second);
  await btn(second, '生成 AI 紀錄').click();
  await second.locator('.markdown').getByText('Corrected').waitFor();
  assert.equal(sources.at(-1), 'revision');
  await page.locator('.notes-textarea').fill('newer');
  await wait(400);
  await btn(second, '生成 AI 紀錄').click();
  await second.getByText(/會議內容已變更或尚未儲存/).waitFor();
  assert.equal(sources.length, 2);
  await notes(second);
  assert.equal(await second.locator('.notes-textarea').inputValue(), 'newer');
  await page.locator('.notes-textarea').fill('latest');
  await wait(400);
  await second.locator('.notes-textarea').fill('another draft');
  await second.locator('.title-input').fill('conflicting title');
  await btn(second, '另存筆記副本').click();
  assert.ok(!titles.includes('conflicting title'));
  await second.waitForFunction(() =>
    document.querySelector('.title-input')?.value.startsWith('筆記副本'),
  );
  assert.equal(await second.locator('.notes-textarea').inputValue(), 'another draft');
  await second.evaluate(() =>
    sessionStorage.setItem('polymeet-settings:qa-user', JSON.stringify({ marker: 'dummy' })),
  );
  await page.locator('.title-input').fill('renamed');
  for (let i = 0; i < 9; i++) {
    await page.locator('.notes-textarea').fill('typing ' + i);
    await wait(80);
  }
  await wait(700);
  assert.ok(titles.includes('renamed'));
  blockModule = 'MinutesPreview-';
  await page.reload();
  await page.locator('.notes-textarea').waitFor();
  await ai(page);
  await page.getByText(/預覽載入失敗/).waitFor();
  async function checkWidths() {
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 840 });
      await wait(350);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    await page.setViewportSize({ width: 1440, height: 960 });
  }
  await checkWidths();
  await btn(page, '編輯').click();
  assert.equal(await page.locator('.minutes-editor').inputValue(), 'Corrected');
  blockModule = '';
  await notes(page);
  await checkWidths();
  await btn(page, '登出').click();
  const retry = btn(page, '重試登出');
  await retry.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await wait(100);
  assert.equal(await page.locator('.workspace').count(), 0);
  await page.reload();
  await retry.click();
  await page.getByText('尚未完成登出。請檢查連線並重試。').waitFor();
  await retry.click();
  await page.locator('.auth-form').waitFor();
  assert.equal(logoutAttempts, 3);
  await second.locator('.auth-form').waitFor();
  assert.equal(
    await second.evaluate(() => sessionStorage.getItem('polymeet-settings:qa-user')),
    null,
  );
  await second.close();
  for (const both of [false, true]) {
    auth = true;
    await page.reload();
    await page.locator('.title-input').waitFor();
    if (both) await page.locator('select:has(option[value="both"])').selectOption('both');
    await page.locator('.live-toggle input').uncheck();
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        new Promise(
          (resolve) =>
            (window.finishPermission = () =>
              resolve({ getAudioTracks: () => [window.track], getTracks: () => [window.track] })),
        );
      window.track = {
        enabled: true,
        stop() {
          this.enabled = false;
        },
      };
      window.displayTrack = { ...window.track };
      navigator.mediaDevices.getDisplayMedia = async () => ({
        getAudioTracks: () => [window.displayTrack],
        getVideoTracks: () => [],
        getTracks: () => [window.displayTrack],
      });
      window.recorderStarts = 0;
      window.MediaRecorder = class {
        state = 'inactive';
        mimeType = 'audio/webm';
        start() {
          window.recorderStarts++;
          this.state = 'recording';
          this.onstart?.();
        }
        stop() {
          this.state = 'inactive';
          this.onstop?.();
        }
      };
    });
    await btn(page, '開始錄音').click();
    await page.waitForFunction(() => !!window.finishPermission);
    auth = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.locator('.auth-screen').waitFor();
    await wait(120);
    await page.evaluate(() => window.finishPermission());
    await wait(500);
    assert.equal(await page.evaluate(() => window.recorderStarts), 0);
    assert.equal(await page.evaluate(() => window.track.enabled), false);
    if (both) assert.equal(await page.evaluate(() => window.displayTrack.enabled), false);
  }
  auth = true;
  await page.reload();
  await page.locator('.title-input').waitFor();
  const other = await ctx.newPage();
  await other.goto(base);
  await other.locator('.title-input').waitFor();
  await other.locator('.meeting-list').getByText('renamed', { exact: true }).click();
  assert.equal(await other.locator('.title-input').inputValue(), 'renamed');
  assert.equal(await page.locator('.title-input').inputValue(), 'renamed');
  const changeSegment = async (replace) =>
    page.evaluate(async (replace) => {
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('polymeet-u-qa-user');
        req.onsuccess = () => {
          const db = req.result,
            tx = db.transaction('segments', 'readwrite'),
            store = tx.objectStore('segments');
          if (replace) store.delete('one');
          store.add({
            id: replace ? 'two' : 'one',
            meetingId: sessionStorage.getItem('polymeet-selected-meeting:qa-user'),
            track: 'mic',
            speakerLabel: '我方',
            startedAtMs: 0,
            isFinal: true,
            text: replace ? 'replacement' : 'original',
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, replace);
  await changeSegment(false);
  await page.reload();
  await other.reload();
  const segment = (p) => p.locator('.segment-editor');
  await segment(other).waitFor();
  await segment(page).fill('first');
  await wait(500);
  await segment(other).fill('second');
  await other.getByText(/逐字稿已在其他分頁變更/).waitFor();
  await page.reload();
  assert.equal(await segment(page).inputValue(), 'first');
  await btn(other, '另存逐字稿草稿').click();
  await segment(other).nth(1).waitFor();
  assert.deepEqual(await segment(other).evaluateAll((items) => items.map((i) => i.value)), [
    'first',
    'second',
  ]);
  await changeSegment(true);
  await segment(other).first().fill('third');
  await other.getByText(/逐字稿已在其他分頁變更/).waitFor();
  await btn(other, '另存逐字稿草稿').click();
  await btn(other, '另存逐字稿草稿').waitFor({ state: 'detached' });
  await page.reload();
  await segment(page).nth(2).waitFor();
  assert.deepEqual((await segment(page).evaluateAll((items) => items.map((i) => i.value))).sort(), [
    'replacement',
    'second',
    'third',
  ]);
  await page.bringToFront();
  async function record(p) {
    await p.locator('.live-toggle input').uncheck();
    await p.evaluate(() => {
      const track = {
        enabled: true,
        stop() {
          this.enabled = false;
        },
      };
      navigator.mediaDevices.getUserMedia = async () => ({
        getTracks: () => [track],
        getAudioTracks: () => [track],
      });
      window.MediaRecorder = class {
        state = 'inactive';
        mimeType = 'audio/webm';
        start() {
          this.state = 'recording';
          window.rec = this;
          this.onstart?.();
          this.chunk();
        }
        chunk() {
          this.ondataavailable({ data: new Blob(['qa']) });
        }
        stop() {
          this.state = 'inactive';
          this.onstop?.();
        }
      };
    });
    await btn(p, '開始錄音').click();
    await p.waitForFunction(() => window.rec?.state === 'recording');
    await wait(400);
  }

  await record(page);
  blockModule = 'AdminDialog-';
  await btn(page, '管理後台').click();
  await page.getByText(/管理後台載入失敗/).waitFor();
  await page.locator('.admin-load-error button').click();
  await btn(other, '刪除會議').click();
  await btn(other, '確認刪除').click();
  await other.getByText(/其他分頁正在錄音/).waitFor();
  await page.evaluate(() => window.rec.chunk());
  await wait(350);
  assert.equal(await page.evaluate(() => window.rec.state), 'recording');
  await page.evaluate(() => window.rec.stop());
  await wait(500);
  await btn(other, '確認刪除').click();
  await other.locator('.confirm-dialog[open]').waitFor({ state: 'detached' });
  // A closed document releases its lock even without a MediaRecorder stop event.
  await other.locator('button.new').click();
  await other.locator('.title-input').fill('interrupted');
  await wait(500);
  await page.reload();
  await page.locator('.meeting-list').getByText('interrupted', { exact: true }).click();
  await record(other);
  await btn(page, '刪除會議').click();
  await btn(page, '確認刪除').click();
  await page.getByText(/其他分頁正在錄音/).waitFor();
  await other.close();
  await btn(page, '確認刪除').click();
  await page.locator('.confirm-dialog[open]').waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('.meeting-list').waitFor();
  assert.equal(
    await page.locator('.meeting-list').getByText('interrupted', { exact: true }).count(),
    0,
  );
  assert.deepEqual(errors, []);
  console.log(
    'Chrome checks passed: legacy data, panel recovery, concurrent edits, AI input, responsive layout, logout and recording protection.',
  );
} finally {
  await browser.close();
}
