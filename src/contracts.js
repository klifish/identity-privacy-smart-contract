/**
 * Contract Addresses Management Module
 *
 * Manages deployed contract addresses for different networks
 * @module contracts
 */

const { isBrowser } = require('./utils');

// The current Polygon Amoy deployment (written by scripts/deploy/deploy.js). Required rather than
// read from disk so that bundlers include it and browser builds have the addresses as well.
const AMOY_DEPLOYMENT = require('../deployments/amoy.json');

/**
 * Contract addresses of the current Polygon Amoy deployment: the record's contracts (Registry,
 * Runner, VerifyingPaymaster, ...) and `entryPoint`, the ERC-4337 v0.7 EntryPoint.
 */
const POLYGON_AMOY_ADDRESSES = {
  entryPoint: AMOY_DEPLOYMENT.contracts.EntryPoint,
  ...AMOY_DEPLOYMENT.contracts,
};

/**
 * Contract addresses manager
 */
class ContractAddresses {
  /**
   * Create a ContractAddresses manager
   * @param {Object} config - Configuration
   * @param {string} [config.deployedContractsPath] - Path to a deployment record (default:
   *   deployments/<network>.json, written by scripts/deploy/deploy.js)
   * @param {string} [config.network='amoy'] - Network whose record to read by default
   * @param {Object} config.addresses - Manual addresses override
   */
  constructor(config = {}) {
    this.addresses = config.addresses || {};
    this._cache = null;
    // without a file system (browser), the default Amoy record comes from the bundled copy
    this._useBundledAmoy = !config.deployedContractsPath && (config.network || 'amoy') === 'amoy';

    if (config.deployedContractsPath) {
      this.deployedContractsPath = config.deployedContractsPath;
    } else if (!isBrowser) {
      const path = require('path');
      this.deployedContractsPath = path.join(__dirname, '..', 'deployments', `${config.network || 'amoy'}.json`);
    } else {
      this.deployedContractsPath = null;
    }
  }

  /**
   * Load deployed contracts from file
   * @returns {Object} - Deployed contracts
   */
  _loadDeployedContracts() {
    if (this._cache) return this._cache;

    if (isBrowser || !this.deployedContractsPath) {
      this._cache = isBrowser && this._useBundledAmoy ? { ...AMOY_DEPLOYMENT.contracts } : {};
      return this._cache;
    }

    try {
      const fs = require('fs');
      if (fs.existsSync(this.deployedContractsPath)) {
        const record = JSON.parse(fs.readFileSync(this.deployedContractsPath, 'utf8'));
        // deployment records keep the addresses under `contracts`; older files are flat
        this._cache = record.contracts || record;
      } else {
        this._cache = {};
      }
    } catch (error) {
      this._cache = {};
    }

    return this._cache;
  }

  /**
   * Get a contract address
   * @param {string} contractName - Contract name
   * @returns {string|null} - Address or null
   */
  get(contractName) {
    // First check manual override
    if (this.addresses[contractName]) {
      return this.addresses[contractName];
    }

    // Then check deployed contracts file
    const deployed = this._loadDeployedContracts();
    return deployed[contractName] || null;
  }

  /**
   * Get Hasher contract address
   * @returns {string|null}
   */
  getHasher() {
    return this.get('Hasher');
  }

  /**
   * Get MerkleRegistry contract address
   * @returns {string|null}
   */
  getRegistry() {
    return this.get('Registry');
  }

  /**
   * Get RegisterVerifier contract address
   * @returns {string|null}
   */
  getRegisterVerifier() {
    return this.get('RegisterVerifier');
  }

  /**
   * Get CommitmentVerifier contract address
   * @returns {string|null}
   */
  getCommitmentVerifier() {
    return this.get('CommitmentVerifier');
  }

  /**
   * Get RunnerFactory contract address
   * @returns {string|null}
   */
  getRunnerFactory() {
    return this.get('RunnerFactory');
  }

  /**
   * Get AccountFactory contract address
   * @returns {string|null}
   */
  getAccountFactory() {
    return this.get('AccountFactory');
  }

  /**
   * Get VerifyingPaymaster contract address
   * @returns {string|null}
   */
  getVerifyingPaymaster() {
    return this.get('VerifyingPaymaster');
  }

  /**
   * Get first Runner address (from array)
   * @returns {string|null}
   */
  getFirstRunner() {
    const deployed = this._loadDeployedContracts();
    if (Array.isArray(deployed.Runner) && deployed.Runner.length > 0) {
      return deployed.Runner[0];
    }
    return null;
  }

  /**
   * Get all Runner addresses
   * @returns {Array<string>}
   */
  getAllRunners() {
    const deployed = this._loadDeployedContracts();
    if (Array.isArray(deployed.Runner)) {
      return deployed.Runner;
    }
    return [];
  }

  /**
   * Get EntryPoint address (EIP-4337)
   * @returns {string}
   */
  getEntryPoint() {
    return this.get('EntryPoint') || POLYGON_AMOY_ADDRESSES.entryPoint;
  }

  /**
   * Set a contract address (runtime override)
   * @param {string} contractName - Contract name
   * @param {string} address - Contract address
   */
  set(contractName, address) {
    this.addresses[contractName] = address;
  }

  /**
   * Get all addresses
   * @returns {Object} - All addresses
   */
  getAll() {
    const deployed = this._loadDeployedContracts();
    return { ...deployed, ...this.addresses };
  }

  /**
   * Clear cache
   */
  clearCache() {
    this._cache = null;
  }
}

/**
 * Contract ABIs (minimal interfaces)
 */
const ABIs = {
  MyAccountFactory: [
    'function createAccount(uint256 commitment, uint256 salt) external returns (address)',
    'function getSender(uint256 commitment, uint256 salt) external view returns (address)',
  ],

  MyAccount: [
    'function execute(address dest, uint256 value, bytes calldata func) external',
    'function validateUserOp(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, bytes32 userOpHash, uint256 missingAccountFunds) external returns (uint256)',
    'function getNonce() external view returns (uint256)',
    'function preVerifySignature(bytes calldata signature, bytes32 userOpHash) external',
    'function verifiedOps(bytes32 userOpHash) external view returns (bool)',
    'function UpdateCommitment(bytes calldata proof, uint256 newCommitment) external',
    'function rotationMessage(uint256 newCommitment) external view returns (uint256)',
    'function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4)',
    'function signatureMessage(bytes32 hash) external view returns (uint256)',
    'function GetCommitment() external view returns (uint256)',
    'function GetCountId() external view returns (uint256)',
    'event ContractDeployed(address indexed contractAddress)',
  ],

  MerkleRegistry: [
    'function registerUser(uint256 leaf) external',
    'function isKnownRoot(uint256 root) external view returns (bool)',
    'function getLastRoot() external view returns (uint256)',
    'function owner() external view returns (address)',
    'function transferOwnership(address newOwner) external',
    'event UserRegistered(uint256 leaf, uint32 index)',
    'error OwnableUnauthorizedAccount(address account)', // registerUser is owner-only
  ],

  Runner: [
    'function execute(address dest, uint256 value, bytes calldata func) external',
    'function owner() external view returns (address)',
    'function getNonce() external view returns (uint256)',
    'function preVerifySignature(bytes calldata signature, bytes32 userOpHash) external',
    'function verifyProof(bytes calldata signature, bytes32 userOpHash) external view returns (bool)',
    'function verifiedOps(bytes32 userOpHash) external view returns (bool)',
    // Whether members may make the Runner call `dest` with `value` (check before signing for the paymaster)
    'function isAllowedCall(address dest, uint256 value) external view returns (bool)',
    'function allowedTargets(address target) external view returns (bool)',
    'function allowedCodehashes(bytes32 codehash) external view returns (bool)',
    'event ContractDeployed(address indexed contractAddress)',
  ],

  // Owns the Runners; its admin is the operator
  RunnerFactory: [
    'function admin() external view returns (address)',
    'function setAdmin(address newAdmin) external',
    'function allowRunnerTarget(address runnerAddress, address target, bool allowed) external',
    'function allowRunnerCodehash(address runnerAddress, bytes32 codehash, bool allowed) external',
    'function withdrawFromRunner(address runnerAddress, uint256 amount) external',
    'function withdrawDepositFromRunner(address runnerAddress, uint256 amount) external',
  ],

  VerifyingPaymaster: [
    'function getHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, uint48 validUntil, uint48 validAfter) external view returns (bytes32)',
    'function verifyingSigner() external view returns (address)',
    'function deposit() external payable',
    'function getDeposit() external view returns (uint256)',
    'function withdrawTo(address withdrawAddress, uint256 amount) external',
    'function owner() external view returns (address)',
    'function transferOwnership(address newOwner) external',
  ],

  UserData: [
    'function update(string calldata newData, bytes calldata proof) external',
    'function updateMessage(string calldata newData) external view returns (uint256)',
    'function nonce() external view returns (uint256)',
    'function read() external view returns (string memory)',
    'function commitment() external view returns (address)',
  ],

  EntryPoint: [
    'function handleOps(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] calldata ops, address payable beneficiary) external',
    'function getUserOpHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp) external view returns (bytes32)',
    'function getNonce(address sender, uint192 key) external view returns (uint256 nonce)',
    'function balanceOf(address account) external view returns (uint256)',
    'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
    'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
  ],
};

/**
 * Create ContractAddresses instance with custom config
 * @param {Object} config - Configuration
 * @returns {ContractAddresses}
 */
function createContractAddresses(config) {
  return new ContractAddresses(config);
}

module.exports = {
  ContractAddresses,
  createContractAddresses,
  ABIs,
  AMOY_DEPLOYMENT,
  POLYGON_AMOY_ADDRESSES,
};
