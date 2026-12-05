# Identity-private healthcare data sharing on blockchain

Circuits, smart contracts and a JavaScript SDK for the paper *Identity-Private Healthcare Data Sharing on Blockchain via Zero-Knowledge Proofs and Account Abstraction* (BRAINS 2025; the PDF is in [`docs/`](docs/)).

Members of a healthcare platform act on chain without revealing who they are:

- **Registry.** The operator admits a member by adding a leaf to a Merkle tree (`MerkleRegistry`). The leaf is a Pedersen hash of values derived from the member's secret.
- **Runner.** All members share one ERC-4337 account. An operation through it carries a Groth16 proof that its sender knows the secret behind some leaf of the tree, without revealing which one.
- **MyAccount and UserData.** A member's own smart accounts and data contracts are controlled by a Pedersen commitment instead of a key. The member proves knowledge of the value behind the commitment. Each account and each UserData gets its own value derived from the member's secret, so they cannot be linked to each other.
- **Proofs are bound to operations.** Every proof commits to the operation it authorizes, such as its userOpHash, so it cannot be reused for another one.
- **Paymaster.** The operator's `VerifyingPaymaster` pays the gas of the operations it sponsors.

The contracts are deployed on the Polygon Amoy testnet; the addresses are in [`deployments/amoy.json`](deployments/amoy.json).

## Paper version

The code as it was for the paper is the release [`brains-2025`](https://github.com/klifish/identity-privacy-smart-contract/releases/tag/brains-2025). The circuits and contracts have changed since then: proofs are bound to operations, the registry and the accounts have access control, and the Runner only makes allowed calls. [CHANGELOG.md](CHANGELOG.md) lists the changes.

## Repository layout

| Path | Contents |
| --- | --- |
| `circuits/` | Circom circuits: `register` (membership of the registry) and `commitment` (knowledge of the value behind a commitment) |
| `contracts/` | Solidity contracts: `MerkleRegistry`, `MyAccount` and its factory, `Runner` and its factory, `VerifyingPaymaster`, `UserData` (in `contracts/simulation/`), the Groth16 verifiers |
| `src/` | The SDK, published as `identity-privacy-sdk`; type declarations in `src/types/` |
| `scripts/` | The circuit build (`circuits.js`), deployment and smoke test (`deploy/`), and older one-off scripts |
| `deployments/` | The record of the Amoy deployment (`amoy.json`) and the addresses of earlier ones |
| `test/` | Tests of the contracts and the SDK |
| `simulation/` | The privacy experiments of the paper (account shuffling, clustering) |
| `docs/` | The paper |

## Build and test

Requires Node.js 18 or later.

```bash
git clone https://github.com/klifish/identity-privacy-smart-contract.git
cd identity-privacy-smart-contract
npm install            # also builds the circuit files (npm run build)
npm test
```

`npm install` compiles the circuits and downloads the proving keys of the Amoy deployment (about 15 MB) from the release `amoy-2026-12`. It checks each file against the sha256 in `deployments/amoy.json`. It never makes a new trusted setup; [SDK.md](SDK.md#circuit-files) explains how to change a circuit.

The tests run on Hardhat's in-process network and need no `.env`. Deploying to Amoy and the smoke test there do, as do the older scripts in `scripts/` and the simulation: copy `.env.example` to `.env` and fill in `API_KEY` and `PRIVATE_KEY`.

## SDK

```bash
npm install identity-privacy-sdk ethers   # once published; see SDK.md for other ways
```

The operator's server holds the operator's key. It sponsors members' operations and serves them over HTTP, here with Express:

```javascript
const { ethers } = require('ethers');
const { OperatorClient } = require('identity-privacy-sdk/operator');

const provider = new ethers.JsonRpcProvider(process.env.API_URL);
const operator = new OperatorClient({
  signer: new ethers.Wallet(process.env.PRIVATE_KEY, provider),
  bundlerUrl: process.env.API_URL, // Alchemy serves the bundler at the RPC URL
});

app.post('/operator', express.json(), async (req, res) => {
  const { status, body } = await operator.handle(req.body);
  res.status(status).json(body);
});

// Admitting a member, behind the application's own authentication
await operator.registerMember(leaf);
```

The member's device holds the member's secret, which never leaves it:

```javascript
const { ethers } = require('ethers');
const { MemberClient } = require('identity-privacy-sdk/member');
const { generateSecret } = require('identity-privacy-sdk/secret');

const member = new MemberClient({
  secret: generateSecret(), // made once, then kept by the member
  operator: 'https://example.org/operator',
  provider: new ethers.JsonRpcProvider(rpcUrl), // reads the chain
});

const leaf = await member.getLeaf();                      // handed to the operator to register
const { address } = await member.createUserData('first'); // through the shared Runner, sponsored
await member.updateUserData(address, 'second');           // authorized by a proof made with the secret
```

[SDK.md](SDK.md) documents the SDK: member secrets, the modules, the operator's server and the member's device, sending a UserOperation through the Runner step by step, and deploying the whole system.

## Security

This is a research prototype. It has not been audited; use it on testnets only.

- **The operator is trusted.** It decides who becomes a member, which operations its paymaster sponsors and which contracts the Runner may call, and it can withdraw the Runner's funds.
- **Anonymity depends on the number of members.** A membership proof shows that the sender is one of the registered members, so with few members it hides little.
- **The proof of a Runner operation is checked in a separate transaction** (`preVerifySignature`), and the sender of that transaction is visible on chain. Do not send it from an address linked to the member: `OperatorClient` sends it from the operator's address.
- **Trusted setup.** The Groth16 setups of both circuits were made on one machine, with two contributions. Whoever knows their random values can forge proofs. A production deployment needs a setup made by several parties.

## License

MIT. Third-party code keeps its own license: the SDK's dependencies snarkjs, circomlibjs and ffjavascript are GPL-3.0, as is circomlib, whose templates the circuits use. Contract files whose SPDX header names another license are under that license: the generated verifiers, `MyAccountFactory` and `RunnerFactory` are GPL-3.0.
