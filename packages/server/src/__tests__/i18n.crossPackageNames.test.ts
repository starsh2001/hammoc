/**
 * Cross-package UI name parity (RU-13.6 v2 #20, verify5 new-A): guidance text that names an
 * on-screen control must use the same word the client shows for that control, in every language.
 * Key parity alone cannot catch this — the keys exist, but the server and client pick different
 * words for the same button or tab.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const LANGUAGES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

type Json = Record<string, unknown>;

function load(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf-8')) as Json;
}

function serverLocale(lng: string): Json {
  return load(resolve(__dirname, '../locales', lng, 'server.json'));
}

function clientLocale(lng: string, ns: string): Json {
  return load(resolve(__dirname, '../../../client/src/locales', lng, `${ns}.json`));
}

function get(obj: Json, path: string): string {
  const value = path.split('.').reduce<unknown>((node, key) => (node as Json)?.[key], obj);
  if (typeof value !== 'string') throw new Error(`missing string at ${path}`);
  return value;
}

function contains(text: string, word: string): boolean {
  return text.toLocaleLowerCase().includes(word.toLocaleLowerCase());
}

describe('turn stop control has one name per language (#20)', () => {
  it.each(LANGUAGES)('%s: every stop control in chat uses the same word', (lng) => {
    const chat = clientLocale(lng, 'chat');
    const stop = get(chat, 'streaming.backgroundStop');
    expect({
      inputAbort: get(chat, 'input.abort'),
      screenStallStop: get(chat, 'streaming.screenStallStop'),
    }).toEqual({ inputAbort: stop, screenStallStop: stop });
  });

  it.each(LANGUAGES)('%s: turn-in-progress guidance names the stop control', (lng) => {
    const stop = get(clientLocale(lng, 'chat'), 'streaming.backgroundStop');
    expect(contains(get(serverLocale(lng), 'ws.error.turnInProgress'), stop)).toBe(true);
  });

  // The description mentions the wait card's button as a phrase ("… button"); match the whole
  // phrase so an unrelated occurrence of the word elsewhere in the sentence does not count.
  const buttonPhrase: Record<(typeof LANGUAGES)[number], (stop: string) => string> = {
    en: (stop) => `${stop} action`,
    ko: (stop) => `${stop} 버튼`,
    ja: (stop) => `${stop}ボタン`,
    'zh-CN': (stop) => `${stop}按钮`,
    es: (stop) => `botón de ${stop}`,
    pt: (stop) => `botão de ${stop}`,
  };

  it.each(LANGUAGES)('%s: stale-wait setting description names the stop control', (lng) => {
    const stop = get(clientLocale(lng, 'chat'), 'streaming.backgroundStop');
    const desc = get(clientLocale(lng, 'settings'), 'global.backgroundStaleNoticeDesc');
    expect(contains(desc, buttonPhrase[lng](stop))).toBe(true);
  });
});

describe('assistant-disabled guidance names the real settings tab (verify5 new-A)', () => {
  it.each(LANGUAGES)('%s: server and client guidance name the Global Settings tab', (lng) => {
    const tab = get(clientLocale(lng, 'settings'), 'tabs.global');
    expect({
      server: contains(get(serverLocale(lng), 'representative.error.disabled'), tab),
      client: contains(get(clientLocale(lng, 'common'), 'hami.tab.error.disabled'), tab),
    }).toEqual({ server: true, client: true });
  });
});
