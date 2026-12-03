/**
 * Identity Management Module
 *
 * Handles smart account creation and user registration
 * @module identity
 */

const { ethers } = require('ethers');
const circomlibjs = require('circomlibjs');
const ffjavascript = require('ffjavascript');
const { isBrowser, pedersenHashMultipleInputs, computePedersenHash } = require('./utils');
const { ZKPClient } = require('./zkp');

const BN254_FIELD_PRIME = BigInt(
  '21888242871839275222246405745257275088548364400416034343698204186575808495617'
);

// Contract ABIs (minimal interfaces)
const MyAccountFactoryABI = [
  'function createAccount(uint256 commitment, uint256 salt) external returns (address)',
  'function getSender(uint256 commitment, uint256 salt) external view returns (address)',
];

const MerkleRegistryABI = [
  'function registerUser(uint256 leaf) external',
  'function isKnownRoot(uint256 root) external view returns (bool)',
  'function verify(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[2] calldata _pubSignals) external view returns (bool)',
  'function roots(uint256) external view returns (uint256)',
  'function currentRootIndex() external view returns (uint32)',
  'function owner() external view returns (address)',
  'event UserRegistered(uint256 leaf, uint32 index)',
  'error OwnableUnauthorizedAccount(address account)', // registerUser is owner-only
];

/**
 * Identity client for managing smart accounts and user registration
 */
class IdentityClient {
  /**
   * Create an IdentityClient instance
   * @param {Object} config - Configuration object
   * @param {string} config.rpcUrl - RPC endpoint URL
   * @param {string} config.privateKey - Admin/signer private key
   * @param {string} config.accountFactoryAddress - MyAccountFactory contract address
   * @param {string} config.registryAddress - MerkleRegistry contract address
   */
  constructor(config) {
    this.provider = new ethers.JsonRpcProvider(config.rpcUrl);
    const wallet = new ethers.Wallet(config.privateKey, this.provider);
    this.signer = new ethers.NonceManager(wallet);
    this.accountFactoryAddress = config.accountFactoryAddress;
    this.registryAddress = config.registryAddress;

    // Initialize contracts
    this.accountFactory = new ethers.Contract(
      this.accountFactoryAddress,
      MyAccountFactoryABI,
      this.signer
    );
    this.registry = new ethers.Contract(this.registryAddress, MerkleRegistryABI, this.signer);
  }

  /**
   * Calculate Merkle tree leaf from user credentials
   * @param {string} secret - User secret
   * @param {bigint} nullifier - Nullifier value
   * @returns {Promise<bigint>} - Leaf value
   */
  async calculateLeaf(secretOrAddress, maybeSecret, maybeNullifier) {
    const { secret, nullifier } = resolveSecretAndNullifier(
      secretOrAddress,
      maybeSecret,
      maybeNullifier
    );

    const secretBigInt = normalizeToFieldElement(parseSecretToBigInt(secret));
    const nullifierBigInt = normalizeToFieldElement(BigInt(nullifier));

    const src = [secretBigInt, nullifierBigInt];
    const srcHash = await pedersenHashMultipleInputs(src);

    // The register circuit uses the x coordinate of the Pedersen point as the leaf.
    const babyjub = await circomlibjs.buildBabyjub();
    const hP = babyjub.unpackPoint(srcHash);
    const leaf = babyjub.F.toObject(hP[0]);

    return leaf;
  }

  /**
   * Get predicted smart account address
   * @param {bigint|string} commitment - Commitment hash
   * @param {number} salt - Salt value (default: 1)
   * @returns {Promise<string>} - Predicted address
   */
  async getSender(commitment, salt = 1) {
    return this.accountFactory.getSender(commitment, salt);
  }

  /**
   * Create a new smart account
   * @param {string} secret - User secret for commitment
   * @param {Object} options - Options
   * @param {number} options.salt - Salt value (default: 1)
   * @param {boolean} options.force - Force creation even if exists (default: false)
   * @param {number} options.countId - Counter ID for commitment (default: 0)
   * @returns {Promise<{address: string, deployed: boolean}>} - Result
   */
  async createSmartAccount(secret, options = {}) {
    const { salt = 1, force = false, countId = 0 } = options;

    const commitment = await computePedersenHash(secret + countId);
    const predictedAddress = await this.accountFactory.getSender(commitment, salt);
    const code = await this.provider.getCode(predictedAddress);

    if (!force && code && code !== '0x') {
      return { address: predictedAddress, deployed: false };
    }

    const tx = await this.accountFactory.createAccount(commitment, salt);
    await tx.wait();

    return { address: predictedAddress, deployed: true };
  }

  /**
   * Register user to Merkle tree with leaf value
   * @param {bigint} leaf - Leaf value to insert
   * @returns {Promise<{success: boolean, alreadyRegistered: boolean}>}
   */
  async registerUserWithLeaf(leaf) {
    // Check if already registered
    const events = await this.registry.queryFilter(this.registry.filters.UserRegistered());
    const leafs = events.map((event) => event.args.leaf);

    if (leafs.includes(leaf)) {
      return { success: true, alreadyRegistered: true };
    }

    const tx = await this.registry.registerUser(leaf);
    await tx.wait();

    return { success: true, alreadyRegistered: false };
  }

  /**
   * Register user to Merkle tree
   * @param {string} secret - User secret
   * @param {bigint} nullifier - Nullifier value
   * @returns {Promise<{success: boolean, leaf: bigint, alreadyRegistered: boolean}>}
   */
  async registerUser(secretOrAddress, maybeSecret, maybeNullifier) {
    const { secret, nullifier } = resolveSecretAndNullifier(
      secretOrAddress,
      maybeSecret,
      maybeNullifier
    );
    const leaf = await this.calculateLeaf(secret, nullifier);
    const result = await this.registerUserWithLeaf(leaf);
    return { ...result, leaf };
  }

  /**
   * Check if a root is known in the registry
   * @param {bigint} root - Merkle root to check
   * @returns {Promise<boolean>}
   */
  async isKnownRoot(root) {
    return this.registry.isKnownRoot(root);
  }

  /**
   * Get all registered leaves from the registry
   * @returns {Promise<Array<bigint>>}
   */
  async getRegisteredLeaves() {
    const events = await this.registry.queryFilter(this.registry.filters.UserRegistered());
    const sortedEvents = events.sort((a, b) =>
      a.args.index < b.args.index ? -1 : a.args.index > b.args.index ? 1 : 0
    );
    return sortedEvents.map((event) => event.args.leaf);
  }

  /**
   * Get current Merkle root from registry
   * @returns {Promise<bigint>}
   */
  async getCurrentRoot() {
    const currentIndex = await this.registry.currentRootIndex();
    return this.registry.roots(currentIndex);
  }

  /**
   * Generate a zero-knowledge proof that the user is registered, bound to a message
   * Called as (secret, nullifier, options); the legacy (address, secret, nullifier, options) form,
   * from when the leaf included the account address, is still accepted.
   * @param {string} secret - User secret
   * @param {bigint} nullifier - Nullifier value
   * @param {Object} options - Options
   * @param {string|bigint} options.message - What the proof authorizes (for a Runner UserOperation,
   *   its userOpHash)
   * @param {string} [options.circuitsPath] - Path to circuits build folder
   * @returns {Promise<{proof: Object, serializedProof: string, root: bigint, publicInputs: Array}>}
   */
  async proveRegistration(...args) {
    const legacy = args.length >= 3 && (typeof args[2] !== 'object' || args[2] === null);
    const [secret, nullifier, options = {}] = legacy ? args.slice(1) : args;
    let circuitsPath = options.circuitsPath;
    if (!circuitsPath) {
      if (isBrowser) {
        circuitsPath = '/circuits';
      } else {
        const path = require('path');
        circuitsPath = path.join(__dirname, '..', 'build', 'circuits');
      }
    }

    // Get all registered leaves
    const leaves = await this.getRegisteredLeaves();

    // Create ZKP client and generate proof
    const zkpClient = new ZKPClient({ circuitsPath });
    const result = await zkpClient.generateRegistrationProof({
      secret,
      nullifier,
      leaves,
      message: options.message,
    });

    return {
      proof: result.proofComponents,
      serializedProof: result.proof,
      root: result.root,
      publicInputs: result.publicInputs,
    };
  }

  /**
   * Verify a registration proof on-chain
   * @param {Object} proof - Proof components { pA, pB, pC, pubSignals }
   * @returns {Promise<boolean>}
   */
  async verifyRegistration(proof) {
    const { pA, pB, pC, pubSignals } = proof;
    return this.registry.verify(pA, pB, pC, pubSignals);
  }

  /**
   * Complete workflow: generate proof and verify on-chain
   * @param {string} secret - User secret
   * @param {bigint} nullifier - Nullifier value
   * @param {Object} options - Options, including the required `message` (see proveRegistration)
   * @returns {Promise<{isValid: boolean, proof: Object, root: bigint}>}
   */
  async proveAndVerifyRegistration(secret, nullifier, options = {}) {
    const proofResult = await this.proveRegistration(secret, nullifier, options);
    const isValid = await this.verifyRegistration(proofResult.proof);

    return {
      isValid,
      proof: proofResult.proof,
      root: proofResult.root,
      publicInputs: proofResult.publicInputs,
    };
  }
}

/**
 * Create smart account (standalone function)
 * @param {Object} config - Configuration
 * @param {string} secret - User secret
 * @param {Object} options - Options
 * @returns {Promise<{address: string, deployed: boolean}>}
 */
async function createSmartAccount(config, secret, options = {}) {
  const client = new IdentityClient(config);
  return client.createSmartAccount(secret, options);
}

/**
 * Register user (standalone function)
 * @param {Object} config - Configuration
 * @param {string} secret - User secret
 * @param {bigint} nullifier - Nullifier
 * @returns {Promise<Object>}
 */
async function registerUser(config, secretOrAddress, maybeSecret, maybeNullifier) {
  const client = new IdentityClient(config);
  const { secret, nullifier } = resolveSecretAndNullifier(
    secretOrAddress,
    maybeSecret,
    maybeNullifier
  );
  return client.registerUser(secret, nullifier);
}

/**
 * Calculate leaf (standalone function)
 * @param {string} secret - User secret
 * @param {bigint} nullifier - Nullifier
 * @returns {Promise<bigint>}
 */
async function calculateLeaf(secretOrAddress, maybeSecret, maybeNullifier) {
  const { secret, nullifier } = resolveSecretAndNullifier(
    secretOrAddress,
    maybeSecret,
    maybeNullifier
  );

  const secretBigInt = normalizeToFieldElement(parseSecretToBigInt(secret));
  const nullifierBigInt = normalizeToFieldElement(BigInt(nullifier));

  const src = [secretBigInt, nullifierBigInt];
  const srcHash = await pedersenHashMultipleInputs(src);

  // The register circuit uses the x coordinate of the Pedersen point as the leaf.
  const babyjub = await circomlibjs.buildBabyjub();
  const hP = babyjub.unpackPoint(srcHash);
  return babyjub.F.toObject(hP[0]);
}

/**
 * Prove registration (standalone function)
 * @param {Object} config - Configuration
 * @param {...*} args - (secret, nullifier, options) as for IdentityClient.proveRegistration;
 *   options.message is required
 * @returns {Promise<Object>}
 */
async function proveRegistration(config, ...args) {
  const client = new IdentityClient(config);
  return client.proveRegistration(...args);
}

/**
 * Verify registration proof on-chain (standalone function)
 * @param {Object} config - Configuration
 * @param {Object} proof - Proof components
 * @returns {Promise<boolean>}
 */
async function verifyRegistration(config, proof) {
  const client = new IdentityClient(config);
  return client.verifyRegistration(proof);
}

module.exports = {
  IdentityClient,
  createSmartAccount,
  registerUser,
  calculateLeaf,
  proveRegistration,
  verifyRegistration,
};

function resolveSecretAndNullifier(secretOrAddress, maybeSecret, maybeNullifier) {
  if (arguments.length >= 3 && typeof maybeNullifier !== 'undefined') {
    return { secret: maybeSecret, nullifier: maybeNullifier };
  }
  return { secret: secretOrAddress, nullifier: maybeSecret };
}

function normalizeToFieldElement(value) {
  let v = BigInt(value) % BN254_FIELD_PRIME;
  if (v < 0n) v += BN254_FIELD_PRIME;
  return v;
}

function parseSecretToBigInt(secret) {
  if (typeof secret === 'bigint') return secret;
  const s = String(secret);
  const hexMatch = s.match(/^(0x)?[0-9a-fA-F]+$/);
  if (hexMatch) {
    const hex = s.startsWith('0x') || s.startsWith('0X') ? s.slice(2) : s;
    if (hex.length === 0) return 0n;
    return BigInt(`0x${hex}`);
  }
  const secretBuff = new TextEncoder().encode(s);
  return ffjavascript.utils.leBuff2int(secretBuff);
}
