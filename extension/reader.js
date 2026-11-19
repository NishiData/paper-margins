import {askInReader, questionPrompt} from './reader-api.mjs';
import {renderExportMath} from './export-math.mjs';
import {readNoteImages} from './note-images.mjs';
import {noteKey,validateNote,mergeTurn} from './core.mjs';
import {StandardPDFReader} from './standard-pdf-reader.mjs';
import {PDFEdits} from './pdf-edits.mjs';
import {exportAnnotatedPDF,loadExportFonts} from './pdf-export.mjs';
const $=id=>document.getElementById(id), V=$('viewport');
let pdf=null,doc=null,pageNumber=1,zoom=1,anchor=null,notes=[],selected=null,openToken=0,mode='text',editSession=null;
let dbPromise=new Promise((resolve,reject)=>{const r=indexedDB.open('paper-margins',1);r.onupgradeneeded=()=>r.result.createObjectStore('papers',{keyPath:'id'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
async function store(op,value) {const db=await dbPromise;return new Promise((resolve,reject)=>{const tx=db.transaction('papers',op==='getAll'||op==='get'?'readonly':'readwrite'),s=tx.objectStore('papers');const r=op==='getAll'?s.getAll():s[op](value);let result;r.onsuccess=()=>result=r.result;tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('保存が中断されました。'));});}
async function updatePaper(id,change){const db=await dbPromise;return new Promise((resolve,reject)=>{const tx=db.transaction('papers','readwrite'),table=tx.objectStore('papers');let next,error;const get=table.get(id);get.onsuccess=()=>{try{if(!get.result)throw Error('PDFが見つかりません。');next=change(get.result);table.put(next);}catch(e){error=e;tx.abort();}};tx.oncomplete=()=>resolve(next);tx.onabort=()=>reject(error||tx.error||Error('PDFを保存できませんでした。'));tx.onerror=()=>reject(error||tx.error);});}
async function savePaperEdits(d,bytes){const expected=d.editVersion||0;const saved=await updatePaper(d.id,current=>{if((current.editVersion||0)!==expected)throw Error('別のタブでこのPDFが更新されています。上書きを防ぐため保存を止めました。このタブを再読み込みしてください。');return {...current,editedBlob:new Blob([bytes],{type:'application/pdf'}),editVersion:expected+1,updatedAt:Date.now()};});Object.assign(d,saved);}
function status(t){$('status').textContent=t;}
function notesVisible(){return getComputedStyle($('notes-panel')).display!=='none';}
function setNotesOpen(open){document.body.classList.toggle('show-notes',open);document.body.classList.toggle('notes-hidden',!open);$('toggle-notes').setAttribute('aria-expanded',String(open));}
function syncShelfButton(){const open=getComputedStyle($('papers-panel')).display!=='none';$('toggle-shelf').setAttribute('aria-expanded',String(open));}
function setShelfOpen(open){document.body.classList.toggle('shelf-open',open);document.body.classList.toggle('shelf-hidden',!open);try{localStorage.setItem('pm:shelf-open',String(open));}catch{}syncShelfButton();}
try{const saved=localStorage.getItem('pm:shelf-open');if(saved!==null)setShelfOpen(saved==='true');}catch{}
syncShelfButton();window.addEventListener('resize',syncShelfButton);
bind('toggle-shelf',()=>setShelfOpen(getComputedStyle($('papers-panel')).display==='none'));
bind('close-shelf',()=>{setShelfOpen(false);$('toggle-shelf').focus();});
function closeNotes(){setNotesOpen(false);$('toggle-notes').focus();}

async function send(m){const r=await chrome.runtime.sendMessage(m);if(r?.error)throw Error(r.error);return r;}
function guarded(fn){return (...a)=>Promise.resolve().then(()=>fn(...a)).catch(e=>{console.error(e);status(e.message||'操作に失敗しました。');});}
function bind(id,fn,event='click'){$(id).addEventListener(event,guarded(fn));}
function download(data,name,type){const u=URL.createObjectURL(data instanceof Blob?data:new Blob([data],{type}));const a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),10000);}
function paperURL(id){const url=new URL('reader.html',location.href);url.searchParams.set('paper',id);return url.href;}
async function openPaperTab(d){await send({type:'OPEN_PAPER_TAB',docId:d.id});}
async function refreshShelf(){const papers=await store('getAll');$('papers').replaceChildren();for(const d of papers.sort((a,b)=>b.updatedAt-a.updatedAt)){
 const row=document.createElement('div');row.className='paper-row';
 const link=document.createElement('a');link.className='paper-entry'+(d.id===doc?.id?' selected':'');link.href=paperURL(d.id);link.textContent=d.name;
 const meta=document.createElement('small');meta.textContent=`${d.pages||'—'}ページ · ${new Date(d.updatedAt).toLocaleDateString('ja-JP')}`;link.append(meta);
 link.addEventListener('click',event=>{if(event.button||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;event.preventDefault();guarded(()=>openPaper(d))();});
 const next=document.createElement('a');next.className='paper-new-tab';next.href=paperURL(d.id);next.target='_blank';next.rel='noopener';next.textContent='↗';next.title='新しいタブで開く';next.setAttribute('aria-label',d.name+'を新しいタブで開く');row.append(link,next);$('papers').append(row);
}}
const reader=new StandardPDFReader(V,$('pages'),{onSelect:a=>{if(doc)showSelection({...a,docId:doc.id});},onPage:n=>{pageNumber=n;$('page-number').value=n;},onError:e=>status(e.message||'PDFを表示できませんでした。'),onDirty:()=>editSession?.changed(),onMode:m=>setMode(m),onEscape:()=>{if(notesVisible())closeNotes();},onFile:f=>guarded(()=>importPDF(f))(),onDownload:()=>guarded(exportPDF)()});
const selectionImages=new WeakMap();
async function selectionImage(a){
 if(!selectionImages.has(a)){
  const pending=(async()=>{const blob=await reader.crop(a);return {dataUrl:'data:image/png;base64,'+await blobBase64(blob),name:`paper-selection-p${a.page}-${crypto.randomUUID().slice(0,8)}.png`};})();
  selectionImages.set(a,pending);pending.catch(()=>selectionImages.delete(a));
 }
 return selectionImages.get(a);
}
let openQueue=Promise.resolve();
function openPaper(d){const next=openQueue.catch(()=>{}).then(async()=>{if(doc?.id===d.id&&reader.pdf&&!editSession?.dirty)return;await loadPaper(await store('get',d.id)||d);});openQueue=next;return next;}
async function loadPaper(d){
 await editSession?.flush();editSession=null;status('PDFを読み込んでいます…');++openToken;await reader.close();pdf=null;
 const data=new Uint8Array(await (d.editedBlob||d.blob).arrayBuffer());
 pdf=await reader.load(data);doc=d;pageNumber=1;zoom=1;anchor=null;selected=null;notes=[];
 editSession=new PDFEdits({read:()=>reader.bytes(),write:bytes=>savePaperEdits(d,bytes),onState:(state,error)=>{$('edit-status').textContent={pending:'書き込み：未保存',saving:'書き込み：保存中…',saved:'書き込み：保存済み',error:'書き込み：保存失敗（保存ボタンで再試行）'}[state];if(error)status(error.message||'書き込みを保存できませんでした。');}});
 $('edit-status').textContent=d.editedBlob?'書き込み：保存済み':'';$('save-edits').disabled=false;
 $('zoom-value').textContent='100%';$('selection-panel').hidden=true;$('attach-pdf').checked=false;doc.pages=pdf.numPages;await updatePaper(doc.id,current=>({...current,pages:doc.pages}));history.replaceState(null,'',paperURL(doc.id));document.title=doc.name+' · Paper Margins';$('doc-title').textContent=d.name;$('page-count').textContent=pdf.numPages;$('page-number').max=pdf.numPages;$('welcome').hidden=true;$('export-pdf').disabled=false;await reader.open();setMode('text');await refreshNotes();await refreshShelf();status('文章を選んで質問、または「ペン」で書き込めます。');}
async function importPDF(f,{newTab=!!doc}={}){if(!f)return;const bytes=await f.arrayBuffer();if(new TextDecoder().decode(bytes.slice(0,1024)).indexOf('%PDF-')<0)throw Error('PDFファイルを選んでください。');const id=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');let d=await store('get',id);if(!d){d={id,name:f.name,blob:new Blob([bytes],{type:'application/pdf'}),updatedAt:Date.now()};await store('put',d);}if(newTab){await openPaperTab(d);await refreshShelf();status('PDFを新しいタブで開きました。');}else await openPaper(d);}
async function renderPage(){if(!pdf)return;await reader.layout(zoom);$('zoom-value').textContent=Math.round(zoom*100)+'%';}
function drawMarks(){reader.setNotes(notes,selected,selectNote);}
function showSelection(a, existingImage=null){anchor=a;reader.pinnedPage=a.page;selected=null;$('selection-panel').hidden=false;$('selection-page').textContent=`P. ${a.page} / ${a.kind==='area'?'数式・図の範囲':'選択した文章'}`;$('selection-excerpt').textContent=a.kind==='area'?'画像を作成しています…':a.excerpt||'選択した本文';const preview=$('selection-preview');preview.hidden=true;preview.removeAttribute('src');if(a.kind==='area')(existingImage?Promise.resolve(existingImage):selectionImage(a)).then(image=>{if(anchor!==a||doc?.id!==a.docId)return;preview.src=image.dataUrl;preview.hidden=false;$('selection-excerpt').textContent='数式・図は文字に変換せず、画像のまま保存・添付します。';}).catch(e=>{if(anchor===a){$('selection-excerpt').textContent='画像を作成できませんでした。範囲を選び直してください。';status(e.message);}});$('crop-download').hidden=a.kind!=='area';setNotesOpen(true);drawMarks();renderNotes();}
function setMode(m){mode=m;document.body.dataset.mode=m;reader.setMode(m);for(const [id,value] of [['text-mode','text'],['area-mode','area'],['ink-mode','ink'],['erase-mode','erase']]){$(id).classList.toggle('active',m===value);$(id).setAttribute('aria-pressed',String(m===value));}$('reading-hint').textContent=m==='text'?'文章を選択して質問できます。検索・目次はPDFビューア内にあります。':m==='area'?'数式や図をドラッグして囲んでください。':m==='erase'?'消したい手書きの線をクリックしてください。線全体を削除し、自動保存します。':'PDFに直接書き込めます。色・太さはビューアのペン設定で変更できます。';}
async function refreshNotes(){const all=await chrome.storage.local.get(null);notes=Object.entries(all).filter(([k,n])=>k.startsWith('pm:note:')&&n.anchor.docId===doc?.id).map(([,n])=>n).sort((a,b)=>b.updatedAt-a.updatedAt);renderNotes();drawMarks();}
function safeURL(u){try{const x=new URL(u);return x.protocol==='https:'&&['chatgpt.com','chat.openai.com'].includes(x.hostname)?x.href:null;}catch{return null;}}
function noteImages(n){
 const section=document.createElement('section');section.className='note-images';section.setAttribute('aria-label','添付画像');
 for(const image of n.attachments||[]){
  const figure=document.createElement('figure'),img=document.createElement('img'),caption=document.createElement('figcaption');img.src=image.dataUrl;img.alt=image.name;img.loading='lazy';
  const link=document.createElement('a');link.href=image.dataUrl;link.download=image.name;link.textContent=image.name;link.title='画像をダウンロード';
  const remove=document.createElement('button');remove.textContent='画像を削除';remove.type='button';remove.onclick=guarded(async()=>{await send({type:'REMOVE_NOTE_IMAGE',id:n.id,imageId:image.id});await refreshNotes();status('添付画像を削除しました。');});
  caption.append(link,remove);figure.append(img,caption);section.append(figure);
 }
 const input=document.createElement('input');input.type='file';input.multiple=true;input.accept='image/png,image/jpeg,image/webp,image/gif';input.hidden=true;input.setAttribute('aria-label','注釈に添付する画像ファイル');
 const add=document.createElement('button');add.type='button';add.className='add-note-images';add.textContent='＋ 画像を添付';add.title='PNG・JPEG・WebP・GIF（1枚20MB以下、注釈ごとに10枚まで）';add.onclick=()=>input.click();
 input.onchange=guarded(async()=>{const files=Array.from(input.files);input.value='';if(!files.length)return;add.disabled=true;try{status('画像を保存しています…');const images=await readNoteImages(files);await send({type:'ADD_NOTE_IMAGES',id:n.id,images});await refreshNotes();status('画像を注釈に保存しました。');}finally{add.disabled=false;}});
 section.append(add,input);return section;
}
function renderNotes(){const q=$('search').value.trim().toLowerCase();$('note-count').textContent=notes.length;$('note-list').replaceChildren();const list=notes.filter(n=>JSON.stringify([n.title,n.anchor.excerpt,n.tags,n.turns]).toLowerCase().includes(q));if(!list.length){const e=document.createElement('div');e.className='empty-note';e.textContent=q?'該当する注釈はありません。':'まだ注釈はありません。\nPDFの気になる箇所を選んでください。';$('note-list').append(e);return;}
 for(const n of list){const card=document.createElement('article');card.className='note-card'+(selected===n.id?' selected':'');card.id='card-'+n.id;const top=document.createElement('div');top.className='note-heading';const b=document.createElement('button');b.textContent=n.title;b.onclick=guarded(()=>selectNote(n));top.append(b);const meta=document.createElement('div');meta.className='note-meta';meta.textContent=`P. ${n.anchor.page} · ${n.turns.length}件の会話`;card.append(top,meta);card.append(noteImages(n));
 const tags=document.createElement('input');tags.className='tags';tags.placeholder='タグ：群論, 導出, 要復習';tags.setAttribute('aria-label','注釈のタグ');tags.value=n.tags.join(', ');tags.onchange=guarded(async()=>{await send({type:'EDIT_NOTE',id:n.id,tags:tags.value.split(/[,、]/).map(s=>s.trim()).filter(Boolean).slice(0,30)});});card.append(tags);
 if(n.selectionImage){const img=document.createElement('img');img.className='selection-image';img.src=n.selectionImage.dataUrl;img.alt='質問した数式・図の選択画像';card.append(img);}if(n.anchor.excerpt&&!(n.anchor.kind==='area'&&n.selectionImage)){const quote=document.createElement('blockquote');quote.textContent=n.anchor.excerpt;card.append(quote);}for(const t of n.turns){const details=document.createElement('details');details.className='turn';details.open=selected===n.id;const summary=document.createElement('summary');summary.textContent=t.question;const answer=document.createElement('div');answer.className='answer';answer.textContent=t.answer;details.append(summary,answer);const url=safeURL(t.url);if(url){const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener';link.textContent='ChatGPTの元の会話 ↗';details.append(link);}card.append(details);if(window.renderMathInElement)renderMathInElement(answer,{delimiters:[{left:'$$',right:'$$',display:true},{left:'\\[',right:'\\]',display:true},{left:'\\(',right:'\\)',display:false},{left:'$',right:'$',display:false}],throwOnError:false,trust:false});}
 const foot=document.createElement('div');foot.className='note-footer';const add=document.createElement('button');add.textContent='＋ 会話を貼り付け';add.onclick=()=>{anchor=n.anchor;selected=n.id;openManual();};const del=document.createElement('button');del.textContent='削除';del.onclick=guarded(async()=>{if(confirm('この注釈と会話を削除しますか？'))await send({type:'DELETE_NOTE',id:n.id});});const follow=document.createElement('button');follow.textContent='この箇所に追質問';
 follow.onclick=guarded(async()=>{
  await selectNote(n);
  showSelection(n.anchor,n.selectionImage);selected=n.id;
  $('question').value='';$('question').focus();renderNotes();
 });
 foot.append(follow,add,del);card.append(foot);$('note-list').append(card);}}
async function selectNote(n,{navigate=true}={}){selected=n.id;anchor=n.anchor;reader.pinnedPage=n.anchor.page;$('selection-panel').hidden=true;setNotesOpen(true);if(navigate)await reader.jumpToAnchor(n.anchor);drawMarks();renderNotes();$('card-'+n.id)?.scrollIntoView({block:'nearest'});}
async function showConnectedNote(docId,noteId){
 await openQueue;
 if(doc?.id!==docId)return {ok:false};
 await refreshNotes();
 const note=notes.find(n=>n.id===noteId&&n.anchor.docId===docId);
 if(!note||doc?.id!==docId)return {ok:false};
 $('search').value='';
 await selectNote(note);
 if(!note.turns.length)status('この注釈にはまだ会話が保存されていません。');
 return {ok:true};
}
function newNote(){return {id:crypto.randomUUID(),anchor,docTitle:doc.name,title:$('question').value.trim().slice(0,90)||anchor.excerpt?.slice(0,70)||`P. ${anchor.page}の注釈`,tags:[],turns:[],createdAt:Date.now(),updatedAt:Date.now()};}
const route=$('ask-route');
function syncRoute(){
 const api=route.value==='api';
 $('ask').textContent=api?'PDF内で質問する':'ChatGPTで質問する ↗';
 $('ask-hint').textContent=api?'選択箇所・該当ページの本文・この注釈の会話をOpenAI APIに送ります。':'別窓で左右に表示。送信はChatGPTで行います。';
 $('api-help').hidden=!api;
 if(api)$('api-help').textContent='PCで companion/paper_margins.py を起動してください。拡張機能ID：'+chrome.runtime.id;
}
if(localStorage.getItem('pm:ask-route')==='api')route.value='api';
syncRoute();
route.addEventListener('change',()=>{localStorage.setItem('pm:ask-route',route.value);syncRoute();});
let sending=false;
bind('ask',async()=>{
 if(sending)return;
 if(!anchor)throw Error('PDFの対象箇所を選んでください。');
 const question=$('question').value.trim();
 if(!question){$('question').focus();throw Error('質問を入力してください。');}
 const api=route.value==='api', attachPDF=$('attach-pdf').checked;
 const source=doc, documentPDF=pdf, sourceAnchor=anchor, existingId=selected, fresh=newNote();
 sending=true;$('ask').disabled=true;route.disabled=true;
 try{
  if(api&&!await chrome.permissions.request({origins:['http://127.0.0.1/*']}))throw Error('このPCへの接続が許可されていません。ChatGPT経由も選べます。');
  const note=existingId?(await chrome.storage.local.get(noteKey(existingId)))[noteKey(existingId)]:fresh;
  if(!note)throw Error('注釈が削除されています。');
  if(note.anchor.kind==='area'&&!note.selectionImage)note.selectionImage=await selectionImage(sourceAnchor);
  if(doc!==source||anchor!==sourceAnchor)throw Error('対象箇所が変わりました。もう一度選んでください。');
  if(api){
   status('OpenAI APIに質問しています…');
   const answer=await askInReader({note,question,document:documentPDF,original:attachPDF?source.blob:null,pdfBase64:blobBase64});
   const turn={id:crypto.randomUUID(),question,answer,createdAt:Date.now(),url:''};
   await send({type:'ADD_MANUAL_TURN',note,turn,requireExisting:!!existingId});
   if(doc===source&&anchor===sourceAnchor){
    selected=note.id;
    if($('question').value.trim()===question)$('question').value='';
    $('attach-pdf').checked=false;
    await refreshNotes();setNotesOpen(true);
    status('回答をこの箇所に保存しました。同じ欄から追質問できます。');
   }
   return;
  }
  const width=screen.availWidth,height=screen.availHeight,rw=Math.round(width*.55);
  const bounds=width>=1100?{left:screen.availLeft||0,top:screen.availTop||0,height,readerWidth:rw,chatWidth:width-rw}:null;
  const prompt=questionPrompt(note,question)+(attachPDF?'\n\n元のPDF本体も添付します。前後の定義・議論は添付PDFを参照してください。PDFを確認できない場合は推測せず、その点を明示してください。':'');
  await send({type:'BIND_CHAT',note,prompt,attachPDF,bounds,requireExisting:!!existingId});
  selected=note.id;$('attach-pdf').checked=false;$('selection-panel').hidden=true;
  document.body.classList.add('compact');syncShelfButton();setNotesOpen(false);
  await refreshNotes();await renderPage();status('ChatGPTで質問を確認して送信してください。');
 }finally{sending=false;$('ask').disabled=false;route.disabled=false;}
});
function openManual(){if(!anchor){status('PDFの対象箇所を選んでください。');return;}$('manual-question').value=$('question').value;$('manual-answer').value='';$('manual-dialog').showModal();}
bind('manual-add',openManual);bind('cancel-manual',()=>$('manual-dialog').close());bind('save-manual',async()=>{const q=$('manual-question').value.trim(),a=$('manual-answer').value.trim();if(!q||!a)throw Error('質問と回答を入力してください。');const key=selected?noteKey(selected):null;const n=key?(await chrome.storage.local.get(key))[key]:newNote();if(!n)throw Error('注釈が見つかりません。');if(n.anchor.kind==='area'&&!n.selectionImage)n.selectionImage=await selectionImage(n.anchor);n.title=n.turns.length?n.title:q.slice(0,90);const updated=mergeTurn(n,{id:crypto.randomUUID(),question:q,answer:a,createdAt:Date.now(),url:''});await send({type:'ADD_MANUAL_TURN',note:n,turn:updated.turns.at(-1)});selected=n.id;$('manual-dialog').close();await refreshNotes();status('注釈を保存しました。');});
bind('crop-download',async()=>{if(!anchor||anchor.kind!=='area')return;download(await reader.crop(anchor),`page-${anchor.page}-selection.png`,'image/png');});
bind('upload',()=>$('pdf-input').click());bind('welcome-upload',()=>$('pdf-input').click());bind('pdf-input',async e=>{const files=Array.from(e.target.files);e.target.value='';for(const file of files)await importPDF(file);},'change');bind('text-mode',()=>setMode('text'));bind('area-mode',()=>setMode('area'));bind('ink-mode',()=>setMode('ink'));bind('erase-mode',()=>setMode('erase'));bind('undo-edit',()=>reader.undoEdit());bind('save-edits',async()=>{if(!editSession)return;editSession.changed();await editSession.flush();status('書き込みを保存しました。');});
async function go(n){if(!pdf)return;anchor=null;reader.pinnedPage=null;$('selection-panel').hidden=true;await reader.jump(n);}
bind('prev',()=>go(pageNumber-1));bind('next',()=>go(pageNumber+1));bind('page-number',e=>go(Number(e.target.value)||1),'change');bind('zoom-in',async()=>{zoom=Math.min(3,zoom+.15);await renderPage();});bind('zoom-out',async()=>{zoom=Math.max(.35,zoom-.15);await renderPage();});bind('search',renderNotes,'input');bind('toggle-notes',()=>setNotesOpen(!notesVisible()));bind('close-notes',closeNotes);document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!document.querySelector('dialog[open]')&&notesVisible()){e.preventDefault();closeNotes();}});$('toggle-notes').setAttribute('aria-expanded',String(notesVisible()));bind('help',()=>$('help-dialog').showModal());bind('close-help',()=>$('help-dialog').close());
async function blobBase64(blob){return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(r.error);r.readAsDataURL(blob);});}
bind('backup',async()=>{await editSession?.flush();status('バックアップを作成中…');const all=await chrome.storage.local.get(null),data=Object.entries(all).filter(([k])=>k.startsWith('pm:note:')).map(([,n])=>n);const papers=await store('getAll');const saved=[];for(const d of papers)saved.push({id:d.id,name:d.name,pages:d.pages,updatedAt:d.updatedAt,pdf:await blobBase64(d.blob),...(d.editedBlob?{editedPdf:await blobBase64(d.editedBlob)}:{})});download(JSON.stringify({format:'paper-margins',version:1,notes:data,papers:saved},null,2),'paper-margins-backup.json','application/json');status('バックアップを書き出しました。');});
bind('restore',()=>$('restore-input').click());bind('restore-input',async e=>{const f=e.target.files[0];if(!f)return;const b=JSON.parse(await f.text());if(b.format!=='paper-margins'||b.version!==1||!Array.isArray(b.notes)||!Array.isArray(b.papers))throw Error('Paper Marginsのバックアップを選んでください。');const ns=b.notes.map(validateNote),ps=[];for(const d of b.papers){if(typeof d.pdf!=='string'||typeof d.name!=='string')throw Error('PDFデータが不正です。');const bytes=Uint8Array.from(atob(d.pdf),c=>c.charCodeAt(0));const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');if(hash!==d.id)throw Error('PDFデータの整合性を確認できません。');if(d.editedPdf!==undefined&&(typeof d.editedPdf!=='string'||!atob(d.editedPdf).slice(0,1024).includes('%PDF-')))throw Error('書き込み付きPDFデータが不正です。');ps.push({...d,pdf:undefined,editedPdf:undefined,blob:new Blob([bytes],{type:'application/pdf'}),...(d.editedPdf?{editedBlob:new Blob([Uint8Array.from(atob(d.editedPdf),c=>c.charCodeAt(0))],{type:'application/pdf'})}:{})});}for(const d of ps)await store('put',d);await send({type:'IMPORT_NOTES',notes:ns});e.target.value='';await refreshShelf();await refreshNotes();status(`${ns.length}件の注釈を復元しました。`);},'change');
async function exportPDF(){if(!doc)return;const button=$('export-pdf');button.disabled=true;try{
 await editSession?.flush();await refreshNotes();status('書き込みと会話の全文をPDFへ書き出しています…');const source=await reader.bytes();
 const bytes=notes.length?await exportAnnotatedPDF(source,notes,{PDFLib,fontkit:window.fontkit,fontBytes:await loadExportFonts(),title:doc.name,renderMath:renderExportMath,onProgress:(done,total)=>status(`注釈と会話を書き出しています… ${done} / ${total}`)}):source;
 download(bytes,doc.name.replace(/\.pdf$/i,'')+'-annotated.pdf','application/pdf');status(notes.length?'書き込みと質問・回答の全文を出力しました。本文の緑の番号から会話へ移動できます。':'書き込みを含むPDFを出力しました。');
 }finally{button.disabled=false;}}
bind('export-pdf',exportPDF);
window.addEventListener('beforeunload',event=>{if(editSession?.dirty){event.preventDefault();event.returnValue='';}});
document.addEventListener('visibilitychange',()=>{if(document.hidden)guarded(()=>editSession?.flush())();});
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&Object.keys(changes).some(k=>k.startsWith('pm:note:')))guarded(refreshNotes)();});
chrome.runtime.onMessage?.addListener((message,sender,respond)=>{
 if(message.type!=='SHOW_NOTE')return;
 showConnectedNote(message.docId,message.noteId).then(respond,()=>respond({ok:false}));
 return true;
});
window.addEventListener('focus',guarded(refreshShelf));
let resizeTimer;new ResizeObserver(()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(guarded(renderPage),150);}).observe(V);
guarded(async()=>{
 await refreshShelf();
 const params=new URL(location.href).searchParams,id=params.get('paper'),noteId=params.get('note');
 if(!id)return;
 if(!/^[a-f0-9]{64}$/.test(id))throw Error('PDFの指定が不正です。');
 const saved=await store('get',id);if(!saved)throw Error('PDFが見つかりません。「PDFを開く」から読み込んでください。');
 await openPaper(saved);
 if(noteId&&!(await showConnectedNote(id,noteId)).ok)status('対象の注釈が見つかりません。');
})();
