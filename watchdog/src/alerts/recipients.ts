/**
 * Email-recipient parsing for the alert-channel safety guard (B6).
 *
 * Accepts the forms people actually put in an env var:
 *   ops@example.com
 *   Ops Team <ops@example.com>
 *   "Doe, Jane" <jane@example.com>, b@example.com; c@example.com
 *   mailto:ops@example.com
 * and returns normalised mailbox addresses. Anything it cannot read with certainty is
 * reported as MALFORMED so callers can fail closed instead of guessing.
 *
 * Never logs: callers decide what to do with the result, and nothing here echoes an
 * address into an error message.
 */

const ADDR_SPEC = /^[^\s@<>,;"()]+@[^\s@<>,;"()]+\.[^\s@<>,;"()]+$/;

export interface ParsedRecipients {
  /** Normalised (lower-cased, `mailto:` stripped) addresses, in input order. */
  addresses: string[];
  /** Number of non-empty entries from which no single valid address could be read. */
  malformed: number;
}

/**
 * Splits on `,` / `;` that are NOT inside a quoted display name or `<...>`. Line
 * breaks also separate entries (a pasted multi-line value). An unterminated quote or
 * bracket makes the remainder one (malformed) entry rather than being guessed apart.
 */
function splitEntries(list: string): string[] {
  const entries: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (const ch of list) {
    if (ch === '"' && !inAngle) inQuotes = !inQuotes;
    else if (ch === '<' && !inQuotes) inAngle = true;
    else if (ch === '>' && !inQuotes) inAngle = false;
    if (!inQuotes && !inAngle && (ch === ',' || ch === ';' || ch === '\n' || ch === '\r')) {
      entries.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  entries.push(current);
  return entries.map((e) => e.trim()).filter((e) => e.length > 0);
}

/** Normalised address for one entry, or null when the entry is not exactly one address. */
function entryAddress(entry: string): string | null {
  let candidate = entry;
  const open = entry.indexOf('<');
  if (open !== -1) {
    const close = entry.indexOf('>', open);
    // Exactly one well-formed <...> group, nothing after it.
    if (close === -1 || entry.indexOf('<', open + 1) !== -1 || entry.slice(close + 1).trim() !== '') {
      return null;
    }
    candidate = entry.slice(open + 1, close);
  } else if (entry.includes('>')) {
    return null;
  }
  candidate = candidate.trim().replace(/^mailto:/i, '').toLowerCase();
  return ADDR_SPEC.test(candidate) ? candidate : null;
}

export function parseRecipients(list: string | undefined): ParsedRecipients {
  const result: ParsedRecipients = { addresses: [], malformed: 0 };
  for (const entry of splitEntries(list ?? '')) {
    const address = entryAddress(entry);
    if (address === null) result.malformed += 1;
    else result.addresses.push(address);
  }
  return result;
}

/**
 * Mailbox identity used for "is this the same recipient?" comparisons. Deliberately
 * conservative (it may treat two distinct mailboxes as the same, never the reverse):
 * case-insensitive, and a `+tag` sub-address is ignored (`ops+test@x` reaches `ops@x`).
 */
export function mailboxKey(address: string): string {
  const at = address.lastIndexOf('@');
  const local = address.slice(0, at).toLowerCase();
  const domain = address.slice(at + 1).toLowerCase().replace(/\.$/, '');
  const plus = local.indexOf('+');
  return `${plus === -1 ? local : local.slice(0, plus)}@${domain}`;
}

/** `jane@example.com` -> `j***@example.com` (for logs that must not carry the address). */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${address[0] ?? ''}***@${address.slice(at + 1)}`;
}

/** Replaces any email address inside free text (e.g. an SMTP error) with a masked form. */
export function redactAddresses(text: string): string {
  return text.replace(/[^\s<>,;"'()[\]:]+@[^\s<>,;"'()[\]:]+\.[a-z]{2,}/gi, (match) =>
    maskAddress(match),
  );
}
