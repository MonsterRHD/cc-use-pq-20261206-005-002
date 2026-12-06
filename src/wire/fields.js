import { createHash } from 'node:crypto';

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const hexPattern = /^[0-9a-f]{64}$/;
const base64urlPattern = /^[A-Za-z0-9_-]+$/;
const maxTimestamp = Date.UTC(2100, 0, 1);

export class Problem extends Error {
  constructor(status, code, detail, properties) {
    super(detail);
    this.name = 'Problem';
    this.status = status;
    this.code = code;
    this.properties = properties;
  }

  body() {
    return {
      error: this.code,
      detail: this.message,
      ...this.properties,
    };
  }
}

export function malformed(detail) {
  throw new Problem(400, 'invalid_input', detail);
}

export function conflict(code, detail, properties) {
  throw new Problem(409, code, detail, properties);
}

export function record(value, fields, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    malformed(label + ' must be an object');
  }
  const keys = Object.keys(value);
  if (keys.length !== fields.length || fields.some((key) => !Object.hasOwn(value, key))) {
    malformed(label + ' must contain exactly ' + fields.join(', '));
  }
  return value;
}

export function list(value, lower, upper, label) {
  if (!Array.isArray(value) || value.length < lower || value.length > upper) {
    malformed(label + ' must contain between ' + lower + ' and ' + upper + ' entries');
  }
  return value;
}

export function integer(value, lower, upper, label) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < lower || value > upper) {
    malformed(label + ' must be an integer between ' + lower + ' and ' + upper);
  }
  return value;
}

export function timestamp(value, label) {
  return integer(value, 0, maxTimestamp, label);
}

export function identifier(value, label) {
  if (typeof value !== 'string' || !identifierPattern.test(value)) {
    malformed(label + ' must be a 1–64 character ASCII identifier');
  }
  return value;
}

export function selection(value, options, label) {
  if (!options.includes(value)) {
    malformed(label + ' must be one of ' + options.join(', '));
  }
  return value;
}

export function hexDigest(value, label) {
  if (typeof value !== 'string' || !hexPattern.test(value)) {
    malformed(label + ' must be a lowercase SHA-256 hex digest');
  }
  return value;
}

export function base64url(value, bytes, label) {
  const length = Math.ceil(bytes * 4 / 3);
  if (typeof value !== 'string' || value.length !== length || !base64urlPattern.test(value)) {
    malformed(label + ' must be unpadded base64url encoding of ' + bytes + ' bytes');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== bytes || decoded.toString('base64url') !== value) {
    malformed(label + ' is not canonical base64url');
  }
  return decoded;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function checkObjectKeys(source) {
  const stack = [];
  const tokens = source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],]/gu);
  for (const [token] of tokens) {
    const parent = stack.at(-1);
    if (token === '{' || token === '[') {
      if (stack.length >= 32) malformed('JSON is nested more than 32 levels');
      stack.push(token === '{' ? { keys: new Set(), expectKey: true } : null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token === ',' && parent) {
      parent.expectKey = true;
    } else if (parent?.expectKey) {
      const key = JSON.parse(token);
      if (parent.keys.has(key)) malformed('JSON object fields must be unique');
      parent.keys.add(key);
      parent.expectKey = false;
    }
  }
}

export function utf8Json(bytes) {
  let value;
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(source);
  } catch {
    malformed('body must contain valid UTF-8 JSON');
  }
  checkObjectKeys(source);
  return value;
}

export function indexed(items, keyOf, label) {
  const result = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (result.has(key)) {
      malformed(label + ' contains a duplicate: ' + key);
    }
    result.set(key, item);
  }
  return result;
}
