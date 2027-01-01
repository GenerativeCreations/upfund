import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputFor, usage } from '../src/cli/args';
import type { OpDescription } from '../src/cli/http';

// A flag for a field that may also be null (a tagline, a label's description) is that field's type,
// not JSON: `--tagline 2024` is the text "2024". `null` still clears it.
const nullable = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const op = { name: 'x.update', cli: ['x', 'update'], pathParams: [], input: { type: 'object', properties: { tagline: nullable('string'), size: nullable('integer'), extra: { type: 'object' } } } } as unknown as OpDescription;

test('a text-or-null flag takes its value as text; null clears it', () => {
  assert.deepEqual(inputFor(op, ['--tagline', '2024'], undefined), { tagline: '2024' });
  assert.deepEqual(inputFor(op, ['--tagline', 'true'], undefined), { tagline: 'true' });
  assert.deepEqual(inputFor(op, ['--tagline', 'null'], undefined), { tagline: null });
  assert.deepEqual(inputFor(op, ['--size', '3'], undefined), { size: 3 });
  assert.deepEqual(inputFor(op, ['--size', 'null'], undefined), { size: null });
  assert.deepEqual(inputFor(op, ['--extra', '{"a":1}'], undefined), { extra: { a: 1 } });
  assert.match(usage(op), /\[--tagline <string>\]/);
});
