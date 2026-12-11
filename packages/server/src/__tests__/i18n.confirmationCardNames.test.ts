/**
 * RU-03.2.2 v2 #13: a tool-call confirmation card names its tool and its screen place in the
 * viewer's language. The card looks both up by id (the tool's name, the place's id) in the
 * client's `chat:confirmation` keys — so every tool that can raise the card and every place the
 * server names needs a name in all six languages, or the card falls back to the server's English.
 * A new graded tool or screen place without names turns this red.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { HAMMOC_MCP_TOOL_GRADES } from '../utils/mcpToolPolicy.js';
import { HAMMOC_SCREEN_PLACE_TEXT } from '../utils/mcpGradePolicy.js';
import { HAMMOC_SCHEDULE_CREATE_TOOL } from '../services/hammocMcpScheduleTools.js';

const LANGUAGES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

type Json = Record<string, unknown>;

function confirmationKeys(lng: string): Json {
  const chat = JSON.parse(readFileSync(resolve(__dirname, '../../../client/src/locales', lng, 'chat.json'), 'utf-8')) as Json;
  return chat.confirmation as Json;
}

/** Every graded tool past reads (the grade gate raises their cards) and the schedule tool (its own card). */
const CARD_TOOLS = [...[...HAMMOC_MCP_TOOL_GRADES].filter(([, grade]) => grade !== 'existing' && grade !== 'R1').map(([name]) => name), HAMMOC_SCHEDULE_CREATE_TOOL].sort();
const PLACES = Object.keys(HAMMOC_SCREEN_PLACE_TEXT).sort();

describe('tool-call card names (RU-03.2.2 v2 #13)', () => {
  it.each(LANGUAGES)('%s: a title for every tool that can raise a card, and nothing else', (lng) => {
    const titles = (confirmationKeys(lng).toolTitles ?? {}) as Record<string, unknown>;
    expect(CARD_TOOLS.filter((name) => typeof titles[name] !== 'string' || (titles[name] as string).trim() === ''), 'tools without a title').toEqual([]);
    expect(Object.keys(titles).filter((name) => !CARD_TOOLS.includes(name)), 'titles of no card tool (retired or misspelled)').toEqual([]);
  });

  it.each(LANGUAGES)('%s: a name for every screen place the server names, and nothing else', (lng) => {
    const screens = (confirmationKeys(lng).screens ?? {}) as Record<string, unknown>;
    expect(PLACES.filter((id) => typeof screens[id] !== 'string' || (screens[id] as string).trim() === ''), 'places without a name').toEqual([]);
    expect(Object.keys(screens).filter((id) => !PLACES.includes(id)), 'names of no place').toEqual([]);
  });

  it.each(LANGUAGES.filter((lng) => lng !== 'en'))('%s: names are translated, not the English text', (lng) => {
    const { toolTitles, screens } = confirmationKeys(lng) as { toolTitles: Record<string, string>; screens: Record<string, string> };
    const en = confirmationKeys('en') as { toolTitles: Record<string, string>; screens: Record<string, string> };
    expect(Object.keys(toolTitles).filter((name) => toolTitles[name] === en.toolTitles[name])).toEqual([]);
    expect(Object.keys(screens).filter((id) => screens[id] === en.screens[id])).toEqual([]);
  });
});
