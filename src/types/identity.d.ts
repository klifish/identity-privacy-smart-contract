/**
 * Types for identity-privacy-sdk/identity: smart accounts and registration of members
 */

import type { Signer } from 'ethers';
import type { ProofComponents } from './zkp';

export interface IdentityClientConfig {
  /** Signer connected to a provider (instead of rpcUrl and privateKey) */
  signer?: Signer;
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
  /** Salt value for deterministic address (default 1) */
  salt?: number | bigint;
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

export interface ProveRegistrationOptions {
  /** What the proof authorizes; for a Runner UserOperation its userOpHash */
  message: string | bigint;
  /** Folder with the circuit files (default: the package's build/circuits in Node.js, /circuits in a browser) */
  circuitsPath?: string;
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
  getSender(commitment: bigint | string, salt?: number | bigint): Promise<string>;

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
  proveRegistration(secret: string, options: ProveRegistrationOptions): Promise<RegistrationProofResult>;

  /** Verify a registration proof with the registry */
  verifyRegistration(proof: ProofComponents): Promise<boolean>;

  /** proveRegistration, then verifyRegistration */
  proveAndVerifyRegistration(
    secret: string,
    options: ProveRegistrationOptions
  ): Promise<{ isValid: boolean; proof: ProofComponents; root: bigint; publicInputs: string[] }>;
}

/** new IdentityClient(config).createSmartAccount(secret, options) */
export declare function createSmartAccount(
  config: IdentityClientConfig,
  secret: string,
  options?: CreateAccountOptions
): Promise<CreateAccountResult>;

/** new IdentityClient(config).registerUser(secret) */
export declare function registerUser(config: IdentityClientConfig, secret: string): Promise<RegisterUserResult>;

/** The member's registry leaf (no contract needed) */
export declare function calculateLeaf(secret: string): Promise<bigint>;

/** new IdentityClient(config).proveRegistration(secret, options) */
export declare function proveRegistration(
  config: IdentityClientConfig,
  secret: string,
  options: ProveRegistrationOptions
): Promise<RegistrationProofResult>;

/** new IdentityClient(config).verifyRegistration(proof) */
export declare function verifyRegistration(config: IdentityClientConfig, proof: ProofComponents): Promise<boolean>;
