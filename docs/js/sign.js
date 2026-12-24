// Creates a signing key and signs APKs (APK Signature Scheme v2, Android 7+).

const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const RSA_SHA256 = 0x0103;
const V2_BLOCK = 0x7109871a;
const CHUNK = 1024 * 1024;

function concat(...chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function u32(...values) {
  const out = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((value, i) => out.setUint32(i * 4, value, true));
  return new Uint8Array(out.buffer);
}

function u64(value) {
  const out = new DataView(new ArrayBuffer(8));
  out.setBigUint64(0, BigInt(value), true);
  return new Uint8Array(out.buffer);
}

const prefixed = (...chunks) => {
  const body = concat(...chunks);
  return concat(u32(body.length), body);
};

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

// ---- a minimal self-signed certificate, in DER

function der(tag, ...content) {
  const body = concat(...content);
  const length = [];
  for (let n = body.length; n > 0; n >>>= 8) length.unshift(n & 255);
  const size = body.length < 128 ? [body.length] : [0x80 | length.length, ...length];
  return concat(Uint8Array.of(tag, ...size), body);
}

const SHA256_WITH_RSA = der(
  0x30,
  der(0x06, Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b)),
  der(0x05),
);

async function selfSigned(keys, publicKey) {
  const text = (s) => new TextEncoder().encode(s);
  const serial = crypto.getRandomValues(new Uint8Array(8));
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, without a leading zero
  const commonName = der(0x30, der(0x06, Uint8Array.of(0x55, 0x04, 0x03)), der(0x0c, text("Ren'Py to APK")));
  const name = der(0x30, der(0x31, commonName));
  const validity = der(0x30, der(0x17, text("200101000000Z")), der(0x18, text("20700101000000Z")));
  const body = der(
    0x30, der(0xa0, der(0x02, Uint8Array.of(2))), der(0x02, serial), SHA256_WITH_RSA, name, validity, name, publicKey,
  );
  const signature = new Uint8Array(await crypto.subtle.sign(ALGORITHM, keys.privateKey, body));
  return der(0x30, body, SHA256_WITH_RSA, der(0x03, Uint8Array.of(0), signature));
}

/** Returns { privateKey, publicKey, certificate }. The private key cannot be exported. */
export async function createIdentity() {
  const keys = await crypto.subtle.generateKey(
    { ...ALGORITHM, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) }, false, ["sign", "verify"],
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  return { privateKey: keys.privateKey, publicKey, certificate: await selfSigned(keys, publicKey) };
}

// ---- signing

/** Hashes the APK in 1 MB chunks, as the scheme prescribes. */
async function contentDigest(sections, onProgress) {
  const chunks = [];
  for (const section of sections) {
    for (let at = 0; at < section.size; at += CHUNK) chunks.push(section.slice(at, at + CHUNK));
  }
  const digests = new Array(chunks.length);
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      const data = new Uint8Array(await chunks[i].arrayBuffer());
      digests[i] = await sha256(concat(Uint8Array.of(0xa5), u32(data.length), data));
      onProgress(i / chunks.length);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return sha256(concat(Uint8Array.of(0x5a), u32(chunks.length), ...digests));
}

/** Takes the sections from ApkWriter.finish() and returns the signed APK as a Blob. */
export async function signApk({ entries, directory, end }, identity, onProgress = () => {}) {
  const digest = await contentDigest([entries, directory, new Blob([end])], onProgress);
  const signedData = concat(
    prefixed(prefixed(u32(RSA_SHA256), prefixed(digest))),
    prefixed(prefixed(identity.certificate)),
    prefixed(),
  );
  const signature = new Uint8Array(await crypto.subtle.sign(ALGORITHM, identity.privateKey, signedData));
  const signer = prefixed(
    prefixed(signedData),
    prefixed(prefixed(u32(RSA_SHA256), prefixed(signature))),
    prefixed(identity.publicKey),
  );
  const value = prefixed(signer);

  const pair = concat(u64(value.length + 4), u32(V2_BLOCK), value);
  const size = u64(pair.length + 24);
  const block = concat(size, pair, size, new TextEncoder().encode("APK Sig Block 42"));

  const finalEnd = new DataView(end.buffer.slice(0));
  finalEnd.setUint32(16, entries.size + block.length, true);
  return new Blob([entries, block, directory, finalEnd], { type: "application/vnd.android.package-archive" });
}
