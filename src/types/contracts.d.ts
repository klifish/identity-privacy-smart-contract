/**
 * Types for identity-privacy-sdk/contracts: addresses and ABIs of the deployed contracts
 */

import type { DeploymentRecord } from './deploy';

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
  RunnerFactory: string[];
  VerifyingPaymaster: string[];
  UserData: string[];
  EntryPoint: string[];
};

/** The record of the current Polygon Amoy deployment (deployments/amoy.json) */
export declare const AMOY_DEPLOYMENT: DeploymentRecord;

/** The current Polygon Amoy deployment (deployments/amoy.json); `entryPoint` is the v0.7 EntryPoint */
export declare const POLYGON_AMOY_ADDRESSES: {
  entryPoint: string;
} & Required<DeploymentRecord['contracts']>;

export declare function createContractAddresses(config?: ContractAddressesConfig): ContractAddresses;
