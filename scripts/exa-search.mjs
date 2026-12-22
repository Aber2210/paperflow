#!/usr/bin/env node
// 英文检索助手（Exa API；密钥从 D:/Code/search.md 读取，不写进仓库、不打印）
//   node scripts/exa-search.mjs search "<query>" [numResults] [--text]
//   node scripts/exa-search.mjs get <maxChars> <url> [url…]      取网页正文（找一手链接、核实事实）
import fs from 'node:fs';
const keyOf = (name) => { try { const m = new RegExp(name + '[^\\n:]*:\\s*\\n?\\s*([A-Za-z0-9_\\-]{16,})', 'i').exec(fs.readFileSync(process.env.SEARCH_KEYS_FILE || 'D:/Code/search.md', 'utf8')); return m?.[1] || null; } catch { return null; } };
const call = async (path, body) => { const key = keyOf('exa'); if (!key) throw new Error('未找到 exa 密钥（' + (process.env.SEARCH_KEYS_FILE || 'D:/Code/search.md') + '）');
  const r = await fetch('https://api.exa.ai' + path, { method: 'POST', signal: AbortSignal.timeout(60000), headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('exa ' + r.status + ' ' + (await r.text()).slice(0, 200)); return r.json(); };
const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'search') { const text = a.includes('--text') ? 400 : 0; const q = a.filter(x => !x.startsWith('--') && !/^\d+$/.test(x)).join(' '); const n = +(a.find(x => /^\d+$/.test(x)) || 6);
  const d = await call('/search', { query: q, numResults: n, type: 'auto', ...(text ? { contents: { text: { maxCharacters: text } } } : {}) });
  for (const x of d.results || []) console.log(`- ${x.title}\n  ${x.url}${x.publishedDate ? '  [' + x.publishedDate.slice(0, 10) + ']' : ''}${text ? '\n  ' + String(x.text || '').replace(/\s+/g, ' ').slice(0, 380) : ''}`);
} else if (cmd === 'get') { const max = +a[0] || 1500; const d = await call('/contents', { ids: a.slice(1), text: { maxCharacters: max } });
  for (const x of d.results || []) console.log(`\n=== ${x.title}\n${x.url}\n${String(x.text || '').replace(/\s+/g, ' ').slice(0, max)}`); for (const s of d.statuses || []) if (s.status !== 'success') console.log('FAIL', s.id, s.status);
} else { console.error('用法：search "<query>" [n] [--text] | get <maxChars> <url…>'); process.exit(2); }
