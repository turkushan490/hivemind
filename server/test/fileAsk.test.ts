import { describe, expect, it } from 'vitest';
import { FILE_ASK, FILE_CLAIM } from '../src/agent/chatAgent.js';

describe('R114: a file asked for / claimed', () => {
  it('sees the ask, in English and Dutch', () => {
    expect(FILE_ASK.test('maak bat file voor mij en geeft aan mij')).toBe(true);
    expect(FILE_ASK.test('no i want u make file and give to me')).toBe(true);
    expect(FILE_ASK.test('make a pen script that i can run in cmd')).toBe(true);
    expect(FILE_ASK.test('what does tasklist do?')).toBe(false);
  });
  it('sees a claimed file', () => {
    expect(FILE_CLAIM.test("I've created the file and will now give it to you.")).toBe(true);
    expect(FILE_CLAIM.test('Ik heb het bestand voor je gemaakt.')).toBe(true);
    expect(FILE_CLAIM.test('Save it as check_processes.bat and run it.')).toBe(false);
  });
});
