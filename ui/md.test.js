import test from 'node:test';
import assert from 'node:assert/strict';
import { mdToHtml } from './md.js';

test('renders the common chat markdown and escapes HTML', () => {
  assert.equal(mdToHtml('**bold** and `code`'), '<p><strong>bold</strong> and <code>code</code></p>');
  assert.equal(mdToHtml('# Title'), '<h1>Title</h1>');
  assert.equal(mdToHtml('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(mdToHtml('1. one\n2. two'), '<ol><li>one</li><li>two</li></ol>');
  assert.match(mdToHtml('```\nx=1\n```'), /<pre data-lang=""><code>x=1<\/code><\/pre>/);
  assert.match(mdToHtml('[site](https://x.com)'), /<a href="https:\/\/x.com"[^>]*>site<\/a>/);
  assert.equal(mdToHtml('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'); // escaped, no injection
});

test('renders tables and blockquotes', () => {
  const t = mdToHtml('| A | B |\n|---|---|\n| 1 | 2 |');
  assert.match(t, /<table><thead><tr><th>A<\/th><th>B<\/th><\/tr><\/thead>/);
  assert.match(t, /<tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody>/);
  assert.equal(mdToHtml('> quoted'), '<blockquote>quoted</blockquote>');
  assert.match(mdToHtml('```js\nx=1\n```'), /<pre data-lang="js"><code>x=1<\/code><\/pre>/); // lang captured
});
