// The first screenshot and the install command work without JavaScript.
const bar = document.querySelector('.viewer-nav');
const views = [...bar.querySelectorAll('[aria-controls]')];
let active = 0;
function selectView(index) {
  active = (index + views.length) % views.length;
  views.forEach((button, i) => {
    button.setAttribute('aria-pressed', String(i === active));
    document.getElementById(button.getAttribute('aria-controls')).hidden = i !== active;
  });
}
views.forEach((button, i) => {
  button.addEventListener('click', () => selectView(i));
  button.addEventListener('keydown', event => {
    const keys = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: views.length - 1 };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    selectView(keys[event.key]);
    views[active].focus();
  });
});
bar.querySelector('.arrows button:first-child').onclick = () => selectView(active - 1);
bar.querySelector('.arrows button:last-child').onclick = () => selectView(active + 1);
bar.hidden = false;

const copy = document.querySelector('.command button');
const command = document.querySelector('.command code');
const feedback = document.querySelector('#start [role=status]');
let reset;
copy.hidden = false;
copy.addEventListener('click', async () => {
  clearTimeout(reset);
  feedback.textContent = '';
  const label = copy.querySelector('span');
  try {
    await navigator.clipboard.writeText(command.textContent);
    label.textContent = copy.dataset.success;
    reset = setTimeout(() => { label.textContent = copy.dataset.copy; }, 2200);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    label.textContent = copy.dataset.copy;
    feedback.textContent = copy.dataset.fail;
  }
});

// Draw two curved ribbons in the same local coordinates as the viewer's top rim.
const canvas = document.querySelector('.wings');
if (canvas) {
  const ctx = canvas.getContext('2d');
  ctx.globalCompositeOperation='lighter';
  for (const side of [0,1]) {
    ctx.save();
    if (side) { ctx.translate(2400,0); ctx.scale(-1,1); }
    const [base,edge] = side ? ['#6631ff','#cb8cff'] : ['#007bfa','#22d9ff'];
    const fade = ctx.createLinearGradient(0,0,1000,0);
    fade.addColorStop(0,base);
    fade.addColorStop(.31,edge);
    fade.addColorStop(.79,base);
    fade.addColorStop(1,base+'00');
    function sweep(offset,weight,alpha,blur=0,color=fade) {
      ctx.filter = blur ? 'blur('+blur+'px)' : 'none';
      ctx.lineWidth=weight;
      ctx.globalAlpha=alpha;
      ctx.strokeStyle=color;
      ctx.beginPath();
      ctx.moveTo(-85,10 + offset*.65);
      ctx.bezierCurveTo(66+offset*.44,493+offset,387+offset,531+offset*.34,1050,534);
      ctx.stroke();
    }
    for (const [radius,alpha] of [[144,.38],[74,.38],[24,.45],[6,.72]]) {
      sweep(radius*.5,radius*1.55,alpha,radius);
    }
    for(let i=0;i<90;i++) {
      const t=i/90;
      sweep(t*t*182,1.5,.28*(1-t));
      sweep(-t*t*115,.85,.12*(1-t));
    }
    sweep(0,2,.86,0,edge);
    sweep(0,.93,.95,0,'#edfdff');
    sweep(19,1.5,.48,0,edge);
    ctx.restore();
  }
}
