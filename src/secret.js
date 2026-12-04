/**
 * Member secrets
 *
 * A member keeps a single secret: 32 random bytes, written as 0x followed by 64 hex digits. The
 * circuits never take it directly. Each use gets its own value derived from it:
 *
 *   keccak256(abi.encode("identity-privacy-sdk/v1", purpose, indices, secret)) mod 2^248
 *
 *   purpose                    indices (uint256[])       circuit input of
 *   "MerkleRegistry.secret"    []                        the registry leaf, Pedersen(secret ‖ nullifier)
 *   "MerkleRegistry.nullifier" []                        the registry leaf
 *   "MyAccount"                [accountIndex, countId]   commitment number countId of the member's account accountIndex
 *   "UserData"                 [index]                   the commitment of the member's UserData number index
 *
 * Every derived value is below 2^248, so it is a field element as it stands: nothing is reduced
 * mod p on the way into a circuit. The values are independent of each other, so the public values
 * made from them (the leaf, the commitments) cannot be linked to each other or checked against
 * guesses without the secret. A Pedersen hash of the secret with a suffix appended had neither
 * property: the hashes of two inputs that differ only in a known part differ by a point anyone can
 * compute, which links them.
 *
 * Never use a string a person chose as the secret: every value derived from it could be checked
 * against guesses offline.
 * @module secret
 */

const { ethers } = require('ethers');

const DERIVATION_TAG = 'identity-privacy-sdk/v1';
const VALUE_MASK = (1n << 248n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * A new member secret.
 * @returns {string} 32 random bytes: 0x followed by 64 hex digits
 */
function generateSecret() {
  return ethers.hexlify(ethers.randomBytes(32));
}

/**
 * Check a member secret.
 * @param {string} secret - 0x followed by 64 hex digits
 * @returns {string} the secret in lower case
 */
function parseSecret(secret) {
  if (typeof secret !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(secret)) {
    throw new TypeError(
      "A member's secret is 32 bytes written as 0x followed by 64 hex digits; make one with generateSecret()"
    );
  }
  return secret.toLowerCase();
}

function toIndex(value, name) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n && value <= MAX_UINT256) return value;
  throw new TypeError(`${name} must be a non-negative integer`);
}

function derive(secret, purpose, indices) {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['string', 'string', 'uint256[]', 'bytes32'],
    [DERIVATION_TAG, purpose, indices, parseSecret(secret)]
  );
  return BigInt(ethers.keccak256(encoded)) & VALUE_MASK;
}

/**
 * The inputs of the member's registry leaf, Pedersen(secret ‖ nullifier).
 * @param {string} secret - the member's secret
 * @returns {{secret: bigint, nullifier: bigint}} what ZKPClient.calculateLeaf and
 *   generateRegistrationProof take
 */
function deriveRegistrySecrets(secret) {
  return {
    secret: derive(secret, 'MerkleRegistry.secret', []),
    nullifier: derive(secret, 'MerkleRegistry.nullifier', []),
  };
}

/**
 * The value behind one commitment of one of the member's accounts (MyAccount).
 * @param {string} secret - the member's secret
 * @param {Object} [options]
 * @param {number|bigint} [options.accountIndex=0] - which of the member's accounts
 * @param {number|bigint} [options.countId=0] - which commitment of the account: 0 when it is
 *   created, and the account's current commitment is number countId() - 1
 * @returns {bigint}
 */
function deriveAccountSecret(secret, { accountIndex = 0, countId = 0 } = {}) {
  return derive(secret, 'MyAccount', [toIndex(accountIndex, 'accountIndex'), toIndex(countId, 'countId')]);
}

/**
 * The value behind the commitment of one of the member's UserData contracts.
 * @param {string} secret - the member's secret
 * @param {Object} [options]
 * @param {number|bigint} [options.index=0] - which of the member's UserData contracts
 * @returns {bigint}
 */
function deriveUserDataSecret(secret, { index = 0 } = {}) {
  return derive(secret, 'UserData', [toIndex(index, 'index')]);
}

module.exports = {
  generateSecret,
  parseSecret,
  deriveRegistrySecrets,
  deriveAccountSecret,
  deriveUserDataSecret,
};
