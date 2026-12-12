// R60 (v1.0.92): the "Chat files" list in the right panel and the delete-for-good confirm (chat files go, project
// files stay).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatFilesPanel } from './ChatFilesPanel';
import { deleteFolderLine, inChatFolder, inProject, sizeLabel, toProjectToast } from './chatFolder';

const entry = (name: string, size: number, picture = false) => ({ path: `chats/c1/${picture ? '' : 'files/'}${name}`, name, size, modified: '2026-12-12T09:00:00.000Z', picture });

describe('R60: chat files', () => {
  it('lists every file with its size, open, download and delete; pictures as thumbnails', () => {
    const html = renderToStaticMarkup(
      createElement(ChatFilesPanel, { chatId: 'c1', initial: { files: [entry('about-me.md', 2048), entry('picture-1.png', 300_000, true)], count: 2, bytes: 302_048 } }),
    );
    expect(html).toContain('about-me.md');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('2 files · 295.0 KB');
    expect(html).toContain('title="Download"');
    expect(html).toContain('title="Delete from this chat"');
    expect(html).toContain('<img src="/api/files/raw?inline=1&amp;path=chats%2Fc1%2Fpicture-1.png"');
    expect(html).toContain('Files in a project stay.');
    // Copy / Move show once something is ticked.
    expect(html).not.toContain('Move to project');
  });

  it('an empty folder says what it is for', () => {
    const html = renderToStaticMarkup(createElement(ChatFilesPanel, { chatId: 'c1', initial: { files: [], count: 0, bytes: 0 } }));
    expect(html).toMatch(/kept here until the chat is deleted for good/);
  });

  it('the delete confirm says how many chat files go and that project files stay', () => {
    expect(deleteFolderLine(null)).toMatch(/Counting/);
    expect(deleteFolderLine({ count: 0, bytes: 0 })).toBe('It has no chat files. Files in projects stay.');
    expect(deleteFolderLine({ count: 1, bytes: 512 })).toBe('1 chat file (512 B) in its chat folder will be deleted too. Files copied or moved into a project stay.');
    expect(deleteFolderLine({ count: 7, bytes: 3 * 1024 * 1024 }, 3)).toBe('7 chat files (3.0 MB) in their chat folders will be deleted too. Files copied or moved into a project stay.');
  });

  it('which paths go with the chat and which never do', () => {
    expect(inChatFolder('c1', 'chats/c1/files/a.md')).toBe(true);
    expect(inChatFolder('c1', '/chats/c1/picture-1.png')).toBe(true);
    expect(inChatFolder('c1', 'chats/c10/a.md')).toBe(false);
    expect(inProject('projects/p1/index.html')).toBe(true);
    expect(inProject('outputs/x.md')).toBe(false);
    expect(sizeLabel(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('the toast after a move says what went and what stayed', () => {
    const r = { project: { id: 'p', name: 'Site' }, done: [{ from: 'a', to: 'a.md', moved: true }, { from: 'b', to: 'images/b.png', moved: false, kept: 'shown' }], failed: [{ from: 'x', error: 'no file' }], count: 1, bytes: 1 };
    expect(toProjectToast(r, true)).toBe('Moved 2 files into Site · 1 picture also stays in the chat (shown in a message) · 1 failed: no file');
    expect(toProjectToast({ ...r, done: [r.done[0]], failed: [] }, false)).toBe('Copied 1 file into Site');
  });
});
