import { describe, it, expect } from 'vitest';
import { LogLevel, parseLogLevel } from '../logger.js';

describe('parseLogLevel', () => {
  it('parses level names case-insensitively', () => {
    expect(parseLogLevel('ERROR')).toBe(LogLevel.ERROR);
    expect(parseLogLevel('warn')).toBe(LogLevel.WARN);
    expect(parseLogLevel('Verbose')).toBe(LogLevel.VERBOSE);
  });

  // RU-13.6 v2 #3: the numeric enum's reverse mapping made "0".."4" return the
  // name string ("ERROR"), so numeric comparisons against it were always false.
  it('parses numeric strings to the numeric level, not the reverse-mapped name', () => {
    expect(parseLogLevel('0')).toBe(LogLevel.ERROR);
    expect(parseLogLevel('1')).toBe(LogLevel.WARN);
    expect(parseLogLevel('2')).toBe(LogLevel.INFO);
    expect(parseLogLevel('3')).toBe(LogLevel.DEBUG);
    expect(parseLogLevel('4')).toBe(LogLevel.VERBOSE);
    expect(typeof parseLogLevel('0')).toBe('number');
  });

  it('rejects unknown values', () => {
    expect(parseLogLevel(undefined)).toBeUndefined();
    expect(parseLogLevel('5')).toBeUndefined();
    expect(parseLogLevel('-1')).toBeUndefined();
    expect(parseLogLevel('loud')).toBeUndefined();
    expect(parseLogLevel('constructor')).toBeUndefined();
  });
});
