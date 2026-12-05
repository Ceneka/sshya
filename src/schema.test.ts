import { describe, expect, test } from 'bun:test';
import {
  hasControlCharacters,
  isValidPortValue,
  loadConnectionSchema,
  normalizePortInput,
  parsePortValue,
} from './schema';

describe('port validation', () => {
  test('accepts integers inside 1-65535', () => {
    expect(parsePortValue('22')).toBe(22);
    expect(parsePortValue(' 2222 ')).toBe(2222);
    expect(parsePortValue(22)).toBe(22);
    expect(parsePortValue(1)).toBe(1);
    expect(parsePortValue(65535)).toBe(65535);
  });

  test('rejects non-integer, non-decimal, and out-of-range values', () => {
    for (const value of ['abc', '22.5', '1e3', '+22', '-1', '0', '65536', '', '  ']) {
      expect(parsePortValue(value)).toBeUndefined();
    }
    for (const value of [0, 65536, -1, 22.5, Number.NaN]) {
      expect(parsePortValue(value)).toBeUndefined();
    }
    expect(isValidPortValue(undefined)).toBe(true);
    expect(isValidPortValue('70000')).toBe(false);
  });

  test('empties mean "no port" instead of a zero port', () => {
    expect(normalizePortInput('')).toBeUndefined();
    expect(normalizePortInput('   ')).toBeUndefined();
    expect(normalizePortInput(undefined)).toBeUndefined();
    expect(normalizePortInput(' 2222 ')).toBe(' 2222 ');
    expect(normalizePortInput(2222)).toBe(2222);
  });
});

describe('alias characters', () => {
  test('detects the control characters that would corrupt the store', () => {
    expect(hasControlCharacters('bad\talias')).toBe(true);
    expect(hasControlCharacters('bad\nalias')).toBe(true);
    expect(hasControlCharacters('bad\ralias')).toBe(true);
    expect(hasControlCharacters('bad\u0000alias')).toBe(true);
    expect(hasControlCharacters('bad\u007falias')).toBe(true);
    expect(hasControlCharacters('plain-alias')).toBe(false);
    expect(hasControlCharacters('web 2')).toBe(false);
  });
});

describe('connection schema', () => {
  test('trims alias, user, and host before checking emptiness', async () => {
    const schema = await loadConnectionSchema();

    const parsed = schema.parse({ alias: '  web  ', user: ' root ', host: ' example.test ' });
    expect(parsed.alias).toBe('web');
    expect(parsed.user).toBe('root');
    expect(parsed.host).toBe('example.test');

    expect(schema.safeParse({ alias: '   ', user: 'root', host: 'x' }).success).toBe(false);
    expect(schema.safeParse({ alias: 'web', user: '   ', host: 'x' }).success).toBe(false);
    expect(schema.safeParse({ alias: 'web', user: 'root', host: '   ' }).success).toBe(false);
  });

  test('rejects control characters and invalid ports', async () => {
    const schema = await loadConnectionSchema();

    expect(schema.safeParse({ alias: 'bad\talias', user: 'root', host: 'x' }).success).toBe(false);
    expect(schema.safeParse({ alias: 'web', user: 'root', host: 'x', port: 'abc' }).success).toBe(false);
    expect(schema.safeParse({ alias: 'web', user: 'root', host: 'x', port: '70000' }).success).toBe(false);
    expect(schema.safeParse({ alias: 'web', user: 'root', host: 'x', port: '2222' }).success).toBe(true);
    expect(schema.safeParse({ alias: 'web', user: 'root', host: 'x', port: 2222 }).success).toBe(true);
  });

  test('normalizes an empty port prompt to undefined', async () => {
    const schema = await loadConnectionSchema();

    expect(schema.parse({ alias: 'web', user: 'root', host: 'x', port: '' }).port).toBeUndefined();
    expect(schema.parse({ alias: 'web', user: 'root', host: 'x', port: '   ' }).port).toBeUndefined();
  });
});
