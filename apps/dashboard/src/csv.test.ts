import { describe, expect, it } from 'vitest';
import { csv } from './csv';

describe('csv', () => {
  it('quotes what needs it', () => {
    expect(csv([['Name', 'Replies'], ['Ann "A", Bee', 3], ['Two\nlines', null]])).toBe('\uFEFFName,Replies\r\n"Ann ""A"", Bee",3\r\n"Two\nlines",\r\n');
  });
  it('never makes a formula of a name', () => {
    expect(csv([['=HYPERLINK("x")', '+1', '-2', '@a', -2]])).toBe(`\uFEFF"'=HYPERLINK(""x"")",'+1,'-2,'@a,-2\r\n`);
  });
});
