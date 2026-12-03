const { expect } = require("chai");
const circomlibjs = require("circomlibjs");
const { ethers } = require("hardhat");
const merkleTree = require('fixed-merkle-tree');
const { setupHasher, hashLeftRight } = require('../scripts/utilities/hasher');
const { computePedersenHash } = require("../scripts/utils");
const { ZKPClient, messageFromHash } = require("../src/zkp");
const { randomNonceKey } = require("../src/userOp");
const { CIRCUITS, EP_ARTIFACT, NO_FEES, proofVariants, buildUserOp } = require("./testutils");


describe('Runner', function () {
    const SEED = "mimcsponge";
    const MERKLE_TREE_LEVEL = process.env.MERKLE_TREE_LEVEL
    const SECRET = "hello world";
    const NULLIFIER = 0n;
    const zkp = new ZKPClient({ circuitsPath: CIRCUITS });

    let registerVerifier;
    let entryPoint;
    let entryPointContract;
    let runnerFactory;
    let runner;
    let registry;
    let hasher;
    let hasherOffChain;
    let signer;          // admin: deploys everything, registers users, signs for the paymaster
    let member;          // submits operations for the registered user
    let counter;         // a contract members may use through the Runner
    let paymaster;

    const registeredLeaves = async () => (await registry.queryFilter(registry.filters.UserRegistered()))
        .sort((a, b) => Number(a.args.index - b.args.index))
        .map((event) => event.args.leaf);
    // Runner signature abi.encode(pA, pB, pC, root), made for `message`.
    const registrationProof = async (secret, nullifier, message) =>
        (await zkp.generateRegistrationProof({ secret, nullifier, leaves: await registeredLeaves(), message })).proof;
    const runnerOp = async (dest, value, func, overrides = {}) => buildUserOp(entryPointContract, await runner.getAddress(),
        runner.interface.encodeFunctionData("execute", [dest, value, func]), randomNonceKey(), overrides);
    const increment = () => counter.interface.encodeFunctionData("increment");

    // VerifyingPaymaster: the admin signs the operation's hash; the paymaster pays its gas.
    async function sponsored(op) {
        const [validUntil, validAfter] = [0, 0];
        const limits = ethers.concat([await paymaster.getAddress(), ethers.toBeHex(100_000, 16), ethers.toBeHex(0, 16)]);
        const timeRange = ethers.AbiCoder.defaultAbiCoder().encode(["uint48", "uint48"], [validUntil, validAfter]);
        const hash = await paymaster.getHash({ ...op, paymasterAndData: ethers.concat([limits, timeRange]) }, validUntil, validAfter);
        return { ...op, paymasterAndData: ethers.concat([limits, timeRange, await signer.signMessage(ethers.getBytes(hash))]) };
    }

    // The registered user proves membership for the operation's hash; `member` pre-verifies and submits it.
    async function preVerified(op) {
        const userOpHash = await entryPointContract.getUserOpHash(op);
        await (await runner.connect(member).preVerifySignature(await registrationProof(SECRET, NULLIFIER, messageFromHash(userOpHash)), userOpHash)).wait();
        return op;
    }
    // handleOps does not revert when the execution fails, so check the UserOperationEvent too.
    async function submit(op) {
        const receipt = await (await entryPointContract.connect(member).handleOps([op], member.address)).wait();
        const event = receipt.logs.map((log) => { try { return entryPointContract.interface.parseLog(log); } catch { return null; } })
            .find((parsed) => parsed && parsed.name === "UserOperationEvent");
        expect(event.args.success, "UserOperation execution succeeded").to.equal(true);
        return receipt;
    }

    before(async () => {
        [signer, , member] = await ethers.getSigners();
        hasherOffChain = await setupHasher();
    });

    it("Should deploy the RegisterGroth16Verifier", async () => {
        const RegisterVerifierContract = await ethers.getContractFactory("RegisterGroth16Verifier");

        registerVerifier = await RegisterVerifierContract.deploy();

        const registerVerifierAddress = await registerVerifier.getAddress();

        expect(registerVerifierAddress).to.be.a.properAddress;
    });

    it("Should deploy a hasher", async () => {
        const bytecode = circomlibjs.mimcSpongecontract.createCode(SEED, 220);
        const abi = circomlibjs.mimcSpongecontract.abi;
        let HasherContract = new ethers.ContractFactory(
            abi,
            bytecode,
            signer
        );

        hasher = await HasherContract.deploy();
        const hasherAddress = await hasher.getAddress();
        expect(hasherAddress).to.be.a.properAddress;

    });

    it("Should deploy a registry", async () => {
        const hasherAddress = await hasher.getAddress();
        const verifierAddress = await registerVerifier.getAddress();
        const RegistryContract = await ethers.getContractFactory("MerkleRegistry");
        registry = await RegistryContract.deploy(MERKLE_TREE_LEVEL, hasherAddress, verifierAddress);

        const registryAddress = await registry.getAddress();
        expect(registryAddress).to.be.properAddress;

        const levels = await registry.getLevels();
        expect(levels).to.equal(MERKLE_TREE_LEVEL);
    });

    it("Should deploy the EntryPoint", async () => {
        const EntryPointFactoryContract = await ethers.getContractFactory("EntryPointFactory");
        entryPointFactory = await EntryPointFactoryContract.deploy();

        await entryPointFactory.deployEntryPoint();

        const filter = entryPointFactory.filters.EntryPointDeployed();
        const events = await entryPointFactory.queryFilter(filter);

        entryPoint = events[0].args.entryPointAddress;
        entryPointContract = await ethers.getContractAt(EP_ARTIFACT, entryPoint);

        expect(events.length).to.be.equal(1);
        expect(events[0].args.entryPointAddress).to.be.a.properAddress;

    });

    it("Should deploy the RunnerFactory", async () => {
        const RunnerFactoryContract = await ethers.getContractFactory("RunnerFactory");
        const registryAddress = await registry.getAddress()
        runnerFactory = await RunnerFactoryContract.deploy(entryPoint, registryAddress);

        const runnerFactoryAddress = await runnerFactory.getAddress();
        expect(runnerFactoryAddress).to.be.a.properAddress;

        const runnerImplementationAddress = await runnerFactory.runnerImplementation();
        expect(runnerImplementationAddress).to.be.a.properAddress;
    });

    it("Should create a new Runner by admin", async () => {
        const runnerFactoryAddress = await runnerFactory.getAddress();
        await runnerFactory.createAccount();


        const filter = runnerFactory.filters.RunnerCreated();
        const events = await runnerFactory.queryFilter(filter);
        expect(events.length).to.be.greaterThan(0);

        const latestEvent = events[events.length - 1];

        const runnerAddress = latestEvent.args.runnerAddress;
        const RunnerContract = await ethers.getContractFactory("Runner");
        runner = RunnerContract.attach(runnerAddress);

        const entryPointAddress = await runner.entryPoint();
        expect(entryPointAddress).to.be.equal(entryPoint);

        const registryAddress = await runner.registry();
        expect(registryAddress).to.be.equal(await registry.getAddress());

        const owner = await runner.owner();
        expect(owner).to.be.equal(runnerFactoryAddress);
    });

    it("Should not be able to create a new Runner by non-admin", async () => {
        let signer1 = (await ethers.getSigners())[1]; // In default hardhat network, the first account is used to deploy runnerFactory, so the first account is the admin

        await expect(runnerFactory.connect(signer1).createAccount()).to.be.revertedWith("Only admin can call this function");
    });

    it("Should register a new user", async () => {
        const leaf = await zkp.calculateLeaf(SECRET, NULLIFIER);

        await expect(registry.registerUser(leaf)).to.emit(registry, 'UserRegistered').withArgs(leaf, 0);
    });


    it("Should construct a Merkle tree off-chain", async () => {
        const treeOffChain = new merkleTree.MerkleTree(MERKLE_TREE_LEVEL, await registeredLeaves(), { hashFunction: (left, right) => hashLeftRight(hasherOffChain, left, right) });
        expect(await registry.isKnownRoot(treeOffChain.root)).to.be.true;
    });

    it("Should verify a registration proof only for the message it was made for", async () => {
        const message = messageFromHash(ethers.id("some operation"));
        const { proofComponents: { pA, pB, pC, pubSignals } } = await zkp.generateRegistrationProof({
            secret: SECRET, nullifier: NULLIFIER, leaves: await registeredLeaves(), message,
        });

        expect(await registry.verify(pA, pB, pC, pubSignals)).to.equal(true);
        expect(await registry.verify(pA, pB, pC, [pubSignals[0], messageFromHash(ethers.id("another operation"))])).to.equal(false);
    });

    it("should be able to call transfer", async () => {
        const runnerAddress = await runner.getAddress();
        const balanceBefore = await ethers.provider.getBalance(runnerAddress);

        await signer.sendTransaction({ from: signer.address, to: runnerAddress, value: ethers.parseEther("1") });
        const balanceAfter = await ethers.provider.getBalance(runnerAddress);
        expect(balanceAfter).to.be.equal(balanceBefore + ethers.parseEther("1"));
    });

    it("Should be able to withdraw funds from the Runner", async () => {
        const runnerAddress = await runner.getAddress();
        const balanceBefore = await ethers.provider.getBalance(runnerAddress);

        const tx = await runnerFactory.withdrawFromRunner(runnerAddress, ethers.parseEther("1"));
        await tx.wait();
        const balanceAfter = await ethers.provider.getBalance(runnerAddress);
        expect(balanceAfter).to.be.equal(balanceBefore - ethers.parseEther("1"));

    });

    it("Should let the admin allow a target and set up a paymaster", async () => {
        counter = await (await ethers.getContractFactory("Counter")).deploy(0);
        await expect(runnerFactory.allowRunnerTarget(await runner.getAddress(), await counter.getAddress(), true))
            .to.emit(runner, "TargetAllowed").withArgs(await counter.getAddress(), true);
        expect(await runner.isAllowedCall(await counter.getAddress(), 0)).to.equal(true);

        const PaymasterContract = await ethers.getContractFactory("@account-abstraction/contracts/samples/VerifyingPaymaster.sol:VerifyingPaymaster");
        paymaster = await PaymasterContract.deploy(entryPoint, signer.address);
        await (await paymaster.deposit({ value: ethers.parseEther("1") })).wait();

        // funds a member must not be able to touch
        await (await signer.sendTransaction({ to: await runner.getAddress(), value: ethers.parseEther("2") })).wait();
        await (await entryPointContract.depositTo(await runner.getAddress(), { value: ethers.parseEther("1") })).wait();
    });

    // The production path: the operator's paymaster pays, the Runner pays nothing.
    it("Should run an allowed call sponsored by the paymaster", async () => {
        const runnerAddress = await runner.getAddress();
        const [balance, deposit] = [await ethers.provider.getBalance(runnerAddress), await entryPointContract.balanceOf(runnerAddress)];

        await submit(await preVerified(await sponsored(await runnerOp(await counter.getAddress(), 0, increment()))));

        expect(await counter.getCount()).to.equal(1n);
        expect(await ethers.provider.getBalance(runnerAddress)).to.equal(balance);
        expect(await entryPointContract.balanceOf(runnerAddress)).to.equal(deposit);
    });

    // Without a paymaster, an operation must set maxFeePerGas to 0: the submitter pays their own transaction.
    it("Should run an allowed call whose submitter pays the gas", async () => {
        const runnerAddress = await runner.getAddress();
        const deposit = await entryPointContract.balanceOf(runnerAddress);

        await submit(await preVerified(await runnerOp(await counter.getAddress(), 0, increment(), { gasFees: NO_FEES })));

        expect(await counter.getCount()).to.equal(2n);
        expect(await entryPointContract.balanceOf(runnerAddress)).to.equal(deposit);
    });

    // Every case was possible before (PoC): a member could empty the Runner or use it for anything.
    it("Should reject operations that would move funds, pay gas from the Runner or call disallowed contracts", async () => {
        const runnerAddress = await runner.getAddress();
        const [balance, deposit] = [await ethers.provider.getBalance(runnerAddress), await entryPointContract.balanceOf(runnerAddress)];
        const notAllowed = await (await ethers.getContractFactory("Counter")).deploy(0);
        const withdrawDeposit = entryPointContract.interface.encodeFunctionData("withdrawTo", [member.address, deposit]);
        const allowTarget = runner.interface.encodeFunctionData("setTargetAllowed", [member.address, true]);
        const counterAddress = await counter.getAddress();
        const drainFees = ethers.concat([ethers.toBeHex(400_000_000_000, 16), ethers.toBeHex(400_000_000_000, 16)]);

        const cases = {
            "R1: send ETH": await runnerOp(member.address, ethers.parseEther("1"), "0x", { gasFees: NO_FEES }),
            "R1: send ETH along an allowed call": await runnerOp(counterAddress, 1n, increment(), { gasFees: NO_FEES }),
            "R2: withdraw the EntryPoint deposit": await runnerOp(entryPoint, 0, withdrawDeposit, { gasFees: NO_FEES }),
            "R2: call the Runner itself": await runnerOp(runnerAddress, 0, allowTarget, { gasFees: NO_FEES }),
            "R3: let the Runner pay inflated gas": await runnerOp(counterAddress, 0, increment(), { gasFees: drainFees, preVerificationGas: 2_000_000 }),
            "R4: call a contract that is not allowed": await runnerOp(await notAllowed.getAddress(), 0, increment(), { gasFees: NO_FEES }),
            "callData other than execute": {
                ...(await runnerOp(counterAddress, 0, increment(), { gasFees: NO_FEES })),
                callData: runner.interface.encodeFunctionData("withdrawTo", [member.address, balance]),
            },
        };
        for (const [name, op] of Object.entries(cases)) {
            await preVerified(op); // the proof is fine; what the operation does is not
            await expect(submit(op), name).to.be.revertedWithCustomError(entryPointContract, "FailedOp")
                .withArgs(0, "AA24 signature error");
        }

        expect(await ethers.provider.getBalance(runnerAddress)).to.equal(balance);
        expect(await entryPointContract.balanceOf(runnerAddress)).to.equal(deposit);
        expect(await counter.getCount()).to.equal(2n);
    });

    it("Should only run execute for the EntryPoint", async () => {
        await expect(runner.connect(member).execute(await counter.getAddress(), 0, increment()))
            .to.be.revertedWith("account: not from EntryPoint");
        await expect(runner.connect(signer).execute(signer.address, ethers.parseEther("1"), "0x"))
            .to.be.revertedWith("account: not from EntryPoint");
    });

    // UserData is deployed once per user, so it is allowed by code hash. Deploying stays open:
    // the new contract runs as itself and gets no Runner privileges.
    it("Should deploy a UserData through the Runner and call it once its code hash is allowed", async () => {
        const commitmentVerifier = await (await ethers.getContractFactory("CommitmentGroth16Verifier")).deploy();
        const deployTx = await (await ethers.getContractFactory("UserData")).getDeployTransaction(
            await commitmentVerifier.getAddress(), await computePedersenHash(SECRET + "UserData"), "first");
        const deployGas = ethers.concat([ethers.toBeHex(1_000_000, 16), ethers.toBeHex(3_000_000, 16)]); // UserData also deploys a Commitment
        const receipt = await submit(await preVerified(await runnerOp(ethers.ZeroAddress, 0, deployTx.data, { gasFees: NO_FEES, accountGasLimits: deployGas })));
        const deployed = receipt.logs.map((log) => { try { return runner.interface.parseLog(log); } catch { return null; } })
            .find((event) => event && event.name === "ContractDeployed");
        expect(deployed, "ContractDeployed event").to.not.equal(undefined);
        const userData = await ethers.getContractAt("UserData", deployed.args.newContract);

        const updateOp = async () => {
            const data = `update ${Date.now()}`;
            const { proof } = await zkp.generateCommitmentProof(SECRET, { domain: "UserData", message: await userData.updateMessage(data) });
            const updateGas = ethers.concat([ethers.toBeHex(1_000_000, 16), ethers.toBeHex(1_000_000, 16)]); // update verifies a Groth16 proof
            return { data, op: await runnerOp(await userData.getAddress(), 0, userData.interface.encodeFunctionData("update", [data, proof]), { gasFees: NO_FEES, accountGasLimits: updateGas }) };
        };

        const before = await updateOp();
        await preVerified(before.op);
        await expect(submit(before.op)).to.be.revertedWithCustomError(entryPointContract, "FailedOp").withArgs(0, "AA24 signature error");

        const codehash = ethers.keccak256(await ethers.provider.getCode(await userData.getAddress()));
        await (await runnerFactory.allowRunnerCodehash(await runner.getAddress(), codehash, true)).wait();

        const after = await updateOp();
        await submit(await preVerified(after.op));
        expect(await userData.read()).to.equal(after.data);
    });

    it("Should keep the allowlist and the Runner's funds under the admin's control", async () => {
        const runnerAddress = await runner.getAddress();
        await expect(runner.connect(member).setTargetAllowed(member.address, true)).to.be.revertedWith("Runner: caller is not the owner");
        await expect(runner.connect(member).withdrawTo(member.address, 1n)).to.be.revertedWith("Runner: caller is not the owner");
        await expect(runnerFactory.connect(member).allowRunnerTarget(runnerAddress, member.address, true)).to.be.revertedWith("Only admin can call this function");
        await expect(runnerFactory.connect(member).withdrawDepositFromRunner(runnerAddress, 1n)).to.be.revertedWith("Only admin can call this function");

        const deposit = await entryPointContract.balanceOf(runnerAddress);
        await (await runnerFactory.withdrawDepositFromRunner(runnerAddress, deposit)).wait();
        expect(await entryPointContract.balanceOf(runnerAddress)).to.equal(0n);

        // the admin role can move to another key
        await expect(runnerFactory.setAdmin(member.address)).to.emit(runnerFactory, "AdminChanged").withArgs(signer.address, member.address);
        await (await runnerFactory.connect(member).setAdmin(signer.address)).wait();
        expect(await runnerFactory.admin()).to.equal(signer.address);
    });

    // The rebinding attack: take a user's proof, re-encode it, and attach it to your own operation.
    it("Should not let a proof (or a re-encoded copy) authorize another UserOperation", async () => {
        const attacker = (await ethers.getSigners())[3];
        const usersOp = await runnerOp(await counter.getAddress(), 0, increment(), { gasFees: NO_FEES });
        const proof = await registrationProof(SECRET, NULLIFIER, messageFromHash(await entryPointContract.getUserOpHash(usersOp)));

        const attackersOp = await runnerOp(await counter.getAddress(), 0, increment(), { gasFees: NO_FEES });
        const attackersHash = await entryPointContract.getUserOpHash(attackersOp);
        const copies = { "as is": proof, ...(await proofVariants(proof, "register")) };
        for (const [name, copy] of Object.entries(copies)) {
            await expect(runner.connect(attacker).preVerifySignature(copy, attackersHash), name).to.be.revertedWith("Invalid proof");
        }
        expect(await runner.verifiedOps(attackersHash)).to.equal(false);
        await expect(entryPointContract.connect(attacker).handleOps([attackersOp], attacker.address)).to.be.reverted; // AA24 signature error
    });

    // With one nonce sequence, the first operation to land would invalidate the other's nonce and proof.
    it("Should run operations that two users prepared at the same time (random nonce keys)", async () => {
        await (await registry.registerUser(await zkp.calculateLeaf("second user", 1n))).wait();
        const countBefore = await counter.getCount();
        const opA = await runnerOp(await counter.getAddress(), 0, increment(), { gasFees: NO_FEES });
        const opB = await runnerOp(await counter.getAddress(), 0, increment(), { gasFees: NO_FEES });
        const hashA = await entryPointContract.getUserOpHash(opA);
        const hashB = await entryPointContract.getUserOpHash(opB);

        await (await runner.preVerifySignature(await registrationProof(SECRET, NULLIFIER, messageFromHash(hashA)), hashA)).wait();
        await (await runner.preVerifySignature(await registrationProof("second user", 1n, messageFromHash(hashB)), hashB)).wait();
        await (await entryPointContract.handleOps([opA, opB], signer.address)).wait();

        expect(await counter.getCount()).to.equal(countBefore + 2n);
    });
});
