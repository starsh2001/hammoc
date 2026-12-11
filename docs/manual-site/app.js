const $ = (selector) => document.querySelector(selector);
const article = $('article');
const menu = $('#menu');
const sidebar = $('#sidebar');
const theme = $('#theme');
const search = $('#search');
const results = $('#search-results');
const english = document.documentElement.lang.startsWith('en');
const labels = english ? {
  lightTheme: 'Switch to light theme', darkTheme: 'Switch to dark theme',
  searchTitle: query => `Search results for “${query}”`,
  resultCount: count => `${count} ${count === 1 ? 'result' : 'results'}`,
  noResults: 'No results found. Try another search term.',
  enlarge: alt => `Enlarge: ${alt}`, caption: alt => `${alt} · Click to enlarge`,
  copy: 'Copy', copyCode: 'Copy code example', copied: 'Copied',
  selected: 'Selected · Copy manually', introduction: 'Before you begin',
} : {
  lightTheme: '밝은 테마로 전환', darkTheme: '어두운 테마로 전환',
  searchTitle: query => `“${query}” 검색 결과`, resultCount: count => `${count}개 항목`,
  noResults: '일치하는 항목이 없습니다. 다른 검색어를 입력해 보세요.',
  enlarge: alt => `${alt} 확대`, caption: alt => `${alt} · 클릭하면 확대됩니다`,
  copy: '복사', copyCode: '예제 코드 복사', copied: '복사 완료',
  selected: '직접 복사해 주세요', introduction: '시작하기 전에',
};
const headings = [...article.querySelectorAll('h2')];
const navLinks = [...sidebar.querySelectorAll('nav a')];
const mobileLayout = matchMedia('(max-width:760px)');
function placeSearchResults() {
  if (mobileLayout.matches) sidebar.insertBefore(results, sidebar.querySelector('nav'));
  else article.before(results);
}
placeSearchResults();
mobileLayout.addEventListener('change', placeSearchResults);

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  theme.setAttribute('aria-label', value === 'dark' ? labels.lightTheme : labels.darkTheme);
  try { localStorage.setItem('hammoc-manual-theme', value); } catch {}
}
try { setTheme(localStorage.getItem('hammoc-manual-theme') || 'light'); } catch { setTheme('light'); }
theme.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
menu.addEventListener('click', () => {
  const open = sidebar.classList.toggle('open');
  menu.setAttribute('aria-expanded', String(open));
  if (open) search.focus();
  else clearSearch();
});
function closeMenu() {
  sidebar.classList.remove('open'); menu.setAttribute('aria-expanded', 'false');
  if (mobileLayout.matches) clearSearch();
}
document.addEventListener('click', (event) => {
  if (!sidebar.contains(event.target) && !menu.contains(event.target)) closeMenu();
});

// Index every section, including subordinate headings, without a server or fetch.
const sections = [...article.querySelectorAll('h2, h3, h4')].map((heading) => {
  const texts = [];
  let node = heading.nextElementSibling;
  while (node && !/^H[234]$/.test(node.tagName)) { texts.push(node.textContent); node = node.nextElementSibling; }
  return { id: heading.id, title: heading.textContent, text: texts.join(' ') };
});
function clearSearch() {
  search.value = '';
  document.body.classList.remove('searching');
  results.hidden = true;
  $('#search-status').textContent = '';
}
function jumpToHash() {
  if (!location.hash) return;
  let id;
  try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  const target = document.getElementById(id);
  if (target) { clearSearch(); target.scrollIntoView(); }
}
search.addEventListener('input', () => {
  const query = search.value.trim().toLocaleLowerCase();
  if (!query) { clearSearch(); return; }
  const terms = query.split(/\s+/);
  const found = sections.filter(s => terms.every(t => `${s.title} ${s.text}`.toLocaleLowerCase().includes(t)));
  document.body.classList.add('searching');
  results.hidden = false;
  results.replaceChildren();
  const title = document.createElement('h2');
  title.textContent = labels.searchTitle(search.value.trim());
  results.append(title);
  $('#search-status').textContent = labels.resultCount(found.length);
  for (const item of found) {
    const link = document.createElement('a');
    link.className = 'result';
    link.href = `#${item.id}`;
    const name = document.createElement('strong'); name.textContent = item.title;
    const excerpt = document.createElement('p');
    const match = item.text.toLocaleLowerCase().indexOf(terms[0]);
    const start = Math.max(0, match - 45);
    excerpt.textContent = `${start ? '…' : ''}${item.text.slice(start, start + 190)}${item.text.length > start + 190 ? '…' : ''}`;
    link.append(name, excerpt); results.append(link);
  }
  if (!found.length) {
    const p = document.createElement('p'); p.textContent = labels.noResults; results.append(p);
  }
});
document.addEventListener('click', event => {
  const link = event.target.closest('a[href^="#"]');
  if (!link) return;
  clearSearch(); closeMenu();
  requestAnimationFrame(() => {
    const target = document.getElementById(decodeURIComponent(link.hash.slice(1)));
    target?.scrollIntoView();
    target?.focus({ preventScroll: true });
  });
});
window.addEventListener('hashchange', jumpToHash);
document.addEventListener('keydown', event => {
  if (event.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
    event.preventDefault();
    if (matchMedia('(max-width:760px)').matches) { sidebar.classList.add('open'); menu.setAttribute('aria-expanded', 'true'); }
    search.focus();
  }
  if (event.key === 'Escape' && !$('#manual-image-lightbox').open) { clearSearch(); closeMenu(); search.blur(); }
});

const viewer = $('#manual-image-lightbox');
let imageTrigger;
for (const img of article.querySelectorAll('img')) {
  const figure = document.createElement('figure');
  const button = document.createElement('button');
  button.className = 'image-button';
  button.setAttribute('aria-label', labels.enlarge(img.alt));
  const caption = document.createElement('figcaption'); caption.textContent = labels.caption(img.alt);
  const parent = img.parentElement;
  img.replaceWith(figure); button.append(img); figure.append(button, caption);
  if (parent.tagName === 'P' && parent.childNodes.length === 1) parent.replaceWith(figure);
  button.addEventListener('click', () => {
    imageTrigger = button;
    viewer.querySelector('img').src = img.src;
    viewer.querySelector('img').alt = img.alt;
    viewer.querySelector('p').textContent = img.alt;
    viewer.showModal();
  });
}
$('#close-image').addEventListener('click', () => viewer.close());
viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
viewer.addEventListener('close', () => imageTrigger?.focus({ preventScroll: true }));

for (const block of article.querySelectorAll('pre')) {
  const button = document.createElement('button');
  button.className = 'copy-code'; button.textContent = labels.copy; button.setAttribute('aria-label', labels.copyCode);
  button.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(block.querySelector('code').textContent); button.textContent = labels.copied; }
    catch {
      const range = document.createRange(); range.selectNodeContents(block.querySelector('code'));
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      button.textContent = labels.selected;
    }
    setTimeout(() => { button.textContent = labels.copy; }, 2000);
  });
  block.append(button);
}
$('#print').addEventListener('click', () => window.print());
let frame;
function updateProgress() {
  frame = undefined;
  const current = headings.filter(h => h.getBoundingClientRect().top <= 150).at(-1);
  navLinks.forEach(link => {
    const active = decodeURIComponent(link.hash.slice(1)) === current?.id;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'location'); else link.removeAttribute('aria-current');
  });
  $('#current-section').textContent = current?.textContent || labels.introduction;
  const total = document.documentElement.scrollHeight - innerHeight;
  $('#progress').style.width = `${total > 0 ? Math.min(100, Math.max(0, scrollY / total * 100)) : 0}%`;
}
window.addEventListener('scroll', () => { if (!frame) frame = requestAnimationFrame(updateProgress); }, { passive: true });
updateProgress();
window.addEventListener('load', jumpToHash, { once: true });
