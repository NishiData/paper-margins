const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const {chromium} = require('playwright');
const {PDFDocument} = require('pdf-lib');

async function main() {
  const extension = path.resolve('extension');
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, ignoreDefaultArgs:['--disable-extensions'], executablePath: process.env.CHROMIUM_PATH,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--extension-install-auto-confirm-for-tests=accept', '--no-sandbox', '--disable-dev-shm-usage']
  });
  let server;
  try {
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const origin = new URL(worker.url()).protocol + '//' + new URL(worker.url()).host;
    const calls = [];
    server = http.createServer(async (req, res) => {
      if (req.headers.origin !== origin || req.url !== '/ask') {res.writeHead(403).end(); return;}
      const headers = {'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Private-Network':'true',
        'Content-Type': 'application/json'};
      if (req.method === 'OPTIONS') {res.writeHead(200, headers).end(); return;}
      let body = ''; for await (const chunk of req) body += chunk;
      calls.push(JSON.parse(body));
      const exhausted = calls.length === 3;
      res.writeHead(exhausted ? 402 : 200, headers).end(JSON.stringify(
        exhausted ? {error:'無料残高不足'} : {answer:'回答' + calls.length}));
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(47831, '127.0.0.1', resolve));
    const page = await ctx.newPage();
    await page.goto(origin + '/reader.html');
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Selected equation');
    await page.locator('#pdf-input').setInputFiles({name:'sample.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())});
    const frame = page.frameLocator('#pdf-viewer');
    await frame.locator('.textLayer span').first().evaluate(el => {
      const r=document.createRange();r.selectNodeContents(el);
      getSelection().removeAllRanges();getSelection().addRange(r);
      el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
    });
    const ask = page.locator('#ask');
    assert.equal(await page.locator('#ask-route').inputValue(), 'chat');
    await page.locator('#ask-route').selectOption('api');
    await page.locator('#question').fill('導出は？');
    await ask.click();
    await page.locator('.turn .answer').filter({hasText:'回答1'}).waitFor({state:'attached', timeout:12000})
      .catch(async err=>{console.error('reader status:', await page.locator('#status').textContent(), 'requests:', calls.length);throw err;});
    assert.equal(calls.length,1);
    assert(calls[0].prompt.includes('Selected equation'));
    assert(!calls[0].pdf);
    await page.getByText('この箇所に追質問',{exact:true}).click();
    await page.locator('#question').fill('続きは？');
    await page.locator('#attach-pdf').check();
    await ask.click();
    await page.waitForFunction(()=>document.querySelectorAll('.turn').length===2);
    assert.equal(await page.locator('.note-card').count(),1);
    assert(calls[1].prompt.includes('回答1'));
    assert(calls[1].pdf.startsWith('data:application/pdf;base64,'));
    await page.locator('#question').fill('下書き');
    await ask.click();
    await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('無料残高不足'));
    assert.equal(await page.locator('#question').inputValue(),'下書き');
    await page.locator('#ask-route').selectOption('chat');
    assert.equal(await ask.textContent(),'ChatGPTで質問する ↗');
    assert.equal(await page.locator('.turn').count(),2);
    assert.equal(calls.length,3);
    console.log('PASS: installed extension sends to loopback, saves and follows up on same note, attaches PDF by choice and preserves draft after quota error.');
  } finally {
    await ctx.close();
    if (server) server.close();
  }
}
main().catch(error=>{console.error(error); process.exitCode=1;});
