/**
 * Identity Management Module
 *
 * Handles smart account creation and user registration. Every function takes the member's secret
 * (see the secret module) and derives the values the circuits need from it.
 * @module identity
 */

const { ethers } = require('ethers');
const { ZKPClient, calculateLeaf: leafOf, computeCommitment } = require('./zkp');
const { deriveRegistrySecrets, deriveAccountSecret } = require('./secret');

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
   * @param {ethers.Signer} [config.signer] - Signer connected to a provider (instead of rpcUrl and privateKey)
   * @param {string} [config.rpcUrl] - RPC endpoint URL
   * @param {string} [config.privateKey] - Admin/signer private key
   * @param {string} config.accountFactoryAddress - MyAccountFactory contract address
   * @param {string} config.registryAddress - MerkleRegistry contract address
   */
  constructor(config) {
    if (config.signer) {
      if (!config.signer.provider) throw new Error('config.signer must be connected to a provider');
      this.signer = config.signer;
      this.provider = config.signer.provider;
    } else {
      this.provider = new ethers.JsonRpcProvider(config.rpcUrl);
      this.signer = new ethers.NonceManager(new ethers.Wallet(config.privateKey, this.provider));
    }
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
   * The member's registry leaf
   * @param {string} secret - the member's secret
   * @returns {Promise<bigint>}
   */
  async calculateLeaf(secret) {
    return calculateLeaf(secret);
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
   * Create one of the member's smart accounts (MyAccount), with the commitment of
   * deriveAccountSecret(secret, { accountIndex, countId: 0 })
   * @param {string} secret - the member's secret
   * @param {Object} options - Options
   * @param {number|bigint} options.accountIndex - which of the member's accounts (default: 0)
   * @param {number} options.salt - Salt value (default: 1)
   * @param {boolean} options.force - Force creation even if exists (default: false)
   * @returns {Promise<{address: string, deployed: boolean, commitment: bigint}>} - Result
   */
  async createSmartAccount(secret, options = {}) {
    if ('countId' in options) {
      throw new Error('createSmartAccount: countId is no longer an option; accountIndex picks one of the member\'s accounts');
    }
    const { accountIndex = 0, salt = 1, force = false } = options;

    const commitment = await computeCommitment(deriveAccountSecret(secret, { accountIndex }));
    const predictedAddress = await this.accountFactory.getSender(commitment, salt);
    const code = await this.provider.getCode(predictedAddress);

    if (!force && code && code !== '0x') {
      return { address: predictedAddress, deployed: false, commitment };
    }

    const tx = await this.accountFactory.createAccount(commitment, salt);
    await tx.wait();

    return { address: predictedAddress, deployed: true, commitment };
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
   * Register the member in the Merkle tree (the signer must be the registry owner)
   * @param {string} secret - the member's secret
   * @returns {Promise<{success: boolean, leaf: bigint, alreadyRegistered: boolean}>}
   */
  async registerUser(secret) {
    const leaf = await calculateLeaf(secret);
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
   * Generate a zero-knowledge proof that the member is registered, bound to a message
   * @param {string} secret - the member's secret
   * @param {Object} options - Options
   * @param {string|bigint} options.message - What the proof authorizes (for a Runner UserOperation,
   *   its userOpHash)
   * @param {string} [options.circuitsPath] - Path to circuits build folder (default: build/circuits
   *   in Node.js, /circuits in a browser)
   * @returns {Promise<{proof: Object, serializedProof: string, root: bigint, publicInputs: Array}>}
   */
  async proveRegistration(secret, options = {}) {
    const zkpClient = new ZKPClient({ circuitsPath: options.circuitsPath });
    const result = await zkpClient.generateRegistrationProof({
      ...deriveRegistrySecrets(secret),
      leaves: await this.getRegisteredLeaves(),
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
   * @param {string} secret - the member's secret
   * @param {Object} options - Options, including the required `message` (see proveRegistration)
   * @returns {Promise<{isValid: boolean, proof: Object, root: bigint}>}
   */
  async proveAndVerifyRegistration(secret, options = {}) {
    const proofResult = await this.proveRegistration(secret, options);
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
 * @param {string} secret - the member's secret
 * @param {Object} options - Options, see IdentityClient.createSmartAccount
 * @returns {Promise<{address: string, deployed: boolean, commitment: bigint}>}
 */
async function createSmartAccount(config, secret, options = {}) {
  const client = new IdentityClient(config);
  return client.createSmartAccount(secret, options);
}

/**
 * Register user (standalone function)
 * @param {Object} config - Configuration
 * @param {string} secret - the member's secret
 * @returns {Promise<Object>}
 */
async function registerUser(config, secret) {
  const client = new IdentityClient(config);
  return client.registerUser(secret);
}

/**
 * The member's registry leaf (standalone function)
 * @param {string} secret - the member's secret
 * @returns {Promise<bigint>}
 */
async function calculateLeaf(secret) {
  const { secret: leafSecret, nullifier } = deriveRegistrySecrets(secret);
  return leafOf(leafSecret, nullifier);
}

/**
 * Prove registration (standalone function)
 * @param {Object} config - Configuration
 * @param {string} secret - the member's secret
 * @param {Object} options - see IdentityClient.proveRegistration; options.message is required
 * @returns {Promise<Object>}
 */
async function proveRegistration(config, secret, options = {}) {
  const client = new IdentityClient(config);
  return client.proveRegistration(secret, options);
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
