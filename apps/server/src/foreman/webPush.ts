import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";

/** Web Push without a library: RFC 8291 encryption and RFC 8292 server identification. */

const CURVE = "prime256v1";
/** A contact is expected here. It says nothing about the owner, because the push service sees it. */
const CONTACT = "https://example.com";
/** The browsers' own push services. The server posts to no other address a page hands it. */
const SERVICES =
  /^(?:fcm\.googleapis\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)*push\.apple\.com|(?:[\w-]+\.)*notify\.windows\.com)$/;

const raw = (value: string) => Buffer.from(value, "base64url");

export interface PushTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface VapidKeys {
  /** What a browser subscribes with. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

/** The key pair for these 32 secret bytes. */
export function vapidKeys(secret: Uint8Array): VapidKeys {
  const ecdh = createECDH(CURVE);
  ecdh.setPrivateKey(secret);
  const point = ecdh.getPublicKey();
  return {
    publicKey: point.toString("base64url"),
    privateKey: createPrivateKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        d: Buffer.from(secret).toString("base64url"),
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    }),
  };
}

export function vapidHeader(keys: VapidKeys, endpoint: string, now: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: CONTACT,
  })}`;
  const signature = sign("sha256", Buffer.from(token), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${token}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}

/** Only that browser can read the result. `fixed` is for the RFC's example. */
export function encrypt(
  text: string,
  target: Pick<PushTarget, "p256dh" | "auth">,
  fixed?: { readonly salt: Uint8Array; readonly secret: Uint8Array },
): Buffer {
  const theirs = raw(target.p256dh);
  const ecdh = createECDH(CURVE);
  if (fixed) ecdh.setPrivateKey(fixed.secret);
  else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const derive = (key: Uint8Array, salted: Uint8Array, info: string | Buffer, length: number) =>
    Buffer.from(hkdfSync("sha256", key, salted, info, length));
  const key = derive(
    ecdh.computeSecret(theirs),
    raw(target.auth),
    Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]),
    32,
  );
  const cipher = createCipheriv(
    "aes-128-gcm",
    derive(key, salt, "Content-Encoding: aes128gcm\0", 16),
    derive(key, salt, "Content-Encoding: nonce\0", 12),
  );
  const size = Buffer.alloc(5);
  size.writeUInt32BE(4096);
  size[4] = ours.length;
  return Buffer.concat([
    salt,
    size,
    ours,
    // 2 marks the last record.
    cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** A browser's subscription as it sends it, or null when it is not one this server can use. */
export function readTarget(value: unknown): PushTarget | null {
  const { endpoint, keys } = (value ?? {}) as {
    readonly endpoint?: unknown;
    readonly keys?: { readonly p256dh?: unknown; readonly auth?: unknown };
  };
  if (typeof endpoint !== "string" || endpoint.length > 2000) return null;
  if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string") return null;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (url?.protocol !== "https:" || url.port || url.username || !SERVICES.test(url.hostname))
    return null;
  const target = { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth };
  if (raw(target.p256dh).length !== 65 || raw(target.auth).length !== 16) return null;
  try {
    encrypt("", target);
    return target;
  } catch {
    return null;
  }
}

/** Safari ends a subscription that receives messages without showing them. */
export const showsEveryPush = (endpoint: string) =>
  /(?:^|\.)push\.apple\.com$/.test(new URL(endpoint).hostname);

/** Posts one message and gives the push service's status. A newer one on a topic replaces it. */
export async function post(
  keys: VapidKeys,
  target: PushTarget,
  message: unknown,
  topic: string,
): Promise<number> {
  const response = await fetch(target.endpoint, {
    method: "POST",
    headers: {
      Authorization: vapidHeader(keys, target.endpoint, Date.now()),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
      Topic: createHash("sha256").update(topic).digest("base64url").slice(0, 32),
    },
    body: new Uint8Array(encrypt(JSON.stringify(message), target)),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  return response.status;
}
