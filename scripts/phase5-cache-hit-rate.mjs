import { readFileSync } from 'node:fs';

const cacheHits = 'cache_hits_total';
const cacheMisses = 'cache_miss_total';
const rbacHits = 'rbac_perm_cache_hits_total';
const rbacMisses = 'rbac_perm_cache_miss_total';
const legacyRbacMisses = 'rbac_perm_cache_misses_total';
const supported = new Set([cacheHits, cacheMisses, rbacHits, rbacMisses, legacyRbacMisses]);

function parseCount(text) {
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts) return null;

  const [, sign, whole, fraction = '', exponent = '0'] = parts;
  if (whole.length + fraction.length === 0) return null;
  let digits = (whole + fraction).replace(/^0+/, '');
  if (digits === '') return 0;
  if (sign === '-') return null;

  // Shift the decimal point before converting to Number. Otherwise rounding
  // or underflow can make a fractional sample look like an integer.
  const shift = Number(exponent) - fraction.length;
  if (!Number.isSafeInteger(shift)) return null;
  if (shift < 0) {
    if (-shift >= digits.length || /[^0]/.test(digits.slice(shift))) return null;
    digits = digits.slice(0, shift);
  } else {
    if (digits.length + shift > 16) return null;
    digits += '0'.repeat(shift);
  }

  const count = Number(digits);
  return Number.isSafeInteger(count) ? count : null;
}

function validTimestamp(text) {
  if (!/^[+-]?\d+$/.test(text)) return false;
  const digits = text.replace(/^[+-]?0*/, '');
  const limit = text.startsWith('-') ? '9223372036854775808' : '9223372036854775807';
  return digits.length < limit.length || (digits.length === limit.length && digits <= limit);
}

function parseSample(text) {
  const labels = new Map();
  let offset = 0;
  if (text.startsWith('{')) {
    const label = /[ \t]*([A-Za-z_][A-Za-z_0-9]*)[ \t]*=[ \t]*"((?:[^"\\\r\n]|\\["\\n])*)"[ \t]*/y;
    offset = 1;
    while (true) {
      const end = /^[ \t]*}/.exec(text.slice(offset));
      if (end) {
        offset += end[0].length;
        break;
      }
      label.lastIndex = offset;
      const field = label.exec(text);
      if (!field || field[1] === '__name__' || labels.has(field[1])) return null;
      const value = field[2].replace(/\\(["\\n])/g, (_, escaped) => escaped === 'n' ? '\n' : escaped);
      labels.set(field[1], value);
      offset = label.lastIndex;
      if (text[offset] === ',') offset++;
      else if (text[offset] !== '}') return null;
    }
  }

  const tail = text.slice(offset);
  const sample = /^[ \t]+(\S+)(?:[ \t]+(\S+))?[ \t]*$/.exec(tail);
  if (!sample || sample[0].length !== tail.length) return null;
  if (sample[2] !== undefined && !validTimestamp(sample[2])) return null;
  const count = parseCount(sample[1]);
  return count === null ? null : { labels, count };
}

const evidence = new Map();
const sums = new Map();
const seen = new Set();
let invalid = false;

for (const line of readFileSync(process.argv[2], 'utf8').split('\n')) {
  const text = line.replace(/^[ \t]+|\r$/g, '');
  const declaration = /^#[ \t]+(?:HELP|TYPE)[ \t]+(\S+)/.exec(text);
  if (declaration && supported.has(declaration[1]) && !evidence.has(declaration[1])) {
    evidence.set(declaration[1], 'declared_only');
  }

  const name = /^[A-Za-z_:][A-Za-z_0-9:]*/.exec(text)?.[0];
  if (!supported.has(name)) continue;
  const sample = parseSample(text.slice(name.length));
  if (!sample) {
    invalid = true;
    evidence.set(name, 'other_sample');
    continue;
  }

  const { labels, count } = sample;
  // An empty label is equivalent to an absent label. Ignore label order and
  // timestamps, and keep separators inside values unambiguous.
  const names = [...labels.keys()].filter(label => labels.get(label) !== '').sort();
  const series = JSON.stringify([name, names.map(label => [label, labels.get(label)])]);
  const sum = (sums.get(name) ?? 0) + count;
  if (seen.has(series) || !Number.isSafeInteger(sum)) {
    invalid = true;
    evidence.set(name, 'other_sample');
    continue;
  }

  seen.add(series);
  sums.set(name, sum);
  if (count > 0) evidence.set(name, 'other_sample');
  else if (evidence.get(name) !== 'other_sample') evidence.set(name, 'zero');
}

let source = 'generic_cache';
let hits = sums.get(cacheHits) ?? 0;
let misses = sums.get(cacheMisses) ?? 0;
if (hits + misses === 0) {
  source = 'rbac_permission_cache';
  hits = sums.get(rbacHits) ?? 0;
  misses = sums.get(rbacMisses) ?? 0;
  const legacyMisses = sums.get(legacyRbacMisses) ?? 0;
  if (misses === 0 && hits + legacyMisses > 0) {
    source = 'rbac_permission_cache_legacy';
    misses = legacyMisses;
  }
}

const total = hits + misses;
const counterInputInvalid = invalid || !Number.isSafeInteger(total);
if (counterInputInvalid || total === 0) {
  const result = {
    source: 'none', hits: 0, misses: 0, total: 0, hit_rate: 0,
    counter_evidence: Object.fromEntries(evidence),
  };
  if (counterInputInvalid) result.counter_input_invalid = true;
  console.log(JSON.stringify(result));
} else {
  const hit_rate = Number(((hits * 100) / total).toFixed(2));
  console.log(JSON.stringify({ source, hits, misses, total, hit_rate }));
}
