# Changelog

Notable changes to the SDK (`identity-privacy-sdk`), the circuits and the contracts. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, any minor version may break the API.

## 0.1.0 (unreleased)

The first release of the SDK. The code as it was for the BRAINS 2025 paper is the release [`brains-2025`](https://github.com/klifish/identity-privacy-smart-contract/releases/tag/brains-2025), which has no SDK yet. The circuits and contracts have changed incompatibly since then: proofs, leaves and commitments made for that code are not accepted by this one, and the deployments of that time must not be used.

### Circuits and contracts (breaking)

- Every proof is bound to the operation it authorizes. Both circuits have a public input `message`, which contracts derive from the operation themselves:
  - UserOperations of the Runner and of MyAccount: the userOpHash. `preVerifySignature` records it; validation checks that record.
  - `MyAccount.UpdateCommitment`: `rotationMessage(newCommitment)`.
  - `UserData.update`: `updateMessage(data)`.
  - ERC-1271 `isValidSignature`, which replaces `verifyOwnership`: `signatureMessage(hash)`.

  Replay protection comes from nonces (the EntryPoint nonce, `countId`, the UserData nonce). The v1/v2 Runner signature formats are removed.
- The register circuit's `nullifierHash` input is now `message`. Its unused `recipient`, `relayer`, `fee` and `refund` inputs are removed.
- Leaves and commitments are the x coordinate of the Pedersen point. Before, they were the y coordinate, which (x, y) and (-x, y) share.
- A commitment proof is encoded as `abi.encode(pA, pB, pC)`, the Runner signature as `abi.encode(pA, pB, pC, root)`; contracts supply the public signals.
- New Groth16 setups and verifiers for both circuits.
- MerkleRegistry: only the owner (the operator) can register members (OpenZeppelin `Ownable`). `setLevels` is removed; the tree depth is immutable.
- MyAccount: `execute` only accepts the EntryPoint. `IncreaseCountId` is removed; `UpdateCommitment` advances `countId` itself. `Commitment.UpdateCommitment` only accepts calls from the contract that created it (the MyAccount or UserData).
- Runner: an operation may not send ETH, call the EntryPoint or the Runner itself, or make the Runner pay gas, and it may only call allowlisted contracts (by address, or by code hash for contracts such as UserData). The operator maintains the allowlist through the RunnerFactory (`allowRunnerTarget`, `allowRunnerCodehash`).

### Deployment

- A new Polygon Amoy deployment, by a new operator (`0x6eE4A41c2be8dc5116b78BE13FB8136BE3Ba4586`) from block 54571179. Its addresses are in `deployments/amoy.json` and `POLYGON_AMOY_ADDRESSES`. `deployments/amoy-history.json` lists the earlier deployments for reference only.
- `deploySystem` (`identity-privacy-sdk/deploy`, `npm run deploy:amoy`) replaces the earlier deploy scripts and address files. The smoke test (`npm run smoke:local`, `smoke:amoy`) uses a deployment through `OperatorClient` and `MemberClient`.
- The circuit files of the deployment are attached to the GitHub release `amoy-2026-12`. `npm run build` compiles the circuits and fetches these files; it no longer makes a new trusted setup (`npm run circuit:new-setup` does).

### SDK

Compared with the SDK code written after the paper, which was never published:

- A member keeps one random secret (`generateSecret()`). Every circuit input is derived from it with `deriveRegistrySecrets`, `deriveAccountSecret` and `deriveUserDataSecret`. The identity functions take the secret; the nullifier parameter and string secrets are gone. Leaves and commitments made the earlier way are not recognized: such members register again.
- The ZKP functions take field elements only. `computeCommitment` replaces `computePedersenHash`.
- Proof functions require a `message`; for a UserOperation it is `messageFromHash(userOpHash)`.
- `IdentityClient` accepts a `signer`; `UserOpClient` accepts a `provider`.
- `UserOpClient` works with ERC-4337 v0.7 bundlers. It sends the v0.7 RPC fields (`toRpcUserOp`) and takes fees and gas limits from the node and the bundler; `DUMMY_SIGNATURE` stands in for the paymaster's signature during gas estimation. `randomNonceKey()` gives each operation of the shared Runner its own nonce key. `waitForUserOperation` throws when the execution failed; `getUserOperationReceipt` is new.
- The VerifyingPaymaster ABI lists the fields of `getHash` in the contract's order. Before, every call through it reverted.
- The operator module (`identity-privacy-sdk/operator`) is new. Its `OperatorClient` sponsors a member's Runner operation in two requests:
  - `prepare` checks the call against the Runner's rules and a sponsorship policy, fills in the operation and signs it for the paymaster;
  - `submit` takes the member's proof, checks the sponsorship and the proof, pre-verifies the proof, sends the operation and returns its receipt.

  `handle` serves both, and the registered leaves, as JSON for an HTTP server. `OperatorClient` also registers members, maintains the Runner's allowlist, manages the funds of the paymaster and the Runner, and hands the operator's role to another key.
- The member module (`identity-privacy-sdk/member`) is new. `MemberClient` runs on the member's device with the member's secret. It calls and deploys contracts through the Runner, creates and updates the member's UserData, and signs as the member's MyAccount (ERC-1271). For an operation through the Runner, it:
  - asks the operator to prepare it;
  - checks that the operation makes the requested call;
  - proves membership for the operation's hash;
  - asks the operator to submit it.

  `httpOperator` reaches the operator's server over HTTP. The package carries the UserData bytecode for `createUserData`.
- The `ContractDeployed` event of the Runner and MyAccount ABIs names its argument `newContract`, as the contracts do.
- `fromRpcUserOp` reads an operation from the v0.7 RPC fields. The contracts module exports the Amoy deployment record as `AMOY_DEPLOYMENT`. The ABIs include the RunnerFactory and the EntryPoint's `UserOperationEvent` and `UserOperationRevertReason`.
- The package ships the circuit files of the Amoy deployment, so proofs work without configuration (`ZKPClient` defaults to them in Node.js).
- TypeScript declarations for every entry point, including `identity-privacy-sdk/deploy`. ES modules can import the package.
- Licensed under MIT (`package.json` said ISC). `ethers` is a peer dependency; unused dependencies are removed.
