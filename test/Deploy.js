const path = require("path");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deploySystem, artifactsFromDir, checkCircuitArtifacts, ENTRY_POINT_V07 } = require("../src/deploy");
const { ZKPClient, messageFromHash, computeCommitment } = require("../src/zkp");
const { randomNonceKey } = require("../src/userOp");
const { generateSecret, deriveRegistrySecrets, deriveAccountSecret, deriveUserDataSecret } = require("../src/secret");
const { CIRCUITS, buildUserOp, sponsorUserOp } = require("./testutils");

// The whole system deployed by deploySystem, then used the way the SDK uses it.
describe("deploySystem", function () {
    this.timeout(300000);
    const artifacts = artifactsFromDir(path.join(__dirname, "..", "artifacts"));
    const zkp = new ZKPClient({ circuitsPath: CIRCUITS });
    const MEMBER_SECRET = generateSecret();
    let operator;
    let member;
    let record;
    let saves = 0;

    const contract = (name, address) => new ethers.Contract(address, artifacts(name).abi, operator);
    const gasLimits = (verification, call) => ethers.concat([ethers.toBeHex(verification, 16), ethers.toBeHex(call, 16)]);
    const events = (receipt, iface, name) => receipt.logs
        .map((log) => { try { return iface.parseLog(log); } catch { return null; } })
        .filter((event) => event && event.name === name);

    // Sponsor, prove for the userOpHash, pre-verify and submit; the execution must succeed.
    async function run(account, op, proveFor) {
        const entryPoint = contract("EntryPoint", record.contracts.EntryPoint);
        const sponsored = await sponsorUserOp(contract("VerifyingPaymaster", record.contracts.VerifyingPaymaster), operator, op);
        const userOpHash = await entryPoint.getUserOpHash(sponsored);
        await (await account.connect(member).preVerifySignature(await proveFor(messageFromHash(userOpHash)), userOpHash)).wait();
        const receipt = await (await entryPoint.connect(member).handleOps([sponsored], member.address)).wait();
        expect(events(receipt, entryPoint.interface, "UserOperationEvent")[0].args.success, "UserOperation succeeded").to.equal(true);
        return receipt;
    }

    before(async () => {
        [operator, , member] = await ethers.getSigners();
    });

    it("deploys the whole system, saving every step, and checks the wiring", async () => {
        record = await deploySystem(operator, {
            artifacts,
            save: () => { saves++; },
            paymasterDeposit: ethers.parseEther("1"),
        });

        expect(Object.keys(record.contracts)).to.have.members([
            "Hasher", "RegisterVerifier", "CommitmentVerifier", "Registry", "EntryPoint",
            "AccountFactory", "RunnerFactory", "Runner", "VerifyingPaymaster",
        ]);
        expect(record.contracts.EntryPoint).to.not.equal(ENTRY_POINT_V07); // no v0.7 EntryPoint on a fresh chain: deployed
        expect(record.operator).to.equal(operator.address);
        expect(saves).to.be.greaterThan(9);
        expect(await contract("EntryPoint", record.contracts.EntryPoint).balanceOf(record.contracts.VerifyingPaymaster))
            .to.equal(ethers.parseEther("1"));
        // the verifiers accept proofs made with build/circuits
        expect(await checkCircuitArtifacts(ethers.provider, record, { circuitsPath: CIRCUITS })).to.deep.equal([]);
    });

    it("deploys nothing when run again with its record", async () => {
        const blockBefore = await ethers.provider.getBlockNumber();
        const again = await deploySystem(operator, { artifacts, record, paymasterDeposit: ethers.parseEther("1") });
        expect(again.contracts).to.deep.equal(record.contracts);
        expect(await ethers.provider.getBlockNumber()).to.equal(blockBefore);
    });

    it("refuses to continue a record made by another operator", async () => {
        let error;
        try { await deploySystem(member, { artifacts, record }); } catch (e) { error = e; }
        expect(error && error.message).to.match(/deployed by/);
    });

    it("lets a registered member deploy and update a UserData through the Runner, sponsored by the paymaster", async () => {
        const c = record.contracts;
        const registry = contract("MerkleRegistry", c.Registry);
        const runner = contract("Runner", c.Runner[0]);
        const entryPoint = contract("EntryPoint", c.EntryPoint);
        const member = deriveRegistrySecrets(MEMBER_SECRET);
        await (await registry.registerUser(await zkp.calculateLeaf(member.secret, member.nullifier))).wait();
        const leaves = async () => (await registry.queryFilter(registry.filters.UserRegistered())).map((event) => event.args.leaf);
        const proveMembership = async (message) =>
            (await zkp.generateRegistrationProof({ ...member, leaves: await leaves(), message })).proof;
        const runnerOp = (dest, func, callGas) => buildUserOp(entryPoint, c.Runner[0],
            runner.interface.encodeFunctionData("execute", [dest, 0, func]), randomNonceKey(), { accountGasLimits: gasLimits(1_000_000, callGas) });

        const deployTx = await (await ethers.getContractFactory("UserData")).getDeployTransaction(
            c.CommitmentVerifier, await computeCommitment(deriveUserDataSecret(MEMBER_SECRET)), "first");
        const deployed = await run(runner, await runnerOp(ethers.ZeroAddress, deployTx.data, 3_000_000), proveMembership);
        const userData = contract("UserData", events(deployed, runner.interface, "ContractDeployed")[0].args.newContract);

        // allowed by the code hash deploySystem put on the allowlist
        const { proof } = await zkp.generateCommitmentProof(deriveUserDataSecret(MEMBER_SECRET), { message: await userData.updateMessage("second") });
        await run(runner, await runnerOp(await userData.getAddress(), userData.interface.encodeFunctionData("update", ["second", proof]), 1_000_000), proveMembership);
        expect(await userData.read()).to.equal("second");
        expect(ethers.keccak256(await ethers.provider.getCode(await userData.getAddress())))
            .to.equal(record.runnerAllowlist.codehashes.UserData);
    });

    it("lets a user run a MyAccount operation, sponsored by the paymaster", async () => {
        const c = record.contracts;
        const value = deriveAccountSecret(MEMBER_SECRET); // behind the new account's commitment, number 0
        const factory = contract("MyAccountFactory", c.AccountFactory);
        const commitment = await computeCommitment(value);
        await (await factory.createAccount(commitment, 1)).wait();
        const account = contract("MyAccount", await factory.getSender(commitment, 1));

        const counterInit = (await (await ethers.getContractFactory("Counter")).getDeployTransaction(7)).data;
        const op = await buildUserOp(contract("EntryPoint", c.EntryPoint), await account.getAddress(),
            account.interface.encodeFunctionData("execute", [ethers.ZeroAddress, 0, counterInit]), 0n, { accountGasLimits: gasLimits(1_000_000, 1_000_000) });
        const receipt = await run(account, op, async (message) => (await zkp.generateCommitmentProof(value, { message })).proof);
        expect(events(receipt, account.interface, "ContractDeployed")).to.have.length(1);
    });
});
