(() => {
  const ko=document.documentElement.lang==='ko';
  const tabs=[...document.querySelectorAll('[data-product-tab]')];
  const panels=[...document.querySelectorAll('[data-product-panel]')];
  const revealTour=()=>{if(location.hash==='#intro-video'){const tour=document.querySelector('#intro-video details');if(tour)tour.open=true;}};
  revealTour();
  addEventListener('hashchange',revealTour);
  document.querySelectorAll('a[href="#intro-video"]').forEach(link=>link.addEventListener('click',()=>{const tour=document.querySelector('#intro-video details');if(tour)tour.open=true;}));
  function selectTab(tab) {
    for(const item of tabs){const active=item===tab;item.setAttribute('aria-selected',String(active));item.tabIndex=active?0:-1;}
    for(const panel of panels) panel.hidden=panel.dataset.productPanel!==tab.dataset.productTab;
  }
  tabs.forEach((tab,index)=>{
    tab.addEventListener('click',()=>selectTab(tab));
    tab.addEventListener('keydown',event=>{
      const next=event.key==='ArrowRight'?(index+1)%tabs.length:event.key==='ArrowLeft'?(index+tabs.length-1)%tabs.length:event.key==='Home'?0:event.key==='End'?tabs.length-1:null;
      if(next===null)return;event.preventDefault();selectTab(tabs[next]);tabs[next].focus();
    });
  });
  const viewer=document.getElementById('viewer');let trigger;
  document.querySelectorAll('.zoom').forEach(button=>button.addEventListener('click',()=>{
    const image=button.querySelector('img');if(!image||!viewer)return;
    trigger=button;viewer.querySelector('img').src=image.currentSrc||image.src;viewer.querySelector('img').alt=image.alt;viewer.querySelector('p').textContent=image.alt;viewer.showModal();
  }));
  document.getElementById('close-viewer')?.addEventListener('click',()=>viewer.close());
  viewer?.addEventListener('click',event=>{if(event.target===viewer)viewer.close();});
  viewer?.addEventListener('close',()=>trigger?.focus({preventScroll:true}));
  document.getElementById('copy-install')?.addEventListener('click',async event=>{
    const button=event.currentTarget;
    try{await navigator.clipboard.writeText('npx hammoc');button.textContent=ko?'복사 완료':'Copied';}
    catch{const range=document.createRange();range.selectNodeContents(document.querySelector('.install code'));const selection=getSelection();selection.removeAllRanges();selection.addRange(range);button.textContent=ko?'선택 후 복사':'Select and copy';}
    setTimeout(()=>button.textContent=ko?'복사':'Copy',2000);
  });
  // One quiet entrance per section; no animated product frames or scroll effects.
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches&&'IntersectionObserver' in window){
    const observer=new IntersectionObserver(entries=>{for(const entry of entries){if(!entry.isIntersecting)continue;entry.target.animate([{opacity:.6},{opacity:1}],{duration:350,easing:'ease-out'});observer.unobserve(entry.target);}},{threshold:.1});
    document.querySelectorAll('[data-reveal]').forEach(element=>observer.observe(element));
  }
})();
