import fs from 'node:fs';
import { iterChatEvents, normalizeMessage, estimateTokens, MODELS } from '../dsh-plugin/index.js';

const raw = fs.readFileSync('tools/sse-capture.txt');
const stream = new ReadableStream({
  start(controller) {
    for (let i = 0; i < raw.length; i += 4096) controller.enqueue(raw.slice(i, i + 4096));
    controller.close();
  },
});
let reasoning = '';
let text = '';
let done = false;
let evCount = 0;
for await (const ev of iterChatEvents(stream)) {
  evCount++;
  if (ev.reasoning) reasoning += ev.reasoning;
  if (ev.content) text += ev.content;
  if (ev.done) done = true;
  if (ev.error) { console.log('ERROR-EV', ev.error); process.exit(1); }
}
console.log('events=' + evCount, 'done=' + done);
console.log('reasoningChars=' + reasoning.length, 'textChars=' + text.length);
console.log('TEXT', JSON.stringify(text));
console.log('THINK-HEAD', JSON.stringify(reasoning.slice(0, 60)));
console.log('normalize', JSON.stringify(normalizeMessage({ role: 'user', content: 'hi' })));
console.log('estimateTokens(400)=', estimateTokens(400), 'models=', MODELS.map((m) => m.id).join(','));
const ok = done && text.length > 0 && reasoning.length > 0 && evCount > 5;
console.log(ok ? 'PLUGIN-ITER-PASS' : 'PLUGIN-ITER-FAIL');
process.exit(ok ? 0 : 1);
