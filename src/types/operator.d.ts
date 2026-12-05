/**
 * Types for identity-privacy-sdk/operator: the operator's side of members' operations, and the
 * operator's management of members, the Runner's allowlist and the funds
 */

import type { Contract, Signer, Provider } from 'ethers';
import type { DeploymentRecord } from './deploy';
import type { UserOpClient, UserOperation } from './userOp';

/** Sponsorship limits (see DEFAULT_POLICY) */
export interface SponsorshipPolicy {
  /** Seconds a sponsorship stays valid (default 600) */
  validFor?: number;
  /** The most gas an operation may have: the sum of its gas limits (default 5,000,000) */
  maxGas?: bigint;
  /** The most an operation may cost: its gas limits times maxFeePerGas, in wei (default 0.5 ether) */
  maxCost?: bigint;
}

export interface OperatorClientConfig {
  /** The operator, connected to a provider: registry owner, RunnerFactory admin, paymaster signer */
  signer: Signer;
  /** The deployment record (default: AMOY_DEPLOYMENT) */
  deployment?: DeploymentRecord;
  /** ERC-4337 bundler; without one, submit calls handleOps itself (a local node) */
  bundlerUrl?: string;
  /** The Runner to use (default: the record's first) */
  runner?: string;
  policy?: SponsorshipPolicy;
  /** How long submit waits for the receipt, in ms (default 180000) */
  receiptTimeout?: number;
  /** Interval between receipt requests and between sends after AA24, in ms (default 3000) */
  pollInterval?: number;
}

/** What a member asks the operator to prepare */
export interface PrepareRequest {
  /** The Runner */
  sender: string;
  /** Runner.execute(dest, 0, data), with an allowed dest */
  callData: string;
}

export interface SubmitRequest {
  /** The operation as prepare returned it */
  userOp: UserOperation;
  /** The Runner signature abi.encode(pA, pB, pC, root), made for messageFromHash(userOpHash) */
  proof: string;
}

export interface OperationLog {
  address: string;
  topics: string[];
  data: string;
}

export interface SubmitResult {
  userOpHash: string;
  /** null if the proof had been pre-verified before */
  preVerifyTransactionHash: string | null;
  transactionHash: string;
  success: boolean;
  actualGasCost: bigint;
  actualGasUsed: bigint;
  /** Revert data of a failed execution, '0x' otherwise */
  reason: string;
  /** The logs of the operation's transaction */
  logs: OperationLog[];
}

export interface RegisterMemberResult {
  leaf: bigint;
  /** The leaf's index in the tree */
  index: number;
  alreadyRegistered: boolean;
  /** null if the leaf was registered already */
  transactionHash: string | null;
}

/** A member's request as JSON, e.g. the body of an HTTP POST */
export type OperatorRequest =
  | { method: 'prepare'; params: PrepareRequest }
  | { method: 'submit'; params: { userOp: Record<string, string>; proof: string } }
  | { method: 'leaves'; params?: undefined };

export interface OperatorResponse {
  /** HTTP status: 200, 400 (refused), 422 (execution failed) or 500 */
  status: number;
  /** { result } or { error: { code, message, data? } }; numbers as hex quantities */
  body: {
    result?: unknown;
    error?: { code: OperatorErrorCode; message: string; data?: unknown };
  };
  /** For a status of 500: the error, for the server's log (not for the client) */
  cause?: unknown;
}

export type OperatorErrorCode =
  | 'INVALID_REQUEST'
  | 'NOT_ALLOWED'
  | 'WOULD_FAIL'
  | 'OVER_LIMIT'
  | 'NOT_SPONSORED'
  | 'EXPIRED'
  | 'INVALID_PROOF'
  | 'EXECUTION_FAILED'
  /** Only in an answer (handle, or what the member module receives): any other error, status 500 */
  | 'INTERNAL';

/** A refused request, or an operation whose execution failed (EXECUTION_FAILED, result in data) */
export declare class OperatorError extends Error {
  constructor(code: OperatorErrorCode, message: string, data?: unknown);
  code: OperatorErrorCode;
  data?: unknown;
  /** The HTTP status handle() answers with: 422 for EXECUTION_FAILED, 500 for INTERNAL, 400 otherwise */
  readonly status: number;
}

export declare class OperatorClient {
  constructor(config: OperatorClientConfig);

  signer: Signer;
  provider: Provider;
  deployment: DeploymentRecord;
  bundlerUrl?: string;
  policy: Required<SponsorshipPolicy>;
  addresses: {
    registry: string;
    entryPoint: string;
    runnerFactory: string;
    paymaster: string;
    runner: string;
  };
  contracts: {
    registry: Contract;
    entryPoint: Contract;
    runnerFactory: Contract;
    paymaster: Contract;
    runner: Contract;
  };
  userOps: UserOpClient;

  /**
   * Fill in a member's Runner operation (a new random nonce key, fees, gas) and sign it for the
   * paymaster, after checking that the Runner may make the call and that it is within the policy
   */
  prepare(request: PrepareRequest): Promise<UserOperation>;

  /**
   * Pre-verify the member's proof for an operation this operator prepared, send the operation and
   * wait for its receipt. Throws EXECUTION_FAILED if it was included but its execution failed.
   */
  submit(request: SubmitRequest): Promise<SubmitResult>;

  /** Serve a request given as JSON (prepare, submit, leaves); never throws */
  handle(request: OperatorRequest | unknown): Promise<OperatorResponse>;

  /** Add a member's leaf to the registry, unless it is there already */
  registerMember(leaf: bigint | string): Promise<RegisterMemberResult>;

  /** The registered leaves in the order of the tree */
  getLeaves(): Promise<bigint[]>;

  /** Whether members may make the Runner call dest with value */
  isAllowedCall(dest: string, value?: bigint): Promise<boolean>;

  /** Allow or disallow a fixed contract; returns the transaction hash */
  allowTarget(target: string, allowed?: boolean): Promise<string>;

  /** Allow or disallow every contract with this runtime code hash; returns the transaction hash */
  allowCodehash(codehash: string, allowed?: boolean): Promise<string>;

  /** Allow or disallow every contract with the code of the contract at address */
  allowCodeOf(address: string, allowed?: boolean): Promise<string>;

  /** The paymaster's EntryPoint deposit, in wei */
  getPaymasterDeposit(): Promise<bigint>;

  depositToPaymaster(amount: bigint): Promise<string>;

  /** Withdraw from the paymaster's deposit, to `to` (default: the operator) */
  withdrawPaymasterDeposit(amount: bigint, to?: string): Promise<string>;

  /** Withdraw ETH held by the Runner, to the RunnerFactory's admin */
  withdrawFromRunner(amount: bigint): Promise<string>;

  /** Withdraw the Runner's EntryPoint deposit, to the RunnerFactory's admin */
  withdrawRunnerDeposit(amount: bigint): Promise<string>;

  /**
   * Hand over the registry, the RunnerFactory and the paymaster's ownership. The paymaster's signer
   * stays the old key: sponsoring with the new key needs a new paymaster.
   */
  transferAdmin(newAdmin: string): Promise<{ Registry: string; RunnerFactory: string; VerifyingPaymaster: string }>;
}

/** validFor 600 s, maxGas 5,000,000, maxCost 0.5 ether */
export declare const DEFAULT_POLICY: Readonly<Required<SponsorshipPolicy>>;

/** The hash the VerifyingPaymaster's signer signs (VerifyingPaymaster.getHash), computed off chain */
export declare function paymasterHash(
  userOp: UserOperation,
  params: { chainId: number | bigint; paymaster: string; validUntil: number | bigint; validAfter: number | bigint }
): string;
