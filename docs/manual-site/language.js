// English is the default. Explicit links override a saved language preference.
(() => {
  const current=document.documentElement.lang==='ko'?'ko':'en';
  const url=new URL(location.href);
  const explicit=url.searchParams.get('lang');
  const methodology=url.pathname.match(/\/(grovespec|weavedoc)(?:\.ko)?\.html$/)?.[1];
  const target=language=>methodology?`${methodology}${language==='ko'?'.ko':''}.html`:(language==='ko'?'ko.html':'index.html');
  try {
    if(explicit==='en'||explicit==='ko'){
      localStorage.setItem('hammoc-site-language',explicit);
      if(explicit!==current){location.replace(target(explicit)+`?lang=${explicit}`+url.hash);return;}
    } else if(current==='ko') localStorage.setItem('hammoc-site-language','ko');
    else if(localStorage.getItem('hammoc-site-language')==='ko'){
      location.replace(target('ko')+url.hash);return;
    }
  } catch { /* Static pages and explicit language links also work without storage. */ }
  addEventListener('DOMContentLoaded',()=>{
    document.querySelectorAll('[data-language]').forEach(link=>{
      link.addEventListener('click',()=>{
        try { localStorage.setItem('hammoc-site-language',link.dataset.language); } catch {}
        link.hash=location.hash;
      });
    });
  });
})();
