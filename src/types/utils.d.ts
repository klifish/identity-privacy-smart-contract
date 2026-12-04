/**
 * Types for identity-privacy-sdk/utils: helpers the other modules share
 */

import type { JsonRpcProvider, Provider, Wallet } from 'ethers';
import type { ProofComponents } from './zkp';

/** Whether the SDK runs in a browser (window and document exist) rather than Node.js */
export declare const isBrowser: boolean;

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

export declare function createProvider(rpcUrl: string): JsonRpcProvider;

export declare function createSigner(privateKey: string, provider: Provider): Wallet;
