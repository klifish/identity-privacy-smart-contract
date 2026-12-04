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

// ============ Identity Module Types ============

export interface CreateAccountOptions {
  /** Salt value for deterministic address */
  salt?: number;
  /** Force creation even if already exists */
  force?: boolean;
  /** Counter ID for commitment */
  countId?: number;
}

export interface CreateAccountResult {
  /** Smart account address */
  address: string;
  /** Whether the account was newly deployed */
  deployed: boolean;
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
  constructor(config: SDKConfig & ContractConfig);

  /** Calculate Merkle tree leaf from credentials */
  calculateLeaf(secret: string, nullifier: bigint): Promise<bigint>;

  /** Get predicted smart account address */
  getSender(commitment: bigint | string, salt?: number): Promise<string>;

  /** Create a new smart account */
  createSmartAccount(secret: string, options?: CreateAccountOptions): Promise<CreateAccountResult>;

  /** Register user to Merkle tree with leaf value (the signer must be the registry owner) */
  registerUserWithLeaf(leaf: bigint): Promise<{ success: boolean; alreadyRegistered: boolean }>;

  /** Register user to Merkle tree (the signer must be the registry owner) */
  registerUser(
    secret: string,
    nullifier: bigint
  ): Promise<RegisterUserResult>;

  /** Check if a root is known in the registry */
  isKnownRoot(root: bigint): Promise<boolean>;

  /** Get all registered leaves from the registry */
  getRegisteredLeaves(): Promise<bigint[]>;
}

// ============ UserOp Module Types ============

export interface UserOperation {
  sender: string;
  nonce: number | bigint | string;
  initCode: string;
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
  rpcUrl: string;
  bundlerUrl: string;
  entryPointAddress: string;
  chainId: number;
}

export declare class UserOpClient {
  constructor(config: UserOpClientConfig);

  /** Calculate UserOp hash */
  getUserOpHash(userOp: UserOperation): string;

  /** Pack a UserOperation */
  packUserOp(userOp: UserOperation): PackedUserOperation;

  /**
   * Fill UserOp with defaults and estimate gas. For the shared Runner pass
   * { nonceKey: randomNonceKey() }. A string is taken as getNonceFunction (the former parameter).
   */
  fillUserOp(
    userOp: Partial<UserOperation>,
    options?: { nonceKey?: bigint; getNonceFunction?: string } | string
  ): Promise<UserOperation>;

  /** Send UserOperation to bundler */
  sendUserOperation(userOp: UserOperation): Promise<{ result: string }>;

  /** Wait for UserOperation to be packed */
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

export declare function getUserOpHash(
  op: UserOperation,
  entryPoint: string,
  chainId: number | bigint
): string;

export declare function getCallData(dest: string, value: number | bigint, func: string): string;

export declare function getDefaultUserOp(
  sender: string,
  paymaster: string,
  options?: { validUntil?: number; validAfter?: number }
): UserOperation;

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
  secret: string;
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
  /** Domain separator appended to the secret (e.g. 'UserData') */
  domain?: string;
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

  /** Calculate Merkle tree leaf from credentials */
  calculateLeaf(secret: string, nullifier: bigint): Promise<bigint>;

  /** Generate registration proof (Merkle tree membership), bound to params.message */
  generateRegistrationProof(params: RegistrationProofParams): Promise<ProofResult>;

  /** Generate commitment proof (knowledge of the secret), bound to options.message */
  generateCommitmentProof(secret: string, options: CommitmentProofOptions): Promise<ProofResult>;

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
  secret: string,
  options: CommitmentProofOptions
): Promise<ProofResult>;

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

export declare function computePedersenHash(message: string): Promise<bigint>;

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
  identity: {
    IdentityClient: typeof IdentityClient;
    createSmartAccount: typeof IdentityClient.prototype.createSmartAccount;
    registerUser: typeof IdentityClient.prototype.registerUser;
    calculateLeaf: (
      secret: string,
      nullifier: bigint
    ) => Promise<bigint>;
  };
  userOp: {
    UserOpClient: typeof UserOpClient;
    fillUserOpDefaults: typeof fillUserOpDefaults;
    packAccountGasLimits: typeof packAccountGasLimits;
    packPaymasterData: typeof packPaymasterData;
    packUserOp: typeof packUserOp;
    getUserOpHash: typeof getUserOpHash;
    getCallData: typeof getCallData;
    getDefaultUserOp: typeof getDefaultUserOp;
    randomNonceKey: typeof randomNonceKey;
  };
  zkp: {
    ZKPClient: typeof ZKPClient;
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
    computePedersenHash: typeof computePedersenHash;
    bitsToNum: typeof bitsToNum;
    numToBits: typeof numToBits;
    address2Uint8Array32: typeof address2Uint8Array32;
    p256: typeof p256;
    groth16ExportSolidityCallData: typeof groth16ExportSolidityCallData;
    createProvider: typeof createProvider;
    createSigner: typeof createSigner;
  };

  // Convenience re-exports
  createSmartAccount: typeof IdentityClient.prototype.createSmartAccount;
  registerUser: typeof IdentityClient.prototype.registerUser;
  generateProof: typeof generateRegistrationProof;
};

export default sdk;
