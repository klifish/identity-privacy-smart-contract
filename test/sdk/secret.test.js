/**
 * Member secrets: the secret's format, the values derived from it for the circuits, and why they
 * are derived (the public values of one member cannot be linked to each other).
 */
const assert = require('assert');
const crypto = require('crypto');
const { ethers } = require('ethers');
const {
  generateSecret,
  parseSecret,
  deriveRegistrySecrets,
  deriveAccountSecret,
  deriveUserDataSecret,
} = require('../../src/secret');
const { calculateLeaf, computeCommitment } = require('../../src/zkp');
const { initCrypto } = require('../../src/utils');

const SECRET = '0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const FIELD_SIZE = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

describe('Secret Module', function () {
  this.timeout(60000);

  describe('generateSecret and parseSecret', function () {
    it('makes 32 random bytes, 0x and 64 hex digits', function () {
      const secret = generateSecret();
      assert.match(secret, /^0x[0-9a-f]{64}$/);
      assert.notStrictEqual(generateSecret(), secret);
      assert.strictEqual(parseSecret(secret), secret);
    });

    it('accepts upper-case digits and returns lower case', function () {
      assert.strictEqual(parseSecret('0x' + SECRET.slice(2).toUpperCase()), SECRET);
    });

    it('rejects anything else, strings a person chose in particular', function () {
      const wrong = ['my-secret', 'user-secret-phrase', SECRET.slice(2), SECRET.slice(0, -2), SECRET + '00',
        '0X' + SECRET.slice(2), '0x' + 'g'.repeat(64), BigInt(SECRET), undefined];
      for (const secret of wrong) {
        assert.throws(() => parseSecret(secret), /0x followed by 64 hex digits/, String(secret));
        assert.throws(() => deriveAccountSecret(secret), /0x followed by 64 hex digits/, String(secret));
      }
    });
  });

  describe('derivation', function () {
    // Members' identities depend on these values: changing the derivation would lock them out.
    it('derives the same values as ever', async function () {
      const registry = deriveRegistrySecrets(SECRET);
      assert.strictEqual(registry.secret, 0x74310c2471b9411621fefab930f9a1b8a2f70336d0a9d07ff226a9413a6b25n);
      assert.strictEqual(registry.nullifier, 0xa8fac01d988bc7e71f2ecbc261c21667a7ec218cb83a11966eb6a5334d4e94n);
      assert.strictEqual(deriveAccountSecret(SECRET), 0xb0cf4958782543c42a93d3e63384ef7f19ed4448c39b755380a827ec472809n);
      assert.strictEqual(deriveAccountSecret(SECRET, { accountIndex: 1, countId: 2 }),
        0xf046236886f989835c7a7781872cf7d3bcd6076efb27052b095275b12fe642n);
      assert.strictEqual(deriveUserDataSecret(SECRET), 0x7ff6284296b48a10c09fb302e02b815db57e919d21c709e198b59cf795c227n);

      assert.strictEqual(await calculateLeaf(registry.secret, registry.nullifier),
        0x2f8445b3fe84ef22c483de312204619d0d53a63bb22352ab73bf4bbf9a81f70en);
      assert.strictEqual(await computeCommitment(deriveAccountSecret(SECRET)),
        0xbe20c0e6b9b39112b817486322d475519da26d39b07e51156b75213a9c2cdaan);
      assert.strictEqual(await computeCommitment(deriveUserDataSecret(SECRET)),
        0x294ef9d7267e290a31452bd0ff4d78890c5fcef879096e135f880d68ef787ab2n);
    });

    it('is keccak256(abi.encode(tag, purpose, indices, secret)) mod 2^248, as SDK.md documents', function () {
      const spec = (purpose, indices) => BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ['string', 'string', 'uint256[]', 'bytes32'], ['identity-privacy-sdk/v1', purpose, indices, SECRET]))) % (1n << 248n);

      assert.strictEqual(deriveRegistrySecrets(SECRET).secret, spec('MerkleRegistry.secret', []));
      assert.strictEqual(deriveRegistrySecrets(SECRET).nullifier, spec('MerkleRegistry.nullifier', []));
      assert.strictEqual(deriveAccountSecret(SECRET, { accountIndex: 1, countId: 2 }), spec('MyAccount', [1n, 2n]));
      assert.strictEqual(deriveUserDataSecret(SECRET, { index: 3 }), spec('UserData', [3n]));
    });

    it('gives every use its own value, below 2^248 and so a field element as it stands', function () {
      const values = (secret) => [
        ...Object.values(deriveRegistrySecrets(secret)),
        ...[0, 1, 2].flatMap((accountIndex) => [0, 1, 2].map((countId) => deriveAccountSecret(secret, { accountIndex, countId }))),
        ...[0, 1, 2].map((index) => deriveUserDataSecret(secret, { index })),
      ];
      const mine = values(generateSecret());
      const all = [...mine, ...values(generateSecret())];

      assert.strictEqual(new Set(all).size, all.length);
      for (const value of mine) assert.ok(value >= 0n && value < 1n << 248n && value < FIELD_SIZE);
    });

    it('takes indices as non-negative integers, numbers or bigints', function () {
      assert.strictEqual(deriveAccountSecret(SECRET, { accountIndex: 1, countId: 2 }),
        deriveAccountSecret(SECRET, { accountIndex: 1n, countId: 2n }));
      for (const countId of [-1, 1.5, NaN, '1', -1n]) {
        assert.throws(() => deriveAccountSecret(SECRET, { countId }), /countId must be a non-negative integer/, String(countId));
      }
      assert.throws(() => deriveUserDataSecret(SECRET, { index: -1 }), /index must be a non-negative integer/);
    });

    it('is the only way into the circuits: the ZKP functions refuse the secret itself', async function () {
      await assert.rejects(computeCommitment(SECRET), /field element/);
      await assert.rejects(calculateLeaf(SECRET, 1n), /field element/);
      await assert.rejects(calculateLeaf(1n, 'nullifier'), /field element/);
      await assert.rejects(computeCommitment(5), /field element/);
      await assert.rejects(computeCommitment(-1n), /field element/);
      await assert.rejects(computeCommitment(FIELD_SIZE), /field element/); // not reduced mod p
    });
  });

  // Why the values are derived. A Pedersen hash adds up one term per 4-bit window of its input, so
  // the hashes of two inputs that differ only in a known part (a suffix such as a countId or
  // "UserData") differ by a point anyone can compute from any input of the same length. The chain
  // shows only the x coordinate; y follows up to its sign.
  describe('unlinkability', function () {
    let babyjub;
    let pedersen;
    let F;
    before(async function () {
      ({ babyjub, pedersen } = await initCrypto());
      F = babyjub.F;
    });

    const point = (bytes) => babyjub.unpackPoint(pedersen.hash(bytes));
    const x = (bytes) => F.toObject(point(bytes)[0]);
    const sub = (P, Q) => babyjub.addPoint(P, [F.neg(Q[0]), Q[1]]);
    const same = (P, Q) => F.eq(P[0], Q[0]) && F.eq(P[1], Q[1]);
    // the points with this x: y^2 = (1 - a x^2) / (1 - d x^2)
    function lift(value) {
      const X = F.e(value);
      const x2 = F.square(X);
      const y = F.sqrt(F.div(F.sub(F.one, F.mul(babyjub.A, x2)), F.sub(F.one, F.mul(babyjub.D, x2))));
      return y === null ? [] : [[X, y], [X, F.neg(y)]];
    }
    // The attack: for some secret length L, is a - b the difference that the two constructions give
    // for a dummy secret of length L? Returns L, or null.
    function linked(a, b, constructA, constructB) {
      for (let length = 1; length <= 31; length++) {
        const dummy = 'x'.repeat(length);
        let difference;
        try { difference = sub(constructA(dummy), constructB(dummy)); } catch { continue; } // too long
        for (const P of lift(a)) for (const Q of lift(b)) if (same(sub(P, Q), difference)) return length;
      }
      return null;
    }

    // The construction this SDK used before: a commitment was Pedersen(UTF-8(secret + suffix)).x,
    // the input padded to 32 bytes, and the leaf Pedersen(secret ‖ nullifier).x with the UTF-8
    // secret read as a little-endian number.
    const suffixed = (secret, suffix) => { const bytes = new Uint8Array(32); bytes.set(new TextEncoder().encode(secret + suffix)); return bytes; };
    const leafWithNullifier0 = (secret) => { const bytes = new Uint8Array(64); bytes.set(new TextEncoder().encode(secret)); return bytes; };
    const account = (countId) => (secret) => point(suffixed(secret, String(countId)));
    const userData = (secret) => point(suffixed(secret, 'UserData'));
    const leaf = (secret) => point(leafWithNullifier0(secret));

    it('links the public values of a random secret made the former way, and finds its length', function () {
      const secret = crypto.randomBytes(12).toString('base64url'); // 16 random characters, 96 bits
      const other = crypto.randomBytes(12).toString('base64url');
      const mine = x(suffixed(secret, '0'));

      assert.strictEqual(linked(mine, x(suffixed(secret, 'UserData')), account(0), userData), 16);
      assert.strictEqual(linked(mine, x(suffixed(secret, '1')), account(0), account(1)), 16);
      assert.strictEqual(linked(mine, x(leafWithNullifier0(secret)), account(0), leaf), 16);
      assert.strictEqual(linked(mine, x(suffixed(other, 'UserData')), account(0), userData), null);
      assert.strictEqual(linked(mine, x(leafWithNullifier0(other)), account(0), leaf), null);
    });

    it("finds no link between a member's derived values", async function () {
      const secret = generateSecret();
      const registry = deriveRegistrySecrets(secret);
      const mine = await computeCommitment(deriveAccountSecret(secret));

      assert.strictEqual(linked(mine, await computeCommitment(deriveUserDataSecret(secret)), account(0), userData), null);
      assert.strictEqual(linked(mine, await computeCommitment(deriveAccountSecret(secret, { accountIndex: 1 })), account(0), account(1)), null);
      assert.strictEqual(linked(mine, await calculateLeaf(registry.secret, registry.nullifier), account(0), leaf), null);
    });
  });
});
