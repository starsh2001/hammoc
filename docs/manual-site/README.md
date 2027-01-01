# Hammoc 랜딩페이지와 상세 가이드

## 독립 공개용 홈페이지

[홈페이지](home/index.html) · [English](home/en.html) · [한국어](home/ko.html) · [Privacy Policy / 개인정보처리방침](home/privacy.html)

처음 방문하면 브라우저의 표시 언어와 관계없이 영어로 열린다. 상단 언어 메뉴에서 선택한 언어는 이 브라우저의 로컬 저장소에 기억한다. `en.html`과 `ko.html`은 각각 해당 언어로 바로 열리는 주소다. 정책 페이지는 하나의 주소에서 선택한 언어를 표시하며, JavaScript를 끈 경우 영어와 한국어 본문을 차례로 제공한다.

이 홈페이지는 기존 소개 사이트와 별개로 배포할 수 있다. `node scripts/serve-manual-site.mjs --host 127.0.0.1` 실행 후 `http://127.0.0.1:8766/home/`에서 확인한다. 공개할 때는 `home/` 안의 파일과 `assets/`만 정적 호스트에 올린다. 하위 경로를 사용한다면 홈페이지 주소는 `/`로 끝나도록 설정한다.

Google OAuth에 사용할 때는 소유권을 확인한 도메인에서 홈페이지와 `privacy.html`을 로그인 없이 열 수 있게 하고, 홈페이지에서 연결한 정책 주소와 Google 동의 화면의 정책 주소를 일치시킨다. [Google 브랜드 확인 요건](https://support.google.com/cloud/answer/13464321)

영어 홈페이지의 원본은 `home/index.html`, 한국어 원본은 `home/ko.html`이다. 한국어 정책은 `home/privacy.html`에서, 영어 정책은 루트의 `PRIVACY.md`에서 편집한다. 두 언어의 내용과 수정일을 함께 확인한다. 배포 전에 `node scripts/build-manual-site.mjs --home-only`로 영문 정책과 기존 영문 주소용 사본 `home/en.html`을 갱신한다. 일반 매뉴얼 빌드도 같은 작업을 수행한다.

## 기존 소개와 상세 가이드

영문·한국어 Hammoc 소개와 GroveSpec·WeaveDoc 전용 페이지, 한국어 상세 가이드 16개 장, 전체 영문 레퍼런스 17개 장을 제공하는 독립 정적 사이트입니다.

Hammoc은 Claude나 Codex와 제품을 개발하고 관리하는 **도구**입니다. “제품은 내 뜻대로. 개발은 AI와 함께.”를 중심으로 도구 정의, 실제 개발 화면과 사례, 엔진 선택, 선택 가능한 방법론, PC·모바일 사용과 설치를 설명합니다. 두 엔진 중 하나만 사용하거나 함께 사용할 수 있으며 역할은 고정되어 있지 않습니다. 실제 프로젝트의 작업 환경은 **워크스페이스**라고 씁니다. 용어 정책은 `.claude/docs/ui-glossary.md`에 기록되어 있습니다.

제작자가 Hammoc 대부분을 Hammoc 안에서 개발하고 Hammoc Launcher를 GroveSpec 자율 루프로 개발했다는 내용은 **제작자가 밝힌 사용 경험**으로 표시합니다.

- 영문 제품 소개 (기본): [index.html](index.html?lang=en)
- 한국어 제품 소개: [ko.html](ko.html)
- GroveSpec: [English](grovespec.html?lang=en) / [한국어](grovespec.ko.html?lang=ko)
- WeaveDoc: [English](weavedoc.html?lang=en) / [한국어](weavedoc.ko.html?lang=ko)
- 한국어 상세 가이드: [guide.html](guide.html)
- 전체 영문 레퍼런스: [reference.html](reference.html)

## 미리보기와 배포

저장소 루트에서 실행합니다.

```bash
node scripts/serve-manual-site.mjs
```

http://localhost:8766 으로 접속합니다. 같은 네트워크의 휴대폰에서는 실행한 컴퓨터의 IP 주소와 8766 포트를 사용합니다. 로컬 미리보기 서버는 영상의 특정 구간을 요청하는 HTTP Range를 지원하므로 재생 위치를 바로 이동할 수 있습니다. 로컬 컴퓨터에서만 접속하려면 `--host 127.0.0.1`을 붙이세요. HTML 파일을 직접 열어도 동작합니다. 공개 배포 시 이 디렉터리의 HTML, CSS, JS와 assets 폴더를 함께 올립니다. 외부 CDN이나 앱 서버 연결은 필요하지 않습니다.

## 편집과 재생성

처음 방문하면 영문 페이지가 열립니다. 상단 EN / 한국어 토글로 언어를 바꾸면 선택을 브라우저에 저장합니다. `?lang=en` 또는 `?lang=ko`로 저장된 선택과 관계없이 언어를 지정할 수 있습니다. 영문 페이지의 가이드 링크는 영문 레퍼런스로, 한국어 페이지에서는 한국어 상세 가이드로 연결됩니다. 스크린샷은 두 언어 모두 영어 UI를 사용합니다.

Hammoc 본문과 두 언어의 카피는 `scripts/landing-pages.mjs`, 방법론 페이지는 `scripts/methodology-pages.mjs`, 공통 헤더·메타데이터·푸터는 `scripts/site-shell.mjs`에서 관리합니다. 디자인은 `design.css`, 제품 탭·이미지 확대·복사와 모션은 `design.js`를 편집합니다. `language.js`는 현재 제품 페이지를 유지하며 언어를 전환합니다. 한국어 가이드는 `guide.md`, 영문 원문은 상위 `MANUAL.md`를 편집한 후 다음 명령을 실행합니다.

```bash
node scripts/build-manual-site.mjs
```

생성된 HTML 직접 수정은 다음 빌드에서 덮어씁니다. 가이드의 그림은 `assets/`의 PNG로 넣습니다. 빌드가 각 그림의 크기를 읽어 넣어, 그림이 늦게 로드되어도 목차로 이동한 위치가 밀리지 않습니다. `**없음(None)**으로`처럼 닫는 `**`가 문장부호 바로 뒤에 오고 바로 다음에 조사가 붙으면 굵게 표시되지 않고 별표가 그대로 보입니다. 이럴 때 빌드는 해당 문장을 보여 주며 멈춥니다. `**없음**(None)으로`처럼 괄호를 굵은 글씨 밖으로 빼거나 뒤에 띄어쓰기를 둡니다. 가이드에는 본문 검색, 장별 상세 목차, 사진 확대, 테마 전환, 코드 복사, 인쇄 및 모바일 목차가 있습니다. 검색은 현재 가이드 또는 레퍼런스 페이지 전체를 대상으로 합니다.

현재 페이지는 Hammoc 2.0.0 기준입니다. 설치 영역의 `npx hammoc`는 npm에 공개된 최신 버전을 설치합니다. 가이드·레퍼런스의 사이드바와 머리에 찍히는 버전은 생성할 때 루트 `package.json`의 버전을 읽으므로, 버전을 올린 뒤 사이트를 다시 생성해야 맞습니다.

## 45초 제품 소개

랜딩페이지의 `#intro-video` 접이식 제품 투어는 영문과 한국어 각각 45초, 1920×1080, 60fps MP4입니다. 첫 화면의 투어 링크로 이동하면 플레이어를 펼쳐 보여 줍니다. JavaScript 없이도 직접 펼칠 수 있습니다. 언어 토글에 맞춰 영상, 표지, 자막 트랙과 다운로드 링크가 바뀝니다. 화면 설명을 영상에 직접 넣었으며 음성이나 배경음악은 없습니다. 자동 재생하지 않고 기본 플레이어로 재생·일시 정지·전체 화면을 조작합니다.

영상은 아래의 영어 더미 스크린샷을 사용합니다. GroveSpec의 TASK-2 하나를 중심으로 요구사항과 검토 이력, 다음 작업을 보여주고, WeaveDoc의 출처 연결, Claude·Codex의 순차·병렬 실행, 대화 이어쓰기, 자연어 요청과 PC·휴대폰 화면을 소개합니다. 화면의 데이터와 상태, 역할 분담 그림과 요청 문구는 설명용 예시이며 실제 AI 실행 결과가 아닙니다.

재생성은 [영상 제작 안내](../../scripts/manual-video/README.md)를, 결과물의 출처와 규격은 [intro-video-manifest.json](assets/intro-video-manifest.json)을 참고하세요. `node scripts/manual-video/verify.mjs`로 두 파일 전체 디코딩, 브라우저 재생과 탐색, 언어별 연결 및 모바일 배치를 확인합니다.

소개 영상은 제목과 화면 틀을 고정하고, 작업 단계가 바뀌면 해당 UI를 겹침 없이 보여 줍니다. 같은 화면 안에서 자료와 근거를 따라갈 때만 확대율을 유지하며 이동합니다. 순차·병렬 작업은 출발점, 연결선, 다음 작업 순서로 나타납니다. 설명을 읽는 동안 화면을 멈추고 원본 UI의 상태와 내용을 유지합니다.

## 90초 실제 개발 사례

`#case-study`에서는 가상의 팀 메모 앱 Aurora Notes에 CSV 내보내기를 추가한 실제 작업을 보여 줍니다. Codex가 요청의 범위를 질문하고 구현한 뒤, Claude가 독립적으로 검토하고 Codex가 지적된 테스트 문제를 수정했습니다. 이 역할 분담은 해당 작업에서 선택한 예시입니다.

영상은 단계별 실행 녹화와 완료된 대화를 다시 열어 촬영한 화면을 함께 편집했습니다. 대기 시간은 줄였으며, 작업 전체를 90초 안에 끝냈다는 의미는 아닙니다. 샘플 앱의 역할 선택기는 데모용이고, CSV 확인 화면은 Hammoc 밖의 검증 도구입니다. 각 장면에서 출처를 구분합니다.

영문·한국어 파일은 각각 90초, 1920×1080, 30fps MP4입니다. 음성·배경음 없이 제목과 설명으로 전달하며 자동 재생하지 않습니다. 11개 장면 중 10개는 처음부터 읽을 부분을 고정해서 보여 줍니다. 검토 장면만 한 번 가까이 이동한 뒤 멈춥니다. 제목과 화면 틀은 움직이지 않으며 실제 UI의 글자와 상태는 바꾸지 않았습니다.

- 영상: [English](assets/hammoc-case-en.mp4) / [한국어](assets/hammoc-case-ko.mp4)
- 출처·편집 기록: [case-video-manifest.json](assets/case-video-manifest.json)
- 제작·전체 프레임 검증: [실제 녹화 편집 도구](../launch/2.0/demo-tools/README.md)

사이트 검증 스크립트는 두 종류의 영상 네 파일을 모두 확인합니다. 언어별 파일·표지·자막·다운로드 연결, HTTP Range, 실제 재생 시간과 탐색 위치를 검사합니다. 원본 해시와 전체 프레임은 각 영상 제작 도구의 검증 절차로 확인합니다.

## 스크린샷 출처

33개 화면은 호스트 볼륨을 연결하지 않은 Docker 복제 앱에서 촬영했습니다. 앱 언어는 English입니다. Aurora Notes의 개발·문서 프로젝트, 이슈, 스토리, Git 기록, 대화와 검토 이력은 모두 촬영용 더미 데이터입니다. 실제 AI 실행 결과가 아니며 러너는 로그만 출력하는 예제를 실행했습니다. 실제 작업 프로젝트와 계정 정보는 포함하지 않습니다.

첫 화면의 `case-questions.jpg`는 90초 사례와 같은 실제 Codex 실행 녹화에서 추출한 프레임입니다. 33개 설명용 스크린샷과 출처가 다르며 `case-questions-manifest.json`에 원본·시점·해시를 기록합니다. UI 원본은 수정하지 않았고, 사진 밖의 설명에서 질문의 요지를 전달합니다. 나머지 제품 탭과 방법론 이미지는 위의 예시 데이터를 사용하며 각 화면 아래에 구분합니다.

메인 페이지는 Hammoc 자체의 쓰임새를 먼저 설명합니다. GroveSpec과 WeaveDoc은 선택 가능한 방법론으로 소개하고 각각의 전용 페이지로 연결합니다. GroveSpec 페이지는 TASK-2의 요구사항·구현·리뷰, Ask·Auto와 사용자 판단을 설명합니다. WeaveDoc 페이지는 자료·근거·문서 연결, 충돌과 질문, 근거 변경 후 재검토를 설명합니다. BMad는 외부 방법론 연동으로 구분합니다.

소개 문구는 제품 이름이나 전문용어보다 실제로 하는 일을 먼저 설명합니다. 방법론 없이 대화·파일·Git 기능으로 시작할 수 있으며, 필요에 따라 GroveSpec이나 WeaveDoc을 선택합니다. GroveSpec의 단계별 개발·검증·검토와 WeaveDoc의 자료·근거·문서 작업을 구분합니다. 같은 기록을 공유하는 CLI·GUI와의 대화 이어쓰기, Claude·Codex의 순차·병렬 실행, Claude 대화에서 기본 제공 스킬·Hammoc MCP를 통한 프로젝트 준비와 자동화 요청도 안내합니다.

촬영은 capture.mjs의 기존 22장, capture-landing.mjs의 BMad 추가 4장, capture-firstparty.mjs의 GroveSpec·WeaveDoc 7장 순서로 재현합니다. 첫 번째 추가 촬영은 임시 스토리 상태를 원본으로 복구하고, 자체 제품 촬영은 더미 프로젝트 2개만 추가하며 기존 BMad 프로젝트의 전체 파일 해시가 유지되는지 검사합니다.

재현 절차는 [촬영 환경 안내](../../scripts/manual-demo/README.md), 촬영 목록과 화면 크기는 [capture-manifest.json](assets/capture-manifest.json)에 있습니다. 데스크톱은 1440×1000, 모바일은 390×844입니다.

검증 시나리오는 [사이트 검증](../../tests/integration/manual-site.md)을 참고하세요. `node scripts/manual-demo/verify-site.mjs`는 링크, 언어 전환, 동적 설명, 접근성 문구, 키보드 조작, 모바일 배치와 영상 재생을 확인합니다. 소개 영상의 모든 프레임과 움직임은 영상 제작 안내의 별도 검증 절차로 확인합니다.
