import {test} from 'node:test';
import assert from 'node:assert/strict';
import {askInReader} from '../extension/reader-api.mjs';

const note={docTitle:'Test',anchor:{kind:'text',page:2,excerpt:'target'},turns:[]};
const document={getPage:async n=>{assert.equal(n,2);return {getTextContent:async()=>({items:[{str:'page context'}]})};}};
test('PDF内の質問が本文・追質問を送り、明示したときだけ原本を添付する', async t=>{
 const calls=[];
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
  assert.equal(url,'http://127.0.0.1:47831/ask');
  calls.push(JSON.parse(opts.body));
  return Response.json({answer:'回答'});
 });
 const args={note,document,question:'質問',pdfBase64:async()=>'AAAA'};
 assert.equal(await askInReader(args),'回答');
 assert.match(calls[0].prompt,/page context/);
 assert.equal(calls[0].pdf,undefined);
 const follow={...note,turns:[{question:'質問',answer:'以前の回答'}],selectionImage:{dataUrl:'data:image/png;base64,AAAA'}};
 await askInReader({...args,note:follow,original:new Blob(['%PDF'])});
 assert.match(calls[1].prompt,/以前の回答/);
 assert.equal(calls[1].pdf,'data:application/pdf;base64,AAAA');
 assert.equal(calls[1].image,follow.selectionImage.dataUrl);
});
test('利用枠不足を画面に返して再送しない', async t=>{
 const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({error:'無料残高不足'},{status:402}));
 await assert.rejects(askInReader({note,document,question:'未送信の質問'}),/無料残高不足/);
 assert.equal(fetch.mock.callCount(),1);
});
