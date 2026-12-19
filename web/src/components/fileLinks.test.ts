import { describe, expect, it } from 'vitest';
import { shape } from '../chat/TurnView';
import { linkFileAddresses, rawFile } from './AnswerView';

/** R127: "/api/files/raw?path=…" in backticks was plain text nobody could click. */
const addr = '/api/files/raw?path=chats%2Fabc%2Fmade%2Fslam%20prompt%20(2).md';
describe('R127: files made in a chat', () => {
  it('an address typed as code or bare text becomes a download link with the file name', () => {
    expect(linkFileAddresses(`<p>File: <code>${addr}</code></p>`)).toMatch(/<p>File: <a href="\/api\/files\/raw\?path=[^"]+">📄 slam prompt \(2\)\.md<\/a><\/p>/);
    expect(linkFileAddresses(`<p>File: ${addr}.</p>`)).toMatch(/\(2\)\.md<\/a>\.<\/p>/);
  });
  it('leaves real links and code blocks alone', () => {
    for (const html of [`<a href="${addr}">${addr}</a>`, `<pre><code>${addr}</code></pre>`, '<code>/api/health</code>']) expect(linkFileAddresses(html)).toBe(html);
  });
  it('the answer shows the file from the tool result, whatever the model typed', () => {
    expect(rawFile(addr)).toEqual({ path: 'chats/abc/made/slam prompt (2).md', name: 'slam prompt (2).md' });
    const s = shape([{ type: 'tool', name: 'Making slam prompt.md', status: 'done', link: addr }, { type: 'tool', name: 'x', status: 'done', link: '/?tab=skills' }]);
    expect(s.files.map((f) => f.name)).toEqual(['slam prompt (2).md']);
  });
});
