/**
 * Type definitions for identity-privacy-sdk
 */

import { ethers } from 'ethers';

// ============ Configuration Types ============

export interface SDKConfig {
  /** RPC endpoint URL */
  rpcUrl: string;
  /** Bundler endpoint URL */
  bundlerUrl?: string;
  /** Admin/signer private key */
  privateKey: string;
  /** Chain ID */
  chainId: number;
  /** Path to circuits build folder */
  circuitsPath?: string;
  /** Merkle tree depth */
  merkleTreeLevel?: number;
}

export interface ContractConfig {
  /** MyAccountFactory contract address */
  accountFactoryAddress: string;
  /** MerkleRegistry contract address */
  registryAddress: string;
  /** EntryPoint contract address */
  entryPointAddress?: string;
  /** VerifyingPaymaster contract address */
  paymasterAddress?: string;
  /** CommitmentVerifier contract address */
  commitmentVerifierAddress?: string;
}

// ============ Secret Module Types ============

/** A new member secret: 32 random bytes, 0x followed by 64 hex digits */
export declare function generateSecret(): string;

/** Check a member secret (0x followed by 64 hex digits); returns it in lower case */
export declare function parseSecret(secret: string): string;

/** The inputs of the member's registry leaf, Pedersen(secret ‖ nullifier) */
export declare function deriveRegistrySecrets(secret: string): { secret: bigint; nullifier: bigint };

/**
 * The value behind commitment number `countId` of the member's account number `accountIndex`:
 * countId 0 when the account is created; the current commitment is number countId() - 1
 */
export declare function deriveAccountSecret(
  secret: string,
  options?: { accountIndex?: number | bigint; countId?: number | bigint }
): bigint;

/** The value behind the commitment of the member's UserData number `index` */
export declare function deriveUserDataSecret(secret: string, options?: { index?: number | bigint }): bigint;

// ============ Identity Module Types ============

export interface IdentityClientConfig {
  /** Signer connected to a provider (instead of rpcUrl and privateKey) */
  signer?: ethers.Signer;
  /** RPC endpoint URL */
  rpcUrl?: string;
  /** Admin/signer private key */
  privateKey?: string;
  /** MyAccountFactory contract address */
  accountFactoryAddress: string;
  /** MerkleRegistry contract address */
  registryAddress: string;
}

export interface CreateAccountOptions {
  /** Which of the member's accounts (default 0) */
  accountIndex?: number | bigint;
  /** Salt value for deterministic address */
  salt?: number;
  /** Force creation even if already exists */
  force?: boolean;
}

export interface CreateAccountResult {
  /** Smart account address */
  address: string;
  /** Whether the account was newly deployed */
  deployed: boolean;
  /** The account's first commitment, computeCommitment(deriveAccountSecret(secret, { accountIndex })) */
  commitment: bigint;
}

export interface RegistrationProofResult {
  proof: ProofComponents;
  /** The Runner signature: abi.encode(pA, pB, pC, root) */
  serializedProof: string;
  root: bigint;
  publicInputs: string[];
}

export interface RegisterUserResult {
  /** Whether registration succeeded */
  success: boolean;
  /** Merkle tree leaf value */
  leaf: bigint;
  /** Whether user was already registered */
  alreadyRegistered: boolean;
}

export declare class IdentityClient {
  constructor(config: IdentityClientConfig);

  /** The member's registry leaf */
  calculateLeaf(secret: string): Promise<bigint>;

  /** Get predicted smart account address */
  getSender(commitment: bigint | string, salt?: number): Promise<string>;

  /** Create one of the member's smart accounts */
  createSmartAccount(secret: string, options?: CreateAccountOptions): Promise<CreateAccountResult>;

  /** Register user to Merkle tree with leaf value (the signer must be the registry owner) */
  registerUserWithLeaf(leaf: bigint): Promise<{ success: boolean; alreadyRegistered: boolean }>;

  /** Register the member in the Merkle tree (the signer must be the registry owner) */
  registerUser(secret: string): Promise<RegisterUserResult>;

  /** Check if a root is known in the registry */
  isKnownRoot(root: bigint): Promise<boolean>;

  /** Get all registered leaves from the registry */
  getRegisteredLeaves(): Promise<bigint[]>;

  /** Get current Merkle root from registry */
  getCurrentRoot(): Promise<bigint>;

  /** Prove that the member is registered, bound to options.message */
  proveRegistration(
    secret: string,
    options: { message: string | bigint; circuitsPath?: string }
  ): Promise<RegistrationProofResult>;

  /** Verify a registration proof with the registry */
  verifyRegistration(proof: ProofComponents): Promise<boolean>;

  /** proveRegistration, then verifyRegistration */
  proveAndVerifyRegistration(
    secret: string,
    options: { message: string | bigint; circuitsPath?: string }
  ): Promise<{ isValid: boolean; proof: ProofComponents; root: bigint; publicInputs: string[] }>;
}

// ============ UserOp Module Types ============

export interface UserOperation {
  sender: string;
  nonce: number | bigint | string;
  initCode: string;
  /** Instead of initCode: the v0.7 RPC form, initCode = factory + factoryData */
  factory?: string;
  factoryData?: string;
  callData: string;
  callGasLimit: number | bigint | string;
  verificationGasLimit: number | bigint | string;
  preVerificationGas: number | bigint | string;
  maxFeePerGas: number | bigint | string;
  maxPriorityFeePerGas: number | bigint | string;
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit: number | bigint | string;
  paymasterPostOpGasLimit: number | bigint | string;
  signature: string;
}

export interface PackedUserOperation {
  sender: string;
  nonce: number | bigint | string;
  callData: string;
  accountGasLimits: string;
  initCode: string;
  preVerificationGas: number | bigint | string;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

export interface UserOpClientConfig {
  /** RPC endpoint (or pass provider) */
  rpcUrl?: string;
  /** Provider to use instead of rpcUrl */
  provider?: ethers.Provider;
  /** ERC-4337 bundler endpoint (with Alchemy, the RPC URL) */
  bundlerUrl?: string;
  /** EntryPoint v0.7 */
  entryPointAddress: string;
  chainId: number | bigint;
}

/** The bundler's receipt (eth_getUserOperationReceipt) */
export interface UserOperationReceipt {
  userOpHash: string;
  entryPoint: string;
  sender: string;
  nonce: string;
  paymaster?: string;
  actualGasCost: string;
  actualGasUsed: string;
  /** false if the execution failed: handleOps does not revert then */
  success: boolean;
  reason: string;
  logs: unknown[];
  receipt: { transactionHash: string; [key: string]: unknown };
}

export declare class UserOpClient {
  constructor(config: UserOpClientConfig);

  /** Calculate UserOp hash */
  getUserOpHash(userOp: UserOperation): string;

  /** Pack a UserOperation */
  packUserOp(userOp: UserOperation): PackedUserOperation;

  /** Call a JSON-RPC method of the bundler; a JSON-RPC error is thrown */
  bundlerRequest(method: string, params: unknown[]): Promise<any>;

  /**
   * Current fees: the larger of the node's and the bundler's priority fee, plus 10%;
   * maxFeePerGas = 2 x base fee + priority fee
   */
  getFees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;

  /** The bundler's gas estimate, with a dummy paymaster signature */
  estimateUserOperationGas(userOp: Partial<UserOperation>): Promise<{
    callGasLimit: bigint;
    verificationGasLimit: bigint;
    preVerificationGas: bigint;
    paymasterVerificationGasLimit?: bigint;
  }>;

  /**
   * Fill in the nonce, fees and gas limits that are not set (gas from the bundler's estimate when
   * there is a bundlerUrl). For the shared Runner pass { nonceKey: randomNonceKey() }. A string is
   * taken as getNonceFunction (the former parameter).
   */
  fillUserOp(
    userOp: Partial<UserOperation>,
    options?: { nonceKey?: bigint; getNonceFunction?: string } | string
  ): Promise<UserOperation>;

  /** Send a UserOperation to the bundler; result is the userOpHash */
  sendUserOperation(userOp: UserOperation): Promise<{ result: string }>;

  /** The bundler's receipt, or null while the operation is not included */
  getUserOperationReceipt(userOpHash: string): Promise<UserOperationReceipt | null>;

  /**
   * Wait until the operation is included and return its transaction hash. Throws if its execution
   * failed (the error's receipt property is the bundler's receipt).
   */
  waitForUserOperation(
    userOpHash: string,
    maxAttempts?: number,
    delayMs?: number
  ): Promise<string>;
}

export declare function fillUserOpDefaults(
  op: Partial<UserOperation>,
  defaults?: Partial<UserOperation>
): UserOperation;

export declare function packAccountGasLimits(
  verificationGasLimit: number | bigint,
  callGasLimit: number | bigint
): string;

export declare function packPaymasterData(
  paymaster: string,
  paymasterVerificationGasLimit: number | bigint,
  postOpGasLimit: number | bigint,
  paymasterData: string
): string;

export declare function packUserOp(userOp: UserOperation): PackedUserOperation;

/**
 * The operation as v0.7 bundler RPC methods take it: hex quantities, factory and factoryData,
 * paymaster fields only with a paymaster
 */
export declare function toRpcUserOp(userOp: Partial<UserOperation>): Record<string, string>;

/** A well-formed ECDSA signature standing in for the paymaster's while the gas is estimated */
export declare const DUMMY_SIGNATURE: string;

export declare function getUserOpHash(
  op: UserOperation,
  entryPoint: string,
  chainId: number | bigint
): string;

export declare function getCallData(dest: string, value: number | bigint, func: string): string;

/** A template without gas limits and fees (fillUserOp fills them in) */
export declare function getDefaultUserOp(
  sender: string,
  paymaster?: string,
  options?: { validUntil?: number; validAfter?: number }
): Partial<UserOperation>;

/** A random 192-bit EntryPoint nonce key (use a fresh one per Runner operation) */
export declare function randomNonceKey(): bigint;

// ============ ZKP Module Types ============

export interface ProofComponents {
  pA: string[];
  pB: string[][];
  pC: string[];
  pubSignals: string[];
}

export interface RegistrationProofParams {
  /** See deriveRegistrySecrets */
  secret: bigint;
  /** See deriveRegistrySecrets */
  nullifier: bigint;
  leaves: bigint[];
  /** What the proof authorizes; for a Runner UserOperation its userOpHash */
  message: string | bigint;
}

export interface CommitmentProofOptions {
  /**
   * What the proof authorizes: a MyAccount userOpHash, or what MyAccount.rotationMessage /
   * signatureMessage or UserData.updateMessage returns
   */
  message: string | bigint;
}

export interface ProofResult {
  /**
   * Contract encoding: abi.encode(pA, pB, pC, root) for a registration proof (the Runner
   * signature), abi.encode(pA, pB, pC) for a commitment proof
   */
  proof: string;
  proofComponents: ProofComponents;
  publicInputs: string[];
  root?: bigint;
}

export declare class ZKPClient {
  constructor(config: { circuitsPath?: string; merkleTreeLevel?: number });

  /** Initialize the hasher for Merkle tree */
  initHasher(): Promise<{ hash: (left: bigint | string, right: bigint | string) => string }>;

  /** The registry leaf, Pedersen(secret ‖ nullifier).x (see deriveRegistrySecrets) */
  calculateLeaf(secret: bigint, nullifier: bigint): Promise<bigint>;

  /** Generate registration proof (Merkle tree membership), bound to params.message */
  generateRegistrationProof(params: RegistrationProofParams): Promise<ProofResult>;

  /**
   * Generate commitment proof (knowledge of the value behind a commitment), bound to
   * options.message; value: deriveAccountSecret(...) or deriveUserDataSecret(...)
   */
  generateCommitmentProof(value: bigint, options: CommitmentProofOptions): Promise<ProofResult>;

  /** Verify proof locally using verification key */
  verifyProofLocally(
    proof: object,
    publicSignals: string[],
    circuitName: 'register' | 'commitment'
  ): Promise<boolean>;
}

export declare function generateRegistrationProof(
  config: { circuitsPath?: string },
  params: RegistrationProofParams
): Promise<ProofResult>;

export declare function generateCommitmentProof(
  config: { circuitsPath?: string },
  value: bigint,
  options: CommitmentProofOptions
): Promise<ProofResult>;

/** The commitment circuits/commitment.circom outputs for value: Pedersen(value).x */
export declare function computeCommitment(value: bigint): Promise<bigint>;

/** Reduce a 32-byte hash (e.g. a userOpHash) to the field element a proof commits to */
export declare function messageFromHash(hash: string | bigint): bigint;

// ============ Contracts Module Types ============

export interface ContractAddressesConfig {
  /** A deployment record to read (default: deployments/<network>.json) */
  deployedContractsPath?: string;
  /** Network whose record to read by default (default 'amoy'; in a browser the bundled Amoy record) */
  network?: string;
  addresses?: Record<string, string>;
}

export declare class ContractAddresses {
  constructor(config?: ContractAddressesConfig);

  /** Get a contract address */
  get(contractName: string): string | null;

  /** Get Hasher contract address */
  getHasher(): string | null;

  /** Get MerkleRegistry contract address */
  getRegistry(): string | null;

  /** Get RegisterVerifier contract address */
  getRegisterVerifier(): string | null;

  /** Get CommitmentVerifier contract address */
  getCommitmentVerifier(): string | null;

  /** Get RunnerFactory contract address */
  getRunnerFactory(): string | null;

  /** Get AccountFactory contract address */
  getAccountFactory(): string | null;

  /** Get VerifyingPaymaster contract address */
  getVerifyingPaymaster(): string | null;

  /** Get first Runner address */
  getFirstRunner(): string | null;

  /** Get all Runner addresses */
  getAllRunners(): string[];

  /** Get EntryPoint address (EIP-4337) */
  getEntryPoint(): string;

  /** Set a contract address (runtime override) */
  set(contractName: string, address: string): void;

  /** Get all addresses */
  getAll(): Record<string, string>;

  /** Clear cache */
  clearCache(): void;
}

export declare const ABIs: {
  MyAccountFactory: string[];
  MyAccount: string[];
  MerkleRegistry: string[];
  Runner: string[];
  VerifyingPaymaster: string[];
  UserData: string[];
  EntryPoint: string[];
};

/** The current Polygon Amoy deployment (deployments/amoy.json); `entryPoint` is the v0.7 EntryPoint */
export declare const POLYGON_AMOY_ADDRESSES: {
  entryPoint: string;
} & DeploymentRecord['contracts'];

export declare function createContractAddresses(config?: ContractAddressesConfig): ContractAddresses;

// ============ Deploy Module Types (operator side) ============

export interface ContractArtifact {
  abi: any[];
  bytecode: string;
  deployedBytecode: string;
}

/** Contract name (a key of ARTIFACT_PATHS) => its compiled artifact */
export type ArtifactLoader = (name: string) => ContractArtifact;

/** What deploySystem writes, e.g. deployments/amoy.json */
export interface DeploymentRecord {
  network?: string;
  gitCommit?: string;
  /** sha256 of the circuit files the verifiers were generated from, by path under build/circuits */
  circuits?: Record<string, string>;
  chainId: number;
  operator: string;
  merkleTreeLevels: number;
  startBlock?: number;
  deployedAt?: string;
  contracts: {
    Hasher?: string;
    RegisterVerifier?: string;
    CommitmentVerifier?: string;
    Registry?: string;
    EntryPoint?: string;
    AccountFactory?: string;
    RunnerFactory?: string;
    Runner?: string[];
    VerifyingPaymaster?: string;
  };
  runnerAllowlist: {
    codehashes: Record<string, string>;
    targets: Record<string, string>;
  };
}

export interface DeploySystemOptions {
  artifacts: ArtifactLoader;
  /** An earlier record to continue from; contracts with code on chain are not deployed again */
  record?: Partial<DeploymentRecord>;
  /** Called with the record after every step */
  save?: (record: DeploymentRecord) => void;
  log?: (message: string) => void;
  /** EntryPoint deposit the paymaster should hold at least (default 0n) */
  paymasterDeposit?: bigint;
  /** Fixed contracts members may call through the Runner, by name */
  allowTargets?: Record<string, string>;
  /** Must equal the depth of the register circuit (default 20) */
  merkleTreeLevels?: number;
}

export declare const ENTRY_POINT_V07: string;
export declare const ARTIFACT_PATHS: Record<string, string>;

/** Read artifacts from a Hardhat artifacts directory (Node.js only) */
export declare function artifactsFromDir(dir: string): ArtifactLoader;

/** Code hash shared by every UserData instance (what the Runner allowlist checks) */
export declare function userDataCodehash(artifacts: ArtifactLoader): string;

export declare function deploySystem(signer: ethers.Signer, options: DeploySystemOptions): Promise<DeploymentRecord>;

/** Checks the deployed wiring; returns the problems found (empty if none) */
export declare function checkDeployment(
  provider: ethers.Provider,
  record: DeploymentRecord,
  artifacts: ArtifactLoader
): Promise<string[]>;

/** Makes proofs with the given circuits and checks the deployed verifiers accept them */
export declare function checkCircuitArtifacts(
  provider: ethers.Provider,
  record: DeploymentRecord,
  zkpConfig: { circuitsPath?: string; merkleTreeLevel?: number }
): Promise<string[]>;

/** sha256 of the runtime circuit files (wasm, zkey, vk of both circuits) (Node.js only) */
export declare function circuitArtifactHashes(circuitsPath: string): Record<string, string>;

// ============ Utils Module Types ============

export declare function initCrypto(): Promise<{ pedersen: any; babyjub: any }>;

export declare function pedersenHashMultipleInputs(
  inputs: Array<bigint | string | number>
): Promise<Uint8Array>;

export declare function bitsToNum(bits: number[]): bigint;

export declare function numToBits(inValue: bigint, n: number): number[];

export declare function address2Uint8Array32(address: string): Uint8Array;

export declare function p256(n: bigint | string | number): string;

export declare function groth16ExportSolidityCallData(
  proof: object,
  publicSignals: string[]
): Promise<ProofComponents>;

export declare function createProvider(rpcUrl: string): ethers.JsonRpcProvider;

export declare function createSigner(
  privateKey: string,
  provider: ethers.Provider
): ethers.Wallet;

// ============ Main Module Exports ============

declare const sdk: {
  deploy: {
    ENTRY_POINT_V07: typeof ENTRY_POINT_V07;
    ARTIFACT_PATHS: typeof ARTIFACT_PATHS;
    artifactsFromDir: typeof artifactsFromDir;
    userDataCodehash: typeof userDataCodehash;
    deploySystem: typeof deploySystem;
    checkDeployment: typeof checkDeployment;
    checkCircuitArtifacts: typeof checkCircuitArtifacts;
    circuitArtifactHashes: typeof circuitArtifactHashes;
  };
  secret: {
    generateSecret: typeof generateSecret;
    parseSecret: typeof parseSecret;
    deriveRegistrySecrets: typeof deriveRegistrySecrets;
    deriveAccountSecret: typeof deriveAccountSecret;
    deriveUserDataSecret: typeof deriveUserDataSecret;
  };
  identity: {
    IdentityClient: typeof IdentityClient;
    createSmartAccount: (
      config: IdentityClientConfig,
      secret: string,
      options?: CreateAccountOptions
    ) => Promise<CreateAccountResult>;
    registerUser: (config: IdentityClientConfig, secret: string) => Promise<RegisterUserResult>;
    /** The member's registry leaf */
    calculateLeaf: (secret: string) => Promise<bigint>;
    proveRegistration: (
      config: IdentityClientConfig,
      secret: string,
      options: { message: string | bigint; circuitsPath?: string }
    ) => Promise<RegistrationProofResult>;
    verifyRegistration: (config: IdentityClientConfig, proof: ProofComponents) => Promise<boolean>;
  };
  userOp: {
    UserOpClient: typeof UserOpClient;
    fillUserOpDefaults: typeof fillUserOpDefaults;
    packAccountGasLimits: typeof packAccountGasLimits;
    packPaymasterData: typeof packPaymasterData;
    packUserOp: typeof packUserOp;
    toRpcUserOp: typeof toRpcUserOp;
    DUMMY_SIGNATURE: typeof DUMMY_SIGNATURE;
    getUserOpHash: typeof getUserOpHash;
    getCallData: typeof getCallData;
    getDefaultUserOp: typeof getDefaultUserOp;
    randomNonceKey: typeof randomNonceKey;
  };
  zkp: {
    ZKPClient: typeof ZKPClient;
    /** The registry leaf, Pedersen(secret ‖ nullifier).x (see deriveRegistrySecrets) */
    calculateLeaf: (secret: bigint, nullifier: bigint) => Promise<bigint>;
    computeCommitment: typeof computeCommitment;
    generateRegistrationProof: typeof generateRegistrationProof;
    generateCommitmentProof: typeof generateCommitmentProof;
    messageFromHash: typeof messageFromHash;
  };
  contracts: {
    ContractAddresses: typeof ContractAddresses;
    createContractAddresses: typeof createContractAddresses;
    ABIs: typeof ABIs;
    POLYGON_AMOY_ADDRESSES: typeof POLYGON_AMOY_ADDRESSES;
  };
  utils: {
    initCrypto: typeof initCrypto;
    pedersenHashMultipleInputs: typeof pedersenHashMultipleInputs;
    bitsToNum: typeof bitsToNum;
    numToBits: typeof numToBits;
    address2Uint8Array32: typeof address2Uint8Array32;
    p256: typeof p256;
    groth16ExportSolidityCallData: typeof groth16ExportSolidityCallData;
    createProvider: typeof createProvider;
    createSigner: typeof createSigner;
  };

  // Convenience re-exports
  generateSecret: typeof generateSecret;
  createSmartAccount: (
    config: IdentityClientConfig,
    secret: string,
    options?: CreateAccountOptions
  ) => Promise<CreateAccountResult>;
  registerUser: (config: IdentityClientConfig, secret: string) => Promise<RegisterUserResult>;
  generateProof: typeof generateRegistrationProof;
};

export default sdk;
