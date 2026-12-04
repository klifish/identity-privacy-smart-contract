/**
 * Zero-Knowledge Proof Module
 *
 * Handles ZKP generation and verification for identity proofs
 * Works in both Node.js and browser environments.
 * @module zkp
 */

const snarkjs = require('snarkjs');
const { ethers } = require('ethers');
const circomlibjs = require('circomlibjs');
const MerkleTree = require('fixed-merkle-tree').MerkleTree;
const { isBrowser, initCrypto, pedersenHashMultipleInputs, groth16ExportSolidityCallData } = require('./utils');

const FIELD_SIZE = BigInt(
  '21888242871839275222246405745257275088548364400416034343698204186575808495617'
);

/**
 * Check a circuit input. The circuits take field elements derived from a member's secret (see the
 * secret module), never the secret itself; nothing is reduced mod p here, so a value is hashed
 * exactly as the circuit hashes it.
 */
function fieldElement(value, name) {
  if (typeof value !== 'bigint' || value < 0n || value >= FIELD_SIZE) {
    throw new TypeError(
      `${name} must be a field element (a bigint in [0, p)): a value derived from the member's secret ` +
      'with deriveRegistrySecrets, deriveAccountSecret or deriveUserDataSecret, not the secret itself'
    );
  }
  return value;
}

// x coordinate of the Pedersen hash of the inputs, each as 256 bits, little-endian (Num2Bits(256)).
// The circuits output x: the y coordinate alone is shared by (x, y) and (-x, y).
async function pedersenX(inputs) {
  const { babyjub } = await initCrypto();
  return babyjub.F.toObject(babyjub.unpackPoint(await pedersenHashMultipleInputs(inputs))[0]);
}

/**
 * The commitment circuits/commitment.circom outputs for `value`: Pedersen(value).x. MyAccount and
 * UserData keep it, and accept a commitment proof made with the same value.
 * @param {bigint} value - e.g. deriveAccountSecret(secret) or deriveUserDataSecret(secret)
 * @returns {Promise<bigint>}
 */
async function computeCommitment(value) {
  return pedersenX([fieldElement(value, 'value')]);
}

/**
 * The registry leaf, as circuits/register.circom computes it: Pedersen(secret ‖ nullifier).x
 * @param {bigint} secret - see deriveRegistrySecrets
 * @param {bigint} nullifier - see deriveRegistrySecrets
 * @returns {Promise<bigint>}
 */
async function calculateLeaf(secret, nullifier) {
  return pedersenX([fieldElement(secret, 'secret'), fieldElement(nullifier, 'nullifier')]);
}

function hashLeftRightSync(hasher, left, right) {
  const { mimcsponge, F } = hasher;
  const leftBigInt = BigInt(left);
  const rightBigInt = BigInt(right);

  if (leftBigInt >= FIELD_SIZE) throw new Error('_left should be inside the field');
  if (rightBigInt >= FIELD_SIZE) throw new Error('_right should be inside the field');

  const hash = mimcsponge.multiHash([leftBigInt, rightBigInt], 0, 1);
  return F.toObject(hash);
}

/**
 * Map a 32-byte hash (e.g. a userOpHash, or a message a contract returns) to the field element a
 * proof commits to. Contracts reduce the same way: uint256(hash) % SNARK_SCALAR_FIELD.
 * @param {string|bigint} hash - 0x-prefixed hex string or bigint
 * @returns {bigint}
 */
function messageFromHash(hash) {
  return BigInt(hash) % FIELD_SIZE;
}

function requireMessage(message) {
  if (message === undefined || message === null) {
    throw new Error(
      'message is required: a proof only authorizes the operation it is made for ' +
      '(use messageFromHash(userOpHash) for a UserOperation, or the message the contract returns)'
    );
  }
  return messageFromHash(message);
}

/**
 * ZKP Client for generating and verifying proofs.
 * Works in both Node.js and browser environments.
 */
class ZKPClient {
  /**
   * Create a ZKPClient
   * @param {Object} config - Configuration
   * @param {string} [config.circuitsPath] - Path/URL base to circuits folder
   * @param {Object} [config.circuitFiles] - Explicit circuit file paths/URLs:
   *   { registerWasm, registerZkey, registerVk, commitmentWasm, commitmentZkey, commitmentVk }
   * @param {number} [config.merkleTreeLevel=20] - Merkle tree depth
   */
  constructor(config = {}) {
    this.circuitFiles = config.circuitFiles || null;
    this.merkleTreeLevel = config.merkleTreeLevel || 20;
    this.hasher = null;

    if (config.circuitsPath) {
      this.circuitsPath = config.circuitsPath;
    } else if (!this.circuitFiles) {
      if (isBrowser) {
        this.circuitsPath = '/circuits';
      } else {
        const path = require('path');
        this.circuitsPath = path.join(__dirname, '..', 'build', 'circuits');
      }
    } else {
      this.circuitsPath = null;
    }
  }

  /**
   * Resolve a circuit file path by name.
   * Prefers explicit circuitFiles config, falls back to path construction.
   * @param {string} name - One of: registerWasm, registerZkey, registerVk,
   *   commitmentWasm, commitmentZkey, commitmentVk
   * @returns {string} File path (Node.js) or URL (browser)
   */
  _getCircuitPath(name) {
    if (this.circuitFiles && this.circuitFiles[name]) {
      return this.circuitFiles[name];
    }

    const base = this.circuitsPath;
    if (!base) {
      throw new Error(`Circuit file '${name}' not configured. Provide circuitFiles or circuitsPath.`);
    }

    if (isBrowser) {
      const map = {
        registerWasm: `${base}/register.wasm`,
        registerZkey: `${base}/register_final.zkey`,
        registerVk: `${base}/register_vk.json`,
        commitmentWasm: `${base}/commitment.wasm`,
        commitmentZkey: `${base}/commitment_final.zkey`,
        commitmentVk: `${base}/commitment_vk.json`,
      };
      return map[name];
    } else {
      const path = require('path');
      const map = {
        registerWasm: path.join(base, 'register_js', 'register.wasm'),
        registerZkey: path.join(base, 'register_final.zkey'),
        registerVk: path.join(base, 'register_vk.json'),
        commitmentWasm: path.join(base, 'commitment_js', 'commitment.wasm'),
        commitmentZkey: path.join(base, 'commitment_final.zkey'),
        commitmentVk: path.join(base, 'commitment_vk.json'),
      };
      return map[name];
    }
  }

  /**
   * Initialize the hasher for Merkle tree
   */
  async initHasher() {
    if (!this.hasher) {
      const mimcsponge = await circomlibjs.buildMimcSponge();
      this.hasher = {
        mimcsponge,
        F: mimcsponge.F,
      };
    }
    return this.hasher;
  }

  /**
   * Hash two values for Merkle tree (MiMC sponge)
   * @param {bigint|string} left
   * @param {bigint|string} right
   * @returns {Promise<string>}
   */
  async hashLeftRight(left, right) {
    const hasher = await this.initHasher();
    return hashLeftRightSync(hasher, left, right);
  }

  /**
   * The registry leaf: Pedersen(secret ‖ nullifier).x
   * @param {bigint} secret - see deriveRegistrySecrets
   * @param {bigint} nullifier - see deriveRegistrySecrets
   * @returns {Promise<bigint>}
   */
  async calculateLeaf(secret, nullifier) {
    return calculateLeaf(secret, nullifier);
  }

  /**
   * Generate registration proof (Merkle tree membership), bound to a message
   * @param {Object} params - Proof parameters
   * @param {bigint} params.secret - see deriveRegistrySecrets
   * @param {bigint} params.nullifier - see deriveRegistrySecrets
   * @param {Array<bigint>} params.leaves - All leaves in the tree
   * @param {string|bigint} params.message - What the proof authorizes; for a Runner UserOperation
   *   its userOpHash. The proof is invalid for any other message.
   * @returns {Promise<{proof: string, proofComponents: Object, publicInputs: Array, root: bigint}>}
   *   `proof` is the Runner signature: abi.encode(pA, pB, pC, root)
   */
  async generateRegistrationProof(params) {
    const { secret, nullifier, leaves } = params;
    const message = requireMessage(params.message);

    const wasmPath = this._getCircuitPath('registerWasm');
    const zkeyPath = this._getCircuitPath('registerZkey');

    const merkleProof = await this.buildMerkleProof({ secret, nullifier, leaves });

    const input = {
      root: merkleProof.pathRoot,
      message,
      nullifier,
      secret,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    };

    // Generate proof
    const t0 = Date.now();
    console.log('[zkp] fullProve start', { wasmPath, zkeyPath, leaves: leaves.length });
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasmPath, zkeyPath);
    console.log('[zkp] fullProve done', { ms: Date.now() - t0 });

    // Export to Solidity format
    const { pA, pB, pC, pubSignals } = await groth16ExportSolidityCallData(proof, publicSignals);

    // Encode for the Runner: the contract supplies the message itself, so only the root travels along
    const serializedProof = ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint[2]', 'uint[2][2]', 'uint[2]', 'uint256'],
      [pA, pB, pC, merkleProof.pathRoot]
    );

    return {
      proof: serializedProof,
      proofComponents: { pA, pB, pC, pubSignals },
      publicInputs: publicSignals,
      root: merkleProof.pathRoot,
    };
  }

  /**
   * Build Merkle proof without generating a SNARK
   * @param {Object} params - Proof parameters
   * @returns {Promise<{leaf: bigint, pathRoot: bigint, pathElements: Array, pathIndices: Array, leafIndex: number}>}
   */
  async buildMerkleProof(params) {
    const { secret, nullifier, leaves } = params;

    const leaf = await calculateLeaf(secret, nullifier);
    const hasher = await this.initHasher();
    const tree = new MerkleTree(this.merkleTreeLevel, leaves, {
      hashFunction: (left, right) => hashLeftRightSync(hasher, left, right),
    });

    const leafIndex = tree.indexOf(leaf);
    if (leafIndex < 0) {
      throw new Error('Not a member: the leaf of this secret and nullifier is not among the leaves');
    }
    const merkleProof = tree.proof(leaf);

    return {
      leaf,
      pathRoot: merkleProof.pathRoot,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
      leafIndex,
    };
  }

  /**
   * Generate commitment proof (knowledge of the value behind a commitment), bound to a message
   * @param {bigint} value - the value behind the commitment: for a MyAccount
   *   deriveAccountSecret(secret, { accountIndex, countId: countId() - 1 }), for a UserData
   *   deriveUserDataSecret(secret, { index })
   * @param {Object} options - Options
   * @param {string|bigint} options.message - What the proof authorizes: the userOpHash of a
   *   MyAccount UserOperation, or what MyAccount.rotationMessage / signatureMessage or
   *   UserData.updateMessage returns. The proof is invalid for any other message.
   * @returns {Promise<{proof: string, proofComponents: Object, publicInputs: Array}>}
   *   `proof` is abi.encode(pA, pB, pC); contracts supply the public signals themselves.
   *   publicInputs is [computeCommitment(value), message].
   */
  async generateCommitmentProof(value, options = {}) {
    if (typeof options !== 'object' || options === null) {
      throw new Error('generateCommitmentProof(value, { message }): the second argument is an options object');
    }
    if ('domain' in options) {
      throw new Error('options.domain is no longer supported: pass the value derived for the use, e.g. deriveUserDataSecret(secret)');
    }
    const message = requireMessage(options.message);

    const wasmPath = this._getCircuitPath('commitmentWasm');
    const zkeyPath = this._getCircuitPath('commitmentZkey');

    const input = { secret: fieldElement(value, 'value'), message };

    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasmPath, zkeyPath);

    const { pA, pB, pC, pubSignals } = await groth16ExportSolidityCallData(proof, publicSignals);

    const serializedProof = ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint[2]', 'uint[2][2]', 'uint[2]'],
      [pA, pB, pC]
    );

    return {
      proof: serializedProof,
      proofComponents: { pA, pB, pC, pubSignals },
      publicInputs: publicSignals,
    };
  }

  /**
   * Verify proof locally using verification key
   * @param {Object} proof - Proof object from snarkjs
   * @param {Array} publicSignals - Public signals
   * @param {string} circuitName - 'register' or 'commitment'
   * @returns {Promise<boolean>}
   */
  async verifyProofLocally(proof, publicSignals, circuitName) {
    const vkeyPath = this._getCircuitPath(`${circuitName}Vk`);
    let vkey;
    if (isBrowser) {
      const resp = await fetch(vkeyPath);
      if (!resp.ok) throw new Error(`Failed to fetch verification key: ${vkeyPath}`);
      vkey = await resp.json();
    } else {
      const fs = require('fs');
      vkey = JSON.parse(fs.readFileSync(vkeyPath, 'utf-8'));
    }
    return snarkjs.groth16.verify(vkey, publicSignals, proof);
  }
}

/**
 * Generate registration proof (standalone function)
 * @param {Object} config - Configuration with circuitsPath or circuitFiles
 * @param {Object} params - Proof parameters
 * @returns {Promise<Object>}
 */
async function generateRegistrationProof(config, params) {
  const client = new ZKPClient(config);
  return client.generateRegistrationProof(params);
}

/**
 * Generate commitment proof (standalone function)
 * @param {Object} config - Configuration with circuitsPath or circuitFiles
 * @param {bigint} value - the value behind the commitment, see ZKPClient.generateCommitmentProof
 * @param {Object} options - { message }, see ZKPClient.generateCommitmentProof
 * @returns {Promise<Object>}
 */
async function generateCommitmentProof(config, value, options = {}) {
  const client = new ZKPClient(config);
  return client.generateCommitmentProof(value, options);
}

module.exports = {
  ZKPClient,
  calculateLeaf,
  computeCommitment,
  generateRegistrationProof,
  generateCommitmentProof,
  messageFromHash,
};
