/**
 * Types for identity-privacy-sdk/deploy: deployment of the whole system (operator side)
 */

import type { Provider, Signer } from 'ethers';
import type { ZKPClientConfig } from './zkp';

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

export declare function deploySystem(signer: Signer, options: DeploySystemOptions): Promise<DeploymentRecord>;

/** Checks the deployed wiring; returns the problems found (empty if none) */
export declare function checkDeployment(
  provider: Provider,
  record: DeploymentRecord,
  artifacts: ArtifactLoader
): Promise<string[]>;

/** Makes proofs with the given circuits and checks the deployed verifiers accept them */
export declare function checkCircuitArtifacts(
  provider: Provider,
  record: DeploymentRecord,
  zkpConfig: ZKPClientConfig
): Promise<string[]>;

/** sha256 of the runtime circuit files (wasm, zkey, vk of both circuits) (Node.js only) */
export declare function circuitArtifactHashes(circuitsPath: string): Record<string, string>;
