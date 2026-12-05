# Identity Privacy SDK

An SDK for privacy-preserving identity management, built on zero-knowledge proofs and EIP-4337 account abstraction.

## Installation

```bash
npm install identity-privacy-sdk ethers
```

The SDK needs Node.js 18 or later. `ethers` (version 6) is a peer dependency: the SDK uses your project's copy, so your signers and providers work with it. The package contains the circuit files of the Amoy deployment (about 15 MB), so proofs need no further setup in Node.js.

The package is not on npm yet. Until it is, install it from GitHub, from a tarball, or with `npm link`:

```bash
# From GitHub, at a branch, tag or commit; npm fetches the circuit files while installing
npm install github:klifish/identity-privacy-smart-contract#<ref> ethers

# From a tarball made in a checkout
cd /path/to/identity-privacy-smart-contract
npm install        # also fetches the circuit files (see Circuit files)
npm pack           # writes identity-privacy-sdk-<version>.tgz
cd /path/to/your-project
npm install /path/to/identity-privacy-sdk-<version>.tgz

# With npm link, to use a checkout as it is (development)
cd /path/to/identity-privacy-smart-contract
npm install
npm link
cd /path/to/your-project
npm link identity-privacy-sdk      # npm unlink identity-privacy-sdk removes the link
```

## Quick start

```javascript
const sdk = require('identity-privacy-sdk');

// Or import single modules
const { generateSecret } = require('identity-privacy-sdk/secret');
const { IdentityClient } = require('identity-privacy-sdk/identity');
const { UserOpClient } = require('identity-privacy-sdk/userOp');
const { ZKPClient } = require('identity-privacy-sdk/zkp');

// From an ES module
import sdk from 'identity-privacy-sdk';
import { ZKPClient } from 'identity-privacy-sdk/zkp';
```

The modules are `secret`, `identity`, `userOp`, `zkp`, `contracts`, `utils`, `deploy`, `operator` and `member`; each is also an entry point of its own. The package includes TypeScript declarations.

## Member secrets

A member keeps one secret: 32 random bytes, written as `0x` followed by 64 hex digits. It is all a member needs to prove membership, use their accounts and update their UserData, so whoever holds it can act as the member: back it up, and keep it on the member's device.

```javascript
const { generateSecret } = require('identity-privacy-sdk/secret');

const secret = generateSecret(); // 0x followed by 64 hex digits
```

The circuits never take the secret itself. Each use gets its own value derived from it. The identity functions derive these values themselves; the ZKP functions take them as arguments:

| Use | Derived value (a bigint) | Public value made from it |
| --- | --- | --- |
| Membership | `deriveRegistrySecrets(secret)`, which returns `{ secret, nullifier }` | the registry leaf, Pedersen(secret ‖ nullifier) |
| Commitment number `countId` of the member's account number `accountIndex` | `deriveAccountSecret(secret, { accountIndex, countId })` | that MyAccount commitment |
| The member's UserData number `index` | `deriveUserDataSecret(secret, { index })` | that UserData's commitment |

Each value is `keccak256(abi.encode("identity-privacy-sdk/v1", purpose, indices, secret)) mod 2^248`, where `indices` is a `uint256[]`:

| purpose | indices |
| --- | --- |
| `"MerkleRegistry.secret"`, `"MerkleRegistry.nullifier"` | `[]` |
| `"MyAccount"` | `[accountIndex, countId]` |
| `"UserData"` | `[index]` |

Why the values are derived:

- Every value is below 2^248, which is below the field size p, so a circuit hashes exactly the number the SDK hashes. Nothing is reduced mod p on the way.
- The values are independent of each other. The leaf and the commitments of one member cannot be linked to each other, and cannot be checked against guesses, without the secret. Hashing the secret with a suffix appended, as earlier versions of the SDK did, allowed both. Pedersen hashes of two inputs that differ only in a known part (such as the suffix) differ by a point anyone can compute, so anyone could link a member's account to their UserData and to their registry leaf, however random the secret was (`test/sdk/secret.test.js` runs this attack).
- Never use a password or another string a person chose as the secret: anyone could check guesses offline against every public value made from it. An application that still derives the secret from a password must use a slow, salted key derivation function such as PBKDF2 or scrypt. The protection is then only as strong as the password.

The secret alone is enough to find the member's accounts again. An account's address depends only on its first commitment and the salt, so for accountIndex 0, 1, 2, … the address is `await identityClient.getSender(await computeCommitment(deriveAccountSecret(secret, { accountIndex })), salt)`.

Earlier versions of the SDK took a string as the secret, and a nullifier chosen by the caller. Leaves and commitments made that way are not recognized any more: such members register again with a generated secret.

## Modules

### 1. Identity: identity management

```javascript
const { IdentityClient } = require('identity-privacy-sdk/identity');

// Create a client
const identityClient = new IdentityClient({
  rpcUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY',
  privateKey: 'YOUR_PRIVATE_KEY',
  // or, instead of rpcUrl and privateKey, signer: an ethers signer connected to a provider
  accountFactoryAddress: '0x...',
  registryAddress: '0x...',
});

// Create one of the member's smart accounts (secret: see Member secrets)
const result = await identityClient.createSmartAccount(secret, {
  accountIndex: 0, // which of the member's accounts
  salt: 1,
});
console.log('Smart Account:', result.address, 'commitment:', result.commitment);

// Register the member in the Merkle tree (only the registry's owner, the operator account that deployed it, can register)
const registerResult = await identityClient.registerUser(secret);
console.log('Registered, leaf:', registerResult.leaf);

// Get all registered leaves
const leaves = await identityClient.getRegisteredLeaves();

// Prove membership, here for the Runner to execute this UserOperation
const { serializedProof } = await identityClient.proveRegistration(secret, { message: messageFromHash(userOpHash) });
```

The operator registers members by their leaf. A member who does not want to hand over the secret computes the leaf with `calculateLeaf(secret)` (from `identity-privacy-sdk/identity`) and passes only the leaf to the operator, which calls `registerUserWithLeaf(leaf)` (or `registerMember(leaf)` of the operator module).

### 2. UserOp: EIP-4337 operations

```javascript
const { UserOpClient, getCallData, getDefaultUserOp, randomNonceKey } = require('identity-privacy-sdk/userOp');

// Create a client
const userOpClient = new UserOpClient({
  rpcUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY', // or provider: an ethers provider
  bundlerUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY', // Alchemy: the same URL
  entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  chainId: 80002,
});

// A template: the gas limits and fees are left to fillUserOp
const userOp = getDefaultUserOp(senderAddress, paymasterAddress);

// Set the call data
const callData = getCallData(
  targetContract,
  0, // value
  encodedFunctionCall
);
userOp.callData = callData;

// Fill in the nonce, the fees and the gas limits (the bundler's estimate, with margins)
// For the shared Runner, use a random nonce key: with one nonce sequence for everyone, operations would replace each other
const filledUserOp = await userOpClient.fillUserOp(userOp, { nonceKey: randomNonceKey() });

// Compute the hash
const hash = userOpClient.getUserOpHash(filledUserOp);

// Send it to the bundler (as the v0.7 RPC fields, see toRpcUserOp)
const result = await userOpClient.sendUserOperation(filledUserOp);

// Wait until it is included. Throws if its execution failed: handleOps does not revert then, so
// inclusion alone is not success. getUserOperationReceipt returns the bundler's receipt.
const txHash = await userOpClient.waitForUserOperation(result.result);
```

Without a `bundlerUrl`, `fillUserOp` takes the fees from the node and has it estimate the call; the other gas limits are defaults.

`toRpcUserOp` gives the v0.7 RPC fields of an operation, with numbers as hex quantities, for JSON; `fromRpcUserOp` turns them back into an operation, with numbers as bigints.

### 3. ZKP: zero-knowledge proofs

Every proof is bound to a `message` and authorizes only the one operation that message stands for. The contracts derive the message from the operation itself, so a proof cannot authorize any other operation, not even after its bytes are re-encoded:

| Proof for | message |
| --- | --- |
| Executing a UserOperation through the Runner or a MyAccount | `messageFromHash(userOpHash)` |
| Rotating a MyAccount's commitment | `await myAccount.rotationMessage(newCommitment)` |
| An ERC-1271 signature (`isValidSignature`) | `await myAccount.signatureMessage(hash)` |
| Updating a UserData | `await userData.updateMessage(newData)` |

The ZKP functions take the values derived from the member's secret (see Member secrets), never the secret itself: they accept only field elements, bigints in [0, p).

```javascript
const { ZKPClient, messageFromHash, computeCommitment } = require('identity-privacy-sdk/zkp');
const { deriveRegistrySecrets, deriveAccountSecret, deriveUserDataSecret } = require('identity-privacy-sdk/secret');

// Create a client
const zkpClient = new ZKPClient({
  circuitsPath: '/path/to/build/circuits',
  merkleTreeLevel: 20,
});

// Registration proof (Merkle tree membership), here for the Runner to execute this UserOperation
const proof = await zkpClient.generateRegistrationProof({
  ...deriveRegistrySecrets(secret), // { secret, nullifier }: the inputs of the member's leaf
  leaves: [leaf1, leaf2, leaf3], // all registered leaves
  message: messageFromHash(userOpHash),
});

console.log('Runner signature:', proof.proof); // abi.encode(pA, pB, pC, root)
console.log('Merkle root:', proof.root);

// A new UserData keeps the commitment of its value...
const userDataValue = deriveUserDataSecret(secret, { index: 0 });
const commitment = await computeCommitment(userDataValue); // the constructor's _commitment

// ...and a commitment proof made with that value authorizes an update
const commitmentProof = await zkpClient.generateCommitmentProof(userDataValue, {
  message: await userData.updateMessage(newData),
});
```

A MyAccount's current commitment is number `countId() - 1` (0 when the account is created). A proof for the account is made with that commitment's value. A rotation installs commitment number `countId()`:

```javascript
const countId = await myAccount.countId();
const current = deriveAccountSecret(secret, { accountIndex: 0, countId: countId - 1n });

// authorize a UserOperation of the account
const { proof: accountProof } = await zkpClient.generateCommitmentProof(current, { message: messageFromHash(userOpHash) });

// rotate the commitment
const next = await computeCommitment(deriveAccountSecret(secret, { accountIndex: 0, countId }));
const { proof: rotationProof } = await zkpClient.generateCommitmentProof(current, {
  message: await myAccount.rotationMessage(next),
});
await (await myAccount.UpdateCommitment(rotationProof, next)).wait();
```

### 4. Contracts: contract addresses

```javascript
const { ContractAddresses, ABIs } = require('identity-privacy-sdk/contracts');

// Load the addresses from a deployment record (by default deployments/amoy.json, the current Amoy deployment; network: 'localhost' reads deployments/localhost.json)
// Browsers have no file system: there the SDK uses the Amoy addresses bundled with it (also from deployments/amoy.json, and exported as POLYGON_AMOY_ADDRESSES)
const contracts = new ContractAddresses({ network: 'amoy' });
// Or name the record file
// new ContractAddresses({ deployedContractsPath: '/path/to/deployments/amoy.json' });

// Contract addresses
const registry = contracts.getRegistry();
const accountFactory = contracts.getAccountFactory();
const paymaster = contracts.getVerifyingPaymaster();
const entryPoint = contracts.getEntryPoint();

// Set an address by hand
contracts.set('Registry', '0x...');

// Use the ABIs
const { ethers } = require('ethers');
const registryContract = new ethers.Contract(registry, ABIs.MerkleRegistry, provider);
```

### Deployment (operator)

One function deploys the whole system: the verifiers, the Hasher, the Registry, the EntryPoint (an existing v0.7 EntryPoint on the chain is used as is), the two factories, one Runner, and the VerifyingPaymaster with its deposit; it then adds the UserData code hash to the Runner's allowlist. The record is saved after every step, and a contract that is in the record and has code on the chain is not deployed again, so after a failure you simply run it again. At the end it checks how the contracts are wired together, and generates proofs with `build/circuits` to confirm that the deployed verifiers accept them.

```bash
PAYMASTER_DEPOSIT=1 npm run deploy:local   # local node (npx hardhat node); record in deployments/localhost.json (not tracked by git)
PAYMASTER_DEPOSIT=5 npm run deploy:amoy    # Amoy; API_KEY and PRIVATE_KEY from .env; record in deployments/amoy.json
```

`PAYMASTER_DEPOSIT` (in ETH or POL, default 0) is the EntryPoint deposit the paymaster should hold; a run tops the deposit up to it. The paymaster pays the gas of the operations it sponsors from this deposit, so the smoke test below fails without one (AA31, paymaster deposit too low). The local node needs no `.env`; for Amoy, copy `.env.example` to `.env` and fill it in.

The deployer (the operator) is also the owner of the Registry (only it can register members), the admin of the RunnerFactory (it maintains the Runner's allowlist and withdraws funds) and the paymaster's signer. The record also keeps the sha256 of the circuit files: if the local `build/circuits` differs from the record, a later run refuses to continue. The circuit files of the current Amoy deployment, the ones its verifiers accept, are attached to the GitHub release `amoy-2026-12` together with SHA256SUMS; `npm run build` fetches them (see Circuit files).

After deploying, run the smoke test, which uses the system the way an application does, with `OperatorClient` and `MemberClient`: the operator registers a new member, and the member creates a UserData through the Runner and then updates it, both operations sponsored by the paymaster. On a public network the operations go through an ERC-4337 bundler, which checks the ERC-7562 validation rules. Every run adds a member to the registry (its secret is not kept).

```bash
npm run smoke:local    # local node: no bundler, the operator calls handleOps itself
npm run smoke:amoy     # Amoy: the bundler is BUNDLER_URL in .env, by default the Alchemy URL (one URL serves both RPC and bundler)
```

From code:

```javascript
const { deploySystem, artifactsFromDir } = require('identity-privacy-sdk').deploy;

const record = await deploySystem(operatorSigner, {
  artifacts: artifactsFromDir('./artifacts'),   // output of npx hardhat compile
  record: previousRecord,                        // optional: continue from an earlier record
  save: (r) => fs.writeFileSync(file, JSON.stringify(r, null, 2)),
  paymasterDeposit: ethers.parseEther('5'),
  allowTargets: { MyApp: '0x...' },              // optional: fixed contracts that members may call through the Runner
});
```

### 5. Operator: the operator's server

`OperatorClient` does the operator's work on the operator's server: it sponsors members' operations through the Runner, registers members, maintains the Runner's allowlist and manages the funds. Its signer must be the operator's key, the one that is the registry's owner, the RunnerFactory's admin and the paymaster's signer (see Deployment).

```javascript
const { ethers } = require('ethers');
const { OperatorClient } = require('identity-privacy-sdk/operator');

const provider = new ethers.JsonRpcProvider(process.env.API_URL);
const operator = new OperatorClient({
  signer: new ethers.Wallet(process.env.PRIVATE_KEY, provider),
  bundlerUrl: process.env.API_URL, // Alchemy: the RPC URL. Without a bundler, submit calls handleOps itself (a local node)
  // deployment: the deployment record, by default AMOY_DEPLOYMENT (deployments/amoy.json, from the contracts module)
  // policy: { validFor: 600, maxGas: 5_000_000n, maxCost: ethers.parseEther('0.5') } (the defaults)
});
```

A member's operation takes two requests to the operator. The proof is bound to the userOpHash, and the userOpHash covers the paymaster's signature, so the operator signs first and the member proves afterwards:

1. **prepare** `{ sender, callData }`: the member names the call. `sender` is the Runner, and `callData` is `execute(dest, 0, data)`. The operator first refuses any call the Runner would refuse (see Send a UserOperation through the Runner). It then fills in the nonce (with a new random nonce key), the fees and the gas limits, checks the operation against its policy, and signs it for the paymaster. The signature field stays empty.
2. The member checks that the operation makes the call it asked for: a proof authorizes whatever operation it is made for. The member then computes the userOpHash (`fromRpcUserOp`, then `getUserOpHash`) and makes a registration proof for `messageFromHash(userOpHash)` with the current leaves.
3. **submit** `{ userOp, proof }`: the operator first checks that:
   - it signed this operation as it is;
   - the sponsorship has not expired;
   - the call is still allowed;
   - the proof is valid. This is checked with a call, so a bad proof costs no gas.

   It then pre-verifies the proof (`preVerifySignature`), sends the operation to the bundler and waits for the receipt.

The operator, not the member, sends `preVerifySignature` and the operation, for two reasons. The sender of `preVerifySignature` is public, so a member who sent it from an address of their own would show which operation is theirs. And the bundler URL carries the operator's API key.

`handle` serves these requests as JSON, for any HTTP framework:

```javascript
// e.g. with Express
app.post('/operator', express.json(), async (req, res) => {
  const { status, body, cause } = await operator.handle(req.body);
  if (cause) console.error(cause); // status 500: the body says only "Internal error"
  res.status(status).json(body);
});
```

| Request body | `result` |
| --- | --- |
| `{ "method": "prepare", "params": { "sender": "0x…", "callData": "0x…" } }` | the operation, as v0.7 RPC fields (`toRpcUserOp`) |
| `{ "method": "submit", "params": { "userOp": {…}, "proof": "0x…" } }` | `{ userOpHash, preVerifyTransactionHash, transactionHash, success, actualGasCost, actualGasUsed, reason, logs }` |
| `{ "method": "leaves" }` | the registered leaves, in the order of the tree |

Numbers are hex quantities. `submit` takes the operation as `prepare` returned it. The answer is `{ "result": … }` with status 200, or `{ "error": { "code", "message", "data" } }` with:

| code | status | Meaning |
| --- | --- | --- |
| `INVALID_REQUEST` | 400 | A field is missing or malformed |
| `NOT_ALLOWED` | 400 | Not a call by this Runner, through `execute` with value 0, to an allowlisted contract |
| `WOULD_FAIL` | 400 | The call reverts |
| `OVER_LIMIT` | 400 | Beyond the policy |
| `NOT_SPONSORED` | 400 | Not prepared by this operator, or changed since |
| `EXPIRED` | 400 | The sponsorship has ended or ends within 30 seconds: prepare again |
| `INVALID_PROOF` | 400 | The proof does not show membership for this operation. With "Invalid Merkle root", its root is not among the registry's last 30 roots: get the leaves again |
| `EXECUTION_FAILED` | 422 | Included, but the execution failed. `data` is submit's result, with the revert data in `reason` |
| `INTERNAL` | 500 | Any other error. Its text may contain the RPC or bundler URL with the API key, so the body leaves it out; `cause` has it |

Called directly, `prepare` and `submit` throw an `OperatorError` for a refused request, with the same `code` and the HTTP `status`.

**Policy and abuse.** The paymaster's deposit pays for every operation the operator signs, up to its gas limits times `maxFeePerGas`. `prepare` refuses an operation whose gas limits add up to more than `maxGas`, or whose cost could exceed `maxCost`. A sponsorship is valid for `validFor` seconds. Every `submit` also costs the operator a `preVerifySignature` transaction, paid from the operator's own balance. The operator cannot tell members apart; that is what the proofs are for. So it cannot limit what any one member does:

- limit requests per source (IP address, application session) in front of `handle`;
- keep the paymaster's deposit to what the operator is willing to spend.

The proofs hide which member made an operation, but the server sees where each request comes from, and can link requests from one device.

**Members.** `registerMember(leaf)` adds a member's leaf to the registry, unless it is there already. It returns `{ leaf, index, alreadyRegistered, transactionHash }`. The member computes the leaf with `calculateLeaf(secret)` and hands over only the leaf. `handle` does not register members: whom to admit is the operator's decision, so put registration behind the application's own authentication. `getLeaves()` reads the leaves from the registry's events since the record's `startBlock`.

**The Runner's allowlist.**

- `allowTarget(address)` allows one fixed contract.
- `allowCodeOf(address)`, or `allowCodehash(hash)`, allows every contract with the same code, such as each member's UserData.
- To disallow, pass `false` as the second argument.
- `isAllowedCall(dest)` tells whether a call is allowed.

Never allow a proxy's code hash: all proxies of a kind have the same code. The hash of the Runner's proxy would allow every Runner and every MyAccount, so `allowCodehash` refuses it.

**Funds.** Amounts are in wei.

- The paymaster's EntryPoint deposit: `getPaymasterDeposit()`, `depositToPaymaster(amount)` and `withdrawPaymasterDeposit(amount, to)` (`to` defaults to the operator).
- The Runner never pays gas, so it should hold nothing. `withdrawFromRunner(amount)` recovers ETH sent to it, and `withdrawRunnerDeposit(amount)` its EntryPoint deposit; both go to the RunnerFactory's admin.

**Handing over the role.** `transferAdmin(newAdmin)` transfers to another key:

- the registry;
- the RunnerFactory's admin role;
- the paymaster's ownership, with its deposit.

If a step fails, the error says which steps were done. The paymaster's signer cannot change: it is fixed when the paymaster is deployed. To sponsor operations with the new key, deploy a new paymaster. Until the old paymaster's deposit is withdrawn, the old key can still sign for it.

An `OperatorClient` sends its transactions one at a time, each after the previous one is mined, so requests it handles at the same time never get the same nonce. Two clients or processes with the same key could, so run one `OperatorClient` per key.

### 6. Member: the member's device

`MemberClient` does the member's part of the work, on the member's device. It holds the member's secret and makes the proofs. For an operation through the Runner, it asks the operator to prepare the call, checks the operation the operator returns, proves membership for the operation's hash, and asks the operator to submit it (see 5. Operator). The secret never leaves the device.

```javascript
const { ethers } = require('ethers');
const { MemberClient } = require('identity-privacy-sdk/member');

const member = new MemberClient({
  secret,                                        // the member's secret (see Member secrets)
  operator: 'https://example.org/operator',      // the operator's server (OperatorClient.handle)
  provider: new ethers.JsonRpcProvider(rpcUrl),  // only reads, so any RPC endpoint of the chain will do
  // deployment: the deployment record, by default AMOY_DEPLOYMENT
});

// To become a member, hand the leaf to the operator, who decides whether to register it
const leaf = await member.getLeaf();

// Once registered: a UserData, created and updated through the Runner
const { address } = await member.createUserData('first');
await member.updateUserData(address, 'second');

// Any allowlisted contract, called or deployed through the Runner
await member.callThroughRunner(counterAddress, counter.interface.encodeFunctionData('increment'));
const { address: deployed } = await member.deployThroughRunner(initCode);

// An ERC-1271 signature by the member's account number 0 (no transaction)
const { account, signature } = await member.signAsAccount(challenge);
```

Each operation returns `submit`'s result: `userOpHash`, `transactionHash`, `success`, `actualGasCost` and the rest (see 5. Operator). A deployment also returns the new contract's `address`. If the operator refuses, the method throws an `OperatorError` with the operator's code.

**What the member checks.** A proof authorizes whatever operation it is made for, so the member proves only after checking the operation the operator prepared:

- the sender is the Runner and the paymaster is the one in the deployment record;
- the callData is the call the member asked for;
- there is no initCode (`factory`), and the signature field is empty.

The member computes the userOpHash itself, from the record's EntryPoint and chain id. `updateUserData` and `signAsAccount` also compute the message they prove for (`UserData.updateMessage`, `MyAccount.signatureMessage`) for the address they are given, instead of asking the contract there. Otherwise a contract that only pretends to be a UserData or an account could answer with the message of the member's real one. In addition:

- `updateUserData` checks that the contract has the UserData code of the deployment, and that it is the member's UserData number `index`;
- `signAsAccount` uses the account's current commitment, number `countId - 1`, and checks the signature with `isValidSignature` before returning it.

**The provider** only reads:

- the registered leaves, from the registry's events since the record's `startBlock`;
- the state of UserData and MyAccount contracts.

Without a provider, the leaves come from the operator (the `leaves` request), and `updateUserData` and `signAsAccount` cannot be used. Leaves from the operator are only as good as the operator. One that left out the latest leaves would have the member prove against an older root, which the registry accepts among its last 30 roots. Since the root is public, that would narrow down the members the proof could come from.

**The operator** can be given in three forms:

- a URL. Requests go to it as POSTs of `{ method, params }` in JSON. For other options, such as an application's session header, pass `httpOperator(url, { headers })` instead;
- an `OperatorClient` in the same process, e.g. in a script or a test;
- a function `(method, params) => result`, for any other transport. It must throw for an error answer.

`createUserData` deploys the UserData bytecode that the package carries, in `src/artifacts/UserData.json`; `npm run sdk:artifacts` copies it from the compiled contract. The Runner allows calls to UserData by its code hash, so `createUserData` refuses a deployment record that allows another code hash: the member could not update such a UserData.

The member module does not run operations of a MyAccount itself (`execute`, or rotating its commitment). For those, use the steps of 3. ZKP.

### 7. Utils: helpers

```javascript
const {
  pedersenHashMultipleInputs,
  groth16ExportSolidityCallData,
  createProvider,
  createSigner,
} = require('identity-privacy-sdk/utils');

// Pedersen hash of several inputs, each as 256 bits, little-endian (the packed point)
const multiHash = await pedersenHashMultipleInputs([1n, 2n]);

// Provider and signer
const provider = createProvider('https://...');
const signer = createSigner('0x...privateKey', provider);
```

## Complete examples

### Create a smart account and register

```javascript
const sdk = require('identity-privacy-sdk');
const { ethers } = require('ethers');

async function main() {
  // Configuration
  const config = {
    rpcUrl: process.env.API_URL,
    privateKey: process.env.PRIVATE_KEY,
    accountFactoryAddress: '0x...',
    registryAddress: '0x...',
  };

  // 1. Create an Identity client
  const identityClient = new sdk.identity.IdentityClient(config);

  // 2. The member's secret: generated once, then kept by the member (see Member secrets)
  const secret = sdk.generateSecret();

  // 3. Create the member's first smart account
  const { address, deployed } = await identityClient.createSmartAccount(secret);
  console.log(`Smart account: ${address} (deployed: ${deployed})`);

  // 4. Register in the Merkle tree (only the registry's owner can register)
  const { leaf, alreadyRegistered } = await identityClient.registerUser(secret);
  console.log(`Registered with leaf: ${leaf}`);

  // 5. From now on, every operation through the Runner needs a proof made for its userOpHash: see the next section
}

main().catch(console.error);
```

### Send a UserOperation through the Runner

The Runner is an account shared by all registered members. It does only the following, and a UserOp that breaks these rules is rejected during validation (`AA24 signature error`):

- It only calls `execute`, with `value` 0: the Runner sends no ETH.
- It calls neither the EntryPoint nor itself.
- It never pays gas: a UserOp either has a paymaster or sets `maxFeePerGas` to 0 (the submitter pays for its own transaction).
- It only calls allowlisted contracts: fixed contracts by address, and contracts that every user deploys a copy of (such as UserData) by code hash. The operator maintains the allowlist through the RunnerFactory (`allowRunnerTarget`, `allowRunnerCodehash`). Deploying a contract (`dest` is the zero address) is always allowed.
- Before signing for the paymaster, check the call with `runner.isAllowedCall(dest, value)`.

A contract called through the Runner sees the Runner as `msg.sender` for every member, so authorization that tells users apart must use proofs (as UserData does), not `msg.sender`.

The order matters. The paymaster's signature covers the gas limits and fees, so the operator signs after `fillUserOp`. The proof is bound to the userOpHash, which covers the paymaster data, so it is generated last. The userOpHash does not cover the `signature` field, so there is no circular dependency. Leave that field empty: validation only checks the pre-verification record, and a longer field than at the gas estimate would need more preVerificationGas.

The example shows every step in one place. In an application, `OperatorClient` and `MemberClient` do these steps (see 5. Operator and 6. Member). The operator's server does steps 2, 3, 5 and 6, and the member's device steps 1 and 4.

```javascript
const sdk = require('identity-privacy-sdk');
const { ethers } = require('ethers');

async function sendUserOp(signer, operator, identityClient, secret) {
  const userOpClient = new sdk.userOp.UserOpClient({
    rpcUrl: process.env.API_URL,
    bundlerUrl: process.env.BUNDLER_URL,
    entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    chainId: 80002,
  });

  // 1. Build the UserOp (e.g. a call to a contract's increment function)
  const userOp = sdk.userOp.getDefaultUserOp(runnerAddress, paymasterAddress);
  const iface = new ethers.Interface(['function increment()']);
  userOp.callData = sdk.userOp.getCallData(counterAddress, 0, iface.encodeFunctionData('increment'));

  // 2. Fill in the nonce, fees and gas; the Runner is shared, so use a new random nonce key every time
  const filledOp = await userOpClient.fillUserOp(userOp, { nonceKey: sdk.userOp.randomNonceKey() });

  // 3. The paymaster's signer (the operator, on its server) signs the operation and its time range
  const validUntil = Math.floor(Date.now() / 1000) + 3600;
  const timeRange = ethers.AbiCoder.defaultAbiCoder().encode(['uint48', 'uint48'], [validUntil, 0]);
  const paymaster = new ethers.Contract(paymasterAddress, sdk.contracts.ABIs.VerifyingPaymaster, operator);
  const paymasterHash = await paymaster.getHash(
    sdk.userOp.packUserOp({ ...filledOp, paymasterData: timeRange }), validUntil, 0);
  filledOp.paymasterData = ethers.concat([timeRange, await operator.signMessage(ethers.getBytes(paymasterHash))]);

  // 4. Registration proof for this userOpHash
  const userOpHash = userOpClient.getUserOpHash(filledOp);
  const zkpClient = new sdk.zkp.ZKPClient({ circuitsPath: './build/circuits' });
  const { proof } = await zkpClient.generateRegistrationProof({
    ...sdk.secret.deriveRegistrySecrets(secret),
    leaves: await identityClient.getRegisteredLeaves(),
    message: sdk.zkp.messageFromHash(userOpHash),
  });

  // 5. Pre-verify: anyone may submit this, but it is valid for this one userOpHash only
  const runner = new ethers.Contract(runnerAddress, sdk.contracts.ABIs.Runner, signer);
  await (await runner.preVerifySignature(proof, userOpHash)).wait();

  // 6. Send, with the signature field left empty
  const result = await userOpClient.sendUserOperation(filledOp);
  console.log('UserOp hash:', result.result);

  // Wait until it is included; throws if its execution failed
  const txHash = await userOpClient.waitForUserOperation(result.result);
  console.log('Transaction hash:', txHash);
}
```

## Publishing to npm

The package contains `src/`, the six circuit files of the Amoy deployment, `deployments/amoy.json`, this file, README.md and CHANGELOG.md (see `files` in package.json). `npm pack` and `npm publish` run `npm run build` first (the `prepare` script). Publish only when it reports the setup of the Amoy deployment for both circuits: after `circuit:new-setup`, the package would carry files that the deployed verifiers reject.

```bash
npm pack --dry-run   # the files the package would contain
npm version minor    # before 1.0.0: minor for a breaking change, patch otherwise; commits and tags
npm login
npm publish          # a scoped name (e.g. @your-org/identity-privacy-sdk) also needs --access public
```

CHANGELOG.md keeps the changes under the coming version, marked "(unreleased)"; replace that mark with the date when publishing.

## Circuit files

Proofs need three files per circuit in `build/circuits`: the wasm, which computes the witness, the zkey (the proving key) and the verification key. The zkey comes from a Groth16 setup, which is random: it cannot be made again, and the verifiers in `contracts/` are exported from it. So the build never makes a setup:

```bash
npm run build                      # compile the circuits, then fetch and check the files of the Amoy deployment
npm run build -- --verify-setup    # also check that each zkey is a setup of its circuit (downloads the 76 MB Powers of Tau once)
```

`npm run build` compiles the circuits; compiling is deterministic. When a circuit has the constraints of the deployment in `deployments/amoy.json`, the build uses that deployment's files: it downloads the ones `build/circuits` lacks from the release `amoy-2026-12` and checks each against the sha256 in the record. It then checks that the verifiers in `contracts/` were exported from the zkeys. It writes only to `build/circuits`, and stops with an error if the constraints of a circuit have changed. Comments do not change the constraints, but the wasm contains line numbers: when the lines of a circuit have moved, the build keeps the deployed wasm.

`--verify-setup` runs `snarkjs zkey verify` for each circuit: the zkey must be a setup of the compiled circuit on the Hermez Powers of Tau for 2^16 constraints (`powersOfTau28_hez_final_16.ptau`, with the blake2b hash that the snarkjs README lists). With it, the checks tie the deployed verifiers to the circuit sources.

### Changing a circuit

A circuit with new constraints needs a new setup, and a new setup needs a new deployment:

```bash
npm run circuit:new-setup -- commitment    # register, commitment or both
```

This compiles the circuit, makes a new setup, and writes `<circuit>_final.zkey` and `<circuit>_vk.json` to `build/circuits` and the verifier to `contracts/`. It refuses a circuit that still has the deployed constraints; `--force` makes a new setup anyway. A zkey that is not the deployed one is never deleted: before one is replaced, it is kept as `<circuit>_final.<hash>.zkey`. The setup has two contributions, both made on this machine. Whoever makes a setup and keeps its random values can forge proofs, so this suits a prototype; a production deployment needs a setup made by several parties (a ceremony).

The Amoy deployment rejects proofs made with the new setup, and `npm run build` warns about it until the setup is deployed:

1. Commit the circuit and the new verifier.
2. Deploy anew: move `deployments/amoy.json` away (into `deployments/amoy-history.json`) and run `npm run deploy:amoy` (see Deployment).
3. Publish the six circuit files (`register.wasm`, `register_final.zkey`, `register_vk.json`, and the same for commitment) with SHA256SUMS in a new GitHub release. In `scripts/circuits.js`, set `DEPLOYMENT.release` to that release and `DEPLOYMENT.r1cs` to the hashes that `circuit:new-setup` printed.

## Tests

The tests use Mocha and run on Hardhat's in-process network, so no node needs to be running. Tests that generate proofs need the circuit files in `build/circuits`, matching the verifiers in `contracts/`: `npm install` builds them, as does `npm run build` (see Circuit files). The tests need no `.env`.

```bash
# All tests (contracts and SDK)
npm test

# SDK tests only
npm run test:sdk

# One module
npm run test:utils       # helpers
npm run test:secret      # member secrets and the derived values
npm run test:identity    # identity module
npm run test:userOp      # UserOperation module
npm run test:zkp         # proof generation and verification
npm run test:contracts   # contracts module
npm run test:operator    # operator module
npm run test:member      # member module
```

### Test layout

```
test/
├── sdk/
│   ├── utils.test.js        # helpers (bitsToNum, pedersenHashMultipleInputs, etc.)
│   ├── secret.test.js       # member secrets: format, derivation, the linking attack
│   ├── identity.test.js     # identity module (calculateLeaf, IdentityClient against the contracts)
│   ├── userOp.test.js       # UserOp (packUserOp, toRpcUserOp, getUserOpHash, etc.)
│   ├── userOpClient.test.js # UserOpClient through a local stand-in bundler that runs handleOps
│   ├── zkp.test.js          # proofs (registration, commitment, message required)
│   ├── contracts.test.js    # contracts module (ContractAddresses, ABIs)
│   ├── operator.test.js     # OperatorClient: prepare, submit, the JSON interface, the operator's management
│   ├── member.test.js       # MemberClient through an operator's HTTP server: Runner operations, UserData, ERC-1271
│   └── bundlerStub.js       # the stand-in bundler of userOpClient.test.js and operator.test.js
├── simulation/UserData.js   # the UserData contract
├── testutils.js             # helpers shared by the contract tests
└── *.js                     # contract tests: Runner, MyAccount, registry, VerifyingPaymaster, whole deployment, etc.
```

### What the SDK tests cover

- **Utils**: bit operations, Pedersen hashes, address conversion, etc.
- **Secret**: the secret's format; the derived values are fixed by test vectors and the documented formula, are distinct, and stay below 2^248; the ZKP functions refuse the secret itself. The linking attack described in Member secrets links values made the earlier way and finds nothing between derived values
- **Identity**: the member's leaf; the client creates accounts, registers members and proves membership against the contracts, and an account it creates accepts a proof made with the derived value
- **UserOp**: UserOperation packing, hashing, encoding, the v0.7 RPC fields in both directions; the client fills, sends and follows a sponsored Runner operation through a stand-in bundler, and reports failed executions and bundler errors
- **ZKP**: proofs are generated and verified locally; with a different message they fail verification; the commitment a proof shows is `computeCommitment(value)` for values across the field
- **Contracts**: address management; the ABIs are present and well-formed
- **Operator**: against the deployed contracts:
  - `prepare`: the operator signs the same hash as the paymaster's `getHash`. It refuses calls the Runner would refuse, calls that revert, and operations beyond its policy.
  - `submit`: the operator sends through the stand-in bundler (and sends again after AA24) or calls handleOps itself, and reports failed executions. It refuses operations it did not sign, changed or expired operations, invalid proofs, and calls taken off the allowlist.
  - `handle` answers with the documented status codes.
  - Registration, the allowlist, the funds and the handover of the role.
- **Member**: against the deployed contracts and an `OperatorClient` served over HTTP:
  - the member creates and updates a UserData, and calls and deploys contracts through the Runner;
  - it refuses to update a UserData of another index, of another member, or of other code, before anything is sent;
  - it does not prove an operation that the operator changed (sender, callData, factory, paymaster or signature);
  - it passes on the operator's refusals and failed executions;
  - without a provider, it takes the leaves from the operator;
  - its ERC-1271 signatures are accepted by the member's account, and only for the signed hash;
  - the UserData bytecode it carries is the compiled contract, with the code hash that the Amoy deployment allows.

## API reference

For the full API, see the TypeScript declarations in `src/types/`: one file per module, and `index.d.ts` for the package root.

## Dependencies

- `ethers` ^6 (peer dependency): Ethereum interaction
- `snarkjs` ^0.7.5: Groth16 proofs
- `circomlibjs` ^0.1.7: Pedersen and MiMC hashes
- `ffjavascript` ^0.3.1: number and byte conversions
- `fixed-merkle-tree` ^0.7.3: Merkle tree

## License

MIT. snarkjs, circomlibjs and ffjavascript are GPL-3.0, as is circomlib, whose templates the circuits use.
