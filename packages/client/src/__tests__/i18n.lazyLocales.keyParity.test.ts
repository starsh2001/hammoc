/**
 * Whole-surface locale key parity (RU-13.6 v2 #10–#14, #16, #18).
 *
 * Every key English carries must exist in the other five languages — a missing key falls back
 * to English on screen. Keys the code asks for must exist in English too, or the screen shows
 * the raw key (or a hardcoded English default in every language).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';
import serverEn from '../../../server/src/locales/en/server.json';
import serverKo from '../../../server/src/locales/ko/server.json';
import serverJa from '../../../server/src/locales/ja/server.json';
import serverZhCN from '../../../server/src/locales/zh-CN/server.json';
import serverEs from '../../../server/src/locales/es/server.json';
import serverPt from '../../../server/src/locales/pt/server.json';

const LOCALES = ['ko', 'ja', 'zh-CN', 'es', 'pt'] as const;
const NAMESPACES = ['common', 'settings', 'board', 'chat', 'auth', 'notification'] as const;

/**
 * English-only keys no code reads (RU-13.6 v2 verdict #13 "검증" — not adopted, no screen
 * impact). Listed so the parity check stays total for everything a screen can show.
 */
const UNUSED_EN_ONLY = new Set([
  'board:errors.normalizeStatusFailed',
  'board:promote.originalIssueHeader',
  'board:promote.issueFileRef',
  'board:promote.none',
]);

function leaves(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') leaves(value, path).forEach((v, k) => out.set(k, v));
    else out.set(path.replace(/_(zero|one|two|few|many|other)$/, ''), String(value));
  }
  return out;
}

const bundle = (lng: string, ns: string) => leaves(i18n.getResourceBundle(lng, ns));

describe('locale key parity with en', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it.each(NAMESPACES)('%s has every en key', (ns) => {
      const own = bundle(lng, ns);
      const missing = [...bundle('en', ns).keys()].filter((k) => !own.has(k) && !UNUSED_EN_ONLY.has(`${ns}:${k}`));
      expect(missing).toEqual([]);
    });
  });
});

describe('keys the code reads exist in en', () => {
  // Keys that were only in code (raw key on screen, or an English defaultValue in every language).
  const CODE_KEYS = [
    'settings:project.modelDefaultLabel',
    'settings:harness.command.editor.rawTitle',
    'settings:harness.favorites.scope.globalHint',
    'settings:harness.favorites.scope.projectHint',
    'settings:harness.snippets.copy.conflict.legend',
    'common:diff.layoutGroup',
    'common:favorites.unavailableInProject',
    'common:favorites.unavailableBadge',
    'common:favorites.globalScopeHint',
    'common:favorites.projectScopeHint',
    'common:favorites.projectBadge',
    'common:imageViewer.title',
    'common:imageViewer.prevImage',
    'common:imageViewer.nextImage',
    'common:error.requestFailed',
    'chat:messageBubble.imageLoadFailed',
    'chat:tool.openImage',
    'chat:tool.openInEditor',
  ];

  it.each(CODE_KEYS)('%s', (full) => {
    const [ns, key] = full.split(':');
    expect(i18n.exists(key, { lng: 'en', ns, fallbackLng: false })).toBe(true);
  });
});

/** Shipped app source only — test files and test helpers are not part of the surface. */
const SOURCES = import.meta.glob('../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const isAppSource = (file: string) => !file.includes('__tests__') && !file.includes('test-utils');

/**
 * Every static `t('…')` / `i18n.t('…')` key in the app source, resolved in the namespace the
 * file actually binds (RU-13.6 v2 verify #14) — a fixed list misses keys nobody listed, and a
 * key read from the wrong namespace shows raw because there is no `fallbackNS`.
 */
function staticKeyReads(): Array<{ file: string; ns: string; key: string }> {
  const reads: Array<{ file: string; ns: string; key: string }> = [];
  for (const [file, source] of Object.entries(SOURCES)) {
    if (!isAppSource(file)) continue;
    const bound = new Set(
      [...source.matchAll(/useTranslation\(\s*(?:'([^']+)'|\[\s*'([^']+)')?/g)].map((m) => m[1] ?? m[2] ?? 'common'),
    );
    // A file binding several namespaces (or none) has no single `t` namespace to judge by.
    const fileNs = bound.size === 1 ? [...bound][0] : null;
    for (const m of source.matchAll(/\b(i18n\.)?t\(\s*(['"])([^'"`$]+)\2/g)) {
      const options = /^\s*,\s*\{[^{}()]*\bns:\s*'([^']+)'/.exec(source.slice(m.index! + m[0].length));
      let ns = options?.[1] ?? (m[1] ? 'common' : fileNs);
      let key = m[3];
      if (key.includes(':')) [ns, key] = key.split(':');
      if (ns) reads.push({ file: file.replace('../', ''), ns, key });
    }
  }
  return reads;
}

describe('static t() keys resolve in the namespace the file reads', () => {
  it('finds every key in en', () => {
    const reads = staticKeyReads();
    expect(reads.length).toBeGreaterThan(1000);
    // A plural-only key (`x_one`/`x_other`) resolves once a count is given; plain keys still do.
    const missing = reads
      .filter(({ ns, key }) => !i18n.exists(key, { lng: 'en', ns, fallbackLng: false, count: 2 }))
      .map(({ file, ns, key }) => `${file}: ${ns}:${key}`);
    expect(missing).toEqual([]);
  });
});

describe('locale wording', () => {
  const ALL = ['en', ...LOCALES];

  // #16: chat input calls a snippet as `%name args` — `%name%` is the in-body reference syntax.
  it.each(ALL)('%s: chat-input snippet guidance uses %%name, not %%name%%', (lng) => {
    const snippets = (i18n.getResourceBundle(lng, 'settings') as { harness: { snippets: Record<string, Record<string, string>> } })
      .harness.snippets;
    for (const text of [snippets.systemBadge['hammoc.help'], snippets.editor.savedToast, snippets.empty.description]) {
      expect(text).toContain('%name');
      expect(text).not.toContain('%name%');
    }
  });

  // #18: the unsupported branch also covers a non-secure (HTTP) origin — the hint must say so.
  it.each(ALL)('%s: web push "not supported" names the HTTPS requirement', (lng) => {
    expect(i18n.getResource(lng, 'settings', 'webPush.notSupported')).toContain('HTTPS');
  });

  // RU-13.6 verify7 #26, new-A, new-B: these surfaces serve whichever engine the session runs —
  // an MCP schedule can come from a Codex conversation, a new session opens on the default
  // engine, and backup covers both engines' history — so no engine name may be baked in.
  it.each(ALL)('%s: engine-neutral surfaces name no engine', (lng) => {
    for (const [ns, key] of [
      ['settings', 'schedules.origin.mcp'],
      ['chat', 'session.empty.description'],
      ['common', 'git.splitCommitSubtitle'],
      ['settings', 'backup.description'],
    ]) {
      expect(i18n.getResource(lng, ns, key), `${ns}:${key}`).not.toMatch(/Claude|Codex/);
    }
  });

  // RU-13.6 v2 verify22 new-A (verdict #34): the disk banner appends the scaled-threshold note
  // right after this sentence, so a sentence ending on the bare threshold reads as one phrase
  // ("32 MB small drive"). Every detail sentence must end with its language's full stop.
  it.each(ALL)('%s: disk space banner details end with a full stop', (lng) => {
    for (const key of ['diskSpace.low.detail', 'diskSpace.critical.detail']) {
      expect(i18n.getResource(lng, 'common', key), key).toMatch(/[.。]$/);
    }
  });

  // verify7 #22: the block is "git does not ignore this file", not "git tracks it" — an untracked
  // file outside .gitignore, or a folder that is not a git repository, is blocked too.
  it('en: secret-on-shared dialog does not claim the file is tracked', () => {
    expect(i18n.getResource('en', 'settings', 'harness.tools.secretOnShared.body')).not.toMatch(/tracked/i);
  });

  // verify7 #23
  it('ko: snippet conflict "rename" choice is spelled correctly', () => {
    expect(i18n.getResource('ko', 'settings', 'harness.snippets.copy.conflict.rename.label')).toBe('이름 바꿔 카피');
  });

  // RU-13.6 verify20 new-A (#31): "by design" — the pt file uses "projeto" for a project folder,
  // so "por projeto" read as "per project".
  it('pt: backup no-cleanup note says "on purpose", not "per project"', () => {
    expect(i18n.getResource('pt', 'settings', 'backup.capacity.noCleanupDefault')).not.toContain('por projeto');
  });

  // verify20 new-B (#32): MCP and hook cards in the same "moved to the disabled backup file" state
  // carry the same label.
  it.each(ALL)('%s: disabled-by-backup label is the same on MCP and hook cards', (lng) => {
    expect(i18n.getResource(lng, 'settings', 'harness.hook.toggle.disabledByBackup')).toBe(
      i18n.getResource(lng, 'settings', 'harness.mcp.toggle.disabledByBackup'),
    );
  });

  // verify20 new-C (#33): HARNESS_FORBIDDEN covers unacknowledged secrets, plugin entries, renames,
  // Codex trust and OS access denial — the banner must not assert a read-only environment.
  const READ_ONLY = /read-only|solo lectura|somente leitura|読み取り専用|只读|읽기 전용/i;
  it.each(ALL)('%s: forbidden banner does not assert a read-only environment', (lng) => {
    expect(i18n.getResource(lng, 'settings', 'harness.plugin.readonly.forbidden')).not.toMatch(READ_ONLY);
  });

  // RU-13.6 v2 verify26 new-A (#38): editors whose buttons/labels do the same job carry the same
  // words in every language — the STALE reload/overwrite buttons of the agent, command and snippet
  // editors (all write the on-screen draft), the hook and MCP STALE buttons (disk reload / overwrite
  // disk), and the command editor's form labels shared with the agent editor.
  const SAME_ROLE_PAIRS: Array<[string, string]> = [
    ['harness.command.editor.staleReload', 'harness.agent.editor.staleReload'],
    ['harness.command.editor.staleOverwrite', 'harness.agent.editor.staleOverwrite'],
    ['harness.command.editor.staleOverwrite', 'harness.snippets.editor.staleOverwrite'],
    ['harness.snippets.editor.staleReload', 'harness.agent.editor.staleReload'],
    ['harness.mcp.editor.staleReload', 'harness.hook.editor.staleReload'],
    ['harness.mcp.editor.staleOverwrite', 'harness.hook.editor.staleOverwrite'],
    ['harness.agent.editor.descriptionLabel', 'harness.command.editor.descriptionLabel'],
    ['harness.agent.editor.modelLabel', 'harness.command.editor.modelLabel'],
  ];
  // es words the hook reload "desde disco" vs MCP "desde el disco" — same words, one article apart.
  const sameRole = (text: string) => text.replace(/\bel disco\b/, 'disco');
  it.each(ALL)('%s: same-role editor buttons and labels use the same words', (lng) => {
    for (const [a, b] of SAME_ROLE_PAIRS) {
      const left = i18n.getResource(lng, 'settings', a);
      const right = i18n.getResource(lng, 'settings', b);
      expect(left, a).toEqual(expect.any(String));
      expect(sameRole(left), `${a} vs ${b}`).toBe(sameRole(right));
    }
  });

  // RU-13.6 v2 verify30 (#40–#46, Story 65.8 doc audit): texts that described a different
  // behavior than the app has.
  const text = (lng: string, ns: string, key: string) => (i18n.getResource(lng, ns, key) as string | undefined) ?? '';

  // #40 (Story 9.2 AC6): a failed create-time install says where to install it again, by the
  // card menu item's own words.
  it.each(ALL)('%s: failed methodology install names the card menu item to retry with', (lng) => {
    expect(text(lng, 'common', 'project.createdButMethodologyFailedRetry')).toContain(text(lng, 'common', 'project.installMethodology'));
    expect(text(lng, 'common', 'project.createdButMethodologyFailedRetry')).toContain('{{error}}');
  });

  // #41: the terminal is switched only by the server's TERMINAL_ENABLED — there is no settings
  // switch, so the notice may not send the reader to Advanced Settings.
  it.each(ALL)('%s: terminal-off notices name TERMINAL_ENABLED, not a settings page', (lng) => {
    for (const key of ['terminal.disabledDescription', 'terminal.disabledDescriptionShort']) {
      expect(text(lng, 'common', key), key).toContain('TERMINAL_ENABLED');
      expect(text(lng, 'common', key), key).not.toContain(text(lng, 'settings', 'tabs.advanced'));
    }
  });

  // #42: a truncated file opens read-only — nothing of it is saved.
  const SAVED_PROMISE: Record<string, RegExp> = {
    en: /will be saved/i, ko: /저장됩니다/, ja: /保存されます/, 'zh-CN': /会被保存/, es: /se guardar[aá]/i, pt: /ser[aá] salvo/i,
  };
  it.each(ALL)('%s: truncated-file notice says read-only, not "will be saved"', (lng) => {
    expect(text(lng, 'common', 'editor.fileTruncated')).not.toMatch(SAVED_PROMISE[lng]);
    expect(text(lng, 'common', 'editor.fileTruncated')).toMatch(READ_ONLY);
  });

  // #43: "(default)" marks the preselected choice in this app; the output style's preselected
  // save target is `local`, so no other target may carry the marker.
  const DEFAULT_MARK = /\((default|predeterminado|padrão|기본값?)\)|（(デフォルト|既定|默认)）/i;
  it.each(ALL)('%s: only the preselected output-style target may say "(default)"', (lng) => {
    for (const target of ['project', 'user']) {
      expect(text(lng, 'settings', `harness.outputStyle.target.${target}`), target).not.toMatch(DEFAULT_MARK);
    }
  });

  // #44: user-scope MCP servers live in ~/.claude.json — the engine does not read ~/.claude/.mcp.json.
  it.each(ALL)('%s: MCP empty state does not point at ~/.claude/.mcp.json', (lng) => {
    const description = text(lng, 'settings', 'harness.mcp.empty.description');
    expect(description).not.toContain('.claude/.mcp.json');
    expect(description).toContain(text(lng, 'settings', 'harness.mcp.create.button').replace(/^\+\s*/, ''));
  });

  // #45: a session without permissionMode runs at the run's permission level, not the project's
  // setting (the run-level dialog's own word per language).
  const PROJECT_PERMISSION: Record<string, RegExp> = {
    en: /project.s effective permission/i, ko: /프로젝트의 실효 권한/, ja: /プロジェクトで有効な権限/, 'zh-CN': /项目当前生效的权限/,
    es: /permisos vigente del proyecto/i, pt: /permissões vigente do projeto/i,
  };
  const RUN_LEVEL: Record<string, string> = {
    en: 'permission level', ko: '권한 수준', ja: '権限レベル', 'zh-CN': '权限级别', es: 'nivel de permiso', pt: 'nível de permissão',
  };
  it.each(ALL)('%s: script API session text says the run level, not the project setting', (lng) => {
    const session = text(lng, 'common', 'runnerHub.editor.api.session');
    expect(session).not.toMatch(PROJECT_PERMISSION[lng]);
    expect(session).toContain(RUN_LEVEL[lng]);
    // The run-level dialog uses the same word.
    expect(`${text(lng, 'common', 'runnerHub.runLevel.title')} ${text(lng, 'common', 'runnerHub.runLevel.body')}`).toContain(RUN_LEVEL[lng]);
  });

  // RU-13.6 v2 verify32 #47: the Codex install copy states the pinned version's download size —
  // the same number as manual §1.2 and §2.27, and §2.27 names the version the installer pins. The
  // version on screen follows the installer by itself but the size is fixed text, so bumping the pin
  // without re-measuring and re-wording copy and manual fails here.
  const repoFiles = import.meta.glob(
    ['../../../../docs/MANUAL.md', '../../../server/src/services/codexInstallService.ts'],
    { query: '?raw', import: 'default', eager: true },
  ) as Record<string, string>;
  const manual = repoFiles['../../../../docs/MANUAL.md'] ?? '';
  const installer = repoFiles['../../../server/src/services/codexInstallService.ts'] ?? '';
  // Where each language says the copy is kept — the size belongs to the download, so it comes first.
  const KEEPS_COPY: Record<string, string> = {
    en: 'keeps its own copy', ko: '전용으로 둡니다', ja: '保持します', 'zh-CN': '专用副本', es: 'guarda su propia copia', pt: 'mantém sua própria cópia',
  };
  it("install copy states the manual's download size for the pinned version", () => {
    const pinned = /export const MANAGED_CODEX_VERSION = '([^']+)'/.exec(installer)?.[1];
    const install = /downloads the Codex version it was verified against \(currently ([\d.]+),[^)]*?(\d+) MB/.exec(manual);
    const gettingStarted = /downloads its own pinned copy of Codex \([^)]*?(\d+) MB/.exec(manual);
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(install?.[1], 'manual §2.27 version').toBe(pinned);
    expect(gettingStarted?.[1], 'manual §1.2 size').toBe(install?.[2]);
    for (const lng of ALL) {
      const copy = text(lng, 'common', 'codexInstall.description');
      const size = /(\d+)\s?MB/.exec(copy);
      expect(size?.[1], `${lng} size`).toBe(install?.[2]);
      expect(copy, lng).toContain(KEEPS_COPY[lng]);
      expect(copy.indexOf(size?.[0] ?? ''), `${lng} size before the kept copy`).toBeLessThan(copy.indexOf(KEEPS_COPY[lng]));
    }
  });

  // RU-13.6 v2 verify34 new (#48): the new-session engine cards and the global/project default
  // engine choices set both engines side by side. Their descriptions must speak on one axis — the
  // same sentence with only the engine and account names swapped — and never claim a feature
  // scope ("full Hammoc feature set") for one engine, which reads the other as a lesser engine.
  it.each(ALL)('%s: engine descriptions describe both engines on the same axis', (lng) => {
    const claude = text(lng, 'chat', 'engineSelector.claudeDescription');
    const codex = text(lng, 'chat', 'engineSelector.codexDescription');
    expect.soft(text(lng, 'settings', 'global.defaultProviderDesc.claude'), 'settings claude = chat claude').toBe(claude);
    expect.soft(text(lng, 'settings', 'global.defaultProviderDesc.codex'), 'settings codex = chat codex').toBe(codex);
    const shapeOf = (s: string, engine: string, account: string) =>
      s.replace(engine, '{ENGINE}').split(account).join('{ACCOUNT}');
    expect.soft(claude.startsWith('Anthropic Claude — ') && codex.startsWith('OpenAI Codex — '), 'vendor + engine lead').toBe(true);
    expect.soft(shapeOf(claude, 'Anthropic Claude', 'Claude')).toBe(shapeOf(codex, 'OpenAI Codex', 'ChatGPT'));
    expect.soft(`${claude} ${codex}`).not.toContain('Hammoc');
  });
});

/**
 * Notification type switches name every event they turn off (RU-13.6 v2 verify30 #46). The
 * server's assignment (notification matrix, owner-confirmed) is fixed by the notification
 * service tests; these labels must not read narrower than it.
 */
describe('notification switch labels cover their events', () => {
  const ALL = ['en', ...LOCALES];
  const WORDS: Record<string, Record<'notifyPermission' | 'notifyComplete' | 'notifyError' | 'notifyBackup', string[]>> = {
    en: { notifyPermission: ['confirmation card', 'runner', 'backup'], notifyComplete: ['turn', 'runner'], notifyError: ['turn', 'runner', 'disk', 'login', 'schedul', 'auto-resume'], notifyBackup: ['restore', 'deleted'] },
    ko: { notifyPermission: ['확인 카드', '러너', '백업'], notifyComplete: ['턴', '러너'], notifyError: ['턴', '러너', '디스크', '로그인', '예약', '자동 재개'], notifyBackup: ['복원', '삭제'] },
    ja: { notifyPermission: ['確認カード', 'ランナー', 'バックアップ'], notifyComplete: ['ターン', 'ランナー'], notifyError: ['ターン', 'ランナー', 'ディスク', 'ログイン', '予約', '自動再開'], notifyBackup: ['復元', '削除'] },
    'zh-CN': { notifyPermission: ['确认卡片', '运行器', '备份'], notifyComplete: ['回合', '运行器'], notifyError: ['回合', '运行器', '磁盘', '登录', '定时', '自动恢复'], notifyBackup: ['恢复', '删除'] },
    es: { notifyPermission: ['tarjeta de confirmación', 'ejecutor', 'copia'], notifyComplete: ['turno', 'ejecutor'], notifyError: ['turno', 'ejecutor', 'disco', 'sesión de Claude', 'programad', 'reanudación automática'], notifyBackup: ['restauraci', 'borrad'] },
    pt: { notifyPermission: ['cartão de confirmação', 'executor', 'backup'], notifyComplete: ['turno', 'executor'], notifyError: ['turno', 'executor', 'disco', 'login', 'agendad', 'retomada automática'], notifyBackup: ['restaura', 'excluíd'] },
  };
  it.each(ALL)('%s', (lng) => {
    const missing: string[] = [];
    for (const [key, words] of Object.entries(WORDS[lng])) {
      const label = (i18n.getResource(lng, 'settings', `telegram.${key}`) as string).toLowerCase();
      for (const word of words) if (!label.includes(word.toLowerCase())) missing.push(`${key}: ${word}`);
    }
    expect(missing).toEqual([]);
  });
});

/**
 * One name for the script runner (RU-13.6 #27, verify10 new-A). The tab calls it a runner, so
 * the banner, run details, Hami's runner page, overview hints, runner settings and the runner
 * notices that link back there use the same word — not a second "automation / automatic run"
 * name. Judged per runner key, not as a global ban: "automatic" also means a permission mode
 * editing on its own or a command that runs at every session start, and those stay.
 */
describe('script runner has one name', () => {
  const SERVER = { en: serverEn, ko: serverKo, ja: serverJa, 'zh-CN': serverZhCN, es: serverEs, pt: serverPt } as const;
  type Lng = keyof typeof SERVER;
  const LNGS = Object.keys(SERVER) as Lng[];

  /** The word in each language's runner tab name (`common:tabs.runner`). */
  const RUNNER_WORD: Record<Lng, RegExp> = {
    en: /runner/i, ko: /러너/, ja: /ランナー/, 'zh-CN': /运行器/, es: /ejecutor/i, pt: /executor/i,
  };
  /** The second name the runner used to go by. */
  const AUTOMATION_NAME: Record<Lng, RegExp> = {
    en: /automation|automatic run|automated run|auto-run/i,
    ko: /자동 실행|자동화/,
    ja: /自動実行|自動化|オートメーション/,
    'zh-CN': /自动运行|自动执行|自动化/,
    es: /ejecuci[oó]n(es)? autom[aá]tica|automatizaci/i,
    pt: /execu[cç](ão|ões) autom[aá]tica|automa[cç]/i,
  };

  const CLIENT_RUNNER_KEY = /^(chat:runnerLock\.|common:runnerHub\.|common:hami\.runs\.|common:dashboard\.representativeRuns$|common:overview\.runnerStops\.|common:overview\.launched\.(loopActive|overlapTitle|overlapMessage)$|settings:runner\.|settings:telegram\.notifyPermission$)/;
  const SERVER_RUNNER_KEY = /^(notification\.runner\.|notification\.runnerInterjection\.|notification\.confirmation\.runnerResume$|ws\.error\.interjectionUnrecorded$)/;

  const runnerTexts = (lng: Lng): Array<[string, string]> => [
    ...NAMESPACES.flatMap((ns) => [...bundle(lng, ns)].map(([k, v]): [string, string] => [`${ns}:${k}`, v])).filter(([k]) => CLIENT_RUNNER_KEY.test(k)),
    ...[...leaves(SERVER[lng])].map(([k, v]): [string, string] => [`server:${k}`, v]).filter(([k]) => SERVER_RUNNER_KEY.test(k)),
  ];

  it.each(LNGS)('%s: runner texts use no second name', (lng) => {
    const texts = runnerTexts(lng);
    expect(texts.length).toBeGreaterThan(60);
    expect(texts.filter(([, v]) => AUTOMATION_NAME[lng].test(v)).map(([k, v]) => `${k}: ${v}`)).toEqual([]);
  });

  it.each(LNGS)('%s: runner labels and notices say the tab word', (lng) => {
    const server = leaves(SERVER[lng]);
    const labels: Array<[string, string | undefined]> = [
      ...[
        'chat:runnerLock.label',
        'common:runnerHub.detail.eyebrow',
        'common:hami.runs.title',
        // verify13 #27: the home stat card, project card chip, banner, session group card and
        // runner chip called the runner "Scripts" / "Script <name>" in five languages.
        'common:dashboard.scripts',
        'common:dashboard.runnerBadge',
        'common:dashboard.runnerRunningCount',
        'chat:runnerLock.scriptName',
        'chat:sessionGroup.ariaLabel',
        'chat:sessionListItem.runnerChipTitle',
      ].map((full): [string, string | undefined] => {
        const [ns, key] = full.split(':');
        return [full, bundle(lng, ns).get(key)];
      }),
      ...[
        'notification.confirmation.runnerResume',
        'notification.runnerInterjection.title',
        'notification.runnerInterjection.body',
        'notification.runner.finished.title',
        'notification.runner.errorPaused.title',
        'notification.runner.restoreFailed.title',
        'notification.runner.restoreFailed.body',
        'ws.error.interjectionUnrecorded',
      ].map((k): [string, string | undefined] => [`server:${k}`, server.get(k)]),
    ];
    expect(labels.filter(([, v]) => !RUNNER_WORD[lng].test(v ?? '')).map(([k, v]) => `${k}: ${v}`)).toEqual([]);
  });

  /**
   * The restore-failure notice sends the reader to the runner screen. That screen is called by
   * its tab name, or "runner hub" where the language already says it that way — not a third
   * name such as "centro de ejecuciones" that no screen carries (RU-13.6 verify11 #27).
   */
  const RUNNER_HUB: Partial<Record<Lng, string>> = { en: 'runner hub', ko: '러너 허브', ja: 'ランナーハブ' };

  it.each(LNGS)('%s: the restore-failure notice names the runner screen by its tab name', (lng) => {
    const body = leaves(SERVER[lng]).get('notification.runner.restoreFailed.body') ?? '';
    const names = [i18n.getResource(lng, 'common', 'tabs.runner') as string, RUNNER_HUB[lng]].filter((n): n is string => !!n);
    expect(names.some((n) => body.toLowerCase().includes(n.toLowerCase())), `${body} — expected one of ${names.join(' / ')}`).toBe(true);
  });

  /**
   * The English word "runner" is the runner's name only in English. Every text carrying it in
   * the other languages named the runner itself — the next-step loop dialog, decision badge,
   * schedule target, delete refusal (RU-13.6 verify13 new-A) — so the whole language is held to
   * its own tab word, not only the runner key group above.
   */
  it.each(['ko', 'ja', 'zh-CN', 'es', 'pt'] as const)('%s: no English "runner" anywhere', (lng) => {
    const texts = [
      ...NAMESPACES.flatMap((ns) => [...bundle(lng, ns)].map(([k, v]) => `${ns}:${k}: ${v}`)),
      ...[...leaves(SERVER[lng])].map(([k, v]) => `server:${k}: ${v}`),
    ];
    expect(texts.filter((line) => /\brunner\b/i.test(line.slice(line.indexOf(': ') + 2)))).toEqual([]);
  });
});

/**
 * A count phrase has a singular form where the language needs one (RU-13.6 verify13 #28). Given
 * `count`, i18next looks up `key_one` / `key_other` and falls back to the plain key, so a plain
 * key reading "{{count}} sessions" also says "1 sessions". English, Spanish and Portuguese
 * inflect the noun; Korean, Japanese and Chinese do not.
 */
describe('count phrases have a singular form', () => {
  const SERVER = { en: serverEn, es: serverEs, pt: serverPt } as const;
  const INFLECTING = ['en', 'es', 'pt'] as const;

  function rawLeaves(obj: unknown, prefix = ''): Map<string, string> {
    const out = new Map<string, string>();
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value !== null && typeof value === 'object') rawLeaves(value, path).forEach((v, k) => out.set(k, v));
      else out.set(path, String(value));
    }
    return out;
  }

  /** `{{count}}`, up to one more word, then a word ending in -s — not a "(s)" / "(es)" pairing. */
  const PLURAL_AFTER_COUNT = /\{\{count\}\}\s+(?:[\p{L}'’-]+\s+)?([\p{L}'’-]*s)(?![\p{L}(])/u;
  /** Words ending in -s that do not inflect. */
  const INVARIANT = new Set(['progress', 'más', 'mais', 'menos']);
  /** Plain plural keys whose count is never 1. */
  const ALWAYS_SEVERAL = new Map([
    ['common:files.toast.uploadedMultiple', 'FileExplorerTab uses files.toast.uploaded for a single file'],
    ['common:hami.bubble.many', 'HamiBubble uses it only when alerts.length > 1'],
  ]);

  it.each(INFLECTING)('%s: no plain key puts a plural noun after {{count}}', (lng) => {
    const sources: Array<[string, Map<string, string>]> = [
      ...NAMESPACES.map((ns): [string, Map<string, string>] => [ns, rawLeaves(i18n.getResourceBundle(lng, ns))]),
      ['server', rawLeaves(SERVER[lng])],
    ];
    const offending: string[] = [];
    for (const [ns, keys] of sources) {
      for (const [key, text] of keys) {
        if (/_(zero|one|two|few|many|other)$/.test(key) || keys.has(`${key}_one`)) continue;
        const m = PLURAL_AFTER_COUNT.exec(text);
        if (m && !INVARIANT.has(m[1].toLowerCase()) && !ALWAYS_SEVERAL.has(`${ns}:${key}`)) offending.push(`${ns}:${key}: ${text}`);
      }
    }
    expect(offending).toEqual([]);
  });

  it('every always-several exception is still a plain plural key', () => {
    for (const full of ALWAYS_SEVERAL.keys()) {
      const [ns, key] = full.split(':');
      expect(INFLECTING.some((lng) => PLURAL_AFTER_COUNT.test(i18n.getResource(lng, ns, key) ?? '')), full).toBe(true);
    }
  });

  // The screens the defect was seen on (G-2 Z recheck 3 (e)).
  it.each([
    ['en', 'common:runnerHub.detail.linkedSessions', '1 linked conversation', '2 linked conversations'],
    ['en', 'common:runnerHub.work.conversations', '1 conversation', '2 conversations'],
    ['en', 'chat:sessionGroup.sessionCount', '1 session', '2 sessions'],
    ['es', 'common:runnerHub.detail.linkedSessions', '1 conversación vinculada', '2 conversaciones vinculadas'],
    ['es', 'chat:sessionGroup.sessionCount', '1 sesión', '2 sesiones'],
    ['es', 'chat:sessionGroup.ariaLabel', 'Ejecutor demo, 1 sesión', 'Ejecutor demo, 2 sesiones'],
    ['pt', 'common:runnerHub.work.conversations', '1 conversa', '2 conversas'],
    ['pt', 'chat:sessionGroup.sessionCount', '1 sessão', '2 sessões'],
  ])('%s %s: 1 → "%s", 2 → "%s"', (lng, full, one, two) => {
    const [ns, key] = full.split(':');
    const t = i18n.getFixedT(lng, ns);
    expect(t(key, { count: 1, name: 'demo' })).toBe(one);
    expect(t(key, { count: 2, name: 'demo' })).toBe(two);
  });

  it('server backup notices: 1 is singular in en, es, pt', () => {
    expect(rawLeaves(serverEn).get('notification.backup.massLoss.body_one')).toBe('{{count}} recorded file disappeared within one backup interval.');
    expect(rawLeaves(serverEs).get('notification.backup.failureStreak.body_one')).toBe('La copia de seguridad ha fallado {{count}} vez seguida.');
    expect(rawLeaves(serverPt).get('notification.backup.massLoss.body_one')).toBe('{{count}} arquivo de registro desapareceu em um único intervalo de backup.');
  });
});

/**
 * Markdown marks the screen never draws (RU-13.6 v2 #36, #37). Every translation reaches the
 * screen as plain text, so a markdown mark shows as the bare symbol. Client backticks are checked
 * in SecretOnSharedBundle.ru113v2verify13 (#39); server messages (error replies the client shows
 * as they are) had the same backticks, and five client languages added emphasis stars
 * ("*Lint 규칙*") the English source never had. Emphasis means a star touching a letter or
 * digit on the inside at both ends — a file-name pattern such as `*.local.*` must stay as written.
 */
describe('translations carry no markdown marks', () => {
  const SERVER = { en: serverEn, ko: serverKo, ja: serverJa, 'zh-CN': serverZhCN, es: serverEs, pt: serverPt } as const;
  const BACKTICK_PAIR = /`[^`]+`/;
  const EMPHASIS = /\*[\p{L}\p{N}](?:[^*]*[\p{L}\p{N}])?\*/u;

  it.each(['en', ...LOCALES] as const)('server %s: no backtick pair', (lng) => {
    const offending = [...leaves(SERVER[lng])].filter(([, text]) => BACKTICK_PAIR.test(text)).map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  it.each(['en', ...LOCALES] as const)('%s: no emphasis stars (client and server)', (lng) => {
    const offending = [
      ...NAMESPACES.flatMap((ns) => [...bundle(lng, ns)].map(([key, text]): [string, string] => [`${ns}:${key}`, text])),
      ...[...leaves(SERVER[lng])].map(([key, text]): [string, string] => [`server:${key}`, text]),
    ]
      .filter(([, text]) => EMPHASIS.test(text))
      .map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  it('a file-name pattern is not emphasis, a starred word is', () => {
    expect(EMPHASIS.test('move it to a *.local.* sibling')).toBe(false);
    expect(EMPHASIS.test('워크벤치의 *Lint 규칙* 에서')).toBe(true);
    expect(EMPHASIS.test('**bold**')).toBe(true);
    expect(i18n.getResource('en', 'settings', 'harness.tools.secretOnShared.body')).toContain('*.local.*');
  });
});

/**
 * Korean particles after a placeholder (RU-13.6 verify7 #21). A particle whose form depends on
 * the final consonant (이/가, 은/는, 을/를, 과/와, 으로/로) cannot be fixed after a value that
 * changes — "전역 는", "ad-hoc #2과", "v2.0.1으로". Use the paired form (`을(를)`, `(으)로`) or a
 * fixed noun before the particle. A closing quote, backtick (code span) or `%` (snippet
 * reference) between `}}` and the particle still counts — it only wraps the value, so the
 * particle still follows the value (RU-13.6 verify8 #21); a closing parenthesis does not (the
 * particle then follows the word before the parenthesis).
 */
describe('Korean: no fixed final-consonant particle after a variable value', () => {
  const PARTICLE_AFTER_VALUE = /\}\}["'”’」`%]? ?(?:으로|로|이|가|은|는|을|를|과|와)(?![가-힣(])/;

  /** Placeholders whose value is a fixed set the particle already fits. */
  const FIXED_VALUE = new Map([
    ['chat:chatPage.empty.description', 'engine display name — Claude, Codex'],
    ['chat:engineFallback.skipped.tools-ran', 'engine display name — Claude, Codex'],
    ['chat:engineFallback.skipped.unavailable', 'engine display name — Claude, Codex'],
    ['common:hami.settings.fallback', 'engine display name — Claude, Codex'],
    ['common:hami.rename.emptyHint', 'DEFAULT_ASSISTANT_NAME — Hami'],
    ['settings:global.assistantNameDesc', 'DEFAULT_ASSISTANT_NAME — Hami'],
    ['common:relocation.deleteBackupMessage', 'formatBytes unit — B, KB, MB, GB, TB'],
    ['settings:harness.contextBuilder.size.warn', 'formatBytes unit — B, KB, MB, GB, TB'],
    ['settings:harness.contextBuilder.size.over', 'formatBytes unit — B, KB, MB, GB, TB'],
    ['settings:harness.mcp.editor.typeChange.intro', 'MCP transport — stdio, sse, http, ws'],
  ]);

  it.each(NAMESPACES)('client ko %s', (ns) => {
    const offending = [...bundle('ko', ns)]
      .filter(([key, text]) => PARTICLE_AFTER_VALUE.test(text) && !FIXED_VALUE.has(`${ns}:${key}`))
      .map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  it('server ko', () => {
    const offending = [...leaves(serverKo)].filter(([, text]) => PARTICLE_AFTER_VALUE.test(text)).map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  /**
   * A scope slot holds a translated Korean word ("프로젝트", "전역", "로컬(이 PC)"), not English or
   * code, so no particle may stand apart from it — "프로젝트 에" (RU-13.6 verify13 #21). Any
   * particle, not only the final-consonant ones above.
   */
  const SPACED_PARTICLE_AFTER_SCOPE = /\{\{(?:scope|targetScope|sourceScope)\}\} (?:에서|에게|에|의|으로|로|이|가|은|는|을|를|과|와|도|만|부터|까지)(?![가-힣])/;

  it.each(NAMESPACES)('client ko %s: no spaced particle after a scope name', (ns) => {
    const offending = [...bundle('ko', ns)].filter(([, text]) => SPACED_PARTICLE_AFTER_SCOPE.test(text)).map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  /**
   * Japanese and Chinese do not put spaces between words. The scope slots receive a translated
   * word ("プロジェクト", "项目"), so a space beside one splits a word from its particle or
   * neighbour — "プロジェクト から", "从 项目 删除" (RU-13.6 verify16 #21). Spaces next to
   * Latin values such as `{{name}}` stay, as elsewhere in these files. Only the workbench
   * strings fill these slots with scope badge words — `{{active}}` in `common` is a
   * methodology name.
   */
  const CJK = String.raw`[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}　-〿！-／：-？]`;
  const SCOPE_SLOT = String.raw`\{\{(?:scope|targetScope|sourceScope|active|shadowed)\}\}`;
  const SPACED_SCOPE_SLOT_CJK = new RegExp(`${CJK} ${SCOPE_SLOT}|${SCOPE_SLOT} ${CJK}`, 'u');

  it.each(['ja', 'zh-CN'])('client %s settings: no space beside a scope name', (lng) => {
    const offending = [...bundle(lng, 'settings')]
      .filter(([key, text]) => key.startsWith('harness.') && SPACED_SCOPE_SLOT_CJK.test(text))
      .map(([key, text]) => `${key}: ${text}`);
    expect(offending).toEqual([]);
  });

  it('every fixed-value exception still exists and still needs the exception', () => {
    for (const full of FIXED_VALUE.keys()) {
      const [ns, key] = full.split(':');
      expect(PARTICLE_AFTER_VALUE.test(i18n.getResource('ko', ns, key) ?? ''), full).toBe(true);
    }
  });
});
