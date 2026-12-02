// Renders docs/legal/avv-zendori.html to docs/legal/AVV_Zendori.pdf.
//
//   node docs/legal/build-avv.mjs
//
// Uses the Chrome that is installed on this machine (headless, driven over its
// debugging port) — no dependency is added to the repo. Chrome prints the page
// on A4 with the Zendori logo at the top right of every page and the page
// number at the bottom. Another browser binary: CHROME=/path/to/chrome.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const source = path.join(here, 'avv-zendori.html');
const target = path.join(here, 'AVV_Zendori.pdf');
const logo = readFileSync(path.join(repo, 'apps/web/public/brand/logo-onlight.svg'));
const chromePath =
  process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9357;

// Margins of the page in millimetres; header and footer live inside them.
const MARGIN = { top: 30, bottom: 20, side: 24 };
const inch = (mm) => mm / 25.4;

// Header and footer are small documents of their own: no web fonts, explicit
// sizes, and colours only with print-color-adjust.
const headerTemplate = `
  <div style="width: 100%; box-sizing: border-box; padding: 4mm ${MARGIN.side}mm 0; display: flex;
              justify-content: flex-end; -webkit-print-color-adjust: exact;">
    <img src="data:image/svg+xml;base64,${logo.toString('base64')}" style="height: 8.5mm; width: auto;" />
  </div>`;
const footerTemplate = `
  <div style="width: 100%; box-sizing: border-box; padding: 0 ${MARGIN.side}mm 3mm; display: flex;
              justify-content: space-between; font-family: Helvetica, Arial, sans-serif;
              font-size: 7.5pt; color: #5b677a; -webkit-print-color-adjust: exact;">
    <span>Vertrag zur Auftragsverarbeitung · Zendori · Version 1.0</span>
    <span>Seite <span class="pageNumber"></span> von <span class="totalPages"></span></span>
  </div>`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profile = mkdtempSync(path.join(tmpdir(), 'zd-avv-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  // the page loads its fonts from the repo (file://) — allowed for this run only
  '--allow-file-access-from-files',
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  'about:blank',
]);

let exitCode = 0;
try {
  let page = null;
  for (let attempt = 0; attempt < 80 && !page; attempt += 1) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = list.find((entry) => entry.type === 'page') ?? null;
    } catch {
      // not up yet
    }
  }
  if (!page) throw new Error(`Chrome did not start (${chromePath})`);

  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const waiting = new Map();
  socket.addEventListener('message', (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiting.has(data.id)) {
      waiting.get(data.id)(data);
      waiting.delete(data.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, (data) =>
        data.error ? reject(new Error(`${method}: ${data.error.message}`)) : resolve(data.result)
      );
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Page.navigate', { url: pathToFileURL(source).href });
  // loaded, and every font it asks for is there (a missing font would print in a fallback face)
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await sleep(150);
    const { result } = await send('Runtime.evaluate', {
      expression: `document.readyState === 'complete' && document.fonts.status === 'loaded'
        ? JSON.stringify([...document.fonts].map((f) => f.family + ' ' + f.weight + ' ' + f.status))
        : ''`,
      returnByValue: true,
    });
    if (result.value) {
      const fonts = JSON.parse(result.value);
      const missing = fonts.filter((font) => !font.endsWith('loaded'));
      // weights the text never uses stay "unloaded" — only a failed load is a problem
      const failed = missing.filter((font) => font.endsWith('error'));
      if (failed.length > 0) throw new Error(`fonts failed to load: ${failed.join(', ')}`);
      break;
    }
  }

  const { data } = await send('Page.printToPDF', {
    paperWidth: 8.27,
    paperHeight: 11.69,
    marginTop: inch(MARGIN.top),
    marginBottom: inch(MARGIN.bottom),
    marginLeft: inch(MARGIN.side),
    marginRight: inch(MARGIN.side),
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate,
    footerTemplate,
    preferCSSPageSize: false,
  });
  const pdf = Buffer.from(data, 'base64');
  writeFileSync(target, pdf);
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
  console.log(`${path.relative(repo, target)}: ${pages} Seiten, ${Math.round(pdf.length / 1024)} KB`);
  socket.close();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  chrome.kill();
  await sleep(600);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    // Chrome may still hold the folder for a moment; it is in the temp directory
  }
}
process.exit(exitCode);
