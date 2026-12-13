"use client";

/**
 * End-to-End Encryption (E2EE) module sử dụng Web Crypto API chuẩn trình duyệt:
 * - Trao đổi khóa: ECDH (P-256) + HKDF-SHA256
 * - Mã hóa nội dung: AES-GCM 256-bit (chống nghe lén + chống chỉnh sửa dữ liệu)
 * - Sao lưu Private Key an toàn đa thiết bị: PBKDF2-SHA256 (150,000 vòng) + AES-GCM 256-bit
 *
 * Định dạng bản mã (tương thích ngược hoàn toàn với tin nhắn cũ chưa mã hóa):
 * - Chat 1-1:  E2EE:v1:<iv_base64>:<ciphertext_base64>
 * - Chat nhóm: E2EE:g1:<keyVersion>:<iv_base64>:<ciphertext_base64>
 */

const DM_PREFIX = "E2EE:v1:";
const GROUP_PREFIX = "E2EE:g1:";
const PBKDF2_ITERATIONS = 150000;
const APP_HKDF_SALT = new TextEncoder().encode("antigravity-socket-chat-e2ee-salt-v1");

// Cache khóa AES trong bộ nhớ RAM để giải mã tức thì (xóa khi đăng xuất)
const dmAesKeyCache = new Map<string, CryptoKey>();
const groupAesKeyCache = new Map<string, CryptoKey>();

export interface WrappedGroupKeyEntry {
  w: string;   // "<iv_b64>:<cipher_b64>"
  spk: string; // Public Key JWK của người đã bọc khóa
}

export function isE2eeSupported(): boolean {
  return typeof window !== "undefined" && Boolean(window.crypto && window.crypto.subtle);
}

export function isDmEncrypted(text?: string | null): boolean {
  return Boolean(text && text.startsWith(DM_PREFIX));
}

export function isGroupEncrypted(text?: string | null): boolean {
  return Boolean(text && text.startsWith(GROUP_PREFIX));
}

export function isEncryptedPayload(text?: string | null): boolean {
  return isDmEncrypted(text) || isGroupEncrypted(text);
}

export function clearE2eeMemoryCache(): void {
  dmAesKeyCache.clear();
  groupAesKeyCache.clear();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function getCanonicalPubCoord(jwkStr: string): string {
  try {
    const parsed = JSON.parse(jwkStr);
    return `${parsed.x || ""}.${parsed.y || ""}`;
  } catch {
    return jwkStr;
  }
}

/**
 * Tạo cặp khóa ECDH P-256 mới cho tài khoản
 */
export async function generateUserKeyPair(): Promise<{
  publicKeyJwk: string;
  privateKeyJwk: string;
}> {
  const keyPair = await window.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );

  const publicJwk = await window.crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateJwk = await window.crypto.subtle.exportKey("jwk", keyPair.privateKey);

  return {
    publicKeyJwk: JSON.stringify(publicJwk),
    privateKeyJwk: JSON.stringify(privateJwk),
  };
}

/**
 * Tạo mã định danh ngắn (fingerprint) từ Public Key để người dùng đối chiếu an toàn
 */
export async function computeKeyFingerprint(publicKeyJwk: string): Promise<string> {
  if (!isE2eeSupported() || !publicKeyJwk) return "";
  try {
    const coord = getCanonicalPubCoord(publicKeyJwk);
    const digest = await window.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(coord)
    );
    const bytes = new Uint8Array(digest);
    const hex = Array.from(bytes.slice(0, 8))
      .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
      .join("");
    return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
  } catch {
    return "";
  }
}

async function deriveWrappingKeyFromPassword(password: string, saltBytes: Uint8Array): Promise<CryptoKey> {
  const baseKey = await window.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return window.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: toArrayBuffer(saltBytes),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Mã hóa Private Key bằng mật khẩu người dùng để sao lưu an toàn lên Server (đồng bộ đa thiết bị)
 * Server KHÔNG BAO GIỜ biết được Private Key thật.
 */
export async function encryptPrivateKeyWithPassword(
  privateKeyJwk: string,
  password: string
): Promise<{ encryptedPrivateKey: string; keySalt: string }> {
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await deriveWrappingKeyFromPassword(password, salt);

  const ciphertext = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    wrappingKey,
    new TextEncoder().encode(privateKeyJwk)
  );

  return {
    encryptedPrivateKey: `${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`,
    keySalt: bytesToBase64(salt),
  };
}

/**
 * Giải mã bản sao lưu Private Key khi đăng nhập trên thiết bị/trình duyệt mới
 */
export async function decryptPrivateKeyWithPassword(
  encryptedPrivateKey: string,
  keySalt: string,
  password: string
): Promise<string> {
  const parts = encryptedPrivateKey.split(":");
  if (parts.length !== 2) {
    throw new Error("Định dạng khóa sao lưu không hợp lệ!");
  }
  const iv = base64ToBytes(parts[0]);
  const cipherBytes = base64ToBytes(parts[1]);
  const salt = base64ToBytes(keySalt);

  const wrappingKey = await deriveWrappingKeyFromPassword(password, salt);
  const plainBuf = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    wrappingKey,
    toArrayBuffer(cipherBytes)
  );

  return new TextDecoder().decode(plainBuf);
}

/**
 * Dẫn xuất khóa chung AES-GCM 256-bit giữa 2 người dùng bằng ECDH(myPriv, peerPub) + HKDF-SHA256
 */
async function derivePairwiseAesKey(
  myPrivateKeyJwk: string,
  myPublicKeyJwk: string,
  peerPublicKeyJwk: string
): Promise<CryptoKey> {
  const myCoord = getCanonicalPubCoord(myPublicKeyJwk);
  const peerCoord = getCanonicalPubCoord(peerPublicKeyJwk);
  const sortedCoords = [myCoord, peerCoord].sort().join("|");
  const cacheKey = `${myCoord}::${peerCoord}`;

  const cached = dmAesKeyCache.get(cacheKey);
  if (cached) return cached;

  const privKey = await window.crypto.subtle.importKey(
    "jwk",
    JSON.parse(myPrivateKeyJwk),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const pubKey = await window.crypto.subtle.importKey(
    "jwk",
    JSON.parse(peerPublicKeyJwk),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: "ECDH", public: pubKey },
    privKey,
    256
  );

  const hkdfKey = await window.crypto.subtle.importKey(
    "raw",
    sharedBits,
    "HKDF",
    false,
    ["deriveKey"]
  );

  const aesKey = await window.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(APP_HKDF_SALT),
      info: new TextEncoder().encode(`dm-v1:${sortedCoords}`),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );

  dmAesKeyCache.set(cacheKey, aesKey);
  return aesKey;
}

/**
 * Mã hóa tin nhắn Chat 1-1 (DM)
 */
export async function encryptDmText(
  plaintext: string,
  myPrivateKeyJwk: string,
  myPublicKeyJwk: string,
  peerPublicKeyJwk: string
): Promise<string> {
  if (!plaintext) return plaintext;
  const aesKey = await derivePairwiseAesKey(myPrivateKeyJwk, myPublicKeyJwk, peerPublicKeyJwk);
  const iv = window.crypto.getRandomValues(new Uint8Array(12));

  const ciphertext = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    new TextEncoder().encode(plaintext)
  );

  return `${DM_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`;
}

/**
 * Giải mã tin nhắn Chat 1-1 (DM)
 */
export async function decryptDmText(
  payload: string,
  myPrivateKeyJwk: string,
  myPublicKeyJwk: string,
  peerPublicKeyJwk: string
): Promise<string> {
  if (!isDmEncrypted(payload)) return payload;
  try {
    const body = payload.slice(DM_PREFIX.length);
    const parts = body.split(":");
    if (parts.length !== 2) return payload;

    const iv = base64ToBytes(parts[0]);
    const cipherBytes = base64ToBytes(parts[1]);
    const aesKey = await derivePairwiseAesKey(myPrivateKeyJwk, myPublicKeyJwk, peerPublicKeyJwk);

    const plainBuf = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      aesKey,
      toArrayBuffer(cipherBytes)
    );

    return new TextDecoder().decode(plainBuf);
  } catch {
    return "🔒 [Tin nhắn được mã hóa đầu cuối — không thể giải mã]";
  }
}

/**
 * Tạo khóa đối xứng AES-256 ngẫu nhiên mới cho Nhóm chat (Group Key)
 */
export function generateGroupKeyRawB64(): string {
  const raw = window.crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64(raw);
}

async function importGroupAesKey(groupKeyRawB64: string): Promise<CryptoKey> {
  const cached = groupAesKeyCache.get(groupKeyRawB64);
  if (cached) return cached;

  const rawBytes = base64ToBytes(groupKeyRawB64);
  const key = await window.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(rawBytes),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  groupAesKeyCache.set(groupKeyRawB64, key);
  return key;
}

/**
 * Bọc (mã hóa) Group AES Key riêng cho một thành viên bằng khóa ECDH chung giữa người gửi và thành viên đó
 */
export async function wrapGroupKeyForMember(
  groupKeyRawB64: string,
  myPrivateKeyJwk: string,
  myPublicKeyJwk: string,
  memberPublicKeyJwk: string
): Promise<WrappedGroupKeyEntry> {
  const pairwiseKey = await derivePairwiseAesKey(
    myPrivateKeyJwk,
    myPublicKeyJwk,
    memberPublicKeyJwk
  );
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    pairwiseKey,
    new TextEncoder().encode(groupKeyRawB64)
  );

  return {
    w: `${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`,
    spk: myPublicKeyJwk,
  };
}

/**
 * Mở khóa (giải mã) Group AES Key dành cho bản thân
 */
export async function unwrapGroupKey(
  entry: WrappedGroupKeyEntry,
  myPrivateKeyJwk: string,
  myPublicKeyJwk: string
): Promise<string> {
  const parts = entry.w.split(":");
  if (parts.length !== 2) throw new Error("Khóa nhóm bị lỗi định dạng!");

  const iv = base64ToBytes(parts[0]);
  const cipherBytes = base64ToBytes(parts[1]);
  const pairwiseKey = await derivePairwiseAesKey(myPrivateKeyJwk, myPublicKeyJwk, entry.spk);

  const plainBuf = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    pairwiseKey,
    toArrayBuffer(cipherBytes)
  );

  return new TextDecoder().decode(plainBuf);
}

/**
 * Mã hóa tin nhắn Nhóm chat (Group Chat)
 */
export async function encryptGroupText(
  plaintext: string,
  groupKeyRawB64: string,
  keyVersion: number
): Promise<string> {
  if (!plaintext) return plaintext;
  const aesKey = await importGroupAesKey(groupKeyRawB64);
  const iv = window.crypto.getRandomValues(new Uint8Array(12));

  const ciphertext = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    new TextEncoder().encode(plaintext)
  );

  return `${GROUP_PREFIX}${keyVersion}:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`;
}

/**
 * Giải mã tin nhắn Nhóm chat (Group Chat) theo đúng keyVersion trong bản mã
 */
export async function decryptGroupText(
  payload: string,
  groupKeysByVersion: Record<string, string>
): Promise<string> {
  if (!isGroupEncrypted(payload)) return payload;
  try {
    const body = payload.slice(GROUP_PREFIX.length);
    const parts = body.split(":");
    if (parts.length !== 3) return payload;

    const [versionStr, ivB64, cipherB64] = parts;
    const rawKeyB64 = groupKeysByVersion[versionStr];
    if (!rawKeyB64) {
      return "🔒 [Tin nhắn nhóm mã hóa — chưa có khóa phiên bản này]";
    }

    const aesKey = await importGroupAesKey(rawKeyB64);
    const iv = base64ToBytes(ivB64);
    const cipherBytes = base64ToBytes(cipherB64);

    const plainBuf = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      aesKey,
      toArrayBuffer(cipherBytes)
    );

    return new TextDecoder().decode(plainBuf);
  } catch {
    return "🔒 [Tin nhắn nhóm được mã hóa đầu cuối — không thể giải mã]";
  }
}
