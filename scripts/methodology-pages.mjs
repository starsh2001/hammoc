import { siteHead, siteHeader, siteFooter, imageDialog, langHref } from './site-shell.mjs';

export const methodologyPages = [
  { methodology: 'grovespec', language: 'en', file: 'grovespec.html' },
  { methodology: 'grovespec', language: 'ko', file: 'grovespec.ko.html' },
  { methodology: 'weavedoc', language: 'en', file: 'weavedoc.html' },
  { methodology: 'weavedoc', language: 'ko', file: 'weavedoc.ko.html' },
];

// Claims follow the bundled methodology contracts and Hammoc's next-step UI.
// Screenshots show the real interface with illustrative project data.
const copy = {
  grovespec: {
    ko: {
      name: 'GroveSpec', category: '제품 개발 워크플로',
      title: ['원하는 기능을,', '분명한 기준으로.'],
      description: '요구사항을 작은 작업으로 나누고, 각 작업의 구현과 리뷰를 이어가세요. 무엇을 만들기로 했는지, 무엇이 남았는지 확인할 수 있습니다.',
      start: 'Hammoc에서 시작하기', guide: '사용 가이드',
      guideHref: 'guide.html#grovespec으로-작업-하나를-끝까지-진행하기',
      tags: ['새 제품과 기존 프로젝트', 'Claude · Codex 지원', '직접 진행 또는 Auto'],
      heroImage: 'grovespec-overview.png', heroAlt: 'GroveSpec의 현재 작업, 다음 단계 버튼과 작업 트리를 보여주는 Hammoc 화면',
      heroCaption: '현재 상태를 보고, 다음 작업을 시작하세요.',
      flowLabel: '아이디어에서 다음 변경까지', flowTitle: '작은 작업 하나를, 끝까지.',
      flowIntro: '완료 기준을 먼저 정하면 구현도, 리뷰도 같은 목표를 향합니다. 새 기능을 추가할 때도 이 흐름을 이어갈 수 있습니다.',
      flow: [
        ['함께 계획하기', '만들고 싶은 기능을 설명하세요. 질문에 답하며 범위를 정하고, AI가 정리한 작업 트리를 확인합니다.'],
        ['기준 구체화하기', '작업별 요구사항과 완료 기준을 정합니다. 구현 전에 모호한 내용이나 충돌하는 조건을 검증합니다.'],
        ['구현하고 리뷰하기', '정해진 범위의 코드를 작성하고 테스트합니다. 별도 리뷰로 문제를 찾고, 필요한 수정을 이어갑니다.'],
        ['확인하고 이어가기', '리뷰 결과와 남은 항목을 확인합니다. 완료된 작업을 기록하고, 다음 작업으로 넘어갑니다.'],
      ],
      detailLabel: '작업마다 남는 기준과 기록', detailTitle: '“무엇을 만들기로 했지?”\n다시 설명할 필요를 줄이세요.',
      features: [
        {
          title: '요구사항과 완료 기준을 한눈에',
          text: '작업 트리에서 하나를 선택하면 맡은 기능, 완료 기준, 변경 기록을 함께 볼 수 있습니다. 휴대폰에서는 집중 보기로 필요한 작업을 확인하세요.',
          image: 'grovespec-focus.png', alt: '모바일 화면 개선 작업의 요구사항, 완료 기준과 변경 기록이 열린 GroveSpec 집중 보기',
          caption: '무엇이 바뀌었는지, 어떤 기준을 확인할지.',
        },
        {
          title: '구현 전 검증, 구현 후 리뷰',
          text: '요구사항 검증과 코드 리뷰를 구분합니다. 기본 리뷰는 구현 대화와 분리된 새 컨텍스트에서 진행하며, 발견한 문제와 수정 과정을 작업에 연결해 남깁니다.',
          image: 'grovespec-review.png', alt: '요구사항 검증과 코드 리뷰의 진행 상태를 보여주는 GroveSpec 리뷰 기록',
          caption: '작성 완료와 리뷰 통과를 구분합니다.',
        },
      ],
      controlLabel: '진행 방식도 선택하세요', controlTitle: '함께 확인하거나,\n정해진 작업을 맡기거나.',
      modes: [
        { name: 'Ask', title: '결정은 직접 내리며 진행', text: '가능한 단계를 이어서 실행하고, 사람이 내려야 할 결정마다 멈춥니다. 문제없이 통과한 검증과 리뷰는 기계 승인으로 기록되며, 나중에 이력을 검토하고 직접 확인할 수 있습니다.' },
        { name: 'Auto', title: '추천안까지 따라 진행', text: 'Ask가 하는 일에 더해, 추천안이 있는 결정은 추천대로 내리고 무엇을 골랐는지 기록합니다. 맡긴 결정은 나중에 이력에서 검토할 수 있습니다.' },
      ],
      controlNote: 'Auto에서도 계획 단계의 결정과 작업 트리 승인은 사용자가 맡습니다. 추천안이 없는 결정, 기록에 이슈가 남은 단계, 설정한 반복 한도에 도달하면 멈춥니다.',
      onwardLabel: '첫 구현 이후에도', onwardTitle: '이미 있는 제품에도\n다음 작업은 있습니다.',
      onward: [
        ['기존 코드에서 시작', '현재 코드 구조를 조사하고 작업 트리로 정리할 수 있습니다. 새 프로젝트만을 위한 방식이 아닙니다.'],
        ['변경의 영향 확인', '요구사항이 바뀌면 연결된 작업에서 다시 확인할 부분을 판단합니다. 끝낸 작업도 변경에 맞춰 다시 진행할 수 있습니다.'],
        ['마일스톤 회고로 마무리', '모든 작업이 끝나면 다음 계획 전에 마일스톤 전체를 돌아보고 정리합니다. 각 단계는 저장된 기록을 바탕으로 새 세션에서 실행됩니다.'],
      ],
      ctaTitle: '다음 기능부터 시작하세요.',
      ctaText: 'Hammoc에서 프로젝트를 만들고 GroveSpec을 선택하세요. Claude나 Codex와 요구사항을 정리하는 것부터 시작할 수 있습니다.',
      crossLabel: '자료를 바탕으로 문서를 만든다면', crossTitle: 'WeaveDoc 알아보기', crossPage: 'weavedoc',
    },
    en: {
      name: 'GroveSpec', category: 'A workflow for product development',
      title: ['Define what to build.', 'Know what to check.'],
      description: 'Break requirements into small tasks. Take each one through implementation and review, with a clear view of what you agreed to build and what still needs work.',
      start: 'Start with Hammoc', guide: 'Read the guide',
      guideHref: 'reference.html#117-grovespec-dashboard',
      tags: ['New and existing projects', 'Claude · Codex', 'Hands-on or Auto'],
      heroImage: 'grovespec-overview.png', heroAlt: 'Hammoc showing the current GroveSpec task, next-step controls, and task tree',
      heroCaption: 'See where the work stands. Start the next step.',
      flowLabel: 'From the first idea to the next change', flowTitle: 'One small task. All the way through.',
      flowIntro: 'Set completion criteria first, so implementation and review work toward the same result. Use the same process when the next feature arrives.',
      flow: [
        ['Plan together', 'Describe what you want to build. Answer questions to clarify the scope, then review the task tree prepared by your agent.'],
        ['Define the criteria', 'Set requirements and completion criteria for each task. Check for unclear or conflicting conditions before implementation.'],
        ['Build and review', 'Implement the agreed scope and run tests. A separate review finds issues, then the workflow continues through any needed fixes.'],
        ['Confirm and continue', 'Read the review results and remaining items. Record completed work, then move on to the next task.'],
      ],
      detailLabel: 'Requirements and records for every task', detailTitle: 'Less time explaining\nwhat you already agreed.',
      features: [
        {
          title: 'Requirements and criteria, together',
          text: 'Select a task to see its responsibilities, completion criteria, and change history. On your phone, use Focus view to navigate the work one task at a time.',
          image: 'grovespec-focus.png', alt: 'GroveSpec Focus view showing requirements, completion criteria, and change history for a mobile layout task',
          caption: 'See what changed and what needs checking.',
        },
        {
          title: 'Verify the spec. Review the code.',
          text: 'Requirements verification and code review are separate steps. By default, review uses an AI reviewer with fresh context. Findings and fixes stay linked to the task.',
          image: 'grovespec-review.png', alt: 'GroveSpec review records showing separate requirements verification and code review cycles',
          caption: 'Implementation complete and review passed are separate states.',
        },
      ],
      controlLabel: 'Choose how to proceed', controlTitle: 'Check as you go.\nOr delegate the next steps.',
      modes: [
        { name: 'Ask', title: 'Make the decisions yourself', text: 'Run available steps and stop at every decision that is yours to make. Checks that pass cleanly are recorded as machine approvals; you can review the history and confirm them yourself later.' },
        { name: 'Auto', title: 'Follow the recommendations too', text: 'Everything Ask does, plus decisions that come with a recommended option are taken as recommended and recorded. You can review those choices in the history later.' },
      ],
      controlNote: 'Planning decisions and task-tree approval remain yours in Auto. The loop stops at decisions without a recommendation, at steps whose record still lists issues, or at the configured iteration limit.',
      onwardLabel: 'Beyond the first implementation', onwardTitle: 'Your existing product\nhas a next step, too.',
      onward: [
        ['Start from existing code', 'Survey the current code and map it into a task tree. GroveSpec supports work on products that already exist.'],
        ['Check the impact of a change', 'When requirements change, assess which connected tasks need another look. Completed tasks can reopen for the relevant work.'],
        ['Close with a retrospective', 'When every task is done, a retrospective reviews the whole milestone before the next plan. Each step runs in a fresh session from the recorded state.'],
      ],
      ctaTitle: 'Start with your next feature.',
      ctaText: 'Create a project in Hammoc and choose GroveSpec. Start by defining the requirements with Claude or Codex.',
      crossLabel: 'Working on documents from source material?', crossTitle: 'Explore WeaveDoc', crossPage: 'weavedoc',
    },
  },
  weavedoc: {
    ko: {
      name: 'WeaveDoc', category: '자료 기반 문서 워크플로',
      title: ['자료를 모아,', '근거 있는 문서로.'],
      description: '자료에서 필요한 내용을 정리하고, 출처를 확인할 수 있는 문서를 만드세요. 인용한 근거가 바뀌면 다시 살펴볼 문서도 표시합니다.',
      start: 'Hammoc에서 시작하기', guide: '사용 가이드',
      guideHref: 'guide.html#weavedoc으로-근거가-연결된-문서-만들기',
      tags: ['자료 · 근거 · 문서 연결', 'Claude · Codex 지원', '작성 이후에도 관리'],
      heroImage: 'weavedoc-evidence.png', heroAlt: '자료, 출처와 연결된 근거 항목, 문서 상태를 함께 보여주는 Hammoc의 WeaveDoc 화면',
      heroCaption: '문서에 쓰인 내용이 어디에서 왔는지 확인하세요.',
      flowLabel: '흩어진 자료에서 읽을 수 있는 문서까지', flowTitle: '출처를 따라갈 수 있는 흐름.',
      flowIntro: '자료를 모으고, 근거를 정리하고, 문서를 작성합니다. 서로 다른 주장과 빠진 정보도 함께 확인하세요.',
      flow: [
        ['자료 모으기', '파일이나 자료의 위치를 전달하세요. 원문을 보관하고, 문서에 필요한 내용을 찾을 수 있도록 정리합니다.'],
        ['근거 연결하기', '문서에 쓸 사실을 근거 항목으로 뽑아 출처 원문과 연결합니다. 원문으로 바로 답할 수 있는 자료는 모든 내용을 항목으로 만들 필요가 없고, 자료끼리 다르면 충돌로 표시합니다.'],
        ['계획하고 작성하기', '누가 읽고 무엇을 알아야 하는지 정하세요. 구성과 근거를 바탕으로 초안을 만들고, 필요한 질문을 남깁니다.'],
        ['리뷰하고 보완하기', '근거와 맞지 않는 내용, 빠진 필수 내용을 확인하고 수정합니다. 필요한 판단을 거쳐 최종 문서를 만듭니다.'],
      ],
      detailLabel: '문장 뒤에 있는 근거까지', detailTitle: '문서와 출처를\n함께 관리하세요.',
      features: [
        {
          title: '주장에서 출처 원문까지',
          text: '근거 항목을 펼쳐 출처 원문을 읽고 검증 상태를 확인하세요. 자료와 태그로 범위를 좁히거나, 본문을 검색할 수 있습니다. 근거 항목과 자료 원문을 한 번에 검색하고, 자료에 질문해 출처가 달린 답을 받을 수도 있습니다.',
          image: 'weavedoc-evidence.png', alt: '자료와 태그 필터, 근거 항목 검색과 검증 상태를 보여주는 WeaveDoc 데이터 마인',
          caption: '근거를 읽고, 출처와 맞는지 확인하세요.',
        },
        {
          title: '지금 필요한 작업을 한눈에',
          text: '현재 자료와 문서 상태에 맞는 다음 작업을 제안합니다. 충돌, 질문, 근거가 부족한 부분과 사용자의 판단이 필요한 항목도 확인할 수 있습니다.',
          image: 'weavedoc-overview.png', alt: '현재 문서의 다음 작업과 사용자의 판단이 필요한 항목을 보여주는 WeaveDoc 개요',
          caption: '작성할 일과 먼저 판단할 일을 함께 봅니다.',
        },
      ],
      controlLabel: '최종 문서로 만들기 전에', controlTitle: '무엇을 고칠지,\n무엇을 결정할지 분명하게.',
      modes: [
        { name: '리뷰', title: '근거와 맞는지 확인', text: '근거를 왜곡한 문장, 뒷받침되지 않는 주장, 빠진 필수 내용(필수로 정한 경우)을 구분합니다. 이런 문제가 남아 있으면 최종 문서로 확정할 수 없습니다.' },
        { name: '사용자 판단', title: '선택이 필요한 부분을 확인', text: '상충하는 자료와 추가 질문, 부족한 근거를 보여줍니다. 내용을 읽고 답하거나, 어떤 자료를 채택할지 판단하세요.' },
      ],
      controlNote: '근거 항목은 자료와의 연결을 기록합니다. 검증 상태와 원문을 함께 확인하며 문서를 다듬으세요.',
      onwardLabel: '문서가 완성된 뒤에도', onwardTitle: '바뀐 근거를,\n다음 버전에 반영하세요.',
      onward: [
        ['다시 볼 문서 찾기', '인용한 근거가 바뀌면 관련 문서를 재검토 대상으로 표시합니다. 새로 추가된 근거도 문서의 범위에 따라 영향을 확인합니다.'],
        ['변경을 확인하고 반영', '어떤 내용이 바뀌었는지 읽고, 리뷰와 보완을 이어가세요. 변경된 내용을 확인한 뒤 문서를 갱신합니다.'],
        ['다음 문서에 활용', '정리한 자료와 근거를 다른 문서에도 사용할 수 있습니다. 독자와 목적에 맞춰 다음 문서를 계획하세요.'],
      ],
      ctaTitle: '첫 자료부터 연결해 보세요.',
      ctaText: 'Hammoc에서 프로젝트를 만들고 WeaveDoc을 선택하세요. 화면 안내에 따라 설정한 뒤, 문서에 사용할 자료를 전달하세요.',
      crossLabel: '제품 개발의 요구사항과 작업을 관리한다면', crossTitle: 'GroveSpec 알아보기', crossPage: 'grovespec',
    },
    en: {
      name: 'WeaveDoc', category: 'A workflow for source-based documents',
      title: ['Turn your sources', 'into traceable documents.'],
      description: 'Organize evidence from your materials and write documents whose sources you can check. When cited evidence changes, see which documents need another look.',
      start: 'Start with Hammoc', guide: 'Read the guide',
      guideHref: 'reference.html#118-weavedoc-dashboard',
      tags: ['Sources · Evidence · Documents', 'Claude · Codex', 'Keep documents up to date'],
      heroImage: 'weavedoc-evidence.png', heroAlt: 'Hammoc showing WeaveDoc materials, source-linked evidence, and document status',
      heroCaption: 'Follow the content of a document back to its source.',
      flowLabel: 'From scattered materials to a readable document', flowTitle: 'A path you can trace.',
      flowIntro: 'Gather materials, organize evidence, and write the document. Keep conflicting claims and missing information visible along the way.',
      flow: [
        ['Gather materials', 'Provide files or the location of your materials. Preserve the originals and organize their content for the work ahead.'],
        ['Connect the evidence', 'Extract the facts a document needs as evidence linked to the original passage. Materials that can answer from their own text need not be fully extracted; disagreements are recorded as conflicts.'],
        ['Plan and write', 'Define the audience and purpose. Build a draft from the outline and evidence, with questions for information that is still needed.'],
        ['Review and refine', 'Check for claims that conflict with the evidence and required content that is missing. Fix issues and resolve necessary decisions before finalizing.'],
      ],
      detailLabel: 'The evidence behind the words', detailTitle: 'Keep the document\nconnected to its sources.',
      features: [
        {
          title: 'From a claim to the original passage',
          text: 'Expand an evidence item to read its source and check its verification status. Filter by material or tag, or search the full text. Search evidence and the materials\' own text together, or ask the materials a question and get a cited answer.',
          image: 'weavedoc-evidence.png', alt: 'The WeaveDoc data mine showing material and tag filters, evidence search, and verification status',
          caption: 'Read the evidence and check it against its source.',
        },
        {
          title: 'See what needs attention',
          text: 'Get suggested actions based on the current state of your materials and documents. See conflicts, questions, gaps in evidence, and items that need your judgment.',
          image: 'weavedoc-overview.png', alt: 'WeaveDoc overview showing a suggested next action and items that need a user decision',
          caption: 'See the writing work and the decisions ahead.',
        },
      ],
      controlLabel: 'Before you finalize', controlTitle: 'Know what needs fixing.\nKnow what needs a decision.',
      modes: [
        { name: 'Review', title: 'Check against the evidence', text: 'Identify distorted evidence, unsupported claims, and missing required content (when required is set). These issues must be resolved before the document can be finalized.' },
        { name: 'Your judgment', title: 'See where a choice is needed', text: 'Read conflicting materials, open questions, and gaps in evidence. Supply an answer or decide which source to adopt.' },
      ],
      controlNote: 'Evidence items record a connection to source material. Use their verification status and original passages to assess and refine the document.',
      onwardLabel: 'After the first version', onwardTitle: 'Bring changed evidence\ninto the next version.',
      onward: [
        ['Find documents to revisit', 'When cited evidence changes, related documents are marked for review. New evidence can also affect documents that cover the same scope.'],
        ['Review and apply the changes', 'Read what changed, then continue with review and refinement. Update the document after checking the new evidence.'],
        ['Use the evidence again', 'Draw on the same materials and evidence for another document. Plan it around its own audience and purpose.'],
      ],
      ctaTitle: 'Start with your first source.',
      ctaText: 'Create a project in Hammoc and choose WeaveDoc. Follow the setup prompts, then provide the materials you want to use.',
      crossLabel: 'Managing requirements and development tasks?', crossTitle: 'Explore GroveSpec', crossPage: 'grovespec',
    },
  },
};

const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const lines = value => escape(value).replace(/\n/g, '<br> ');
const arrow = '<span aria-hidden="true">↗</span>';

function screenshot({ image, alt, caption, name, language, priority = false }) {
  const expand = language === 'ko' ? '화면 확대' : 'Enlarge screen';
  const sample = language === 'ko' ? '실제 UI · 설명용 예시 데이터' : 'Real interface · Illustrative project data';
  return `<figure class="product-shot">
    <div class="window-bar"><span>${escape(name)} <span aria-hidden="true">/</span> Hammoc</span><span>PC</span></div>
    <button class="zoom" type="button" aria-label="${escape(`${name} ${expand}`)}"><img src="assets/${escape(image)}" alt="${escape(alt)}" width="1440" height="1000" ${priority ? 'fetchpriority="high"' : 'loading="lazy"'}></button>
    <figcaption><span>${escape(caption)}</span><span>${sample}</span></figcaption>
  </figure>`;
}

export function renderMethodologyPage(methodology, language) {
  const c = copy[methodology]?.[language];
  if (!c) throw new Error(`Unsupported methodology page: ${methodology}/${language}`);
  const home = langHref('home', language);
  const shared = { name: c.name, language };
  const action = `<a class="button primary" href="${escape(home)}#start">${escape(c.start)} ${arrow}</a><a class="button secondary" href="${escape(c.guideHref)}">${escape(c.guide)} ${arrow}</a>`;
  const title = `${c.name} — ${c.title.join(' ')}`;
  return `<!doctype html>
<html lang="${language}">
${siteHead({ language, title, description: c.description, page: methodology })}
<body data-product="${methodology}">
${siteHeader({ language, page: methodology })}
<main id="main">
  <section class="method-hero shell section">
    <div class="method-hero-copy">
      <div>
        <div class="eyebrow">${escape(c.category)}</div>
        <div class="method-identity">${escape(c.name)}</div>
        <h1>${c.title.map(escape).join('<br> ')}</h1>
      </div>
      <div>
        <p>${escape(c.description)}</p>
        <div class="actions">${action}</div>
        <ul class="method-tags">${c.tags.map(tag => `<li>${escape(tag)}</li>`).join('')}</ul>
      </div>
    </div>
    <div class="method-visual">${screenshot({ ...shared, image: c.heroImage, alt: c.heroAlt, caption: c.heroCaption, priority: true })}</div>
  </section>
  <section class="shell section" id="workflow">
    <div class="section-heading"><div><div class="eyebrow">${escape(c.flowLabel)}</div><h2>${escape(c.flowTitle)}</h2></div><p>${escape(c.flowIntro)}</p></div>
    <ol class="method-flow">${c.flow.map(([heading, description], i) => `<li><span class="method-flow-number" aria-hidden="true">0${i + 1}</span><h3>${escape(heading)}</h3><p>${escape(description)}</p></li>`).join('')}</ol>
  </section>
  <section class="shell section method-detail" id="features">
    <div class="section-heading"><div><div class="eyebrow">${escape(c.detailLabel)}</div><h2>${lines(c.detailTitle)}</h2></div></div>
    <div class="method-grid">${c.features.map(feature => `<article class="method-feature"><h3>${escape(feature.title)}</h3><p>${escape(feature.text)}</p>${screenshot({ ...shared, ...feature })}</article>`).join('')}</div>
  </section>
  <section class="shell section method-detail" id="decisions">
    <div class="section-heading"><div><div class="eyebrow">${escape(c.controlLabel)}</div><h2>${lines(c.controlTitle)}</h2></div></div>
    <div class="method-pair">${c.modes.map(mode => `<article><span class="method-mode">${escape(mode.name)}</span><h3>${escape(mode.title)}</h3><p>${escape(mode.text)}</p></article>`).join('')}</div>
    <p class="method-note">${escape(c.controlNote)}</p>
  </section>
  <section class="shell section" id="continuity">
    <div class="section-heading"><div><div class="eyebrow">${escape(c.onwardLabel)}</div><h2>${lines(c.onwardTitle)}</h2></div></div>
    <div class="method-continuity">${c.onward.map(([heading, description]) => `<article><h3>${escape(heading)}</h3><p>${escape(description)}</p></article>`).join('')}</div>
  </section>
  <section class="shell section method-cta" id="start">
    <div><div class="eyebrow">${escape(c.name)} + Hammoc</div><h2>${escape(c.ctaTitle)}</h2><p>${escape(c.ctaText)}</p></div>
    <div class="actions">${action}</div>
  </section>
  <aside class="shell method-crosslink"><span>${escape(c.crossLabel)}</span><a class="text-link" href="${escape(langHref(c.crossPage, language))}">${escape(c.crossTitle)} ${arrow}</a></aside>
</main>
${siteFooter({ language, page: methodology })}
${imageDialog(language)}
</body>
</html>
`;
}
