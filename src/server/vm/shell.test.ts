import { describe, expect, it } from 'vitest';
import { shellQuote } from './shell';

describe('shellQuote', () => {
  it('wraps plain values in single quotes', () => {
    expect(shellQuote('/Users/admin/spec-lathe')).toBe("'/Users/admin/spec-lathe'");
  });

  it('escapes embedded single quotes', () => {
    expect(shellQuote("project's key")).toBe("'project'\\''s key'");
  });

  it('keeps shell metacharacters inside the quoted value', () => {
    expect(shellQuote('value; rm -rf /')).toBe("'value; rm -rf /'");
  });
});
