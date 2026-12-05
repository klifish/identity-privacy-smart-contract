/**
 * Types for identity-privacy-sdk/member: the member's side of operations through the shared
 * Runner, on the member's device
 */

import type { Provider } from 'ethers';
import type { DeploymentRecord } from './deploy';
import type { CircuitFiles, ZKPClient } from './zkp';
import type { OperatorClient, SubmitResult } from './operator';

/**
 * How MemberClient reaches the operator: sends a request in the JSON format of
 * OperatorClient.handle and resolves with its result. An error answer must throw.
 */
export type OperatorTransport = (method: 'prepare' | 'submit' | 'leaves', params?: unknown) => Promise<unknown>;

export interface MemberClientConfig {
  /** The member's secret: 0x followed by 64 hex digits (see generateSecret) */
  secret: string;
  /**
   * The operator: the URL of its server (see httpOperator), an OperatorClient in the same
   * process, or a transport. Needed for operations through the Runner.
   */
  operator?: string | OperatorClient | OperatorTransport;
  /**
   * Reads the chain: the registered leaves, and UserData and MyAccount state. Without one, the
   * leaves come from the operator, and updateUserData and signAsAccount cannot be used.
   */
  provider?: Provider;
  /** The deployment record (default: AMOY_DEPLOYMENT) */
  deployment?: DeploymentRecord;
  /** The Runner (default: the record's first) */
  runner?: string;
  circuitsPath?: string;
  circuitFiles?: CircuitFiles;
}

/** submit's result for an operation that deployed a contract, with the contract's address */
export interface DeployResult extends SubmitResult {
  address: string;
}

export interface UserDataOptions {
  /** Which of the member's UserData (default 0) */
  index?: number | bigint;
}

export interface SignAsAccountOptions {
  /** Which of the member's accounts (default 0) */
  accountIndex?: number | bigint;
  /** The salt the account was created with (default 1) */
  salt?: number | bigint;
  /** The account's address, if it was not created with this salt by the record's AccountFactory */
  account?: string;
}

export interface AccountSignature {
  /** The account that signed: whoever checks calls isValidSignature(hash, signature) on it */
  account: string;
  /** A commitment proof, abi.encode(pA, pB, pC) */
  signature: string;
}

export declare class MemberClient {
  constructor(config: MemberClientConfig);

  provider: Provider | null;
  deployment: DeploymentRecord;
  chainId: bigint;
  addresses: {
    registry: string;
    entryPoint: string;
    paymaster: string;
    runner: string;
    commitmentVerifier: string | null;
    accountFactory: string | null;
  };
  /** The code hash of UserData that the deployment allows on the Runner */
  userDataCodehash: string;
  zkp: ZKPClient;

  /** The member's registry leaf, for the operator to register */
  getLeaf(): Promise<bigint>;

  /** The registered leaves: from the chain, or from the operator without a provider */
  getLeaves(): Promise<bigint[]>;

  isRegistered(): Promise<boolean>;

  /**
   * Have the Runner call an allowlisted contract, sponsored by the operator. Throws an
   * OperatorError if the operator refuses, or EXECUTION_FAILED if the execution fails.
   */
  callThroughRunner(target: string, data: string): Promise<SubmitResult>;

  /** Have the Runner deploy a contract, sponsored by the operator */
  deployThroughRunner(initCode: string): Promise<DeployResult>;

  /** Create one of the member's UserData through the Runner */
  createUserData(data: string, options?: UserDataOptions): Promise<DeployResult>;

  /** Update one of the member's UserData through the Runner; needs a provider */
  updateUserData(address: string, data: string, options?: UserDataOptions): Promise<SubmitResult>;

  /** An ERC-1271 signature by one of the member's accounts (MyAccount); needs a provider */
  signAsAccount(hash: string, options?: SignAsAccountOptions): Promise<AccountSignature>;
}

/** The fetch that httpOperator needs (the global fetch of Node.js 18 and browsers will do) */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ status: number; json(): Promise<any> }>;

/** The operator's server over HTTP: a POST of { method, params } as JSON, answered by OperatorClient.handle */
export declare function httpOperator(
  url: string,
  options?: { headers?: Record<string, string>; fetch?: FetchLike }
): OperatorTransport;
