/**
 * Types for identity-privacy-sdk/zkp: proofs for the register and commitment circuits
 */

/** A Groth16 proof in the form the verifier contracts take (decimal strings) */
export interface ProofComponents {
  pA: string[];
  pB: string[][];
  pC: string[];
  pubSignals: string[];
}

/** Circuit files by name: file paths in Node.js, URLs in a browser */
export interface CircuitFiles {
  registerWasm?: string;
  registerZkey?: string;
  registerVk?: string;
  commitmentWasm?: string;
  commitmentZkey?: string;
  commitmentVk?: string;
}

export interface ZKPClientConfig {
  /**
   * Folder (or URL base) with the circuit files; default: the package's build/circuits in
   * Node.js, /circuits in a browser
   */
  circuitsPath?: string;
  /** Circuit files to use instead of those under circuitsPath */
  circuitFiles?: CircuitFiles;
  /** Merkle tree depth (default 20, the depth of the register circuit) */
  merkleTreeLevel?: number;
}

export interface RegistrationProofParams {
  /** See deriveRegistrySecrets */
  secret: bigint;
  /** See deriveRegistrySecrets */
  nullifier: bigint;
  /** All leaves of the registry, in order */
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
  /** [root, message] for a registration proof, [commitment, message] for a commitment proof */
  publicInputs: string[];
  /** The Merkle root (registration proofs) */
  root?: bigint;
}

/** The Merkle path of a leaf */
export interface MerkleProof {
  leaf: bigint;
  pathRoot: bigint;
  /** The sibling on each level, from the leaves up; an empty leaf is the number 0 */
  pathElements: Array<bigint | number>;
  /** On each level, 0 if the node on the path is a left child, 1 if it is a right child */
  pathIndices: number[];
  leafIndex: number;
}

export declare class ZKPClient {
  constructor(config?: ZKPClientConfig);

  /** The MiMC sponge the Merkle tree hashes with (built on the first call) */
  initHasher(): Promise<{ mimcsponge: any; F: any }>;

  /** The MiMC sponge hash of two nodes, as the registry computes it */
  hashLeftRight(left: bigint | string, right: bigint | string): Promise<bigint>;

  /** The registry leaf, Pedersen(secret ‖ nullifier).x (see deriveRegistrySecrets) */
  calculateLeaf(secret: bigint, nullifier: bigint): Promise<bigint>;

  /** Generate registration proof (Merkle tree membership), bound to params.message */
  generateRegistrationProof(params: RegistrationProofParams): Promise<ProofResult & { root: bigint }>;

  /** The Merkle path of the leaf of params.secret and params.nullifier, without a proof */
  buildMerkleProof(params: { secret: bigint; nullifier: bigint; leaves: bigint[] }): Promise<MerkleProof>;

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

/** The registry leaf, Pedersen(secret ‖ nullifier).x (see deriveRegistrySecrets) */
export declare function calculateLeaf(secret: bigint, nullifier: bigint): Promise<bigint>;

/** The commitment circuits/commitment.circom outputs for value: Pedersen(value).x */
export declare function computeCommitment(value: bigint): Promise<bigint>;

export declare function generateRegistrationProof(
  config: ZKPClientConfig,
  params: RegistrationProofParams
): Promise<ProofResult & { root: bigint }>;

export declare function generateCommitmentProof(
  config: ZKPClientConfig,
  value: bigint,
  options: CommitmentProofOptions
): Promise<ProofResult>;

/** Reduce a 32-byte hash (e.g. a userOpHash) to the field element a proof commits to */
export declare function messageFromHash(hash: string | bigint): bigint;
