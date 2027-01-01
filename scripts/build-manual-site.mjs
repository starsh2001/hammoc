import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { renderLandingPage } from './landing-pages.mjs';
import { methodologyPages, renderMethodologyPage } from './methodology-pages.mjs';
import localizeReferenceShell from './localize-reference-shell.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'docs/manual-site');
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const escape = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plain = (node) => typeof node === 'string' ? node : Array.isArray(node) ? node.map(plain).join('') : node?.props ? plain(node.props.children) : '';
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');

// Width and height let the browser reserve each lazy image's box before it loads;
// without them, images loading during a smooth TOC jump push the target heading away.
async function imageSizes(source) {
  const sizes = new Map();
  for (const [, src] of source.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) {
    const handle = await fs.open(path.join(dir, src), 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(24), 0, 24, 0);
      if (bytesRead < 24 || buffer.toString('latin1', 1, 4) !== 'PNG' || buffer.toString('latin1', 12, 16) !== 'IHDR') {
        throw new Error(`${src}: manual images must be PNG files`);
      }
      sizes.set(src, { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });
    } finally {
      await handle.close();
    }
  }
  return sizes;
}

// A closing ** right after punctuation and before a letter (e.g. **없음(None)**으로) is not
// right-flanking in CommonMark, so it ships as literal asterisks. Fail the build instead.
function assertNoLiteralEmphasis(html, name) {
  const text = html.replace(/<(pre|code)\b[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '');
  const hits = [...text.matchAll(/.{0,30}\*\*.{0,30}/g)].map(([hit]) => `  ${hit}`);
  if (hits.length) throw new Error(`${name}: ${hits.length} unrendered "**" (move the closing ** before the punctuation or the parenthetical):\n${hits.join('\n')}`);
}

function render(source, sizes) {
  const headings = [];
  const used = new Map();
  const components = {};
  for (const level of [1, 2, 3, 4, 5, 6]) {
    components[`h${level}`] = ({ children }) => {
      const title = plain(children);
      const base = slug(title);
      const count = used.get(base) ?? 0;
      used.set(base, count + 1);
      const id = base + (count ? `-${count}` : '');
      if (level === 2) headings.push({ title, id });
      return React.createElement(`h${level}`, { id, tabIndex: -1 }, children);
    };
  }
  components.table = ({ children }) => React.createElement('div', { className: 'table-scroll', tabIndex: 0, role: 'region', 'aria-label': '가로 스크롤 표' }, React.createElement('table', null, children));
  components.img = ({ src, alt }) => {
    const size = sizes.get(src);
    if (!size) throw new Error(`${src}: image size was not read — write images as ![alt](assets/name.png)`);
    return React.createElement('img', { src, alt, ...size, loading: 'lazy', decoding: 'async' });
  };
  components.a = ({ href, children }) => React.createElement('a', { href, ...(href?.startsWith('https://') ? { target: '_blank', rel: 'noreferrer' } : {}) }, children);
  const rendered = renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfm], components }, source));
  const html = rendered.replace(/(<h2\b[^>]*>[\s\S]*?<\/h2>)([\s\S]*?)(?=<h2\b|$)/g, (_, heading, body) => {
    const entries = [...body.matchAll(/<h3\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/h3>/g)];
    if (entries.length < 3) return heading + body;
    const links = entries.map(([, id, title]) => `<a href="#${id}">${title}</a>`).join('');
    return `${heading}<details class="chapter-outline"><summary>이 장의 상세 목차 · ${entries.length}개 항목</summary><div>${links}</div></details>${body}`;
  });
  return { html, headings };
}

function page({ html, headings }, reference) {
  const nav = headings.map(({ title, id }) => `<a href="#${escape(id)}">${escape(title)}</a>`).join('');
  const title = reference ? '전체 기능 레퍼런스' : '<em>Hammoc</em><br>상세 사용 가이드.';
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="description" content="Hammoc 한국어 매뉴얼. 설치부터 Claude·Codex 채팅, 보드, 스크립트 자동화와 백업까지 실제 화면으로 알아보세요."><title>${reference ? '전체 레퍼런스' : '사용자 가이드'} · Hammoc</title><link rel="icon" href="assets/favicon.png"><link rel="stylesheet" href="styles.css"><script src="app.js" defer></script></head>
<body>
<a class="skip" href="#content">본문으로 건너뛰기</a>
<header class="topbar"><a class="brand" href="index.html"><img src="assets/favicon.png" alt="" width="30" height="30"><strong>Hammoc</strong><span>사용자 매뉴얼</span></a><div class="top-actions"><a class="switch-link" href="${reference ? 'index.html' : 'reference.html'}">${reference ? '한국어 가이드' : '전체 레퍼런스 ↗'}</a><button id="theme" aria-label="어두운 테마로 전환" title="테마 전환">◐</button><button id="menu" aria-controls="sidebar" aria-expanded="false">목차</button></div></header>
<div class="layout"><aside id="sidebar"><div class="sidebar-title">${reference ? 'REFERENCE' : 'THE HANDBOOK'} <span>v${escape(version)}</span></div><label for="search">매뉴얼 검색</label><div class="search-wrap"><span aria-hidden="true">⌕</span><input id="search" type="search" placeholder="기능이나 궁금한 점 검색" autocomplete="off"><kbd>/</kbd></div><p id="search-status" role="status" aria-live="polite"></p><nav aria-label="매뉴얼 목차">${nav}</nav><div class="sidebar-foot">내 컴퓨터의 워크스페이스.<br>브라우저에서 이어가는 개발.<a href="${reference ? 'index.html' : 'reference.html'}">${reference ? '한국어 가이드로 돌아가기 →' : '17개 장의 전체 원문 보기 →'}</a></div></aside>
<main id="content" tabindex="-1"><div class="hero"><div class="eyebrow"><span></span> ${reference ? 'COMPLETE REFERENCE' : 'KICK BACK. TAP. SHIP.'}</div><h1>${title}</h1><p>${reference ? '기존 영문 매뉴얼의 모든 장과 세부 옵션을 수록했습니다. 일상적인 사용 흐름은 한국어 가이드에서 시작하세요.' : 'AI에게 작업을 맡기고, 과정을 이해하고, 결과를 확인하세요.<br>설치부터 일상적인 개발과 자동화까지, 실제 화면으로 안내합니다.'}</p><div class="hero-actions"><a class="primary" href="#${escape(headings[reference ? 0 : 1].id)}">${reference ? '레퍼런스 읽기' : '처음 시작하기'} <span>→</span></a><a href="${reference ? 'index.html' : '#11-스크립트-러너로-자동화하기'}">${reference ? '한국어 가이드' : '자동화 알아보기'} ↗</a></div><div class="hero-meta"><span>Hammoc ${escape(version)}</span><span>${reference ? '17개 장 · 영문 원문' : '16개 장 · 한국어 사용 가이드'}</span><span>2026.12.11 기준</span></div></div>
${reference ? '<div class="notice">이 페이지는 저장소의 영문 원문을 그대로 렌더링한 레퍼런스입니다. 엔진·실행 환경에 따라 지원 범위가 다릅니다. 특히 파일 rewind는 이 가이드에서 공통 지원 기능으로 안내하지 않습니다.</div>' : '<div class="quick-cards"><a href="#04-첫-작업을-맡기는-방법"><span>01 / START</span><strong>첫 작업 맡기기</strong><p>엔진 선택부터 결과 확인까지</p><b>↗</b></a><a href="#09-보드로-작업-관리하기"><span>02 / ORGANIZE</span><strong>작업 흐름 관리하기</strong><p>이슈·스토리·QA를 한눈에</p><b>↗</b></a><a href="#11-스크립트-러너로-자동화하기"><span>03 / AUTOMATE</span><strong>반복 작업 자동화하기</strong><p>체인에서 스크립트 러너까지</p><b>↗</b></a></div>'}
<div id="search-results" hidden></div><article class="prose" ${reference ? 'lang="en"' : ''}>${html}</article><footer><strong>Hammoc</strong><p>이해하고, 맡기고, 확인하는 개발.</p><span>${reference ? '출처: docs/MANUAL.md · 생성: scripts/build-manual-site.mjs' : '스크린샷: 실제 Hammoc 실행 화면 · 설명: 저장소 현행 매뉴얼 기준'}</span><button id="print">인쇄 / PDF 저장</button><a href="#content">맨 위로 ↑</a></footer></main>
<aside class="reading"><span>READING GUIDE</span><p id="current-section">${reference ? '전체 레퍼런스' : '시작하기 전에'}</p><div class="progress-track"><div id="progress"></div></div><small>목차에서 원하는 장으로<br>바로 이동할 수 있습니다.</small><a href="${reference ? 'index.html' : 'reference.html'}">${reference ? '한국어 가이드 →' : '자세한 옵션 찾기 →'}</a><p class="tip">${reference ? '검색은 이 페이지의 전체 원문을 대상으로 합니다.' : '사진을 누르면 확대됩니다. 검색은 이 페이지 전체를 대상으로 합니다.'}</p></aside></div>
<dialog id="manual-image-lightbox" aria-label="스크린샷 확대"><button id="close-image" autofocus>닫기 ✕</button><img alt=""><p></p></dialog>
</body></html>`;
}

// Keep the English copy identical to the repository policy, even without JS on the site.
async function syncPrivacyPage() {
  const file = path.join(dir, 'home/privacy.html');
  const html = await fs.readFile(file, 'utf8');
  const source = await fs.readFile(path.join(root, 'PRIVACY.md'), 'utf8');
  const region = /<!-- English policy from PRIVACY\.md -->[\s\S]*?<!-- End of English policy -->/;
  if (!region.test(html)) throw new Error('Missing English policy markers in home/privacy.html');
  const components = {
    h1: ({ children }) => React.createElement('h1', { id: 'en-title', className: 'title' }, children),
  };
  const body = renderToStaticMarkup(React.createElement(Markdown, { components, remarkPlugins: [remarkGfm] }, source));
  const updated = html.replace(region, () => [
    '<!-- English policy from PRIVACY.md -->', body, '<!-- End of English policy -->'
  ].join('\n      '));
  if (html !== updated) await fs.writeFile(file, updated);
}

await syncPrivacyPage();
if (process.argv.includes('--privacy-only')) process.exit(0);
// The original /en.html URL always opens English, even after a Korean selection.
await fs.copyFile(path.join(dir, 'home/index.html'), path.join(dir, 'home/en.html'));
if (process.argv.includes('--home-only')) process.exit(0);

const renderFile = async (file) => {
  const source = await fs.readFile(file, 'utf8');
  const rendered = render(source, await imageSizes(source));
  assertNoLiteralEmphasis(rendered.html, path.relative(root, file));
  return rendered;
};
const guidePage = page(await renderFile(path.join(dir, 'guide.md')), false);
const referencePage = page(await renderFile(path.join(root, 'docs/MANUAL.md')), true);
// Keep the product logo pointing to the landing page; guide cross-links target guide.html.
const linkGuide = html => html.replaceAll('href="index.html"', 'href="guide.html"').replace('class="brand" href="guide.html"', 'class="brand" href="index.html"');
await fs.writeFile(path.join(dir, 'guide.html'), linkGuide(guidePage).replace('class="brand" href="index.html"','class="brand" href="ko.html"'));
await fs.writeFile(path.join(dir, 'reference.html'), localizeReferenceShell(linkGuide(referencePage)).replace('class="brand" href="index.html"','class="brand" href="index.html?lang=en"'));
for(const [language,file] of [['en','index.html'],['ko','ko.html']]){
  await fs.writeFile(path.join(dir,file),renderLandingPage(language));
}
for(const {methodology,language,file} of methodologyPages) {
  await fs.writeFile(path.join(dir,file),renderMethodologyPage(methodology,language));
}
console.log('Built English and Korean product and methodology pages, Korean guide, and English reference.');
