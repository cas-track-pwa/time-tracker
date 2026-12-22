// @ts-nocheck
import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApp, seedLogs, readLogs, baseLog, mockApi } from './helpers';

test.beforeEach(async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
});

test('rejects a short registration password before calling the API', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  await page.click('#tabRegisterAuth');
  await page.fill('#authEmail', 'new@example.com');
  await page.fill('#authPassword', 'short');
  await page.click('#authBtn');
  await expect(page.locator('#authError')).toHaveText('Password must be at least 8 characters');
  expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeNull();
});

test('stores the fresh token returned by a password change', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok-old');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  await mockApi(page, {
    onChangePassword: () => ({ success: true, token: 'tok-new', userId: 'u1', email: 'test@example.com' })
  });
  await openApp(page);
  await page.click('#btnUserMenu');
  await page.click('#btnChangePasswordDropdown');
  await page.fill('#changeCurrentPassword', 'password123');
  await page.fill('#changeNewPassword', 'newpassword123');
  await page.fill('#changeConfirmPassword', 'newpassword123');
  await page.click('#changePasswordBtn');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('authToken'))).toBe('tok-new');
  await expect(page.locator('#changePasswordSuccess')).toContainText('Other devices have been signed out');
});

test('backfills clientId on legacy rows that lack one', async ({ page }) => {
  await openApp(page);
  // Simulate a row created before the cross-device identity existed.
  await seedLogs(page, [{ client: 'Legacy Co', startMs: Date.now() - 1000, endMs: Date.now(), updatedAt: Date.now(), lastSyncedUpdatedAt: null }]);
  await page.reload();
  await page.waitForFunction(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('TimeTrackerDB');
        req.onsuccess = () => {
          const all = req.result.transaction(['logs'], 'readonly').objectStore('logs').getAll();
          all.onsuccess = () => resolve(!!(all.result[0] && all.result[0].clientId));
        };
      })
  );
  const logs = await readLogs(page);
  expect(logs[0].clientId).toMatch(/^[0-9a-f-]{36}$/);
});

test('purges local logs when a different account signs in', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('activeUserId', 'user-a');
    localStorage.setItem('userEmail', 'a@example.com');
  });
  const posts = await mockApi(page, {
    onLogin: () => ({ token: 'tok-b', userId: 'user-b', email: 'b@example.com' })
  });
  await openApp(page);
  await seedLogs(page, [baseLog({ clientId: 'a-log-1', client: 'A Co' })]);

  await page.evaluate(() => showAuthModal());
  await page.fill('#authEmail', 'b@example.com');
  await page.fill('#authPassword', 'password123');
  await page.click('#authBtn');

  await expect.poll(async () => (await readLogs(page)).length).toBe(0);
  expect(posts.every((p) => (p.logs || []).every((l) => l.clientId !== 'a-log-1'))).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('activeUserId'))).toBe('user-b');
});

test('hard-deletes a local row when the server reports it tombstoned', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  await mockApi(page, {
    onSyncGet: () => ({
      logs: [
        {
          client_id: 'gone-1',
          client: 'Dead Co',
          startMs: 1,
          endMs: 2,
          isRemote: 0,
          updated_at: '2026-09-23 00:00:00.000',
          server_updated_at: '2026-09-23 00:00:00.000',
          deleted_at: '2026-09-23 00:00:00.000'
        }
      ],
      serverTime: Date.now()
    })
  });
  await openApp(page);
  await seedLogs(page, [baseLog({ clientId: 'gone-1', client: 'Dead Co', updatedAt: 123, lastSyncedUpdatedAt: 123, wasSynced: true })]);

  await page.evaluate(() => performSync());
  await expect.poll(async () => (await readLogs(page)).filter((l) => l.clientId === 'gone-1').length).toBe(0);
});

test('hard-deletes never-synced rows but tombstones synced rows', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  await seedLogs(page, [
    baseLog({ clientId: 'unsynced-1', client: 'New Co', wasSynced: false }),
    baseLog({ clientId: 'synced-1', client: 'Old Co', lastSyncedUpdatedAt: Date.now(), wasSynced: true })
  ]);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.log-card').length === 2);
  // The app auto-opens the auth modal for unauthenticated users; dismiss it so
  // the delete-confirm buttons are not covered.
  await page.evaluate(() => hideAuthModal());

  const ids = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('TimeTrackerDB');
        req.onsuccess = () => {
          const all = req.result.transaction(['logs'], 'readonly').objectStore('logs').getAll();
          all.onsuccess = () => resolve(Object.fromEntries(all.result.map((l) => [l.client, l.id])));
        };
      })
  );

  await page.evaluate((id) => deleteLog(id), ids['New Co']);
  await page.click('#btnConfirmDelete');
  await page.evaluate((id) => deleteLog(id), ids['Old Co']);
  await page.click('#btnConfirmDelete');

  await expect.poll(async () => (await readLogs(page)).length).toBe(1);
  const remaining = await readLogs(page);
  expect(remaining[0].client).toBe('Old Co');
  expect(remaining[0]._deleted).toBe(true);
});

test('exports Client ID and reuses it on import, then syncs', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  const posts = await mockApi(page, {
    onSyncPost: (body) => ({
      success: true,
      upserted: (body.logs || []).map((l) => ({
        clientId: l.clientId,
        action: 'created',
        updatedAt: '2026-09-15 18:00:00.123'
      })),
      errors: [],
      serverTombstones: [],
      serverTime: Date.now()
    })
  });
  await openApp(page);
  await seedLogs(page, [baseLog({ clientId: 'csv-export-1', client: 'Export Co', updatedAt: Date.now() })]);

  await page.click('#btnCsv');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnCsvExport')]);
  const csvPath = await download.path();
  const csv = readFileSync(csvPath, 'utf8');
  expect(csv.split(/\r?\n/)[0]).toContain('Client ID');
  expect(csv).toContain('csv-export-1');

  const headers = 'ID,Client,Start Time,Arrival Time,End Time,Total Duration,Travel Duration,On-Site Duration,Decimal Hours,Billable Time,Start Mileage,Arrival Mileage,Travel Miles,Remote,Notes,Parts Used,Start ISO,End ISO,Arrival ISO,Invoice Number,Updated At,Client ID';
  const row = '1,CSV Co,,,,01:00:00,,,1,1,,,,false,notes,,2026-09-15T09:00:00.000-04:00,2026-09-15T10:00:00.000-04:00,,INV-1,2026-09-15T14:00:00.000Z,csv-import-1';
  const dir = mkdtempSync(join(tmpdir(), 'tt-csv-'));
  const importPath = join(dir, 'import.csv');
  writeFileSync(importPath, headers + '\r\n' + row + '\r\n');

  await page.setInputFiles('#btnImportCsv', importPath);
  await expect.poll(async () => (await readLogs(page)).some((l) => l.clientId === 'csv-import-1')).toBe(true);
  await expect.poll(() => posts.some((p) => (p.logs || []).some((l) => l.clientId === 'csv-import-1'))).toBe(true);
});

test('CSV export -> import round-trips notes and parts verbatim', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  await mockApi(page);
  await openApp(page);
  const notes = 'Line one.  Second line with two spaces.\n\nIndented\tline';
  await seedLogs(page, [
    baseLog({ clientId: 'csv-notes-1', client: 'Notes Co', notes, parts: 'Bolt\nScrew', updatedAt: Date.now() })
  ]);

  await page.click('#btnCsv');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnCsvExport')]);
  const csvPath = await download.path();
  const csv = readFileSync(csvPath, 'utf8');
  // The Notes field must contain the raw text, not a re-formatted sentence split.
  expect(csv).toContain('Line one.  Second line with two spaces.');
  expect(csv).toContain('\n\n');

  // Re-import the app's own export into a fresh-ish state and confirm verbatim.
  const importPath = join(mkdtempSync(join(tmpdir(), 'tt-csv-rt-')), 'rt.csv');
  writeFileSync(importPath, csv, 'utf8');
  await page.setInputFiles('#btnImportCsv', importPath);
  await page.waitForTimeout(300);

  const logs = await readLogs(page);
  const imported = logs.find((l) => l.clientId === 'csv-notes-1' && l.client === 'Notes Co');
  expect(imported).toBeTruthy();
  // Imported row must carry the exact notes/parts bytes (no .trim()/sentence-split loss).
  expect(imported.notes).toBe(notes);
  expect(imported.parts).toBe('Bolt\nScrew');
});

test('empty notes are stored as empty, not a sentinel placeholder', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  await page.evaluate(() => hideAuthModal());

  // Manual entry with blank notes must persist an empty string.
  await page.click('#btnAddEntry');
  await page.fill('#addClient', 'Blank Notes Co');
  await page.fill('#addStartTime', '2026-09-15T09:00');
  await page.fill('#addEndTime', '2026-09-15T10:00');
  await page.click('#btnSaveAdd');
  await page.waitForTimeout(300);

  const logs = await readLogs(page);
  const log = logs.find((l) => l.client === 'Blank Notes Co');
  expect(log).toBeTruthy();
  expect(log.notes).toBe('');
});

test('chunks large pushes to the server batch cap', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  const posts = await mockApi(page);
  await openApp(page);
  await seedLogs(
    page,
    Array.from({ length: 300 }, (_, i) => baseLog({ clientId: `bulk-${i}`, client: `Bulk ${i}`, updatedAt: Date.now() + i }))
  );

  await page.evaluate(() => syncToCloud());
  const sizes = posts.map((p) => (p.logs || []).length).sort((a, b) => a - b);
  expect(sizes).toEqual([50, 250]);
});

test('collapses a burst of writes into a single push', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  const posts = await mockApi(page);
  await openApp(page);
  await page.waitForTimeout(150);
  await seedLogs(page, [baseLog({ clientId: 'debounce-1' })]);

  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) syncAfterWrite();
  });
  await page.waitForTimeout(1600);
  expect(posts.filter((p) => (p.logs || []).some((l) => l.clientId === 'debounce-1')).length).toBe(1);
});

test('applies a large pull (adds, updates, tombstones) in one transaction', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('authToken', 'tok');
    localStorage.setItem('userId', 'u1');
    localStorage.setItem('activeUserId', 'u1');
    localStorage.setItem('syncProtocolVersion', '2');
  });
  const serverRows = [
    {
      client_id: 'pull-del',
      client: 'Deleted',
      startMs: 1,
      endMs: 2,
      updated_at: '2026-09-23 00:00:00.000',
      server_updated_at: '2026-09-23 00:00:00.000',
      deleted_at: '2026-09-23 00:00:00.000'
    },
    {
      client_id: 'pull-upd',
      client: 'Server Name',
      startMs: 10,
      endMs: 20,
      updated_at: '2026-09-23 00:00:00.000',
      server_updated_at: '2026-09-23 00:00:00.000'
    },
    ...Array.from({ length: 298 }, (_, i) => ({
      client_id: `pull-new-${i}`,
      client: `New ${i}`,
      startMs: 100 + i,
      endMs: 200 + i,
      updated_at: '2026-09-23 00:00:00.000',
      server_updated_at: '2026-09-23 00:00:00.000'
    }))
  ];
  const state = { getCalls: 0 };
  await mockApi(page, {
    onSyncGet: () => {
      state.getCalls += 1;
      // The first pull (on load) is empty so the seed below can own the keys.
      return state.getCalls === 1 ? { logs: [], serverTime: Date.now() } : { logs: serverRows, serverTime: Date.now() };
    }
  });

  await openApp(page);
  await expect.poll(() => state.getCalls).toBeGreaterThan(0);
  await page.waitForFunction(() => typeof syncInFlight !== 'undefined' && syncInFlight === null);

  await seedLogs(page, [
    baseLog({ clientId: 'pull-del', client: 'Del Co', updatedAt: 1000, lastSyncedUpdatedAt: 1000, wasSynced: true }),
    baseLog({ clientId: 'pull-upd', client: 'Old Name', updatedAt: 1000, lastSyncedUpdatedAt: 1000, wasSynced: true })
  ]);

  await page.evaluate(() => performSync());

  const logs = await readLogs(page);
  const byClient = Object.fromEntries(logs.map((l) => [l.clientId, l]));
  expect(logs.length).toBe(299);
  expect(byClient['pull-del']).toBeUndefined();
  expect(byClient['pull-upd'].client).toBe('Server Name');
  expect(logs.filter((l) => String(l.clientId).startsWith('pull-new-')).length).toBe(298);
  expect(await page.evaluate(() => Number(localStorage.getItem('lastSyncTime')))).toBeGreaterThan(0);
});

test('invoicing mode preserves notes whitespace and newlines across edit/save', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  await seedLogs(page, [
    baseLog({ clientId: 'inv-notes-1', client: 'Inv Co', notes: 'First line.  Second line.\n\nIndented  details' })
  ]);

  await page.evaluate(() => hideAuthModal());
  await page.evaluate(() => enterInvoicingMode());
  await page.waitForFunction(() => document.querySelectorAll('.invoicing-row').length === 1);

  // Focus the notes cell, then blur it, simulating an in-place edit/save.
  const cell = page.locator('.inv-cell-notes[data-id]').first();
  await cell.focus();
  await cell.blur();
  await page.waitForTimeout(200);

  const logs = await readLogs(page);
  const log = logs.find((l) => l.clientId === 'inv-notes-1');
  // Newlines and internal whitespace must survive the round-trip through the
  // formatted <br>-based display (only leading/trailing whitespace is trimmed).
  expect(log.notes).toBe('First line.  Second line.\n\nIndented  details');
});

test('invoicing mode keeps previously edited notes intact when another field is saved', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  await seedLogs(page, [
    baseLog({ clientId: 'inv-notes-2', client: 'Inv Co', notes: 'Alpha  beta.\n\nGamma delta.', invoiceNumber: 'INV-1' })
  ]);

  await page.evaluate(() => hideAuthModal());
  await page.evaluate(() => enterInvoicingMode());
  await page.waitForFunction(() => document.querySelectorAll('.invoicing-row').length === 1);

  // Edit and persist the notes cell first.
  const notesCell = page.locator('.inv-cell-notes[data-id]').first();
  await notesCell.focus();
  await notesCell.blur();
  await page.waitForTimeout(200);

  // Then save a different editable field (invoice number) in the same row.
  const invoiceCell = page.locator('.inv-cell-invoice[data-id]').first();
  await invoiceCell.focus();
  await invoiceCell.fill('INV-2');
  await invoiceCell.blur();
  await page.waitForTimeout(200);

  const logs = await readLogs(page);
  const log = logs.find((l) => l.clientId === 'inv-notes-2');
  expect(log.notes).toBe('Alpha  beta.\n\nGamma delta.');
  expect(log.invoiceNumber).toBe('INV-2');
});

test('recent logs show latest 50 while invoicing mode lists all and can delete', async ({ page }) => {
  await mockApi(page);
  await openApp(page);
  const now = Date.now();
  await seedLogs(
    page,
    Array.from({ length: 60 }, (_, i) =>
      baseLog({
        clientId: `limit-${i}`,
        client: `Entry ${i}`,
        startMs: now - (60 - i) * 3600_000,
        endMs: now - (59 - i) * 3600_000,
        durationMs: 3600_000,
        updatedAt: now + i
      })
    )
  );
  await page.reload();
  await openApp(page);
  await page.evaluate(() => hideAuthModal());

  await page.waitForFunction(() => document.querySelectorAll('.log-card').length === 50);
  await expect(page.locator('.recent-logs-note')).toContainText('latest 50 entries');
  await expect(page.locator('.log-card').first()).toContainText('Entry 59');
  await expect(page.locator('.log-history-list')).not.toContainText('Entry 0');

  await page.evaluate(() => enterInvoicingMode());
  await page.waitForFunction(() => document.querySelectorAll('.invoicing-row').length === 60);

  const row = page.locator('.invoicing-row', { hasText: 'Entry 59' });
  await row.locator('.btn-inv-delete').click();
  await page.click('#btnConfirmDelete');

  await expect.poll(async () => (await readLogs(page)).length).toBe(59);
  await expect.poll(() => page.locator('.invoicing-row').count()).toBe(59);
});
