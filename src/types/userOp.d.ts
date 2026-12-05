/**
 * Types for identity-privacy-sdk/userOp: ERC-4337 v0.7 UserOperations
 */

import type { Provider } from 'ethers';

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
  provider?: Provider;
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

/** A random 192-bit EntryPoint nonce key (use a fresh one per Runner operation) */
export declare function randomNonceKey(): bigint;

/** A well-formed ECDSA signature standing in for the paymaster's while the gas is estimated */
export declare const DUMMY_SIGNATURE: string;

/** The values fillUserOpDefaults fills in when no others are given */
export declare const DefaultsForUserOp: UserOperation;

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

/**
 * The inverse of toRpcUserOp: numbers as bigints, addresses checksummed; fields that are not set
 * stay unset. Throws a TypeError for a field of the wrong form.
 */
export declare function fromRpcUserOp(rpc: Record<string, unknown>): UserOperation;

/**
 * ABI encoding of the packed operation. With forSignature (the default) it is the encoding whose
 * keccak256 getUserOpHash hashes again with the EntryPoint and chain id: initCode, callData and
 * paymasterAndData as their keccak256, no signature. Otherwise every field as it is, the
 * signature included.
 */
export declare function encodeUserOp(userOp: UserOperation, forSignature?: boolean): string;

export declare function getUserOpHash(
  op: UserOperation,
  entryPoint: string,
  chainId: number | bigint
): string;

/** Call data for the account's execute(dest, value, func) */
export declare function getCallData(dest: string, value: number | bigint, func: string): string;

/** A template without gas limits and fees (fillUserOp fills them in) */
export declare function getDefaultUserOp(
  sender: string,
  paymaster?: string,
  options?: { validUntil?: number; validAfter?: number }
): Partial<UserOperation>;
