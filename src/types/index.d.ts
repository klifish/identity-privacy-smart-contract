/**
 * Type definitions for identity-privacy-sdk
 *
 * The package root exports each module as a namespace (deploy, operator, member, secret, identity,
 * userOp, zkp, contracts, utils) and a few functions for convenience. Each module is also an entry point of its
 * own, e.g. identity-privacy-sdk/zkp, typed in the file of the same name next to this one.
 */

import * as deploy from './deploy';
import * as operator from './operator';
import * as member from './member';
import * as secret from './secret';
import * as identity from './identity';
import * as userOp from './userOp';
import * as zkp from './zkp';
import * as contracts from './contracts';
import * as utils from './utils';

export { deploy, operator, member, secret, identity, userOp, zkp, contracts, utils };

// ============ Convenience re-exports ============

export { generateSecret } from './secret';
export { createSmartAccount, registerUser } from './identity';
export { generateRegistrationProof as generateProof } from './zkp';
export { getUserOpHash, packUserOp } from './userOp';

// ============ Types ============
// The types of all modules, for `import type { ... } from 'identity-privacy-sdk'`. The classes
// themselves are values of their modules (sdk.zkp.ZKPClient, or identity-privacy-sdk/zkp).

export type {
  IdentityClient,
  IdentityClientConfig,
  CreateAccountOptions,
  CreateAccountResult,
  ProveRegistrationOptions,
  RegistrationProofResult,
  RegisterUserResult,
} from './identity';

export type {
  UserOpClient,
  UserOperation,
  PackedUserOperation,
  UserOpClientConfig,
  UserOperationReceipt,
} from './userOp';

export type {
  ZKPClient,
  ZKPClientConfig,
  CircuitFiles,
  ProofComponents,
  RegistrationProofParams,
  CommitmentProofOptions,
  ProofResult,
  MerkleProof,
} from './zkp';

export type { ContractAddresses, ContractAddressesConfig } from './contracts';

export type {
  OperatorClient,
  OperatorClientConfig,
  OperatorError,
  OperatorErrorCode,
  OperatorRequest,
  OperatorResponse,
  SponsorshipPolicy,
  PrepareRequest,
  SubmitRequest,
  SubmitResult,
  OperationLog,
  RegisterMemberResult,
} from './operator';

export type {
  MemberClient,
  MemberClientConfig,
  OperatorTransport,
  DeployResult,
  UserDataOptions,
  SignAsAccountOptions,
  AccountSignature,
  FetchLike,
} from './member';

export type {
  ContractArtifact,
  ArtifactLoader,
  DeploymentRecord,
  DeploySystemOptions,
} from './deploy';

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

// ============ Default export ============
// The whole module, for `import sdk from 'identity-privacy-sdk'` (ES modules, or TypeScript with
// esModuleInterop)

declare const sdk: {
  deploy: typeof deploy;
  operator: typeof operator;
  member: typeof member;
  secret: typeof secret;
  identity: typeof identity;
  userOp: typeof userOp;
  zkp: typeof zkp;
  contracts: typeof contracts;
  utils: typeof utils;
  generateSecret: typeof secret.generateSecret;
  createSmartAccount: typeof identity.createSmartAccount;
  registerUser: typeof identity.registerUser;
  generateProof: typeof zkp.generateRegistrationProof;
  getUserOpHash: typeof userOp.getUserOpHash;
  packUserOp: typeof userOp.packUserOp;
};

export default sdk;
