const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

(async () => {
  const projectRoot = path.join(__dirname, '..');
  const output = path.join(projectRoot, 'research', 'screenshots');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-capture-'));
  const application = await electron.launch({
    executablePath: require('electron'),
    args: ['.'],
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: 'test', HUSTERM_TEST_USER_DATA: userData }
  });
  try {
    const page = await application.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-quick="local"]').click();
    await page.locator('[data-terminal-action="split"]').first().click();
    await page.waitForFunction(() => document.querySelectorAll('.terminal-pane.split-active').length === 2);
    const splitPanes = page.locator('.terminal-pane.split-active');
    for (let index = 0; index < await splitPanes.count(); index += 1) {
      await splitPanes.nth(index).locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText("clear; export PS1='demo@mac % '; printf 'HUSTerm visual QA\\nmacOS remote workspace\\n'");
      await page.keyboard.press('Enter');
    }
    await page.waitForFunction(() => [...document.querySelectorAll('.terminal-pane.split-active .xterm-rows')].every(node => node.textContent.includes('HUSTerm visual QA')));
    await page.waitForFunction(() => !document.querySelector('.toast-region .toast'), null, { timeout: 5000 });
    await page.screenshot({ path: path.join(output, 'husterm-current-workspace.png') });

    await page.locator('[data-header-action="servers"]').click();
    await page.waitForSelector('#tool-servers.active');
    await page.screenshot({ path: path.join(output, 'husterm-current-servers.png') });

    await application.evaluate(({ ipcMain }) => {
      for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect']) ipcMain.removeHandler(channel);
      ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'visual-sftp' }));
      ipcMain.handle('sftp:pending-host-key', () => null);
      ipcMain.handle('sftp:disconnect', () => true);
      ipcMain.handle('sftp:list', (_event, options) => options.path === '/'
        ? [
            { name: 'assets', path: '/assets', directory: true, size: 0, mode: 16877, modified: Date.now() - 60000 },
            { name: 'deploy.log', path: '/deploy.log', directory: false, size: 24831, mode: 33188, modified: Date.now() - 120000 },
            { name: 'index.html', path: '/index.html', directory: false, size: 4096, mode: 33188, modified: Date.now() - 180000 }
          ]
        : []);
    });
    await page.locator('#add-session-button').click();
    await page.locator('#session-form [name="name"]').fill('Production Web');
    await page.locator('#session-form [name="host"]').fill('web.example.com');
    await page.locator('#session-form [name="username"]').fill('deploy');
    await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
    await page.locator('.session-item').filter({ hasText: 'Production Web' }).click();
    await page.locator('[data-header-action="files"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.file-row').length === 3);
    await page.waitForFunction(() => !document.querySelector('.toast-region .toast'), null, { timeout: 5000 });
    const fileRects = await page.locator('.file-row').evaluateAll(rows => rows.map(row => {
      const rect = row.getBoundingClientRect();
      const name = row.querySelector('.file-name');
      const nameRect = name.getBoundingClientRect();
      return { name: row.textContent.trim(), fileName: row.dataset.fileName, top: rect.top, bottom: rect.bottom, width: rect.width, display: getComputedStyle(row).display, color: getComputedStyle(row).color, nameRect: { top: nameRect.top, bottom: nameRect.bottom, width: nameRect.width }, pointHit: document.elementFromPoint(nameRect.left + 4, nameRect.top + nameRect.height / 2)?.closest('.file-row')?.dataset.fileName || null };
    }));
    if (fileRects.some((rect, index) => rect.width < 1 || rect.bottom <= rect.top || rect.pointHit !== rect.fileName || (index && rect.top < fileRects[index - 1].bottom))) {
      throw new Error(`File workspace rows overlap: ${JSON.stringify(fileRects)}`);
    }
    await page.screenshot({ path: path.join(output, 'husterm-current-files.png') });
    await page.setViewportSize({ width: 980, height: 640 });
    await page.screenshot({ path: path.join(output, 'husterm-current-files-compact.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#about-button').click();
    await page.waitForSelector('#modal.about-modal');
    await page.screenshot({ path: path.join(output, 'husterm-current-about.png') });
  } finally {
    await application.close();
    fs.rmSync(userData, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
