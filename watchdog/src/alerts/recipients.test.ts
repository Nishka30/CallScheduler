import { describe, expect, it } from 'vitest';
import { mailboxKey, maskAddress, parseRecipients, redactAddresses } from './recipients.js';

describe('parseRecipients', () => {
  it.each([
    ['ops@example.test', ['ops@example.test']],
    ['  OPS@Example.Test  ', ['ops@example.test']],
    ['Ops Team <ops@example.test>', ['ops@example.test']],
    ['"Ops" <ops@example.test>', ['ops@example.test']],
    ['"Doe, Jane" <jane@example.test>, b@example.test', ['jane@example.test', 'b@example.test']],
    ['a@x.test; b@x.test ,c@x.test', ['a@x.test', 'b@x.test', 'c@x.test']],
    ['a@x.test\nb@x.test\r\nc@x.test', ['a@x.test', 'b@x.test', 'c@x.test']],
    ['mailto:Ops@Example.Test', ['ops@example.test']],
    ['Ops <MAILTO:ops@example.test>', ['ops@example.test']],
    ['a@x.test,, ;b@x.test,', ['a@x.test', 'b@x.test']],
  ])('reads %j', (input, expected) => {
    expect(parseRecipients(input)).toEqual({ addresses: expected, malformed: 0 });
  });

  it.each([
    'not-an-address',
    'Ops Team',
    'Ops <ops@example.test',
    'ops@example.test>',
    'Ops <ops@example.test> trailing',
    '<a@x.test> <b@x.test>',
    '"Unclosed <ops@example.test>, b@x.test',
    'ops@@example.test',
    'ops@example',
    'a b@example.test',
  ])('flags %j as malformed (never guesses)', (input) => {
    expect(parseRecipients(input).malformed).toBeGreaterThan(0);
  });

  it('treats unset/empty as no recipients', () => {
    expect(parseRecipients(undefined)).toEqual({ addresses: [], malformed: 0 });
    expect(parseRecipients('   ')).toEqual({ addresses: [], malformed: 0 });
  });
});

describe('mailboxKey (conservative identity)', () => {
  it('is case-insensitive and ignores +tags and a trailing domain dot', () => {
    expect(mailboxKey('Ops+Test@Example.Test')).toBe('ops@example.test');
    expect(mailboxKey('ops@example.test.')).toBe('ops@example.test');
    expect(mailboxKey('ops@example.test')).not.toBe(mailboxKey('ops2@example.test'));
  });
});

describe('log hygiene helpers', () => {
  it('masks an address', () => {
    expect(maskAddress('jane@example.test')).toBe('j***@example.test');
    expect(maskAddress('broken')).toBe('***');
  });

  it('redacts addresses inside free text (SMTP errors)', () => {
    const text = redactAddresses('550 5.1.1 <ops@example.test>: Recipient address rejected; cc b.c@x.test');
    expect(text).not.toContain('ops@example.test');
    expect(text).not.toContain('b.c@x.test');
    expect(text).toContain('o***@example.test');
  });
});
