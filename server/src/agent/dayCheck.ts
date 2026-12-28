import { dateMath } from './factWork.js';

/**
 * R281: "There are 78 days from December 27, 2026, to March 14, 2027" (77). It had called the calculator, but with
 * 5+31+28+14 it made up itself. Two dates and a number of days in one sentence: code can simply count them.
 */
const MONTHS = ['jan', 'feb', 'mar|maa|mrt', 'apr', 'may|mei', 'jun', 'jul', 'aug', 'sep', 'oct|okt', 'nov', 'dec'];
const NAME = '(?:jan(?:uar[yi])?|feb(?:ruar[yi])?|mar(?:ch)?|maart|mrt|apr(?:il)?|may|mei|june?|juni|july?|juli|aug(?:ust(?:us)?)?|sept?(?:ember)?|o[ck]t(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DATE = new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})\\b|\\b(\\d{1,2})(?:st|nd|rd|th|e)?\\s+(?:of\\s+)?(${NAME})\\s*,?\\s*(\\d{4})\\b|\\b(${NAME})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(\\d{4})\\b`, 'gi');
const monthOf = (s: string) => MONTHS.findIndex((m) => new RegExp(`^(?:${m})`, 'i').test(s)) + 1;

export function datesIn(text: string): string[] {
  const iso = (y: string, m: number, d: string) => `${y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`;
  return [...text.matchAll(DATE)].map((m) => (m[1] ? `${m[1]}-${m[2]}-${m[3]}` : m[4] ? iso(m[6], monthOf(m[5]), m[4]) : iso(m[9], monthOf(m[7]), m[8])));
}

/** What is wrong with the numbers of days in this text, with the right count; empty = nothing to say. */
export function dayFaults(text: string): string[] {
  const out: string[] = [];
  // A sentence ends at a point with a space and a capital after it, not at "Dec. 27".
  for (const line of text.replace(/\*\*|__/g, '').split(/\n+|(?<=[a-z\d)][.!?])\s+(?=[A-Z])/)) {
    const dates = [...new Set(datesIn(line))];
    const days = [...new Set([...line.matchAll(/(?<![\d.,])(\d{1,3}(?:[.,]\d{3})+|\d{1,6})\s+(?:calendar\s+)?(?:days|dagen)\b/gi)].map((m) => Number(m[1].replace(/[.,]/g, ''))))];
    // One pair of dates and one count: anything more (working days, two trips) is not for code to judge.
    if (dates.length !== 2 || days.length !== 1 || /\b(?:working|business|week)\s?days\b|werkdagen/i.test(line)) continue;
    let said: string;
    try {
      said = dateMath(dates[0], dates[1]);
    } catch {
      continue;
    }
    const n = Math.abs(Number(/: (-?\d+) days/.exec(said)?.[1]));
    const both = /\b(?:inclusive|including|inclusief|both|beide|meegeteld|meerekenen|count(?:ing|ed))\b/i.test(line);
    if (days[0] === n || (both && Math.abs(days[0] - n) === 1)) continue;
    out.push(`${said}, not ${days[0]}`);
  }
  return out;
}
