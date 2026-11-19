import {makePrompt} from './core.mjs';

export function questionPrompt(note, question) {
  const prompt = makePrompt(note.docTitle, note.anchor, question);
  if (!note.turns.length) return prompt;
  const history = note.turns.map(turn => '質問：' + turn.question + '\n回答：' + turn.answer).join('\n\n');
  return 'この箇所での過去のやり取り：\n' + history + '\n\n今回の質問：\n' + prompt;
}

export async function askInReader({note, question, document, original, pdfBase64}) {
  const page = await document.getPage(note.anchor.page);
  const text = await page.getTextContent();
  const pageText = text.items.map(item => item.str || '').join(' ').slice(0, 32000);
  const body = {prompt: questionPrompt(note, question) + '\n\n該当ページの本文（抜粋）：\n' + pageText};
  if (note.selectionImage) body.image = note.selectionImage.dataUrl;
  if (original) {
    if (original.size > 22 * 1024 ** 2) throw Error('原本が大きすぎます。PDFの添付を外すか、ChatGPT経由に切り替えてください。');
    body.pdf = 'data:application/pdf;base64,' + await pdfBase64(original);
  }
  const response = await fetch('http://127.0.0.1:47831/ask', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    credentials: 'omit', redirect: 'error', cache: 'no-store'
  }).catch(() => {throw Error('APIに接続できません。PCで companion/paper_margins.py を起動し、拡張機能IDを確認してください。');});
  const result = await response.json();
  if (!response.ok || !result.answer) throw Error(result.error || 'APIの回答を取得できませんでした。');
  return result.answer;
}
