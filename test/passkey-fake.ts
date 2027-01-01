/**
 * A software passkey (a WebAuthn authenticator in memory) for tests: a P-256 key, "none"
 * attestation, user presence and verification set. It signs whatever challenge the server sends,
 * for the origin it was made for, exactly as a browser's authenticator would.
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

export interface FakePasskey {
  id: string;
  origin: string;
  register(options: { challenge: string; rp: { id?: string } }): Record<string, unknown>;
  assert(options: { challenge: string; rpId?: string }, overrides?: { origin?: string }): Record<string, unknown>;
}

export function fakePasskey(origin: string): FakePasskey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) as { privateKey: KeyObject; publicKey: KeyObject };
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const credId = randomBytes(16);
  let counter = 0;
  const rpId = new URL(origin).hostname;

  const authData = (flags: number, attested?: Buffer) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(++counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), c, ...(attested ? [attested] : [])]);
  };
  const clientData = (type: string, challenge: string, o = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));

  return {
    id: b64u(credId),
    origin,
    register(options) {
      const cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const len = Buffer.from([credId.length >> 8, credId.length & 255]);
      const data = authData(0x45, Buffer.concat([Buffer.alloc(16), len, credId, cose]));
      return {
        id: b64u(credId),
        rawId: b64u(credId),
        type: 'public-key',
        response: { clientDataJSON: b64u(clientData('webauthn.create', options.challenge)), attestationObject: b64u(cbor({ fmt: 'none', attStmt: {}, authData: data })), transports: ['internal'] },
        clientExtensionResults: {},
      };
    },
    assert(options, overrides = {}) {
      const data = authData(0x05);
      const cd = clientData('webauthn.get', options.challenge, overrides.origin);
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
