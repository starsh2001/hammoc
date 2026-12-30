// Explicit language links work even when storage is blocked. Never infer a language from the browser.
(() => {
  const storageKey = 'hammoc-home-language';
  const root = document.documentElement;
  const url = new URL(location.href);
  const policy = url.pathname.endsWith('/privacy.html');
  const fromHash = () => location.hash === '#korean' ? 'ko' : location.hash === '#english' ? 'en' : null;
  function savedLanguage() {
    try { return localStorage.getItem(storageKey); } catch { return null; }
  }
  function remember(lang) {
    try { localStorage.setItem(storageKey, lang); } catch { /* The URL still specifies the language. */ }
  }

  const explicit = url.pathname.match(/\/(en|ko)\.html$/)?.[1];
  if (explicit) remember(explicit);
  if (!policy && !explicit && savedLanguage() === 'ko') {
    location.replace('ko.html' + url.search + url.hash);
    return;
  }

  const preferred = () => savedLanguage() === 'ko' ? 'ko' : 'en';
  if (policy) {
    root.lang = fromHash() || preferred();
    root.classList.add('localized');
  }

  document.addEventListener('DOMContentLoaded', () => {
    const picker = document.querySelector('.languages');
    const summary = picker.querySelector('summary');
    const choices = picker.querySelectorAll('[hreflang]');

    function showPolicy(lang) {
      root.lang = lang;
      document.title = document.querySelector('article[lang="' + lang + '"] .title').textContent;
      document.querySelectorAll('[data-en]').forEach(el => {
        if (el.hasAttribute('aria-label')) el.setAttribute('aria-label', el.dataset[lang]);
        else el.textContent = el.dataset[lang];
      });
      document.querySelectorAll('[data-home]').forEach(link => {
        link.href = lang + '.html';
      });
      choices.forEach(link => link.setAttribute('aria-current', String(link.hreflang === lang)));
    }

    if (policy) {
      showPolicy(root.lang);
      window.addEventListener('hashchange', () => {
        if (fromHash()) showPolicy(fromHash());
      });
    } else {
      // A fragment carries the language to the shared policy when storage is unavailable.
      document.querySelectorAll('a[href="privacy.html"]').forEach(link => {
        link.addEventListener('click', () => {
          if (root.lang !== preferred()) link.hash = root.lang === 'ko' ? 'korean' : 'english';
        });
      });
    }

    choices.forEach(link => link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      picker.open = false;
      if (policy) {
        event.preventDefault();
        remember(link.hreflang);
        showPolicy(link.hreflang);
        const hash = preferred() === link.hreflang ? '' : link.hash;
        history.replaceState(null, '', location.pathname + location.search + hash);
        summary.focus();
      } else {
        link.hash = location.hash;
      }
    }));

    document.addEventListener('click', event => {
      if (!picker.contains(event.target)) picker.open = false;
    });
    picker.addEventListener('keydown', event => {
      if (event.key === 'Escape' && picker.open) {
        picker.open = false;
        summary.focus();
      }
    });
    picker.addEventListener('focusout', event => {
      if (event.relatedTarget && !picker.contains(event.relatedTarget)) picker.open = false;
    });
    window.addEventListener('pageshow', event => {
      picker.open = false;
      if (event.persisted && policy) showPolicy(fromHash() || preferred());
    });
  });
})();
