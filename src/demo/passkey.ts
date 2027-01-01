/**
 * The demo maintainer's passkey: a WebAuthn authenticator in this process's memory (a P-256 key,
 * "none" attestation, user presence and verification set). It never leaves the demo process and
 * dies with it. It signs challenges the server issued, for the demo's own origin, exactly as a
 * browser's authenticator would, so enrolment, sign-in and approvals run through the real
 * verification code: the demo skips the person, not the checks.
 *
 * (test/passkey-fake.ts is the same authenticator for the tests; kept apart so product code never
 * imports from test/.)
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

type Cbor = number | string | Buffer | Cbor[] | Map<Cbor, Cbor> | { [k: string]: Cbor };

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}
function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

const b64u = (b: Buffer) => b.toString('base64url');
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();

export interface DemoPasskey {
  register(options: { challenge: string }): Record<string, unknown> & { name: string };
  assert(options: { challenge: string }): Record<string, unknown>;
}

export function demoPasskey(origin: string): DemoPasskey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) as { privateKey: KeyObject; publicKey: KeyObject };
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const credId = randomBytes(16);
  const rpId = new URL(origin).hostname;
  let counter = 0;

  const authData = (flags: number, attested?: Buffer) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(++counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), c, ...(attested ? [attested] : [])]);
  };
  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    register(options) {
      const cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const len = Buffer.from([credId.length >> 8, credId.length & 255]);
      const data = authData(0x45, Buffer.concat([Buffer.alloc(16), len, credId, cose]));
      return {
        id: b64u(credId),
        rawId: b64u(credId),
        type: 'public-key',
        name: 'demo passkey (held by the demo process)',
        response: { clientDataJSON: b64u(clientData('webauthn.create', options.challenge)), attestationObject: b64u(cbor({ fmt: 'none', attStmt: {}, authData: data })), transports: ['internal'] },
        clientExtensionResults: {},
      };
    },
    assert(options) {
      const data = authData(0x05);
      const cd = clientData('webauthn.get', options.challenge);
      return {
        id: b64u(credId),
        rawId: b64u(credId),
        type: 'public-key',
        response: { clientDataJSON: b64u(cd), authenticatorData: b64u(data), signature: b64u(sign('sha256', Buffer.concat([data, sha256(cd)]), privateKey)) },
        clientExtensionResults: {},
      };
    },
  };
}
